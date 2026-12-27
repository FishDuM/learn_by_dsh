# 第 2 篇：异步魔法——事件循环、Promise 与取消信号

上一篇里，你写的所有代码都是“做完第 1 行，再做第 2 行”，眨眼就能算完。

但真实世界的程序常常要**等很久**：向大模型 API 发一次请求可能要等 3 秒，读一个 500MB 的日志文件可能要等 1 秒，等用户在终端里按下回车可能要等 10 分钟。

如果电脑在这 3 秒里什么都不干、像木头人一样死等，整个网页和终端界面就会卡死。JavaScript 是怎么用**只有 1 个主线程**的结构，做到不阻塞主流程、同时管理大量等待任务的？这一篇用**厨房大厨**和**取餐小票**的比喻把这件事讲清楚。

---

## 1. 单线程事件循环（Event Loop）：一个人也能撑起一家餐厅

想象一家生意火爆的小餐馆，后厨**只有 1 位主厨**（这就是 JavaScript 的**单线程 Call Stack 调用栈**）。

这位主厨切菜、翻炒的速度飞快，但他有一个铁律：**同一秒钟里，他手上只能干一件事**。

那如果来了 1 号桌要炖一锅 30 分钟的鸡汤，2 号桌要煮一壶 5 分钟的开水，3 号桌要拍一份 10 秒就能好的黄瓜，主厨难道要站在灶台边干瞪眼 30 分钟吗？当然不会！

他会这么安排：
1. **调用栈（Call Stack）**：主厨的双手。正在切黄瓜、端盘子这些立刻能做完的事（同步代码），主厨当场就干掉了。
2. **后台外包池（OS / Node.js 异步 I/O 池）**：智能电饭煲、定时器、网络快递员。主厨把“炖汤”、“发 HTTP 请求”、“倒计时 1 秒”丢给它们去等，自己**立刻转身服务下一桌客人**！
3. **微任务队列（Microtask Queue）**：VIP 加急小票槽（主要是 `Promise.then` 和 `await` 后半段）。主厨每次手头一闲下来，**必须先把这个槽里的小票全部清空**！
4. **宏任务队列（Macrotask Queue）**：普通排队小票槽（主要是 `setTimeout`、`setInterval` 和普通 I/O 回调）。等 VIP 加急槽清空了，主厨才从这里拿下一张做。

这个“干完当前手头活 → 清空 VIP 微任务槽 → 拿一张宏任务做 → 再清空 VIP 微任务槽……”的无限循环，就是 **Event Loop（事件循环）**。

![单线程事件循环（Event Loop）与微任务/宏任务时间线](/images/f02-event-loop-timeline.svg)

来看一段最经典的“预测打印顺序”代码，每一行都加上了中文解释：

```ts
// 1. 同步代码：主厨立刻执行
console.log("1. 同步开始：主厨开工")

// 2. 宏任务：交给定时器，0 毫秒后放到普通排队槽
setTimeout(() => {
  console.log("4. 宏任务：setTimeout(0) 到期执行")
}, 0)

// 3. 微任务：立刻完成的 Promise，它的 .then 会进 VIP 加急槽
Promise.resolve().then(() => {
  console.log("3. 微任务：Promise.then 抢在宏任务前插队执行")
})

// 4. 同步代码：主厨继续干完手头剩下的活
console.log("2. 同步结束：主厨手头活干完了")
```

预期输出结果：

```text
1. 同步开始：主厨开工
2. 同步结束：主厨手头活干完了
3. 微任务：Promise.then 抢在宏任务前插队执行
4. 宏任务：setTimeout(0) 到期执行
```

记住这一条顺序，就能判断绝大多数异步执行先后：**同步代码 > 微任务（Promise / await） > 宏任务（setTimeout）**。

### 试着跑一下：看看微任务“插队”

直接复制进终端运行，看看 `0` 毫秒的 `setTimeout` 到底有没有跑赢 `Promise.then`：

```bash
node -e '
console.log("A");
setTimeout(() => console.log("D"), 0);
Promise.resolve().then(() => console.log("C"));
console.log("B");
'
# 预期输出：依次打印 A B C D
```

---

## 2. Promise 的 3 种状态：一张会兑现的“取餐小票”

当你去奶茶店点单时，店员不会把奶茶立刻变到你手里，而是先递给你一张**取餐小票**。这张小票就是 **Promise（承诺）**。

一张 Promise 小票的一生，**永远只有 3 种状态**，而且一旦从“等待中”变成后两种之一，就**再也不会改变**（叫“已敲定 / settled”）：

| 状态英文 | 中文理解 | 奶茶店比喻 |
| --- | --- | --- |
| `pending` | 进行中 | 后厨正在摇奶茶，你先找位置坐着等 |
| `fulfilled` | 已成功 | 叫号啦！你拿到了香喷喷的奶茶（携带结果值） |
| `rejected` | 已失败 | 抱歉今天芋泥卖光了，退款给你（携带错误原因） |

我们可以亲手造一张“等待 300 毫秒后兑现”的小票，感受一下它的内部结构：

```ts
// 造一个“延迟指定毫秒数”的函数，它返回一张 Promise<string> 小票
function brewTea(ms: number, outOfStock = false): Promise<string> {
  // new Promise 接收一个箭头函数，电脑会给你两个按钮：resolve（成功）和 reject（失败）
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (outOfStock) {
        // 按下 reject：小票状态变成 rejected（已失败）
        reject(new Error("抱歉，茶叶刚好用完了"))
        return
      }
      // 按下 resolve：小票状态变成 fulfilled（已成功），并交出结果值
      resolve(`奶茶已做好（耗时 ${ms}ms）`)
    }, ms)
  })
}

// 传统链式写法：用 .then 接成功结果，用 .catch 接失败错误
brewTea(100)
  .then((drink) => console.log("收到：", drink))
  .catch((err) => console.error("出错：", err.message))
```

预期输出结果（等待约 0.1 秒后）：

```text
收到： 奶茶已做好（耗时 100ms）
```

---

## 3. `async` / `await`：把异步代码写得像读故事一样直白

如果一个流程要连续等 3 件事（先登录 → 再拉配置 → 再调大模型），用一连串 `.then().then().then()` 写起来容易绕晕。

于是 JavaScript 推出了 **语法糖 `async` / `await`**：
- 在函数前面加上 **`async`**，表示“这个函数里可能会等异步小票，而且它自己**永远返回一个 Promise**”；
- 在 Promise 前面加上 **`await`**，表示“**主厨先记个便签暂停在这个函数里**，等这张小票兑现了再接着往下走——**但餐厅大门照常营业，外面的代码绝不会卡住！**”。

接住异步错误的方式也一下子回到了你最熟悉的 **`try / catch`**：

```ts
// 复用一个简单的小等待函数
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

// 用 async 声明一个异步流程函数
async function runOrderFlow(shouldFail: boolean): Promise<void> {
  // 用 try / catch 包住所有 await 步骤，任何一步 rejected 都会直接跳进 catch
  try {
    console.log("步骤 1：正在提交订单...")
    await sleep(80) // 暂停本函数 80ms，不阻塞整个程序

    if (shouldFail) {
      // 在 async 函数里直接 throw，就等同于让 Promise 变成 rejected
      throw new Error("支付余额不足")
    }

    console.log("步骤 2：支付成功，通知后厨制作")
    await sleep(80)

    console.log("步骤 3：订单完成，欢迎取餐！")
  } catch (err) {
    // err 可能是任何东西，先判断是不是标准的 Error 对象再取 message
    const message = err instanceof Error ? err.message : String(err)
    console.error("订单流程被拦截：", message)
  } finally {
    // 不管成功还是失败，finally 里的收尾动作一定会执行
    console.log("收尾：已关闭本次订单监听")
  }
}

// 依次跑一次成功流程和一次失败流程
await runOrderFlow(false)
await runOrderFlow(true)
```

预期输出结果：

```text
步骤 1：正在提交订单...
步骤 2：支付成功，通知后厨制作
步骤 3：订单完成，欢迎取餐！
收尾：已关闭本次订单监听
步骤 1：正在提交订单...
订单流程被拦截： 支付余额不足
收尾：已关闭本次订单监听
```

### 避坑提醒：并行等待用 `Promise.all`

如果两件事**互不依赖**（比如同时读 A 文件和 B 文件），别串行 `await` 完一个再等下一个，那样耗时是相加；用 **`Promise.all([任务1, 任务2])`** 让它们一起出发，总耗时只取决于最慢的那一个。

```ts
// 模拟两个各需要 100ms 的独立请求
const delay = (label: string, ms: number) =>
  new Promise<string>((resolve) => setTimeout(() => resolve(label), ms))

// 同时出发：总耗时约 100ms，而不是 200ms！
const [user, settings] = await Promise.all([
  delay("用户资料", 100),
  delay("界面设置", 100),
])
console.log("一起拿到：", user, settings)
```

::: details 进阶小贴士：为什么忘记写 await 是异步编程头号隐形 Bug？
假设你写了 `const data = fetchUser()`，漏掉了 `await`。此时 `data` 不是用户对象，而是一张**还没拆封的 Promise 小票**！更糟糕的是，如果 `fetchUser()` 后来报错了，外面的 `try / catch` 根本抓不住它，因为代码早就不在 `try` 块里了。

所以写异步代码时养成肌肉记忆：**看到返回类型带 `Promise<...>` 的函数，立刻决定它是要 `await` 还是明确交给 `Promise.all`**。
:::

---

## 4. `AbortController` 与 `AbortSignal`：给异步任务装一个“无线急停按钮”

在 `my-dsh` 智能体里，用户经常会遇到这种场景：大模型正在慢吞吞思考一个长问题，用户突然觉得方向不对，按下了 `Ctrl+C` 或者点击了“停止生成”。

这时候，后台正在等待的定时器、网络请求、子进程必须**立刻停下来、清理干净**，不能还在白白烧你的 API 费用和电脑内存！

Node.js 和现代浏览器内置了一对黄金搭档，你可以把它们想象成**遥控器和接收器**：
- **`AbortController`（你手里的无线急停遥控器）**：上面有一个红按钮，叫 `controller.abort()`；
- **`AbortSignal`（装在机器上的信号接收器）**：从遥控器上拿出来的只读对象 `controller.signal`，你可以把它放心地传给 5 个不同的函数，它们**只能听信号、不能替你按红按钮**。

![Promise 三态流转、AbortController/AbortSignal 急停信号与幂等资源释放](/images/f02-promise-abort-signal.svg)

来看看 `my-dsh/packages/util/src/ts-foundations.ts` 里经典工具 **`waitWithAbort`** 的完整思路：

```ts
// 接收等待毫秒数和可选的 AbortSignal 接收器
export function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  // 防御 1：如果发车前遥控器就已经被按过了，立刻拒绝，连定时器都不用开！
  if (signal?.aborted) {
    return Promise.reject(new DOMException("任务在开始前已被取消", "AbortError"))
  }

  return new Promise<void>((resolve, reject) => {
    // 定时器到期：先把监听器摘掉，再宣布成功
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)

    // 听到急停信号：立刻取消定时器 + 摘掉监听器 + 宣布失败
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(new DOMException("任务等待过程中被取消", "AbortError"))
    }

    // 绑定“只触发一次”的急停监听
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// 实战演示：本来打算等 5000ms，但 100ms 后按下急停按钮
const controller = new AbortController()
setTimeout(() => controller.abort(), 100)

try {
  await waitWithAbort(5000, controller.signal)
  console.log("正常等完了")
} catch (err) {
  console.log("已响应急停：", err instanceof Error ? err.message : err)
}
```

预期输出结果（只需约 0.1 秒，不会傻等 5 秒！）：

```text
已响应急停： 任务等待过程中被取消
```

请注意代码里那个特别体现功力的细节：**不管是正常到点还是提前取消，都调用了 `clearTimeout` 和 `removeEventListener`**。这就是为了防止**内存泄漏**——如果一个长跑服务器每天启动十万次等待，不摘监听器很快就会把内存吃光。

---

## 5. 幂等释放 `dispose()` 与 `AsyncDisposable`：借了东西一定只还一次

写系统软件时，我们经常需要申请“临时资源”：比如打开一个文件句柄、建立一条 TCP 连接、启动一个后台子进程。

用完之后，一定要记得归还（关闭）。但现实里经常发生：**异常分支关了一次，`finally` 里又关了一次，用户按 `Ctrl+C` 时信号处理器再关一次**。

如果关闭函数不是**幂等（Idempotent）**的，关第二次可能就会报错，或者把已经重新分配的别的东西误关掉！

**“幂等”这个词听起来高大上，意思其实特别朴素：按 1 次关灯开关和按 10 次关灯开关，结果完全一样——灯都是关的，不会爆炸。**

这就是 `my-dsh` 里 `createScopedResource` 的设计思路：

```ts
// 定义一个带“幂等 dispose”方法的受管资源
export interface ScopedResource<T> {
  readonly value: T          // 正在使用的资源本体
  readonly isDisposed: boolean // 当前是否已经归还
  dispose(): Promise<void>   // 幂等释放函数：调用几次都只真正清理一次
}

export function createScopedResource<T>(
  value: T,
  cleanup: (resource: T) => void | Promise<void>,
): ScopedResource<T> {
  // 用来记住“有没有已经开始或完成清理”的状态锁
  let disposed = false
  let pendingDispose: Promise<void> | null = null

  return {
    get value(): T {
      return value
    },
    get isDisposed(): boolean {
      return disposed
    },
    dispose(): Promise<void> {
      // 如果已经清理过（或正在清理中），直接复用同一份 Promise，绝不重复执行 cleanup！
      if (pendingDispose) return pendingDispose
      disposed = true
      pendingDispose = Promise.resolve(cleanup(value))
      return pendingDispose
    },
  }
}

// 实战测试：哪怕连调 3 次 dispose，cleanup 也只真正执行 1 次
let cleanupCalls = 0
const res = createScopedResource("数据库连接#1", async (name) => {
  cleanupCalls += 1
  console.log(`正在安全关闭：${name}`)
})

await Promise.all([res.dispose(), res.dispose(), res.dispose()])
console.log("isDisposed:", res.isDisposed, "cleanup 实际执行次数:", cleanupCalls)
```

预期输出结果：

```text
正在安全关闭：数据库连接#1
isDisposed: true cleanup 实际执行次数: 1
```

---

## 6. 动手实验

### 实验 1：测试 `waitWithAbort` 在 0.05 秒内急停（必做）

用 `npx tsx -e` 运行这段完整小实验，确认它不会真的等 10 秒：

```bash
npx tsx -e '
const ac = new AbortController();
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal.addEventListener("abort", () => {
    clearTimeout(t);
    rej(new Error("ABORTED"));
  }, { once: true });
});
setTimeout(() => ac.abort(), 50);
const start = Date.now();
try {
  await wait(10000, ac.signal);
} catch (e) {
  console.log((e as Error).message, "elapsed:", Date.now() - start, "ms");
}
'
# 预期输出类似：ABORTED elapsed: 51 ms
```

### 实验 2：并发提速体验

对比串行 `await` 两次 `100ms` 和 `Promise.all` 并行等待两次 `100ms` 的耗时差异：

```bash
node -e '
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t1 = Date.now();
  await wait(100);
  await wait(100);
  console.log("串行耗时:", Date.now() - t1, "ms");

  const t2 = Date.now();
  await Promise.all([wait(100), wait(100)]);
  console.log("并行耗时:", Date.now() - t2, "ms");
})();
'
# 预期输出：串行耗时约 202 ms，并行耗时约 101 ms
```

### 思考题

1. 如果你在 `Promise.all([任务A, 任务B])` 中遇到任务 A 失败、但你仍然想知道任务 B 的成功结果，应该换成哪一个内置方法？（提示：查一下 `Promise.allSettled`！）
2. 为什么在 `createScopedResource` 里，我们缓存的是 `pendingDispose` 这个 `Promise`，而不仅仅是用一个布尔值 `if (disposed) return`？提示：想想两个地方**同时**并发调用 `await res.dispose()` 的瞬间！

---

## 7. 前沿拓展

在 TypeScript 5.2+ 和现代 Node.js/浏览器提案里，资源自动释放多了一个简洁的新语法——**Explicit Resource Management（显式资源管理：`using` 与 `await using`）**。

::: details 进阶小贴士：用 `await using` 自动调用 dispose，省掉样板 `try/finally`
以前你打开一个资源，必须小心翼翼地把业务代码包裹在 `try { ... } finally { await res.dispose() }` 里，生怕哪天忘记写 `finally`。

现在只要让对象实现一个约定好的方法 `[Symbol.asyncDispose]()`，你就可以直接写：

```ts
// 伪代码示意：一旦离开这个大括号作用域，引擎会自动调用 resource[Symbol.asyncDispose]()
// await using resource = openConnection()
```

它和 Python 里的 `async with`、Rust 的 `Drop` 非常相似，能从语法层面上彻底消灭“忘记关连接/忘记删临时文件”的烦恼。在后面的 `my-dsh` 工程模块里，我们之所以先亲手写 `dispose()`，正是为了让你看清这套机制最底层的本质！
:::

学会了异步与取消信号，下一篇看 TypeScript：**编译期类型检查、联合类型、泛型与 `Result<T, E>` 错误建模**。
