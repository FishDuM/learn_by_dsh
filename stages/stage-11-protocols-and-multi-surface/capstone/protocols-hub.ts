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
