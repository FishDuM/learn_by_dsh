# 6.2 MCP（Model Context Protocol）协议原理与零依赖 Stdio 桥接器

> **本讲范围**：不引入任何第三方重型 SDK，只用 Node.js 内置的 `node:child_process` 和 `node:readline`，从零写完 JSON-RPC 2.0 换行分隔协议、`initialize` -> `tools/list` -> `tools/call` 三步握手、`StdioMcpTransport` 与 `LoopbackMcpTransport` 双传输层，以及与 Stage 1/4 联动的工具注册和断连回收。
>
> **配套实验**：`pnpm stage6:ex2`

---

## 1. 一句 `console.log()` 引发的握手超时

写第一个 MCP Stdio Server 时，很多人遇到的第一个 bug 根本不是协议格式写错，而是在服务端启动函数里顺手加了一句调试日志：

```ts
console.log('sample mcp server ready')
```

跑起来之后，Host 端死活等不到 `initialize` 响应，最后直接超时。抓一下管道流才发现，这行文本原封不动混进了 `stdout`，`readline` 把它当成一条 JSON-RPC 响应交给 `JSON.parse()`，解析失败后被当成损坏帧丢掉——或者更糟，直接让解析循环崩溃退出。

这就是为什么这一讲要剥开 SDK 的黑盒，自己写一遍 Stdio 桥接器。你在没有理解底层管道约定之前接 10 个外部系统，只会得到 10 套互相打架的胶水代码：每接一个系统都要手写 `ToolDefinition`、处理多语言子进程隔离，对方一升级新增工具还得改自己代码重发。MCP（Model Context Protocol）解决的正是这个接口碎片化问题：服务端实现同一套极简 JSON-RPC 2.0 协议，宿主插上就能自动发现并调用工具。

![阶段 6：Agent Skills 渐进式披露 与 MCP JSON-RPC stdio 桥接](/images/stage6-skills-and-mcp.svg)

---

## 2. 三步握手与换行分隔 JSON-RPC 2.0

在 `stdio` 模式下，Host 和子进程之间流动的就是“一行一条 JSON”（newline-delimited JSON-RPC 2.0），没有 HTTP 头，没有二进制长度前缀：

```text
Host (Client)                                 MCP Server (子进程)
  |                                               |
  |-- {"jsonrpc":"2.0","id":1,"method":"initialize",...} -->|
  |<-- {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","serverInfo":{...}}}
  |                                               |
  |-- {"jsonrpc":"2.0","id":2,"method":"tools/list"} ------>|
  |<-- {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"kv_set",...}]}}
  |                                               |
  |   (Host 将远端工具以 mcp_<server>_<tool> 注册进 ctx.tools)
  |                                               |
  |-- {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"kv_set","arguments":{...}}} -->|
  |<-- {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{...}"}]}}
```

### `stdout` 是协议通道，不是日志通道

在 Stdio 传输下，`stdout` 的每一行都必须是合法的 JSON-RPC 报文。启动日志、调试信息、异常堆栈全部只能写 `stderr`（比如 `console.error(...)`）。如果你要接入社区的第三方 MCP Server，启动前最好先单独跑一遍确认它没有往 `stdout` 打 banner；遇到会乱打日志的旧脚本，只能在外层包一层过滤或换用远程 HTTP 传输。

### 为什么用 `dispatchMcpRequest()` 抽离协议状态机

在 `mcp-bridge.ts` 里，我们把请求分发逻辑抽成了纯函数 `dispatchMcpRequest()`。好处很现实：`LoopbackMcpTransport`（内存零开销测试）和 `StdioMcpTransport`（真实子进程管道）复用同一份协议代码。单元测试不需要为了验证一个参数校验分支去反复 fork 子进程，而集成演示和 `demo.ts` 又确实跑在真实 OS 管道之上。

---

## 3. 并发回包乱序、子进程崩溃与孤儿进程回收

把协议跑通只是前半段，真正在宿主里常驻运行时会碰到三类工程问题。

### 3.1 乱序回包：用 `id -> pending Map`，不用 FIFO 队列

同一个 MCP 连接可能同时发出 3 个并发只读工具调用（`id=3`, `id=4`, `id=5`）。不同工具耗时差几个数量级，服务端完全可能先把 `id=5` 写回来。按先进先出队列匹配会直接张冠李戴。

`StdioMcpTransport` 维护一张挂起表：

```ts
// 键为递增请求 id，值为 Promise settle 回调，用于乱序回包时精准配对
private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
```

1. **发请求**：递增生成唯一 `id`，把 `resolve`/`reject` 放进 `pending`，再把 `JSON.stringify(req) + '\n'` 写入 `child.stdin`；
2. **收响应**：`readline` 逐行读取 `child.stdout`，解析 `msg.id`，找到对应 waiter 并立即 `pending.delete(msg.id)`，防止内存泄漏；
3. **子进程异常退出**：在 `child.on('exit')` 里遍历并 reject 全部仍在等待的 Promise。漏掉这一步，上游 `await` 会永久挂起。

### 3.2 优雅关闭与兜底强杀

调用 `close()` 时，先结束 `child.stdin` 并发送 `SIGTERM`，给服务端留出刷新缓冲和关闭文件句柄的时间；如果 1.5 秒内仍未退出，兜底发送 `SIGKILL`。这个取舍很明确：正常退出时保持数据完整，卡死时绝不往宿主机里留孤儿进程。

### 3.3 拉起 `.ts` 服务端脚本的跨平台坑

教程环境里很多人习惯写 `spawn('npx', ['tsx', serverScript])`。问题是 `npx` 会多套一层 shell、受网络和缓存检查影响，在某些 macOS/Linux 环境中还会导致 `SIGTERM` 只杀掉了 `npx` 父壳而子 `node` 进程成了孤儿。

我们的做法是直接定位本地 `node_modules/tsx/dist/cli.mjs`，用 `spawn(process.execPath, [tsxCliPath, serverScript])` 启动。没有多余的 shell 中转，信号直达子进程，Node 20/22/24 下拉起加握手通常在 200ms 内完成。

---

## 4. 接入 Stage 1 与 Stage 4：`ctx.effect()` 与统一治理

`McpClientManager` 没有另起一套 `mcp.call()` 执行路径，而是把每个远端工具转换成 `ToolDefinition` 注册进阶段 4 的 `ctx.tools`：

1. **命名空间隔离**：远端工具 `kv_set` 挂载为 `mcp_<serverId>_kv_set`（例如 `mcp_demo_kv_set`），同时连 5 个不同的 MCP Server 也不会撞名。
2. **直接复用 Stage 4 流水线**：每一个 MCP 调用都会经过 JSON Schema 参数校验、`tool/call` 与 `tool/result` 事件落盘、`pre-execute` 审批策略、单调守卫和 Spill 大输出溢写。
3. **作用域销毁自动断连**：`connect()` 通过 `targetOwner.effect(() => void this.disconnect(serverId))` 把连接寿命绑定到作用域上。子代理或宿主销毁时，所有远端工具同步从 `ctx.tools` 注销，子进程干净回收。

代价也需要点明：默认把 `mcp_<serverId>_<tool>` 的并发标记设成 `false`（保守串行独占），牺牲了一部分只读 MCP 工具的并发吞吐。在远程工具没有可靠声明副作用属性之前，这是一个稳妥的默认选择。

---

## 5. 反面踩坑对比

| 反面做法 | 实际后果 | 本实现做法（`mcp-bridge.ts`） |
| :--- | :--- | :--- |
| MCP Server 用 `console.log()` 打印启动日志 | 污染 `stdout` JSON-RPC 帧流，客户端 `JSON.parse` 失败，握手超时 | 所有诊断日志一律写 `stderr` |
| 用 FIFO 队列假定回包顺序等于请求顺序 | 并发调用时慢请求阻塞快请求，结果配对错位 | 用 `id -> pending Map` 按 JSON-RPC `id` 精确配对 |
| 远端工具绕过 `ctx.tools` 直接暴露 `mcp.call()` | 跳过审批、单调守卫、Spill 和 Session 日志 | 统一经 `tools.register(defineTool(...))` 进入 6 步流水线 |
| `disconnect()` 只 kill 子进程不注销工具 | 下一轮模型仍看到这些工具名，调用全部报错 | 同时执行全部 `disposers` 注销工具并关闭传输层 |
| 通过 `npx tsx` 套 shell 启动子进程 | 信号传递不可靠，易留孤儿进程且冷启动慢 | 直接 `spawn(process.execPath, [tsxCliPath, serverScript])` |

---

## 6. 从本地 Stdio 到多传输生产协议

本讲实现的零依赖桥接器已经跑通了 `initialize` / `tools/list` / `tools/call` 与 `StdioMcpTransport` 生命周期闭环。当你把工具池扩展到团队共享或远程托管场景时，需要在这个骨架之上再叠加四层能力：
- **远程 Streamable HTTP 传输**：除本地 `stdio` 外，支持远程 `Streamable HTTP` 传输，方便团队共享中心化工具池（详见[阶段 11.1：MCP Streamable HTTP、ACP 与有状态 PTC](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc)）；
- **能力协商细分**：除 `tools` 外，还有 `resources`（只读 URI 资源）与 `prompts`（预设提示词模板），同样在[阶段 11.1](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) 展开；
- **健康检查与重连**：沿用阶段 3 的熔断器思路，在子进程崩溃后按指数退避重连，并重新同步 `tools/list`；
- **安全信任分级**：对来自社区的第三方 MCP 工具，默认在 `tools/pre-execute` 标记为 `ask`（需人工审批），并防范工具描述改动（Rug Pull）。

---

## 7. 动手实验与思考题

运行 `pnpm stage6:ex2`，重点观察 3 个阶段的输出：
1. `initialize` 握手返回 `protocolVersion: '2025-11-25'` 及 4 个远端工具名；
2. `mcp_demo_math_stats`、`mcp_demo_kv_set`、`mcp_demo_kv_get` 经由 Stage 4 流水线完成调用，且 `kv_get` 读回了 `kv_set` 写在独立子进程内存里的值；
3. `await mcp.disconnect('demo')` 之后，剩余可见工具变为 `[]`。

**思考题：**
1. 如果一个远端 MCP 工具在 `inputSchema` 中没有标注 `isConcurrencySafe`，为什么我们在 `mcp-bridge.ts` 中默认把它设为 `false`？
2. 当 `sample-mcp-server.ts` 收到一条语法损坏的非 JSON 行时，为什么应该返回标准错误码 `-32700`（Parse error）而不是抛异常退出进程？
3. 如果你想给某个 MCP Server 的所有工具统一加上人工审批，是否需要改动 `mcp-bridge.ts`？应该挂在哪个阶段提供的哪个扩展点？

---

<!-- BEGIN FULL-SOURCE:stage6-ex2-mcp -->

### 完整可运行源码（MCP 桥接器与真实 stdio 示例服务端）

#### 示例 6-2：真实 Stdio MCP 子进程 JSON-RPC 2.0 握手

完整文件：`stages/stage-06-skills-mcp-ptc/examples/02-mcp-stdio-jsonrpc.ts`

```ts
/**
 * 示例 6-2：真实 Stdio 子进程 MCP JSON-RPC 2.0 握手与工具桥接
 *
 * 运行：pnpm stage6:ex2
 *
 * 本实验演示完整的 MCP 客户端生命周期：
 * 1. 通过 `spawn(process.execPath, [tsxCliPath, serverScript])` 拉起独立子进程并完成握手；
 * 2. 远端工具自动以 `mcp_demo_<name>` 挂载进 `ctx.tools`，并发调用也能靠 `pending` Map 正确回包；
 * 3. 调用 `mcp.disconnect('demo')` 后，依托 `ctx.effect()` 自动从工具注册表注销全部远端工具。
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createMcpPlugin, StdioMcpTransport, type McpClientManager } from '../capstone/mcp-bridge.ts'

async function main(): Promise<void> {
  // 1. 初始化根上下文并挂载工具注册表与 MCP 桥接插件
  const ctx = new MiniContext('root')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createMcpPlugin())

  const mcp = ctx.getService<McpClientManager>('mcp')
  const tools = ctx.getService<ToolRegistry>('tools')
  const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../capstone/sample-mcp-server.ts')

  // 2. 启动独立子进程完成 `initialize` 与 `tools/list`，观察输出中的 `protocolVersion` 与 `toolNames`
  console.log('=== 1. 通过 stdio 拉起独立 MCP Server 子进程并握手 ===')
  const conn = await mcp.connect('demo', new StdioMcpTransport(serverScript))
  console.log('已连接:', conn)

  // 3. 通过 Stage 4 `executeBatch()` 连续调用 3 个远端工具：统计计算 + KV 写入 + KV 读取回查
  //    观察输出确认子进程状态跨调用持久化（`kv_get` 读回 `"mini-dsh"`）
  console.log('\n=== 2. 经由 Stage 4 流水线调用远端 MCP 工具 ===')
  const batch = await tools.executeBatch({
    calls: [
      { type: 'tool-call', id: 'm1', name: 'mcp_demo_math_stats', arguments: '{"numbers":[12,18,30,40]}' },
      { type: 'tool-call', id: 'm2', name: 'mcp_demo_kv_set', arguments: '{"key":"course","value":"mini-dsh"}' },
      { type: 'tool-call', id: 'm3', name: 'mcp_demo_kv_get', arguments: '{"key":"course"}' },
    ],
  })
  for (const r of batch.results) {
    console.log(`  [${r.toolName}] => ${(r.content[0] as { text: string }).text}`)
  }

  // 4. 断开连接，观察输出中剩余可见工具列表已变为 `[]`，且子进程被优雅回收
  console.log('\n=== 3. 断开连接，验证远端工具已自动注销 ===')
  await mcp.disconnect('demo')
  console.log('剩余可见工具:', tools.listSchemas('root').map((t) => t.name))
  ctx.dispose()
}

main()
```

#### 配套核心模块：mcp-bridge.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts`

```ts
/**
 * 阶段 6 大作业模块 2：零依赖 MCP（Model Context Protocol）JSON-RPC 2.0 桥接器（ctx.mcp）
 *
 * 为什么 MCP 在 2026 年成为 AI Agent 工具生态的“USB-C 接口”？
 * - 过去每接一个外部系统（GitHub / Postgres / 内部平台）都要手写一套 SDK 胶水代码；
 * - MCP 定义了标准化的 JSON-RPC 2.0 握手与发现协议：
 *   1. `initialize`（协议版本与能力协商）
 *   2. `tools/list`（动态获取远端工具名称、描述与 JSON Schema）
 *   3. `tools/call`（把模型调用转发给远端服务并取回结果）
 *
 * 本实现同时支持：
 * - **StdioTransport**：通过 `node:child_process` 拉起真实独立子进程，使用换行分隔 JSON-RPC 通信；
 * - **LoopbackTransport**：内存直连传输，适合零子进程开销的单元测试与内嵌扩展。
 *
 * 并且所有远端工具都会自动注册进 `ctx.tools`，享受阶段 4 完整的参数校验、审批、单调守卫与 Spill 溢写；
 * 断连或作用域销毁时，通过 `ctx.effect()` 自动注销全部远端工具！
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  defineTool,
  type ParameterPropSchema,
  type ParameterSchemaSpec,
  type ToolRegistry,
} from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * JSON-RPC 2.0 请求报文契约：
 * - `jsonrpc`: 固定字面量 `'2.0'`；
 * - `id`: 单连接内唯一递增数字，用于在异步并发回包时精准匹配对应的挂起 Promise；
 * - `method`: 远端方法名（如 `'initialize'`、`'tools/list'`、`'tools/call'`）；
 * - `params`: 可选的结构化参数对象。
 */
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

/**
 * JSON-RPC 2.0 响应报文契约：
 * 协议规定正常情况下包含 `result`，出错时包含 `error`（含标准数字错误码，如 `-32601` 方法不存在、`-32700` 解析错误）；
 * `id` 与对应请求严格一致，用于从 `pending` 映射表中取出等待者。
 */
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: number
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/**
 * 远端 MCP 工具在 `tools/list` 中声明的元信息与 JSON Schema。
 */
export interface McpToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties?: Record<string, { type?: string; description?: string; enum?: readonly (string | number | boolean)[] }>
    readonly required?: readonly string[]
  }
  readonly isConcurrencySafe?: boolean
}

/**
 * 远端 MCP `tools/call` 的返回结构：
 * 注意区分两层错误：协议层错误走 `JsonRpcResponse.error`，业务执行错误则走 `McpCallResult.isError: true`。
 */
export interface McpCallResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError?: boolean
}

/**
 * MCP 传输层抽象：屏蔽底层是子进程管道（Stdio）还是内存直连（Loopback）。
 */
export interface McpTransport {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

/**
 * MCP 服务端业务处理器接口（同时被真实 stdio 入口脚本与内存 loopback 复用）。
 */
export interface McpServerHandler {
  readonly name: string
  readonly version: string
  readonly tools: readonly McpToolSpec[]
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>
}

/**
 * 通用 JSON-RPC 分发器（供 Stdio Server 与 Loopback 共同复用）。
 *
 * @param handler 目标 MCP 服务端实现
 * @param req 已解析的 JSON-RPC 2.0 请求对象
 * @returns 始终返回合法的 JSON-RPC 2.0 响应对象（未捕获异常转为 `-32000` 服务端错误）
 */
export async function dispatchMcpRequest(handler: McpServerHandler, req: JsonRpcRequest): Promise<JsonRpcResponse> {
  try {
    // 1. 握手阶段：协商协议版本、服务端身份信息及支持的能力集
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2025-11-25',
          serverInfo: { name: handler.name, version: handler.version },
          capabilities: { tools: {} },
        },
      }
    }
    // 2. 能力发现阶段：返回当前服务端暴露的全部工具清单与 JSON Schema
    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: { tools: handler.tools },
      }
    }
    // 3. 工具调用阶段：提取名称与参数对象，交由业务处理器执行并返回结果
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '')
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>
      const out = await handler.callTool(name, args)
      return { jsonrpc: '2.0', id: req.id, result: out }
    }
    // 4. 未知方法返回 JSON-RPC 标准错误码 -32601 (Method not found)
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `未知的 MCP 方法: ${req.method}` },
    }
  } catch (err) {
    // 5. 捕获未预期异常，封装为 JSON-RPC 实现定义错误码 -32000 (Server error)
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    }
  }
}

/**
 * 内存直连传输层（零进程开销，与真实 Stdio 共享 `dispatchMcpRequest` 以保证协议语义 100% 一致）。
 */
export class LoopbackMcpTransport implements McpTransport {
  private readonly handler: McpServerHandler
  private nextId = 1

  constructor(handler: McpServerHandler) {
    this.handler = handler
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const req: JsonRpcRequest = { jsonrpc: '2.0', id: this.nextId++, method, ...(params ? { params } : {}) }
    const res = await dispatchMcpRequest(this.handler, req)
    if (res.error) throw new Error(`MCP 错误 (${res.error.code}): ${res.error.message}`)
    return res.result
  }

  async close(): Promise<void> {
    // 内存传输无子进程与管道句柄，无需额外回收
  }
}

/**
 * 真实子进程 Stdio 传输层（换行分隔 JSON-RPC 2.0，简称 NDJSON 协议帧）。
 *
 * 关键工程细节：
 * 1. 启动 `.ts` 服务端脚本时，直接定位本地 `node_modules/tsx/dist/cli.mjs` 并通过
 *    `spawn(process.execPath, [tsxCliPath, ...])` 启动——避免依赖 `npx tsx` 带来的额外 shell 层与联网开销，
 *    保证在 Node 20 / 22 / 24 全版本下零额外依赖稳定快速拉起；
 * 2. 通过 `pending` Map 关联并发请求 `id` 与对应 Promise，从容应对乱序回包；
 * 3. `stdout` 必须保持 100% 纯净，只承载 JSON-RPC 响应行。
 */
export class StdioMcpTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly rl: readline.Interface
  /** 挂起请求关联表：key 为请求 `id`，value 为该请求对应的 Promise settle 回调 */
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  private closed = false

  /**
   * @param scriptPath MCP 服务端入口脚本路径（支持 `.ts` 或已编译 `.js`）
   * @param extraArgs 透传给服务端进程的额外命令行参数
   */
  constructor(scriptPath: string, extraArgs: readonly string[] = []) {
    // 1. 解析脚本绝对路径与本地 tsx CLI 入口；`.ts` 脚本直接由当前 Node 可执行文件驱动 tsx 运行
    const resolvedScript = path.resolve(scriptPath)
    const tsxCliPath = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const args = resolvedScript.endsWith('.ts') && fs.existsSync(tsxCliPath)
      ? [tsxCliPath, resolvedScript, ...extraArgs]
      : [resolvedScript, ...extraArgs]

    // 2. 启动子进程并显式接管 stdin/stdout/stderr 三条管道，同时继承宿主环境变量
    this.child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })

    // 3. 逐行读取子进程 stdout：每行应当是一条完整 JSON-RPC 响应
    this.rl = readline.createInterface({ input: this.child.stdout })
    this.rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: JsonRpcResponse
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse
      } catch {
        // 如果服务端不小心往 stdout 打印了非 JSON 调试日志，这里只能忽略，否则会弄崩读取循环；
        // 因此服务端务必把诊断日志输出到 stderr！
        return
      }
      // 4. 根据响应 `id` 从 pending 表精准唤醒对应请求（支持并发乱序回包）并立即删除条目防泄漏
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`))
      else waiter.resolve(msg.result)
    })

    // 5. 子进程意外退出时，立刻 reject 全部挂起请求，防止调用方 Promise 永久悬空
    this.child.on('exit', (code) => {
      this.closed = true
      for (const [, waiter] of this.pending.entries()) {
        waiter.reject(new Error(`MCP 子进程已退出（code=${String(code)}）`))
      }
      this.pending.clear()
    })
  }

  /**
   * 向远端 MCP 子进程发送一条 JSON-RPC 请求并返回异步结果。
   */
  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('MCP Stdio 连接已关闭'))
    }
    const id = this.nextId++
    const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }
    return new Promise((resolve, reject) => {
      // 1. 先登记 waiter 再写入管道，避免极端情况下回包先于 Map 写入到达
      this.pending.set(id, { resolve, reject })
      // 2. 以 `\n` 结尾序列化写入子进程 stdin；写入失败时立刻清理条目并 reject
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  /**
   * 优雅关闭子进程连接：先关闭输入流并发送 `SIGTERM`，若 1.5 秒内仍未退出则兜底 `SIGKILL`，杜绝孤儿进程。
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rl.close()
    this.child.stdin.end()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolve()
      }, 1500)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      this.child.kill('SIGTERM')
    })
  }
}

/**
 * 已建立 MCP 连接的元数据快照（供 `/mcp` 等状态检查使用）。
 */
export interface McpConnectionInfo {
  readonly serverId: string
  readonly serverName: string
  readonly protocolVersion: string
  readonly toolNames: readonly string[]
}

/**
 * 将 MCP 工具声明的 JSON Schema `inputSchema` 转换为阶段 4 `defineTool` 使用的 `ParameterSchemaSpec`。
 * 对未识别的 JSON Schema 类型统一保守回退为 `'string'`。
 */
function toParameterSpec(inputSchema: McpToolSpec['inputSchema']): ParameterSchemaSpec {
  const spec: ParameterSchemaSpec = {}
  const requiredSet = new Set(inputSchema.required ?? [])
  const props = inputSchema.properties ?? {}
  for (const [key, prop] of Object.entries(props)) {
    const allowedType =
      prop.type === 'string' ||
      prop.type === 'number' ||
      prop.type === 'integer' ||
      prop.type === 'boolean' ||
      prop.type === 'array' ||
      prop.type === 'object'
        ? prop.type
        : 'string'
    const entry: ParameterPropSchema = {
      type: allowedType,
      ...(prop.description ? { description: prop.description } : {}),
      ...(requiredSet.has(key) ? { required: true } : {}),
      ...(prop.enum ? { enum: prop.enum } : {}),
    }
    spec[key] = entry
  }
  return spec
}

/**
 * MCP 客户端管理器（提供 `ctx.mcp` 服务）。
 * 负责管理多个命名 MCP 连接的握手、工具自动桥接与断连/作用域销毁时的自动注销清理。
 */
export class McpClientManager {
  private readonly ctx: MiniContext
  private readonly connections = new Map<string, { transport: McpTransport; info: McpConnectionInfo; disposers: Disposer[] }>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 连接一台 MCP 服务端并完成三步曲：`initialize` 握手 -> `tools/list` 发现 -> 注入 Stage 4 `ctx.tools`。
   *
   * @param serverId 本地逻辑标识（用作工具名前缀 `mcp_<serverId>_<toolName>` 防止多服务器冲突）
   * @param transport 底层传输层实例（Stdio 或 Loopback）
   * @param ownerCtx 可选的归属作用域；销毁该作用域时会自动断开连接并卸载全部远端工具
   */
  async connect(serverId: string, transport: McpTransport, ownerCtx?: MiniContext): Promise<McpConnectionInfo> {
    if (this.connections.has(serverId)) {
      throw new Error(`MCP 服务器 "${serverId}" 已连接`)
    }
    // 1. 发起 JSON-RPC `initialize` 握手协商协议版本与客户端信息
    const init = (await transport.request('initialize', {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'mini-dsh', version: '1.0.0' },
    })) as { protocolVersion: string; serverInfo: { name: string; version: string } }

    // 2. 拉取远端暴露的工具目录
    const listed = (await transport.request('tools/list')) as { tools: McpToolSpec[] }
    const tools = this.ctx.getService<ToolRegistry>('tools')
    const targetOwner = ownerCtx ?? this.ctx
    const disposers: Disposer[] = []
    const toolNames: string[] = []

    // 3. 将每个远端工具包装进 Stage 4 `ToolRegistry`，自动获得参数校验、审批、单调守卫与 Spill 溢写能力
    for (const remoteTool of listed.tools) {
      const localName = `mcp_${serverId}_${remoteTool.name}`
      toolNames.push(localName)
      const disposeTool = tools.register(
        defineTool<Record<string, unknown>>({
          name: localName,
          description: `[MCP:${serverId}] ${remoteTool.description}`,
          parameters: toParameterSpec(remoteTool.inputSchema),
          isConcurrencySafe: remoteTool.isConcurrencySafe ?? false,
          async execute(args) {
            const res = (await transport.request('tools/call', {
              name: remoteTool.name,
              arguments: args,
            })) as McpCallResult
            const text = res.content.map((c) => c.text).join('\n')
            // 业务层失败（isError: true）转为抛出异常，交由 Stage 4 流水线封装为标准工具错误结果
            if (res.isError) throw new Error(text || 'MCP 远端工具返回错误')
            return text
          },
        }),
        ownerCtx,
      )
      disposers.push(disposeTool)
    }

    const info: McpConnectionInfo = {
      serverId,
      serverName: init.serverInfo.name,
      protocolVersion: init.protocolVersion,
      toolNames,
    }

    // 4. 通过 `ctx.effect()` 绑定作用域清理回调：无论是手动 disconnect 还是宿主/子代理 dispose，均自动注销工具并关闭子进程
    const cleanupEffect = targetOwner.effect(() => {
      void this.disconnect(serverId)
    })
    disposers.push(cleanupEffect)

    this.connections.set(serverId, { transport, info, disposers })
    return info
  }

  /**
   * 列出当前所有活跃 MCP 连接的元数据快照。
   */
  listConnections(): McpConnectionInfo[] {
    return [...this.connections.values()].map((c) => c.info)
  }

  /**
   * 断开指定 MCP 连接：先从映射表摘除防重入，再依次执行工具注销/effect 清理器，最后关闭传输层。
   */
  async disconnect(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId)
    if (!conn) return
    this.connections.delete(serverId)
    for (const d of conn.disposers) d()
    await conn.transport.close()
  }

  /**
   * 断开当前管理器名下的全部 MCP 连接。
   */
  async disconnectAll(): Promise<void> {
    for (const id of [...this.connections.keys()]) {
      await this.disconnect(id)
    }
  }
}

/**
 * 创建 MCP 桥接插件：声明依赖 `tools` 服务，并向宿主提供 `ctx.mcp` 服务。
 */
export function createMcpPlugin(): PluginDefinition {
  return {
    name: 'mcp-bridge',
    inject: ['tools'],
    apply(ctx) {
      ctx.provide('mcp', new McpClientManager(ctx))
    },
  }
}
```

#### 配套示例服务端：sample-mcp-server.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts`

```ts
/**
 * 阶段 6 大作业配套：真实可独立运行的本地 MCP Stdio 示例服务端
 *
 * 通过 stdin 接收换行分隔的 JSON-RPC 2.0 请求，通过 stdout 返回响应。
 * 注意（Stdio 协议铁律）：任何诊断日志、启动横幅或报错堆栈只能输出到 `stderr`（如 `console.error`），
 * 绝不能污染 `stdout` 的协议流！否则宿主端的 `JSON.parse()` 会把日志误判为损坏帧并丢弃，导致握手挂起。
 */

import * as readline from 'node:readline'
import { dispatchMcpRequest, type JsonRpcRequest, type McpServerHandler } from './mcp-bridge.ts'

/** 进程内示例状态：演示远端 MCP 服务可以维护跨多次工具调用的持久化会话状态 */
const kvStore = new Map<string, string>()

/**
 * 构造示例 MCP 服务端业务处理器（暴露 4 个演示工具：`kv_set`、`kv_get`、`math_stats`、`server_info`）。
 * 该函数同时被真实独立子进程（Stdio）和内存直连（Loopback）复用，确保两种传输模式的语义完全一致。
 */
export function createSampleMcpHandler(): McpServerHandler {
  return {
    name: 'dsh-sample-mcp-server',
    version: '1.0.0',
    tools: [
      // 工具 1：有状态写入操作，演示 MCP 服务如何维护跨调用共享内存状态
      {
        name: 'kv_set',
        description: '向远端 MCP 内存键值库写入一条记录',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
            value: { type: 'string', description: '值内容' },
          },
          required: ['key', 'value'],
        },
        // 写操作会修改共享 Map 状态，显式标记为非并发安全，提示 Stage 4 调度器串行执行
        isConcurrencySafe: false,
      },
      // 工具 2：幂等只读查询操作，可与其他只读工具并行派发
      {
        name: 'kv_get',
        description: '从远端 MCP 内存键值库读取指定键',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
          },
          required: ['key'],
        },
        // 纯读操作可与其他只读工具并行执行
        isConcurrencySafe: true,
      },
      // 工具 3：纯计算聚合工具，常与 PTC 脚本配合完成多文件统计摘要
      {
        name: 'math_stats',
        description: '计算一组数字的个数、总和、平均值、最小值与最大值',
        inputSchema: {
          type: 'object',
          properties: {
            numbers: { type: 'array', description: '数值数组' },
          },
          required: ['numbers'],
        },
        isConcurrencySafe: true,
      },
      // 工具 4：无参数健康/环境探针，用于确认远端独立进程的运行版本与当前键数
      {
        name: 'server_info',
        description: '返回 MCP 服务端运行时元数据',
        inputSchema: { type: 'object', properties: {} },
        isConcurrencySafe: true,
      },
    ],
    /**
     * 执行具体的远端工具逻辑。
     * 参数缺失或校验不通过时返回 `isError: true`，让客户端将其作为业务级工具错误呈现给模型或 PTC 脚本。
     */
    async callTool(name, args) {
      // 1. 写入键值：统一转为字符串存入 Map
      if (name === 'kv_set') {
        const key = String(args.key)
        const value = String(args.value)
        kvStore.set(key, value)
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key, value }) }] }
      }
      // 2. 读取键值：显式返回 exists 布尔值，区分“键不存在”与“空字符串值”
      if (name === 'kv_get') {
        const key = String(args.key)
        const found = kvStore.get(key)
        return { content: [{ type: 'text', text: JSON.stringify({ key, exists: found !== undefined, value: found ?? null }) }] }
      }
      // 3. 数值统计：过滤掉非有限数（如 NaN / Infinity / 非数字），为空时返回业务错误
      //    注意这里返回 `isError: true` 而非抛出协议错误，以便模型或 PTC 脚本理解并修正输入参数
      if (name === 'math_stats') {
        const raw = Array.isArray(args.numbers) ? args.numbers : []
        const nums = raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        if (nums.length === 0) {
          return { isError: true, content: [{ type: 'text', text: 'numbers 必须包含至少一个有限数字' }] }
        }
        const sum = nums.reduce((a, b) => a + b, 0)
        // 统一序列化为 JSON 文本块（MCP 规范的 standard text content 形态），
        // PTC 绑定层会自动 `JSON.parse()` 还原为结构化对象
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: nums.length,
                sum,
                avg: Number((sum / nums.length).toFixed(2)),
                min: Math.min(...nums),
                max: Math.max(...nums),
              }),
            },
          ],
        }
      }
      // 4. 元数据探针：可用于验证真实独立子进程的 Node 版本与键总数
      if (name === 'server_info') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ server: 'dsh-sample-mcp-server', node: process.version, keys: kvStore.size }),
            },
          ],
        }
      }
      // 5. 未注册的工具名返回业务错误而非崩溃退出
      return { isError: true, content: [{ type: 'text', text: `未知远端工具: ${name}` }] }
    },
  }
}

// 仅当本文件作为独立子进程入口被直接执行时才启动 stdin/stdout 循环，
// 被测试或 workbench.ts import 时不会意外劫持宿主进程的 stdin！
const isEntrypoint = process.argv[1]?.endsWith('sample-mcp-server.ts')
if (isEntrypoint) {
  const handler = createSampleMcpHandler()
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      // 1. 解析单行 JSON-RPC 2.0 请求报文（NDJSON 协议帧以换行符 `\n` 分隔）
      const req = JSON.parse(trimmed) as JsonRpcRequest
      // 2. 交由通用分发器处理并生成严格对应的响应对象（复用与 Loopback 完全相同的路由逻辑）
      const res = await dispatchMcpRequest(handler, req)
      // 3. 独占 stdout 输出单行 JSON + 换行符（禁止在此混入任何 `console.log` 调试文本）
      //    若需要排查服务端问题，务必改用 `console.error(...)` 写往 stderr 通道
      process.stdout.write(`${JSON.stringify(res)}\n`)
    } catch (err) {
      // 4. JSON 解析失败时按协议返回标准错误码 -32700 (Parse error)，
      //    因为未能解析出请求 `id`，规范约定此处回填 `id: 0`（或 null）且保持服务循环存活
      const errRes = {
        jsonrpc: '2.0',
        id: 0,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      }
      process.stdout.write(`${JSON.stringify(errRes)}\n`)
    }
  })
}
```

<!-- END FULL-SOURCE:stage6-ex2-mcp -->

---

## 8. 进阶拓展实验室

1. **拓展 A（Streamable HTTP 传输层）**：实现一个 `HttpMcpTransport` 类（只需实现 `McpTransport` 的 `request` 和 `close` 两个方法），无需修改 `McpClientManager` 就能连接远程 MCP 服务器；
2. **拓展 B（`notifications/tools/list_changed` 动态热更新）**：支持服务端主动推送没有 `id` 的 JSON-RPC Notification，收到后自动重新拉取 `tools/list` 并刷新 `ctx.tools` 注册；
3. **拓展 C（MCP 工具审批策略插件）**：写一个插件监听 `tools/pre-execute`，当 `env.name.startsWith('mcp_')` 且非只读时自动返回 `{ action: 'ask' }`。
