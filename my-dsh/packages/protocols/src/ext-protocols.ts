import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import vm from 'node:vm'

export interface SkillIndexEntry {
  readonly name: string
  readonly description: string
  readonly tags: readonly string[]
  readonly estimatedTokens: number
}

export interface SkillDefinition extends SkillIndexEntry {
  readonly instructions: string
}

/**
 * 渐进式披露技能注册表：
 * 先向模型暴露轻量的元数据索引，仅在确实需要时才按名称加载完整指令正文，降低上下文占用。
 */
export class SkillRegistry {
  private readonly skills = new Map<string, SkillDefinition>()

  public register(skill: Omit<SkillDefinition, 'estimatedTokens'> & { readonly estimatedTokens?: number }): void {
    const est = skill.estimatedTokens ?? Math.ceil(skill.instructions.length / 4)
    this.skills.set(skill.name, {
      ...skill,
      tags: [...skill.tags],
      estimatedTokens: est,
    })
  }

  public listIndex(filterTag?: string): readonly SkillIndexEntry[] {
    const out: SkillIndexEntry[] = []
    for (const s of this.skills.values()) {
      if (filterTag && !s.tags.includes(filterTag)) continue
      out.push({
        name: s.name,
        description: s.description,
        tags: [...s.tags],
        estimatedTokens: s.estimatedTokens,
      })
    }
    return out
  }

  public loadSkill(name: string): SkillDefinition | undefined {
    return this.skills.get(name)
  }

  public unregister(name: string): boolean {
    return this.skills.delete(name)
  }
}

export interface McpToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

export interface McpResourceSpec {
  readonly uri: string
  readonly name: string
  readonly mimeType: string
  readonly read: () => Promise<string> | string
}

export interface McpPromptSpec {
  readonly name: string
  readonly description: string
  readonly render: (args: Record<string, unknown>) => Promise<string> | string
}

export interface McpServerConfig {
  readonly serverName: string
  readonly serverVersion: string
  readonly tools?: readonly McpToolSpec[]
  readonly resources?: readonly McpResourceSpec[]
  readonly prompts?: readonly McpPromptSpec[]
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/**
 * 创建 MCP Streamable HTTP（`POST /mcp`）服务端处理器：
 * 支持 `application/json` 与 `text/event-stream`（SSE）内容协商，并覆盖 tools/resources/prompts。
 */
export function createMcpHttpHandler(config: McpServerConfig) {
  const toolMap = new Map((config.tools ?? []).map((t) => [t.name, t]))
  const resourceMap = new Map((config.resources ?? []).map((r) => [r.uri, r]))
  const promptMap = new Map((config.prompts ?? []).map((p) => [p.name, p]))

  async function dispatch(req: JsonRpcRequest): Promise<JsonRpcResponse> {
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
              serverInfo: { name: config.serverName, version: config.serverVersion },
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false },
                prompts: { listChanged: false },
              },
            },
          }
        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [...toolMap.values()].map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            },
          }
        case 'tools/call': {
          const name = String(params.name ?? '')
          const tool = toolMap.get(name)
          if (!tool) {
            return { jsonrpc: '2.0', id, error: { code: -32601, message: `未知工具: ${name}` } }
          }
          const args = (typeof params.arguments === 'object' && params.arguments !== null
            ? params.arguments
            : {}) as Record<string, unknown>
          const output = await tool.handler(args)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }],
            },
          }
        }
        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: [...resourceMap.values()].map((r) => ({
                uri: r.uri,
                name: r.name,
                mimeType: r.mimeType,
              })),
            },
          }
        case 'resources/read': {
          const uri = String(params.uri ?? '')
          const resource = resourceMap.get(uri)
          if (!resource) {
            return { jsonrpc: '2.0', id, error: { code: -32002, message: `未知资源: ${uri}` } }
          }
          const text = await resource.read()
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
            },
          }
        }
        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              prompts: [...promptMap.values()].map((p) => ({
                name: p.name,
                description: p.description,
              })),
            },
          }
        case 'prompts/get': {
          const name = String(params.name ?? '')
          const prompt = promptMap.get(name)
          if (!prompt) {
            return { jsonrpc: '2.0', id, error: { code: -32601, message: `未知提示模板: ${name}` } }
          }
          const args = (typeof params.arguments === 'object' && params.arguments !== null
            ? params.arguments
            : {}) as Record<string, unknown>
          const text = await prompt.render(args)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: prompt.description,
              messages: [{ role: 'user', content: { type: 'text', text } }],
            },
          }
        }
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法: ${req.method}` } }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      }
    }
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not Found' }))
      return
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    let rpcReq: JsonRpcRequest
    try {
      rpcReq = JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonRpcRequest
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } }))
      return
    }

    const sessionId = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID()
    const rpcRes = await dispatch(rpcReq)
    const accept = String(req.headers.accept ?? '')

    if (accept.includes('text/event-stream')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'mcp-session-id': sessionId,
      })
      res.write(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`)
      res.end()
      return
    }

    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'mcp-session-id': sessionId,
    })
    res.end(JSON.stringify(rpcRes))
  }
}

export class McpStreamableHttpClient {
  private readonly endpoint: string
  private sessionId?: string
  private seq = 0

  constructor(endpoint: string) {
    this.endpoint = endpoint
  }

  public getSessionId(): string | undefined {
    return this.sessionId
  }

  public async request(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly preferSse?: boolean },
  ): Promise<JsonRpcResponse> {
    this.seq += 1
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: options?.preferSse ? 'text/event-stream, application/json' : 'application/json',
    }
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId
    }

    const resp = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: this.seq, method, params }),
    })

    const nextSid = resp.headers.get('mcp-session-id')
    if (nextSid) this.sessionId = nextSid

    const contentType = resp.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream')) {
      const text = await resp.text()
      const dataLine = text
        .split('\n')
        .find((line) => line.startsWith('data:'))
      if (!dataLine) {
        throw new Error('SSE 响应缺少 data 行')
      }
      return JSON.parse(dataLine.slice('data:'.length).trim()) as JsonRpcResponse
    }

    return (await resp.json()) as JsonRpcResponse
  }
}

export interface PtcRunResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
}

/**
 * 有状态程序化工具调用（PTC）运行时：
 * - 使用 `WeakMap<object, Record<string, unknown>>` 按 owner 对象隔离状态，owner 回收后状态自动释放；
 * - 使用 `node:vm` 施加严格执行超时，防止死循环阻塞宿主机。
 */
export class StatefulPtcRuntime {
  private readonly ownerStates = new WeakMap<object, Record<string, unknown>>()
  private readonly defaultTimeoutMs: number

  constructor(defaultTimeoutMs = 150) {
    this.defaultTimeoutMs = defaultTimeoutMs
  }

  private getState(owner: object): Record<string, unknown> {
    let st = this.ownerStates.get(owner)
    if (!st) {
      st = Object.create(null) as Record<string, unknown>
      this.ownerStates.set(owner, st)
    }
    return st
  }

  public run(
    owner: object,
    code: string,
    bindings: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
  ): PtcRunResult {
    const state = this.getState(owner)
    const sandbox: Record<string, unknown> = {
      state,
      ...bindings,
    }
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    })

    try {
      const script = new vm.Script(code)
      const value = script.runInContext(context, { timeout: timeoutMs })
      return { ok: true, value }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

export interface AcpMessage {
  readonly id?: string | number
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/**
 * ACP（Agent Client Protocol）NDJSON 编解码与请求响应桥接器。
 */
export class AcpNdjsonBridge {
  private buffer = ''
  private seq = 0
  private readonly pending = new Map<
    string | number,
    { resolve: (msg: AcpMessage) => void; reject: (err: Error) => void }
  >()
  private readonly sendRaw: (line: string) => void
  private onNotification?: (msg: AcpMessage) => void

  constructor(sendRaw: (line: string) => void, onNotification?: (msg: AcpMessage) => void) {
    this.sendRaw = sendRaw
    this.onNotification = onNotification
  }

  public encode(msg: AcpMessage): string {
    return `${JSON.stringify(msg)}\n`
  }

  public sendRequest(method: string, params?: unknown): Promise<AcpMessage> {
    this.seq += 1
    const id = this.seq
    const line = this.encode({ id, method, params })
    return new Promise<AcpMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.sendRaw(line)
    })
  }

  public feedChunk(chunk: string): readonly AcpMessage[] {
    this.buffer += chunk
    const decoded: AcpMessage[] = []
    let nl = this.buffer.indexOf('\n')
    while (nl >= 0) {
      const rawLine = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (rawLine.length > 0) {
        const msg = JSON.parse(rawLine) as AcpMessage
        decoded.push(msg)
        if (msg.id !== undefined && this.pending.has(msg.id) && (msg.result !== undefined || msg.error !== undefined)) {
          const waiter = this.pending.get(msg.id)!
          this.pending.delete(msg.id)
          if (msg.error) {
            waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`))
          } else {
            waiter.resolve(msg)
          }
        } else if (this.onNotification) {
          this.onNotification(msg)
        }
      }
      nl = this.buffer.indexOf('\n')
    }
    return decoded
  }
}

export interface BrowserActionObservation {
  readonly action: string
  readonly target: string
  readonly screenshotHash: string
}

export interface LoopGuardStatus {
  readonly tripped: boolean
  readonly reason?: 'IDENTICAL_LOOP' | 'ALTERNATING_LOOP'
  readonly fingerprint?: string
  readonly repeatCount: number
}

/**
 * Postmortem 0003 浏览器 GUI 循环熔断器：
 * 对 `(action, target, screenshotHash)` 计算指纹，检测连续相同动作或 A-B-A-B 交替死循环并立即熔断。
 */
export class BrowserUseLoopGuard {
  private readonly maxIdenticalRepeats: number
  private readonly history: string[] = []

  constructor(options?: { readonly maxIdenticalRepeats?: number }) {
    this.maxIdenticalRepeats = options?.maxIdenticalRepeats ?? 3
  }

  private fingerprint(obs: BrowserActionObservation): string {
    return createHash('sha256')
      .update(`${obs.action}|${obs.target}|${obs.screenshotHash}`)
      .digest('hex')
      .slice(0, 16)
  }

  public record(obs: BrowserActionObservation): LoopGuardStatus {
    const fp = this.fingerprint(obs)
    this.history.push(fp)

    // 检查连续相同指纹
    let streak = 0
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      if (this.history[i] === fp) {
        streak += 1
      } else {
        break
      }
    }
    if (streak >= this.maxIdenticalRepeats) {
      return {
        tripped: true,
        reason: 'IDENTICAL_LOOP',
        fingerprint: fp,
        repeatCount: streak,
      }
    }

    // 检查 A-B-A-B 交替死循环
    const len = this.history.length
    if (len >= 4) {
      const a1 = this.history[len - 4]
      const b1 = this.history[len - 3]
      const a2 = this.history[len - 2]
      const b2 = this.history[len - 1]
      if (a1 === a2 && b1 === b2 && a1 !== b1) {
        return {
          tripped: true,
          reason: 'ALTERNATING_LOOP',
          fingerprint: `${a1}-${b1}`,
          repeatCount: 2,
        }
      }
    }

    return {
      tripped: false,
      fingerprint: fp,
      repeatCount: streak,
    }
  }

  public reset(): void {
    this.history.length = 0
  }
}
