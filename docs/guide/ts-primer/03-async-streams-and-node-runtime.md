# TS 前置 3：异步、流式生成器与 Node 常用模块

Agent 工程里几乎所有操作都在「等待」：等大模型吐出下一个字、等子进程跑完命令、等人类在终端按回车审批、等好几个只读文件同时读完。这一篇把本仓库用到的异步与 Node.js 运行时工具一次串起来。

![async function*、for await...of 与 AbortSignal 取消链路](/images/ts-async-generator-and-abort.svg)

---

## 1. `Promise`、`async`、`await` 与并发组合

`Promise<T>` 代表「将来某一刻会交出一个 `T` 类型的结果，或者失败报错」。

- 在函数前加 `async`，它就会自动返回一个 `Promise`；
- 在函数里写 `await expr`，当前函数会**暂停在这里等结果回来**，但不卡死整个 Node 进程（其他任务还能继续跑）。

但新手最容易写出「不小心变串行」的代码：

```ts
// 慢写法：先等 a 读完（50ms），再读 b（50ms），总共 100ms
const a = await readFile('a.ts')
const b = await readFile('b.ts')

// 快写法：两个同时出发，等最慢的那个完成，总共约 50ms
const [a2, b2] = await Promise.all([readFile('a.ts'), readFile('b.ts')])
```

还有一个经常用到的组合是 **`Promise.race([work, timeout])`**——谁先结束就听谁的。阶段 4 的工具超时和阶段 6 的 PTC 异步截止时间，用的都是它：

```ts
async function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超时 (${ms}ms)`)), ms)
      }),
    ])
  } finally {
    // 记得在 finally 里清掉定时器，否则正常结束时 Node 进程会傻等到计时器走完
    if (timer) clearTimeout(timer)
  }
}
```

---

## 2. `AsyncGenerator` 与 `for await ... of`：处理打字机一样的流

大模型返回一条 1000 字的回复通常需要几秒到十几秒。如果用普通 `async function` 返回 `Promise<string>`，用户就只能盯着空白屏幕干等最后一次性弹出。

所以阶段 0 和阶段 3 全都使用了**异步生成器（`async function*`）**：

```ts
async function* countStream(): AsyncGenerator<string> {
  yield '你'
  await new Promise((r) => setTimeout(r, 20))
  yield '好'
}

// 消费方用 for await...of 逐块接收，来一个处理一个
for await (const piece of countStream()) {
  process.stdout.write(piece)
}
```

它的好处是**边产边消**：生产者每 `yield` 一个 `StreamChunk` 就停下来，等消费方处理完再算下一个。即使流很大，内存里也只存当前这一小块。

---

## 3. `AbortController` 与 `AbortSignal`：贯穿整条链路的急停绳

用户在终端按 Ctrl+C 或者在网页点「停止」，我们需要同时做三件事：断开正在接收数据的 HTTP 连接、停止流式组装循环、跳过还没开始执行的工具调用。

JS 原生提供了标准机制 `AbortController`：

```ts
const ac = new AbortController()          // 控制器：握在宿主/UI 手里
const signal: AbortSignal = ac.signal     // 信号：往下传给 fetch、流循环、工具、沙箱

// 任一层都可以检查信号是否已经触发
if (signal.aborted) {
  throw new Error('已取消')
}

// 或者把信号直接交给 fetch，底层的 HTTP 请求会被立刻断开
const res = await fetch(url, { signal })

// 用户点停止时拉下急停绳
ac.abort('user-stop')
```

`AbortSignal` 是单向的：一旦 `aborted` 变成 `true`，就再也变不回 `false`。每一轮新的对话都会创建一个全新的 `AbortController`。

---

## 4. `TextDecoder({ stream: true })`：防住中文乱码的细节

在 TCP 网络里，一个汉字在 UTF-8 编码下占 **3 个字节**，而网络分包完全可能把这 3 个字节劈在两个 chunk 里（前一个包末尾只有 2 字节，后一个包开头是最后 1 字节）。

如果偷懒在每个 chunk 上直接调用 `new TextDecoder().decode(chunk)` 或 `Buffer.toString()`，被劈开的那个汉字就会变成乱码 ``（我们在新生起步 2 讲过它的原理，这里给出完整的流式代码模板）。加上 `{ stream: true }` 后，解码器会把末尾没凑齐的残余字节暂存在内部，等下一个 chunk 到达后再拼成完整汉字：

```ts
const decoder = new TextDecoder('utf-8')
let text = ''
for await (const chunk of byteStream) {
  text += decoder.decode(chunk, { stream: true })
}
// 循环结束后冲刷最后可能残留的字节
text += decoder.decode()
```

---

## 5. `Proxy`：插件微内核的魔法与一个经典陷阱

阶段 1 的 `MiniCordis` 用原生 `Proxy` 拦截对象属性的读取（`get` trap），让插件既能直接写 `ctx.sessions`，也能在服务未注册时给出清晰的缺失诊断。

```ts
const proxy = new Proxy(target, {
  get(obj, prop, receiver) {
    // 读属性时先查服务表，没有再回退到对象自身的方法/属性
    return Reflect.get(obj, prop, receiver)
  },
})
```

这里有一个很容易踩到的 JS 坑（我们也在阶段 1 真实踩过）：**原始对象 `target` 和包装后的 `proxy` 不是同一个引用（`target !== proxy`）！** 如果在某个方法里把 `this` 存进了 `Set`，而构造时存的是原始 `target`、方法调用时 `this` 是 `proxy`，那么 `set.delete(this)` 就会悄无声息地删不掉！所以阶段 1 里我们专门保存了 `selfProxy`，统一用代理引用做增删。

---

## 6. 本仓库用到的 Node 20+ 内置模块速查

本仓库**零第三方运行时依赖**，所有底层能力都来自 Node 自带模块（统一加 `node:` 前缀，一眼就能区分内置库和 npm 包）：

| 模块 | 在本仓库干什么 | 出现阶段 |
| :--- | :--- | :---: |
| `node:fs` / `node:path` | 读写 JSONL 会话日志、Spill 溢写文件、工作区边界校验（`path.sep`） | 0, 2, 4, 6～12 |
| `node:os` | `os.tmpdir()` 创建隔离临时沙箱，跑完测试/演示自动清理 | 2, 4～12 |
| `node:http` | 零依赖起本地 Web 回放器、LLM 代理网关、MCP HTTP、Web Studio（含 SSE） | 2, 3, 8, 11, 12 |
| `node:readline/promises` | 交互式 CLI 终端问答与 `y/a/n` 工具审批弹窗 | 0, 1, 2, 4～8 |
| `node:child_process` | `spawn()` 拉起独立的 MCP Stdio / ACP 子进程与受管 Shell | 6, 10, 11, 12 |
| `node:vm` | 在无原型、可设同步超时的沙箱里跑 PTC（让模型写代码调工具）JavaScript | 6, 11, 12 |
| `node:zlib` | gzip 压缩会话代际文件（`session.vN.jsonl.gz`） | 9, 12 |
| `node:crypto` | SHA-256 内容寻址附件指纹、HMAC-SHA256 Webhook 验签与 `timingSafeEqual` | 10, 11, 12 |

下一篇：[TS 前置 4：真实 `dsh` 代码翻译表与 `tsconfig` 速读](/guide/ts-primer/04-reading-mini-dsh-cheatsheet)
