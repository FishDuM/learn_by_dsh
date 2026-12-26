# 11.1 有状态 PTC、MCP Streamable HTTP 与 ACP 子进程桥

> **本讲目标**：打通 `dsh` 多端平台的三条底层协议动脉——用 `WeakMap` 与对象身份重构 **有状态程序化工具调用（`StatefulPtcRuntime`）**，用真实 `node:http` 实现同时支持 JSON 与 SSE 双响应帧的 **MCP Streamable HTTP**，并通过 **ACP NDJSON 子进程桥（`AcpSubprocessBridge`）** 与优雅销毁函数 `disposeAcpChild()` 安全托管外部 Agent 进程。
>
> **配套实验**：`pnpm stage11:ex1` · `pnpm stage11:ex2`

---

> **前情衔接与新生直觉**：经过阶段 10，你的 Agent 已经能在本机安全地跑命令、看报错、开工作树。**阶段 11 要做的，是把这座“单机工作室”连上外部世界**——让它能接第三方工具服务、能自己定闹钟起床干活、能听见外部系统（比如 GitHub）敲门，还能同时把同一份对话展示在浏览器、桌面端和 SDK 里。这一阶段会用到 **Cron 表达式**（给程序设周期闹钟的简写语法）、**HMAC 与 `crypto.timingSafeEqual`**（验明门外敲门人真伪、防止被猜出密钥的“对暗号”校验），以及 **NDJSON / SSE / RPC**（程序隔着管道或网络互相发消息的几种信封格式）。如果对 HTTP、流式响应和签名验真还不太熟，可以先花几分钟浏览[新生起步 2：网络、HTTP、SSE 流式响应与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)。

## 1. 单次脚本与本地 stdio 的天花板

走到第 11 阶段，我们的 Agent 已经拥有插件微内核、事件溯源日志、统一流式网关、受守卫工具流水线、多步 ReAct 循环、Skills 渐进式披露、子代理与 DAG 团队以及 Web Studio。但在真实生产环境里，单机 CLI 形态的协议边界很快就会露出来：

第一个瓶颈出现在 **程序化工具调用（PTC）**。早期的无状态 `run_code` 每次执行完就销毁 VM 上下文，模型想在多轮交互里维护一个分析数组、缓存一次昂贵的目录扫描结果，或者以交互式 REPL 的方式逐步试探数据，就只能把中间变量序列化成一大段文本吐回对话窗口。这既浪费 Token，又把“临时内存态”污染进了不可变的会话事件日志。

第二个瓶颈出现在 **MCP 传输层**。`stdio` 子进程模式适合本机开发，却很难部署成团队共享的远程工具服务：你没法在防火墙后面把标准输入输出直接暴露给浏览器客户端、定时任务或 CI 集群，也难以按需在“单帧 JSON 响应”与“SSE 流式响应”之间切换。

第三个瓶颈出现在 **异构 Agent 进程协作**。有时候你的宿主需要调用一个由外部团队维护的编程 Agent（比如用 Python、Rust 或另一份 TypeScript 代码库实现的独立进程）。强行把它揉进同一个 Node.js 事件循环会毁掉故障隔离边界；而如果只靠粗暴的 `child.kill('SIGKILL')` 收尾，又会在测试和桌面端退出时留下满地孤儿进程。

![阶段 11：三大底层协议枢纽（有状态 PTC / MCP Streamable HTTP / ACP NDJSON）](/images/stage11-protocols-mcp-acp-ptc.svg)

`stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts` 正是为了同时解决这三个问题而设计的协议枢纽。

---

## 2. 有状态 PTC：`stateOwner` 对象身份、四种形态与三维沙箱事实

在 `StatefulPtcRuntime` 的设计里，最值得反复咀嚼的一行代码是内部状态存储的结构选择：

```ts
private readonly ownerStates = new WeakMap<object, OwnerVmState>()
private readonly activeOwners = new Set<object>()
```

为什么键类型是 `object`（调用方持有的对象引用 `stateOwner`），而不是 `sessionId: string`？

因为字符串 ID 很容易被顺手塞进事件日志、RPC 载荷、甚至前端 URL。一旦内存状态用字符串索引，就意味着任何拿到该 ID 的模块都能隐式读写同一块 VM 全局变量，也更容易在会话结束时忘记清理导致内存泄漏。相反，使用 **进程内对象身份 `stateOwner`** 带来了三个硬保证：

1. **天然隔离**：即使两个调用方都传入了内容相同的 `{ id: 'a' }`，只要它们不是同一个对象引用，`WeakMap` 就会为它们分配完全独立的 `vm.Context` 与 `scope`；
2. **绝不污染日志**：`PtcRunResult` 里只记录一个布尔值 `stateful: Boolean(options.stateOwner)`，绝不序列化句柄本身；
3. **生命周期可控**：调用方既可以显式调用 `release(owner)` 立即回收（并返回 `boolean` 告知是否确有状态被释放），也可以在对象脱离引用后交由垃圾回收器自动带走。

### 四种程序形态（`PtcProgramFormat`）

不同的任务需要不同的代码包裹语义，`StatefulPtcRuntime.run()` 支持四种显式形态：

| `programFormat` | VM 包裹方式 | 典型用途 |
| :--- | :--- | :--- |
| `function-body`（默认） | `(async () => {\n${code}\n})()` | 允许顶层 `await` 与 `return`，适合单步编排多个工具调用 |
| `repl` | 直接执行原始源码 `code` | 保留顶层 `var`、表达式求值与函数声明，适合交互式试探 |
| `scoped-repl` | `(async (state) => {\n${code}\n})(globalThis.state)` | 同时兼顾顶层 `await`/`return` 与显式命名空间 `state` 共享 |
| `script` | 直接执行原始源码 `code` | 面向完整独立脚本求值 |

在构造 `vm.createContext(sandboxGlobals, ...)` 时，我们还显式关闭了 `codeGeneration: { strings: false, wasm: false }`，堵死通过 `eval` 或 `new Function` 动态逃逸生成代码的常规入口，并注入了 `consoleProxy`（按 `logs: string[]` 捕获输出）与 `callTool` / `tools` 代理。

### 不要用布尔值 `sandboxed` 掩盖真相：三维 `PtcRunSandbox`

很多早期框架喜欢在执行结果里放一个 `sandboxed: true/false`。这个字段在实际排障时几乎毫无用处——当模型试图读取 `process.env` 失败时，运维真正想问的是三个完全不同的问题：

- `mode`（`'none' | 'vm-isolated' | 'restricted'`）：本次运行**声明**了哪一档隔离？
- `denied`（`boolean`）：运行时是否**实际拦截**了越权行为？
- `enforcement`（`'enforced' | 'advisory' | 'unavailable'`）：当前宿主环境是否**真正具备强制执行能力**？

当 `sandboxMode` 为 `'restricted'` 时，运行时会先用 `RESTRICTED_DENY_PATTERNS` 扫描代码中的 `process`、`require(`、`child_process` 与 `globalThis.process`。一旦命中，它把 `sandbox.denied` 设为 `true` 并立即抛错拒绝执行。把这三个维度拆开上报，前端与审计系统就能准确区分“环境压根不支持强制隔离”与“代码越权被成功拦下”。

### `tool/ptc-dispatch` 邻接审计轨迹

程序化工具调用最大的可观测性陷阱，是“十次内部工具调用被藏在一次 `run_code` 的黑盒里”。因此，`boundTools` 的每一次调用都会生成一条 `PtcDispatchAuditEntry`，包含：

- 固定事件类型 `type: 'tool/ptc-dispatch'`；
- 关联当前脚本的 `runId` 与递增序号 `stepIndex`；
- 完整的 `toolName`、`input`、`output` / `error`、`ok`、`durationMs` 与 `timestamp`。

这些条目既写入当次返回的 `result.auditTrace`，也会追加到运行时的 `auditLog`，并支持通过 `options.onDispatch` 实时向外转发。这样在后续的轨迹视图（Trajectory）中，一次 PTC 执行内部的每一步工具调用都能像普通工具一样被精确回放和计费。

---

## 3. MCP Streamable HTTP：单端点双响应帧的真实实现

`McpStreamableHttpServer` 与 `McpStreamableHttpClient` 基于 Node.js 原生 `node:http` 与全局 `fetch` 构建，没有引入任何第三方 HTTP 框架。

### 为什么只有一个 `POST /mcp`？

MCP `2025-03-26` 规范的 Streamable HTTP 传输层放弃了早期“两条独立端点（一条 POST 发请求，一条 GET 长连收响应）”的脆弱设计，收敛到一个统一入口 `POST /mcp`。客户端通过 HTTP 请求头 `Accept` 表达响应帧偏好：

- **常规模式**（`Accept: application/json`）：服务端直接返回 `content-type: application/json; charset=utf-8` 与单条 JSON-RPC 2.0 响应体；
- **流式模式**（`Accept: text/event-stream, application/json`）：服务端把响应头切换为 `text/event-stream; charset=utf-8`（附带 `cache-control: no-cache` 与 `connection: keep-alive`），以标准 SSE 帧格式写回：

```text
event: message
data: {"jsonrpc":"2.0","id":1,"result":{...}}

```

在客户端侧，`McpStreamableHttpClient.request()` 只需要检查响应头 `content-type` 是否包含 `text/event-stream`：如果是，就交给 `parseSseJsonFrame()` 提取所有 `data:` 行并拼回 JSON；否则直接 `JSON.parse(raw)`。一旦检测到 `payload.error`，统一抛出带错误码的 `Error`。

### 完整覆盖三大 MCP 原语

除了 `initialize` 与 `ping` 握手之外，`handleRpc()` 完整实现了 MCP 的三类核心能力：

1. **Tools**（`tools/list`、`tools/call`）：工具返回后同时填充 `content` 文本数组与 `structuredContent` 结构化字段，方便模型阅读与程序消费；
2. **Resources**（`resources/list`、`resources/read`）：按 `uri` 定位只读数据源（如 `dsh://book/stage11`），缺失时返回标准错误码 `-32002`；
3. **Prompts**（`prompts/list`、`prompts/get`）：按模板参数渲染带 `role` 与 `content` 的消息数组，供多端快速复用提示词工程资产。

最后注意一个极易忽略的测试收尾细节：`McpStreamableHttpServer.close()` 在调用 `srv.close()` 之前显式执行了 `srv.closeAllConnections?.()`。因为 Node.js HTTP Keep-Alive 连接默认不会在请求结束后立刻断开，漏掉这一步会导致自动化测试在全部断言通过后依然卡住几秒钟才能退出。

---

## 4. ACP NDJSON 子进程桥与优雅销毁协议

当宿主需要把任务委托给独立的外部 Agent 进程时，`AcpSubprocessBridge` 与 `sample-acp-agent.ts` 展示了标准的 **NDJSON（Newline-Delimited JSON）** 管道协议。

### 铁律一：协议流绝不能混入调试日志

在 `sample-acp-agent.ts` 中，所有协议帧都通过 ``process.stdout.write(`${JSON.stringify(frame)}\n`)`` 单行输出。任何 `console.log` 调试信息如果误打到 `stdout`，都会破坏宿主 `readline` 的逐行 JSON 解析。工程习惯是：调试信息一律走 `stderr`，协议数据独占 `stdout`。

### 铁律二：按 `id` 区分响应帧与异步通知帧

`AcpSubprocessBridge` 在 `rl.on('line', ...)` 里只做一次分流：

- **带 `id`**：在 `pending` 映射表中取出对应的 `{ resolve, reject, timer }`，清除超时定时器，按 `frame.error` 或 `frame.result` 完成 Promise；
- **无 `id` 且带 `method`**：视为服务端主动推送的异步通知（如 `session/update` 流式增量），广播给所有通过 `onNotification()` 注册的监听器。

### 铁律三：三段式 `disposeAcpChild()` 防孤儿进程

如果直接在测试或退出钩子里调 `child.kill('SIGKILL')`，外部 Agent 根本没机会刷盘会话状态或关闭下游数据库连接。`disposeAcpChild()` 实现了标准的三段式优雅退出：

1. **先关 `stdin`**：调用 `child.stdin.end()`，让子进程通过 `rl.on('close', ...)` 感知 EOF 并以退出码 `0` 自主收尾；
2. **有限宽限期等待**：在 `gracePeriodMs`（默认 `1500ms`）内用 `Promise.race` 等待 `exit` 事件；
3. **逐级升级信号**：仅当宽限期超时仍存活时，先发 `SIGTERM` 并再给 `500ms` 缓冲，仍不退出才最终升级为 `SIGKILL`，同时在返回值中标记 `forced: true`。

另外，当子进程意外崩溃触发 `child.once('exit', ...)` 时，桥接器会立即清理并 reject 所有仍在 `pending` 中的请求，避免调用方无限期挂起在超时定时器上。

---

## 5. 动手实验与思考题

运行配套实验 `pnpm stage11:ex1` 与 `pnpm stage11:ex2`，依次观察：

1. `stateOwner` 在 `function-body` 与 `scoped-repl` 两次执行之间保留了 `state.items`，并在 `finally` 中通过 `ptc.release(owner)` 完成释放；
2. `McpStreamableHttpClient` 使用 `{ preferSse: true }` 调用 `greet` 工具时成功解析了 SSE 响应帧，同时完成了 `resources/read` 与 `prompts/get`；
3. `AcpSubprocessBridge` 通过 `node_modules/tsx/dist/cli.mjs` 拉起真实 `sample-acp-agent.ts` 子进程，先收到 `session/update` 通知帧，再拿到 `session/prompt` 响应，最后在 `dispose()` 时通过 `stdin` EOF 优雅退出（`forced: false`）。

**自测思考题：**
1. 如果把 `StatefulPtcRuntime` 的 `ownerStates` 从 `WeakMap<object, OwnerVmState>` 改成 `Map<string, OwnerVmState>`，并要求每次 `run()` 传 `sessionId`，除了内存泄漏风险之外，还会破坏哪条架构边界？
2. 为什么 `McpStreamableHttpClient.request()` 里 `Accept` 头写的是 `text/event-stream, application/json`，而不是只写 `text/event-stream`？
3. 假设某个外部 ACP 子进程忽略了 `stdin` EOF（例如内部写死了一个未清掉的 `setInterval`），调用 `disposeAcpChild(child, { gracePeriodMs: 300 })` 时，最终返回对象里的 `forced` 与 `signal` 分别会是什么值？

---

## 6. 2026 前沿拓展实验室

在 `protocols-hub.ts` 打下的单机可扩展基础之上，面向更高安全等级和跨机群部署，有三个值得继续深挖的演进方向：

- **真进程/微虚机级 PTC 隔离**：`node:vm` 加上前置正则拦截适合受控环境与教学演示，但它本质上仍共享宿主的 V8 进程地址空间。在面向不可信多租户代码的云端部署里，可以把 `StatefulPtcRuntime` 背后的执行引擎替换为 `isolated-vm`、WebAssembly（如 QuickJS-WASM）或 Firecracker MicroVM，同时保持 `stateOwner`、`PtcRunSandbox` 与 `tool/ptc-dispatch` 契约完全不变。
- **MCP 双向会话与断点续传**：当前的 Streamable HTTP 服务端为每个 `POST /mcp` 请求返回单条响应帧。若接入长耗时工具（例如构建大型仓库或执行端到端测试），可以在响应中返回 `Mcp-Session-Id` 头并支持 `GET /mcp` 携带 `Last-Event-ID` 恢复中途断掉的 SSE 事件流。
- **ACP 远程代理池与权限透传**：当宿主同时编排多个异构 ACP 子进程时，可以复用 Stage 7 的最小权限思想，在 `AcpSubprocessBridge` 之上增加一层统一的审批回调代理，让外部 Agent 申请文件修改或执行命令时也能回流到宿主统一的审批队列中。

---

<!-- BEGIN FULL-SOURCE:stage11-ex1-ex2-proto -->

### 完整可运行源码（有状态 PTC、MCP Streamable HTTP 与 ACP 桥接）

#### 示例 11-1：有状态 PTC 与 MCP Streamable HTTP

完整文件：`stages/stage-11-protocols-and-multi-surface/examples/01-stateful-ptc-and-mcp-http.ts`

```ts
/**
 * 示例 01：有状态 PTC 运行时与 MCP Streamable HTTP
 *
 * 演示要点：
 * 1. 通过进程内对象身份 `stateOwner` 在多次 PTC 调用间维持隔离内存状态；
 * 2. 记录 `tool/ptc-dispatch` 邻接审计轨迹与三维度 `PtcRunSandbox` 事实；
 * 3. 启动真实 `node:http` MCP Streamable HTTP 服务并用 SSE 帧格式调用工具/资源/Prompt。
 */

import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
} from '../capstone/protocols-hub.ts'

async function main() {
  const ptc = new StatefulPtcRuntime()
  const owner = { label: 'example-01-owner' }
  try {
    const first = await ptc.run(
      'state.items = []; state.items.push(await callTool("double", { n: 21 })); return state.items',
      {
        stateOwner: owner,
        programFormat: 'function-body',
        tools: {
          double: (input) => (input as { n: number }).n * 2,
        },
      },
    )
    const second = await ptc.run('state.items.push(99); return state.items', {
      stateOwner: owner,
      programFormat: 'scoped-repl',
    })
    console.log('PTC 第一次执行:', first.value, '沙箱事实:', first.sandbox)
    console.log('PTC 第二次执行（共享状态）:', second.value)
    console.log('PTC 审计轨迹条数:', ptc.getAuditLog().length)
  } finally {
    ptc.release(owner)
  }

  const server = new McpStreamableHttpServer()
  server.registerTool({
    name: 'greet',
    description: '生成问候语',
    handler: ({ name }) => `你好, ${String(name)}!`,
  })
  server.registerResource({
    uri: 'dsh://guide/ptc',
    name: 'PTC 指南',
    read: () => '状态仅通过对象引用保存在内存中，永不落入会话日志。',
  })
  server.registerPrompt({
    name: 'summarize',
    description: '总结文本',
    render: ({ topic }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `请总结：${topic}` } }],
    }),
  })

  const { url } = await server.start(0)
  try {
    const client = new McpStreamableHttpClient(url)
    console.log('MCP tools/call (SSE):', await client.callTool('greet', { name: 'dsh' }, { preferSse: true }))
    console.log('MCP resources/read:', await client.readResource('dsh://guide/ptc'))
    console.log('MCP prompts/get:', await client.getPrompt('summarize', { topic: 'Stage 11' }))
  } finally {
    await server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 示例 11-2：ACP NDJSON 子进程桥接

完整文件：`stages/stage-11-protocols-and-multi-surface/examples/02-acp-subprocess-bridge.ts`

```ts
/**
 * 示例 02：ACP NDJSON 子进程桥接与优雅退出
 *
 * 演示要点：
 * 1. 通过 `stdin` / `stdout` NDJSON 管道驱动 `sample-acp-agent.ts` 子进程；
 * 2. 订阅 `session/update` 异步通知帧；
 * 3. 调用 `dispose()` 先关闭 stdin 再在宽限期内等待子进程自然退出。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpSubprocessBridge } from '../capstone/protocols-hub.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

async function main() {
  const scriptPath = path.resolve(__dirname, '../capstone/sample-acp-agent.ts')
  const bridge = new AcpSubprocessBridge(scriptPath)
  bridge.onNotification((note) => {
    console.log('[通知]', note.method, note.params)
  })

  try {
    await bridge.start()
    const init = await bridge.request('initialize')
    console.log('[initialize]', init)

    const session = await bridge.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const result = await bridge.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: '你好 ACP 子进程',
    })
    console.log('[session/prompt]', result)
  } finally {
    const exit = await bridge.dispose()
    console.log('[dispose]', exit)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 配套核心模块：protocols-hub.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · 协议枢纽（Protocols Hub）
 * ----------------------------------------------------------------------------
 * 本模块汇集 `dsh` 多端平台的三大底层协议能力：
 * 1. `StatefulPtcRuntime`：有状态程序化工具调用（PTC）运行时，支持 4 种程序形态
 *    (`function-body` / `repl` / `scoped-repl` / `script`)、进程内对象身份
 *    `stateOwner` 隔离（永不写入会话日志）、三维度独立沙箱事实 `PtcRunSandbox`，
 *    以及 `tool/ptc-dispatch` 邻接审计轨迹。
 * 2. `McpStreamableHttpServer` & `McpStreamableHttpClient`：基于真实 `node:http`
 *    的 MCP Streamable HTTP 服务端与客户端，支持 `POST /mcp` 的 JSON 与 SSE 双响应
 *    帧格式，并完整实现 `tools/*`、`resources/*`、`prompts/*`。
 * 3. `AcpSubprocessBridge`：通过 `stdin`/`stdout` NDJSON 管道驱动外部 ACP 子进程，
 *    并提供先关 stdin、有限宽限期等待退出的 `disposeAcpChild()` 优雅销毁机制。
 * ============================================================================
 */

import http from 'node:http'
import vm from 'node:vm'
import crypto from 'node:crypto'
import path from 'node:path'
import readline from 'node:readline'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

// ============================================================================
// 一、有状态 PTC 运行时（StatefulPtcRuntime）
// ============================================================================

/** PTC 代码执行形态 */
export type PtcProgramFormat = 'function-body' | 'repl' | 'scoped-repl' | 'script'

/**
 * PTC 单次运行的沙箱事实（三个相互独立的事实维度）
 *
 * 教学要点：
 * 不要用一个布尔值 `sandboxed: boolean` 掩盖关键差异。真实工程中：
 * - `mode` 说明声明了哪一档隔离；
 * - `denied` 说明运行时是否实际拦截了越权行为；
 * - `enforcement` 说明当前宿主环境是否真正具备强制执行能力。
 */
export interface PtcRunSandbox {
  /** 隔离模式 */
  mode: 'none' | 'vm-isolated' | 'restricted'
  /** 本次运行是否实际发生并拒绝了越权操作 */
  denied: boolean
  /** 隔离策略在当前环境中的强制力 */
  enforcement: 'enforced' | 'advisory' | 'unavailable'
}

/** 邻接审计轨迹条目（对应 `tool/ptc-dispatch` 事件） */
export interface PtcDispatchAuditEntry {
  type: 'tool/ptc-dispatch'
  runId: string
  stepIndex: number
  toolName: string
  input: unknown
  output?: unknown
  error?: string
  ok: boolean
  durationMs: number
  timestamp: number
}

/** 可注入 PTC 运行时的宿主工具签名 */
export type PtcToolHandler = (input: unknown) => Promise<unknown> | unknown

/** PTC 执行选项 */
export interface PtcRunOptions {
  /** 进程内对象身份句柄；不同对象引用完全隔离，且绝不会序列化进日志 */
  stateOwner?: object
  /** 程序形态，默认 `function-body` */
  programFormat?: PtcProgramFormat
  /** 单次执行超时时间（毫秒） */
  timeoutMs?: number
  /** 本次运行的沙箱模式声明 */
  sandboxMode?: PtcRunSandbox['mode']
  /** 宿主提供的工具集合 */
  tools?: Record<string, PtcToolHandler>
  /** 自定义审计回调 */
  onDispatch?: (entry: PtcDispatchAuditEntry) => void
}

/** PTC 执行结果 */
export interface PtcRunResult {
  runId: string
  programFormat: PtcProgramFormat
  value: unknown
  logs: string[]
  sandbox: PtcRunSandbox
  auditTrace: PtcDispatchAuditEntry[]
  /** 是否有可复用的内存状态（仅布尔标记，不包含对象身份本身） */
  stateful: boolean
}

interface OwnerVmState {
  context: vm.Context
  scope: Record<string, unknown>
  createdAt: number
}

/** 严格禁止在 `restricted` 模式下出现的危险全局标识 */
const RESTRICTED_DENY_PATTERNS = [
  /\bprocess\b/,
  /\brequire\s*\(/,
  /\bchild_process\b/,
  /\bglobalThis\.process\b/,
]

/**
 * 有状态 PTC 运行时
 *
 * 使用 `WeakMap<object, OwnerVmState>` 保存进程内状态：
 * - 以调用方传入的 `stateOwner` 对象引用作为唯一键；
 * - 既防止跨会话状态泄漏，又避免该句柄被误持久化到会话日志；
 * - 当调用 `release(owner)` 或对象被 GC 回收时，对应 VM 状态自动清理。
 */
export class StatefulPtcRuntime {
  private readonly ownerStates = new WeakMap<object, OwnerVmState>()
  private readonly activeOwners = new Set<object>()
  private readonly auditLog: PtcDispatchAuditEntry[] = []

  /** 获取当前仍在内存中活跃的 `stateOwner` 数量（用于测试与监控） */
  get activeOwnerCount(): number {
    return this.activeOwners.size
  }

  /** 判断指定 `stateOwner` 是否仍持有内存状态 */
  hasState(owner: object): boolean {
    return this.ownerStates.has(owner)
  }

  /**
   * 主动释放指定 `stateOwner` 对应的 VM 状态上下文。
   * 返回 `true` 表示确实释放了已有状态，`false` 表示不存在或已释放。
   */
  release(owner: object): boolean {
    const existed = this.ownerStates.delete(owner)
    this.activeOwners.delete(owner)
    return existed
  }

  /** 返回所有历史 `tool/ptc-dispatch` 审计记录的浅拷贝 */
  getAuditLog(): PtcDispatchAuditEntry[] {
    return this.auditLog.slice()
  }

  /** 清空内部审计缓冲 */
  clearAuditLog(): void {
    this.auditLog.length = 0
  }

  /** 获取或创建与 `stateOwner` 绑定的隔离 VM 状态 */
  private getOrCreateState(owner?: object): OwnerVmState {
    if (owner) {
      const existing = this.ownerStates.get(owner)
      if (existing) return existing
    }

    const scope: Record<string, unknown> = Object.create(null)
    const sandboxGlobals: Record<string, unknown> = {
      __scope: scope,
      Object,
      Array,
      Math,
      JSON,
      String,
      Number,
      Boolean,
      Date,
      RegExp,
      Map,
      Set,
      Promise,
    }
    const context = vm.createContext(sandboxGlobals, {
      name: 'dsh-stateful-ptc-context',
      codeGeneration: { strings: false, wasm: false },
    })

    const state: OwnerVmState = {
      context,
      scope,
      createdAt: Date.now(),
    }

    if (owner) {
      this.ownerStates.set(owner, state)
      this.activeOwners.add(owner)
    }

    return state
  }

  /** 执行一段 PTC 代码并返回结果、三维度沙箱事实与邻接审计轨迹 */
  async run(code: string, options: PtcRunOptions = {}): Promise<PtcRunResult> {
    const runId = `ptc-${crypto.randomUUID().slice(0, 8)}`
    const programFormat: PtcProgramFormat = options.programFormat ?? 'function-body'
    const timeoutMs = options.timeoutMs ?? 2000
    const sandboxMode: PtcRunSandbox['mode'] = options.sandboxMode ?? 'vm-isolated'
    const logs: string[] = []
    const auditTrace: PtcDispatchAuditEntry[] = []
    let stepIndex = 0

    // 计算独立的沙箱事实（mode / denied / enforcement）
    const sandbox: PtcRunSandbox = {
      mode: sandboxMode,
      denied: false,
      enforcement:
        sandboxMode === 'none'
          ? 'unavailable'
          : sandboxMode === 'restricted'
            ? 'enforced'
            : 'advisory',
    }

    // 在 restricted 模式下对危险访问进行前置拒绝检查
    if (sandboxMode === 'restricted') {
      const hit = RESTRICTED_DENY_PATTERNS.some((re) => re.test(code))
      if (hit) {
        sandbox.denied = true
        throw new Error('PTC sandbox denied access to restricted host capability')
      }
    }

    const state = this.getOrCreateState(options.stateOwner)
    const context = state.context

    // 为每次运行绑定最新的 console 捕获和工具分发代理
    const consoleProxy = {
      log: (...args: unknown[]) => {
        logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      },
      warn: (...args: unknown[]) => {
        logs.push(`[warn] ${args.map((a) => String(a)).join(' ')}`)
      },
      error: (...args: unknown[]) => {
        logs.push(`[error] ${args.map((a) => String(a)).join(' ')}`)
      },
    }

    const tools = options.tools ?? {}
    const boundTools: Record<string, (input: unknown) => Promise<unknown>> = Object.create(null)

    for (const [toolName, handler] of Object.entries(tools)) {
      boundTools[toolName] = async (input: unknown): Promise<unknown> => {
        const currentStep = stepIndex++
        const started = Date.now()
        try {
          const output = await handler(input)
          const entry: PtcDispatchAuditEntry = {
            type: 'tool/ptc-dispatch',
            runId,
            stepIndex: currentStep,
            toolName,
            input,
            output,
            ok: true,
            durationMs: Date.now() - started,
            timestamp: started,
          }
          auditTrace.push(entry)
          this.auditLog.push(entry)
          options.onDispatch?.(entry)
          return output
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const entry: PtcDispatchAuditEntry = {
            type: 'tool/ptc-dispatch',
            runId,
            stepIndex: currentStep,
            toolName,
            input,
            error: message,
            ok: false,
            durationMs: Date.now() - started,
            timestamp: started,
          }
          auditTrace.push(entry)
          this.auditLog.push(entry)
          options.onDispatch?.(entry)
          throw err
        }
      }
    }

    context.console = consoleProxy
    context.tools = boundTools
    context.callTool = async (name: string, input: unknown) => {
      const fn = boundTools[name]
      if (!fn) {
        throw new Error(`Unknown PTC tool: ${name}`)
      }
      return fn(input)
    }
    context.state = state.scope

    // 根据程序形态构造 VM 执行源码
    let wrappedCode: string
    switch (programFormat) {
      case 'function-body':
        wrappedCode = `(async () => {\n${code}\n})()`
        break
      case 'repl':
        // repl 模式直接把源码作为顶层脚本求值，使 `var` / 函数声明自然留在上下文中
        wrappedCode = code
        break
      case 'scoped-repl':
        // scoped-repl 模式将 state 显式暴露为顶层作用域，方便跨轮共享显式命名空间
        wrappedCode = `(async (state) => {\n${code}\n})(globalThis.state)`
        break
      case 'script':
        wrappedCode = code
        break
    }

    const script = new vm.Script(wrappedCode, { filename: `ptc-${runId}.${programFormat}.js` })
    const rawValue = script.runInContext(context, { timeout: timeoutMs })
    const value = await Promise.resolve(rawValue)

    return {
      runId,
      programFormat,
      value,
      logs,
      sandbox,
      auditTrace,
      stateful: Boolean(options.stateOwner),
    }
  }
}

// ============================================================================
// 二、MCP Streamable HTTP 服务端与客户端
// ============================================================================

/** MCP 工具定义 */
export interface McpToolDefinition {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

/** MCP 资源定义 */
export interface McpResourceDefinition {
  uri: string
  name: string
  description?: string
  mimeType?: string
  read: () => Promise<string> | string
}

/** MCP Prompt 定义 */
export interface McpPromptDefinition {
  name: string
  description: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
  render: (args: Record<string, string>) => Promise<{
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }> | {
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

/** 读取 HTTP 请求体为 UTF-8 字符串 */
function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * MCP Streamable HTTP 服务端
 *
 * 在 `POST /mcp` 上同时支持：
 * - `application/json` 单帧 JSON 响应；
 * - `text/event-stream` SSE 流式响应（客户端携带 `Accept: text/event-stream` 时自动切换）。
 */
export class McpStreamableHttpServer {
  private readonly tools = new Map<string, McpToolDefinition>()
  private readonly resources = new Map<string, McpResourceDefinition>()
  private readonly prompts = new Map<string, McpPromptDefinition>()
  private server: http.Server | null = null
  private port = 0

  registerTool(def: McpToolDefinition): this {
    this.tools.set(def.name, def)
    return this
  }

  registerResource(def: McpResourceDefinition): this {
    this.resources.set(def.uri, def)
    return this
  }

  registerPrompt(def: McpPromptDefinition): this {
    this.prompts.set(def.name, def)
    return this
  }

  /** 启动 HTTP 服务；传入 port = 0 时自动分配临时空闲端口 */
  async start(port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    if (this.server) {
      return { url: `http://${host}:${this.port}/mcp`, port: this.port }
    }

    this.server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/mcp') {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Not Found' }))
        return
      }

      let rpc: JsonRpcRequest
      try {
        const raw = await readRequestBody(req)
        rpc = JSON.parse(raw) as JsonRpcRequest
      } catch (err) {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Invalid JSON',
            },
          }),
        )
        return
      }

      const rpcResponse = await this.handleRpc(rpc)
      const accept = String(req.headers.accept ?? '')
      const useSse = accept.includes('text/event-stream')

      if (useSse) {
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache')
        res.setHeader('connection', 'keep-alive')
        res.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`)
        res.end()
      } else {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(rpcResponse))
      }
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, host, () => resolve())
    })

    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : port
    return { url: `http://${host}:${this.port}/mcp`, port: this.port }
  }

  /** 分发单条 MCP JSON-RPC 请求 */
  private async handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null
    const params = req.params ?? {}

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'dsh-mcp-streamable-http', version: '1.0.0' },
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
                prompts: { listChanged: false },
              },
            },
          }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: Array.from(this.tools.values()).map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
              })),
            },
          }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = (params.arguments ?? {}) as Record<string, unknown>
          const tool = this.tools.get(name)
          if (!tool) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` },
            }
          }
          const value = await tool.handler(args)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: typeof value === 'string' ? value : JSON.stringify(value),
                },
              ],
              structuredContent: value,
            },
          }
        }

        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: Array.from(this.resources.values()).map((r) => ({
                uri: r.uri,
                name: r.name,
                description: r.description,
                mimeType: r.mimeType ?? 'text/plain',
              })),
            },
          }

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          const resource = this.resources.get(uri)
          if (!resource) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32002, message: `Resource not found: ${uri}` },
            }
          }
          const text = await resource.read()
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: resource.uri,
                  mimeType: resource.mimeType ?? 'text/plain',
                  text,
                },
              ],
            },
          }
        }

        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              prompts: Array.from(this.prompts.values()).map((p) => ({
                name: p.name,
                description: p.description,
                arguments: p.arguments ?? [],
              })),
            },
          }

        case 'prompts/get': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = (params.arguments ?? {}) as Record<string, string>
          const prompt = this.prompts.get(name)
          if (!prompt) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Prompt not found: ${name}` },
            }
          }
          const rendered = await prompt.render(args)
          return { jsonrpc: '2.0', id, result: rendered }
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  /** 优雅关闭 HTTP 服务并强制断开残留长连接，确保测试进程立刻退出 */
  async close(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

/** 从 SSE 文本中解析第一条 `data:` JSON 帧 */
function parseSseJsonFrame(raw: string): JsonRpcResponse {
  const lines = raw.split(/\r?\n/)
  const dataLines = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
  if (dataLines.length === 0) {
    throw new Error(`No SSE data frame found in response: ${raw}`)
  }
  return JSON.parse(dataLines.join('\n')) as JsonRpcResponse
}

/** MCP Streamable HTTP 客户端 */
export class McpStreamableHttpClient {
  private readonly endpointUrl: string
  private seq = 0

  constructor(endpointUrl: string) {
    this.endpointUrl = endpointUrl
  }

  /** 发送单次 MCP JSON-RPC 请求；可指定 `preferSse` 请求 SSE 帧格式 */
  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: { preferSse?: boolean } = {},
  ): Promise<T> {
    const id = ++this.seq
    const accept = options.preferSse
      ? 'text/event-stream, application/json'
      : 'application/json'

    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    })

    if (!res.ok) {
      throw new Error(`MCP HTTP error ${res.status}: ${await res.text()}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    const raw = await res.text()
    const payload = contentType.includes('text/event-stream')
      ? parseSseJsonFrame(raw)
      : (JSON.parse(raw) as JsonRpcResponse)

    if (payload.error) {
      throw new Error(`MCP RPC error (${payload.error.code}): ${payload.error.message}`)
    }

    return payload.result as T
  }

  listTools(options?: { preferSse?: boolean }) {
    return this.request<{ tools: Array<{ name: string; description: string }> }>(
      'tools/list',
      undefined,
      options,
    )
  }

  callTool(name: string, args: Record<string, unknown>, options?: { preferSse?: boolean }) {
    return this.request<{
      content: Array<{ type: 'text'; text: string }>
      structuredContent: unknown
    }>('tools/call', { name, arguments: args }, options)
  }

  listResources(options?: { preferSse?: boolean }) {
    return this.request<{
      resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>
    }>('resources/list', undefined, options)
  }

  readResource(uri: string, options?: { preferSse?: boolean }) {
    return this.request<{
      contents: Array<{ uri: string; mimeType: string; text: string }>
    }>('resources/read', { uri }, options)
  }

  listPrompts(options?: { preferSse?: boolean }) {
    return this.request<{
      prompts: Array<{ name: string; description: string }>
    }>('prompts/list', undefined, options)
  }

  getPrompt(name: string, args: Record<string, string>, options?: { preferSse?: boolean }) {
    return this.request<{
      description?: string
      messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
    }>('prompts/get', { name, arguments: args }, options)
  }
}

// ============================================================================
// 三、ACP NDJSON 子进程桥（AcpSubprocessBridge）
// ============================================================================

interface AcpWireFrame {
  jsonrpc?: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string }
}

export interface AcpNotification {
  method: string
  params?: Record<string, unknown>
}

export interface DisposeAcpChildOptions {
  /** 先关闭 stdin 后等待子进程自然退出的宽限期（毫秒） */
  gracePeriodMs?: number
}

/**
 * 优雅销毁 ACP 子进程
 *
 * 标准退出顺序：
 * 1. 首先关闭 `stdin`，让对端检测 EOF 并主动做收尾；
 * 2. 在 `gracePeriodMs` 宽限期内等待 `exit` 事件；
 * 3. 若超时仍未退出，先发 `SIGTERM`，再等待短时间必要时升级 `SIGKILL`。
 */
export async function disposeAcpChild(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  options: DisposeAcpChildOptions = {},
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; forced: boolean }> {
  const gracePeriodMs = options.gracePeriodMs ?? 1500

  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode, forced: false }
  }

  let forced = false
  const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ exitCode: code, signal }))
    },
  )

  // 第一步：关闭 stdin 触发对端优雅 EOF 退出
  if (!child.stdin.destroyed && child.stdin.writable) {
    child.stdin.end()
  }

  let timer: NodeJS.Timeout | null = null
  const timedOut = await Promise.race([
    exitPromise.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), gracePeriodMs)
    }),
  ])
  if (timer) clearTimeout(timer)

  // 第二步：宽限期超时后升级为 SIGTERM
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    forced = true
    child.kill('SIGTERM')
    let killTimer: NodeJS.Timeout | null = null
    const stillAlive = await Promise.race([
      exitPromise.then(() => false),
      new Promise<boolean>((resolve) => {
        killTimer = setTimeout(() => resolve(true), 500)
      }),
    ])
    if (killTimer) clearTimeout(killTimer)
    if (stillAlive && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }

  const finalStatus = await exitPromise
  return { ...finalStatus, forced }
}

/**
 * ACP NDJSON 子进程桥接器
 *
 * 负责启动并管理外部 ACP Agent 子进程，使用 `stdin`/`stdout` 进行
 * 请求/响应关联与异步通知分发。
 */
export class AcpSubprocessBridge {
  private readonly scriptPath: string
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  private rl: readline.Interface | null = null
  private seq = 0
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  private readonly notificationListeners = new Set<(note: AcpNotification) => void>()

  constructor(scriptPath: string) {
    this.scriptPath = scriptPath
  }

  /** 是否已启动且子进程尚未退出 */
  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null
  }

  /** 订阅子进程发出的无 id 通知帧（如 `session/update`） */
  onNotification(listener: (note: AcpNotification) => void): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  /** 使用当前 Node 与本地 tsx CLI 启动 TypeScript ACP 子进程 */
  async start(): Promise<void> {
    if (this.child) return

    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const child = spawn(process.execPath, [tsxCli, this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    })
    this.rl = rl

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return

      let frame: AcpWireFrame
      try {
        frame = JSON.parse(trimmed) as AcpWireFrame
      } catch {
        return
      }

      // 有 id：匹配挂起的 RPC 请求
      if (frame.id !== undefined) {
        const key = String(frame.id)
        const pending = this.pending.get(key)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pending.delete(key)

        if (frame.error) {
          pending.reject(new Error(`ACP error (${frame.error.code}): ${frame.error.message}`))
        } else {
          pending.resolve(frame.result)
        }
        return
      }

      // 无 id 且有 method：广播异步通知
      if (typeof frame.method === 'string') {
        const note: AcpNotification = { method: frame.method, params: frame.params }
        for (const listener of this.notificationListeners) {
          listener(note)
        }
      }
    })

    child.once('exit', () => {
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error('ACP subprocess exited unexpectedly'))
      }
      this.pending.clear()
    })
  }

  /** 向 ACP 子进程发送 NDJSON 请求并等待匹配响应 */
  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<T> {
    if (!this.child || !this.isRunning) {
      throw new Error('ACP subprocess is not running')
    }

    const id = `req-${++this.seq}`
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP request timeout (${timeoutMs}ms): ${method}`))
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })

      this.child!.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  /** 优雅关闭子进程并清理 readline 与 pending 队列 */
  async dispose(gracePeriodMs = 1500) {
    this.rl?.close()
    this.rl = null

    if (!this.child) {
      return { exitCode: 0, signal: null, forced: false }
    }

    const child = this.child
    this.child = null
    const result = await disposeAcpChild(child, { gracePeriodMs })
    return result
  }
}
```

#### 配套示例代理：sample-acp-agent.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/sample-acp-agent.ts`

```ts
#!/usr/bin/env node
/**
 * ============================================================================
 * Stage 11 · 示例 ACP 子进程代理（NDJSON 协议）
 * ----------------------------------------------------------------------------
 * 本脚本是一个独立运行的轻量级 ACP (Agent Client Protocol) 子进程 responder，
 * 通过标准输入/输出（stdin / stdout）按行收发 NDJSON 消息。
 *
 * 教学要点：
 * 1. 所有协议帧必须是单行 JSON（以 `\n` 结尾），调试日志必须输出到 stderr，
 *    否则会污染协议流导致宿主解析失败。
 * 2. 当 stdin 关闭（EOF）或收到 `shutdown` 请求时，子进程必须主动释放资源并
 *    以退出码 0 优雅退出，避免形成孤儿进程或拖慢 Vitest 退出。
 * ============================================================================
 */

import readline from 'node:readline'

interface AcpRequest {
  jsonrpc?: '2.0'
  id?: string | number
  method: string
  params?: Record<string, unknown>
}

interface AcpResponse {
  jsonrpc: '2.0'
  id?: string | number
  result?: unknown
  error?: { code: number; message: string }
  method?: string
  params?: Record<string, unknown>
}

/** 当前子进程维护的内存会话集合（仅演示会话生命周期） */
const sessions = new Map<string, { cwd: string; turns: number }>()
let sessionSeq = 0

/** 向 stdout 写入单行 NDJSON 帧 */
function sendFrame(frame: AcpResponse): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

/** 处理单条 ACP 请求并返回响应 */
function handleRequest(req: AcpRequest): void {
  const { id, method, params } = req

  if (method === 'initialize') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-01-01',
        agentInfo: {
          name: 'dsh-sample-acp-agent',
          version: '1.0.0',
        },
        capabilities: {
          streaming: true,
          sessions: true,
          tools: true,
        },
      },
    })
    return
  }

  if (method === 'ping') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, pid: process.pid, ts: Date.now() },
    })
    return
  }

  if (method === 'session/new') {
    sessionSeq += 1
    const sessionId = `acp-session-${sessionSeq}`
    const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd()
    sessions.set(sessionId, { cwd, turns: 0 })
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { sessionId, cwd },
    })
    return
  }

  if (method === 'session/prompt') {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
    const prompt = typeof params?.prompt === 'string' ? params.prompt : ''
    const session = sessions.get(sessionId)

    if (!session) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32004, message: `Session not found: ${sessionId}` },
      })
      return
    }

    session.turns += 1

    // 先发送一条通知帧模拟流式输出（不带 id）
    sendFrame({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        turn: session.turns,
        delta: `[acp-agent] received: ${prompt}`,
      },
    })

    // 再返回最终结果帧
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        turn: session.turns,
        stopReason: 'end_turn',
        reply: `Echo(${session.turns}): ${prompt}`,
      },
    })
    return
  }

  if (method === 'shutdown') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, draining: true },
    })
    // 稍微等待 stdout 刷新后优雅退出
    setImmediate(() => {
      rl.close()
      process.exit(0)
    })
    return
  }

  sendFrame({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let parsed: AcpRequest
  try {
    parsed = JSON.parse(trimmed) as AcpRequest
  } catch (err) {
    sendFrame({
      jsonrpc: '2.0',
      error: {
        code: -32700,
        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    })
    return
  }

  if (!parsed || typeof parsed.method !== 'string') {
    sendFrame({
      jsonrpc: '2.0',
      id: parsed?.id,
      error: { code: -32600, message: 'Invalid ACP request frame' },
    })
    return
  }

  handleRequest(parsed)
})

// 宿主关闭 stdin 时立即退出，保证不残留孤儿进程
rl.on('close', () => {
  process.exit(0)
})

process.on('SIGTERM', () => {
  rl.close()
  process.exit(0)
})
```

<!-- END FULL-SOURCE:stage11-ex1-ex2-proto -->
