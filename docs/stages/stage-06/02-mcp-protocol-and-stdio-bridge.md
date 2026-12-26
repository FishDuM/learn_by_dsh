# 6.2 MCP（Model Context Protocol）协议原理与零依赖 Stdio 桥接器

> **本讲目标**：撕开 **MCP** 的神秘面纱！不需要任何第三方重型 SDK，这一讲我们只用 Node.js 内置的 `node:child_process` 与 `node:readline`，从零写出完整的 **JSON-RPC 2.0 换行分隔协议、`initialize` → `tools/list` → `tools/call` 三步握手、`StdioMcpTransport` 与 `LoopbackMcpTransport` 双传输层，以及与 Stage 1/4 深度联动的自动工具注册与断连回收机制**。
>
> **配套实验**：`pnpm stage6:ex2`

---

## 1. 痛点引入：没有统一协议时，接 10 个外部工具要写 10 套胶水代码

想象你的编程助手要接入 GitHub、PostgreSQL、Jira、Figma、内部监控平台和公司文档库。

在 MCP 普及之前，每接一个系统都要干三件极其重复的苦差事：
1. 手写一份符合大模型格式的 `ToolDefinition`（参数类型、描述、校验逻辑）；
2. 处理不同语言（Python / Go / Rust / Node）工具库的运行依赖与进程隔离；
3. 当一个外部服务升级新增了 5 个工具时，你还得改自己的 Agent 源代码重新发布！

**MCP（Model Context Protocol）** 本质上就是 AI Agent 世界的 **“USB-C 接口”**：任何语言写的工具服务端只需实现一套极简的 JSON-RPC 2.0 协议，任何 Agent 宿主插上就能自动发现并安全调用它的全部工具！

---

## 2. 第一性原理：MCP 的三步握手与换行分隔 JSON-RPC 2.0

剥离掉所有文档术语，一次完整的 MCP Stdio 会话在底层管道（`stdin` / `stdout`）里流动的就是**一行一条 JSON**（newline-delimited JSON-RPC 2.0）：

```text
Host (Client)                                 MCP Server (子进程)
  │                                               │
  │── {"jsonrpc":"2.0","id":1,"method":"initialize",...} ──>│
  │<── {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","serverInfo":{...}}}
  │                                               │
  │── {"jsonrpc":"2.0","id":2,"method":"tools/list"} ──────>│
  │<── {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"kv_set",...}]}}
  │                                               │
  │   (Host 自动将远端工具以 mcp_<server>_<tool> 注册进 ctx.tools)
  │                                               │
  │── {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"kv_set","arguments":{...}}} ──>│
  │<── {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{...}"}]}}
```

### 为什么 `stdout` 是神圣不可侵犯的协议通道？

新手写第一个 MCP Server 时**十有八九会踩这个致命坑**：在服务端代码里随手写了一句 `console.log("server started!")`！

> [!CAUTION]
> **铁律**：在 Stdio 传输模式下，`stdout` 每一行都必须是合法的 JSON-RPC 响应报文！任何启动日志、调试信息或报错堆栈**只能写入 `stderr`**（例如 `console.error(...)`），否则 Host 端的 `JSON.parse()` 会立刻把你的日志当成损坏报文丢弃，导致整个握手永远超时挂起！

---

## 3. 工程级细节：如何在 `mcp-bridge.ts` 中处理并发请求与孤儿进程？

在真实运行时，同一个 MCP 连接可能同时发出 3 个并发只读工具调用（`id=3`, `id=4`, `id=5`）。因为服务端响应速度不同，**回包顺序未必等于请求顺序**（可能 `id=5` 先回来！）。

因此 `StdioMcpTransport` 必须维护一张挂起表：

```ts
// 键为递增请求 id，值为该请求对应的 Promise settle 回调，用于乱序回包时精准配对
private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
```

1. **发请求时**：递增生成唯一 `id`，把 Promise 的 `resolve`/`reject` 存进 `pending`，再把 JSON + `\n` 写入 `child.stdin`；
2. **收响应时**：`readline` 逐行读取 `child.stdout`，解析 `msg.id`，精准唤醒对应的 waiter 并立刻 `pending.delete(msg.id)`；
3. **子进程意外退出时**：在 `child.on('exit')` 中遍历并 reject **全部** 仍在等待的 Promise，避免调用方永久悬空卡死；
4. **优雅关闭时**：先关闭 `stdin` 并发送 `SIGTERM`，如果 1.5 秒内子进程仍未退出，兜底发送 `SIGKILL`，绝不留下僵尸/孤儿进程！

另外还有一个非常贴心的跨版本工程细节：**如何用 `node` 可靠拉起 `.ts` 服务端脚本？**

我们刻意没有使用容易在部分环境失效的 `npx tsx`（它还会多套一层 shell 与下载检查），而是直接定位本地 `node_modules/tsx/dist/cli.mjs` 并通过 `spawn(process.execPath, [tsxCliPath, serverScript])` 启动——这让同一个代码在 macOS、Linux、Node 20、Node 22 与 Node 24 下都能在 **200ms 内**完成子进程拉起与握手！

---

## 4. 与阶段 1 & 阶段 4 的无缝融合：`ctx.effect()` 与受守卫桥接

`McpClientManager` 的真正威力，在于它**没有另起一套工具调用系统**，而是直接把每个远端工具转换并注册进阶段 4 的 `ctx.tools`：

1. **命名空间防撞车**：远端工具 `kv_set` 挂载为 `mcp_<serverId>_kv_set`（例如 `mcp_demo_kv_set`），即使同时连接 5 个不同的 MCP 服务器也不会同名冲突；
2. **完整享受 Stage 4 安全护城河**：每一个 MCP 工具调用自动获得 JSON Schema 参数校验、`tool/call` 与 `tool/result` 事件溯源落盘、`pre-execute` 审批策略、单调守卫与 Spill 大输出自动溢写！
3. **零泄漏断连清理**：`connect()` 返回时通过 `targetOwner.effect(() => void this.disconnect(serverId))` 绑定作用域生命周期——当子代理或宿主销毁时，所有远端工具自动从 `ctx.tools` 注销，子进程干净退出！

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`mcp-bridge.ts`） |
| :--- | :--- | :--- |
| MCP Server 用 `console.log()` 打印调试日志 | 污染 `stdout` JSON-RPC 帧流，客户端解析失败 | 所有诊断信息一律写 `stderr` |
| 用队列按 FIFO 假定响应顺序匹配请求 | 并发调用时慢请求阻塞快请求，结果张冠李戴 | 使用 `id -> pending Map` 按 JSON-RPC `id` 精确关联 |
| 远端工具直接绕过 `ctx.tools` 自行执行 | 跳过审批弹窗、单调守卫、Spill 与 Session 日志 | 统一经 `tools.register(defineTool(...))` 接入 6 步流水线 |
| `disconnect()` 只关闭进程不注销工具 | 模型下一轮仍以为工具存在，调用全部报错 | 同时执行全部 `disposers` 并关闭传输层 |

---

## 6. 官方 `deepseek-harness` 源码对照

在真实工业级系统中，MCP 协议层还会在此基础上补齐：
- **多种传输层**：除 `stdio` 外，支持 `Streamable HTTP`（远程部署的 MCP 服务，常用于云端与团队共享工具池）；
- **能力协商细分**：除 `tools` 外，还有 `resources`（只读数据资源 URI）与 `prompts`（预设提示词模板）；
- **健康检查与重连策略**：参考阶段 3 的熔断器理念，在远端 MCP 子进程崩溃后支持指数退避重启并重新同步 `tools/list`；
- **安全信任分级**：对于来自第三方社区的 MCP 工具，默认在 `tools/pre-execute` 中标记为需要人类审批（`ask`），直到用户显式授信！

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage6:ex2`，重点观察 3 个阶段的输出：
1. `initialize` 握手返回 `protocolVersion: '2025-11-25'` 及 4 个发现的远端工具名；
2. `mcp_demo_math_stats`、`mcp_demo_kv_set`、`mcp_demo_kv_get` 经由 Stage 4 流水线顺利往返，且 `kv_get` 读回了 `kv_set` 在独立子进程内存中写入的值；
3. `await mcp.disconnect('demo')` 后，剩余可见工具立即变为 `[]`！

**自测思考题：**
1. 如果一个远端 MCP 工具在 `inputSchema` 中没有标注 `isConcurrencySafe`，为什么我们在 `mcp-bridge.ts` 中默认将其设为 `false`（保守串行独占）？
2. 当 `sample-mcp-server.ts` 收到一条语法损坏的非 JSON 行时，为什么它应该返回标准 JSON-RPC 错误码 `-32700`（Parse error）而不是直接崩溃退出？
3. 如果想给某个 MCP 服务器的所有工具统一加上“需要人工审批”，你是否需要修改 `mcp-bridge.ts`？应该挂在哪个阶段提供的哪个扩展点？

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

## 8. 2026 前沿拓展实验室

1. **拓展 A（Streamable HTTP 传输层）**：实现一个 `HttpMcpTransport` 类（只需实现 `McpTransport` 两个方法：`request` 和 `close`！），无需修改 `McpClientManager` 一行代码即可连接远程 MCP 服务器；
2. **拓展 B（`notifications/tools/list_changed` 动态热更新）**：支持服务端主动推送没有 `id` 的 JSON-RPC Notification，收到后自动重新拉取 `tools/list` 并刷新 `ctx.tools` 注册；
3. **拓展 C（MCP 工具审批策略插件）**：写一个极简插件监听 `tools/pre-execute`，当 `env.name.startsWith('mcp_')` 且非只读时自动返回 `{ action: 'ask' }`，体验零入侵安全治理！
