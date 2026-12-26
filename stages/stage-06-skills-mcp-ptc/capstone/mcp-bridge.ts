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
