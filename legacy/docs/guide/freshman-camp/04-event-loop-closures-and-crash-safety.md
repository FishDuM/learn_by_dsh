# 新生起步 4：事件循环、闭包回收与崩溃一致性

如果你只写过顺序执行的 C 或 Python 入门脚本（第 1 行跑完跑第 2 行，遇到等待就干等），那你第一次看 `dsh` 的源码时，一定会在三个地方卡住：

1. 到处都是 `async` / `await` 和 `Promise`，**为什么单线程的 Node.js 可以一边等大模型吐字、一边同时回应浏览器的点击？**
2. 为什么插件内核里每个 `ctx.on()`、`ctx.effect()` 都要返回一个叫 **`Disposer`（清理函数）** 的匿名函数？它不返回会怎样？
3. 为什么第 9 阶段保存会话文件，不直接调用一行 `fs.writeFileSync()`，非要折腾什么“先写临时文件 → `fsync` → 原子 `rename`”？

这一篇用最直白的图景，把这三个支撑全书架构的底层心智模型一次讲透。

![双栏解剖图：左侧 JS 单线程事件循环与 Disposer 回收；右侧崩溃安全原子写入与撕裂写](/images/freshman-event-loop-and-atomicity.svg)

---

## 1. 事件循环（Event Loop）：一个手脚极快的值班厨师

JavaScript 引擎的主线程**同一时刻只能执行一行代码**（只有一个厨师）。那它怎么同时服务 100 个正在等待 DeepSeek 回复的用户？

秘密在于：**“烧水等开”的活儿不用厨师干站着盯壶**，而是交给操作系统后台去做；厨师自己立刻转身去切下一盘菜。等哪只水壶“嘀”地响了，操作系统就把对应的**回调小纸条**放到门口的队列里，厨师手头这一小段代码一跑完，就顺手去队列里取下一张纸条执行。

这个不断循环“**干活 → 检查队列 → 取下一张纸条**”的调度节奏，就是**事件循环（Event Loop）**。

在这个模型里，有两个新手最容易混淆的队列优先级：

- **微任务队列（Microtask Queue）**：`Promise.then()` 和 `await` 之后的代码都在这里——相当于厨师的“加急便签”，**当前这段同步代码一结束，立刻插队全部做完**；
- **宏任务队列（Macrotask Queue）**：`setTimeout`、磁盘 I/O 完成、网络包到达都在这里——等微任务清空后才轮到它们。

### 用 `Promise` 和 `async / await` 优雅地等结果

早期 JS 写异步需要层层嵌套回调（俗称“回调地狱”）。现代 TypeScript 全都用 `Promise`（“我保证将来某刻给你结果或报错”）配合 `async / await`：

```ts
// 加上 async 后，这个函数自动返回一个 Promise
async function askServer(url: string): Promise<string> {
  // await 的意思是：先去等网络返回，把主线程让给别人干活；结果到了再接着下一行跑！
  const res = await fetch(url)
  return await res.text()
}
```

记住一条黄金法则：**`await` 只暂停当前这一个函数的执行，绝不会卡死整个程序**。但如果你在循环里写了几万次 CPU 死计算（比如超大矩阵相乘），主线程一直不交棒，其他用户请求就会真的卡住。

### 用 `AbortSignal` 随时喊停

当用户在 Web Studio 里点了「停止生成」，我们不想让那个慢吞吞的 HTTP 请求继续在后台白白烧 Token。`AbortController` 就像一只无线遥控器：

```ts
const controller = new AbortController()
// 把遥控器的接收器 signal 递给 fetch
const promise = fetch('https://api.deepseek.com/chat/completions', {
  signal: controller.signal,
})
// 用户一点停止，按下遥控器按钮，fetch 立刻在底层断开连接并抛出 AbortError！
controller.abort()
```

在阶段 0、3、5、10 里，`AbortSignal` 会一路贯穿网络请求、ReAct 循环和 Shell 子进程，做到**指哪停哪、零残留**。

---

## 2. 闭包与 `Disposer`：插件热卸载为什么不会内存泄漏？

刚接触 JavaScript/TypeScript 的同学，常常惊讶于“函数里面还能再返回另一个函数”，而且里面那个函数居然还记得外层函数的局部变量。这就是**闭包（Closure）**。

来看 `dsh` 插件微内核（阶段 1）最核心的写法：

```ts
// 监听一个事件，同时返回一个“取消监听”的小函数（Disposer）
function subscribe(listeners: Set<() => void>, fn: () => void): () => void {
  listeners.add(fn)
  // 这个被返回的函数把 listeners 和 fn “装进背包”带走了！
  return () => {
    listeners.delete(fn)
  }
}

const listeners = new Set<() => void>()
const dispose = subscribe(listeners, () => console.log('收到事件'))
console.log(listeners.size) // 1

dispose()                   // 卸载插件时调用它，自动把自己干干净净摘掉
console.log(listeners.size) // 0
```

如果一个插件只往全局数组里塞监听器、定时器或文件句柄，却没有留下对应的 `dispose()`：
- 每热重载（HMR）一次插件，监听器就多一份，事件会重复触发 2 次、3 次、10 次；
- 旧插件的对象被全局数组死死拉着，垃圾回收器（GC）永远释放不了，内存越跑越高直至崩溃。

所以记住 **`dsh` 全书贯穿的第一条资源纪律**：**谁注册、谁分配，谁就返回一个幂等（调用两次也不报错）的 `Disposer` 清理函数**。在阶段 9，你还会看到更新的语法糖 `AsyncDisposable` / `await using`，它做的正是同一件事——确保哪怕中间抛出异常，退出作用域时资源也一定会安全关闭。

---

## 3. 崩溃一致性：为什么不能直接 `writeFile` 覆盖关键文件？

想象你在电脑上编辑一份 10MB 的重要会话文件。如果代码直接调用 `fs.writeFileSync('session.jsonl', newContent)`：

1. 操作系统会先把原文件内容**清空成 0 字节**；
2. 然后开始往磁盘里一段一段写入新数据；
3. 如果刚好写到 **30%** 时停电、蓝屏或者程序被 `SIGKILL` 强杀——**旧数据没了，新数据只有半截**，整个文件变成无法解析的碎片（工程上叫**撕裂写，Torn Write**）！

阶段 9 的生产级持久化层用经典的三步法彻底消灭这个灾难：

1. **写临时文件**：把完整新内容写进旁边的 `session.jsonl.tmp.8342`——此时原文件一根汗毛都没动；
2. **刷盘（`fsync`）**：催操作系统把还在内存缓存里的字节**真正压进硬盘物理磁道/闪存芯片**（否则断电时缓存会蒸发）；
3. **原子重命名（`rename`）**：把临时文件改名为正式文件名。在 POSIX 文件系统（macOS/Linux）里，`rename` 是**原子操作**——要么一瞬间变成完整的新文件，要么还是完整的旧文件，**世界上不存在“写了一半”的中间状态**！

对于仅追加的 JSONL 日志，哪怕最后一行因为断电只写了半截 JSON，启动恢复时只需要扫描末尾、截断掉那半行无法解析的残骸（**Torn-Tail Recovery**），前面成千上万条历史对话一条都不会丢。

---

## 4. 本篇小结：地基已打牢，正式起航！

至此，你已经完成了《第一部：新生起步室》的全部 4 篇课程：

- 你能用终端管理目录、理解进程 `PID`/`PGID`、环境变量、三根管道和退出码；
- 你懂了 JSON/JSONL、端口 `0`、HTTP/SSE/NDJSON、UTF-8 跨包不乱码与 SHA-256 / HMAC 验签；
- 你搭建好了严格类型的 `my-dsh` 工程骨架，学会了 Git 基础与 10 秒读懂报错；
- 你脑海里有了单线程事件循环、`AbortSignal`、`Disposer` 资源回收和崩溃安全原子写入的清晰图像。

接下来，花大约 30 分钟轻松过完 **第二部：[TypeScript 实战前置课 1：现代 JS 与 TS 基础语法](/guide/ts-primer/01-modern-js-and-ts-basics)**——它只教本书真正用得到的那三成 TypeScript 写法，读完就能无痛畅读全书源码。
