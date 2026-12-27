/**
 * LLM 网关层：
 * - 指数退避瀑布重试（RetryPolicy）；
 * - 三态熔断器（closed / open / half-open）；
 * - 多 Provider 故障转移网关（LlmGateway）；
 * - OpenAI 兼容 SSE 适配器（直连本地 `llm-from-scratch` 服务或 DeepSeek API）；
 * - Mock 适配器（便于离线测试与演练）；
 * - `DeepSeekWireExtensionRegistry`：`x-deepseek-harness-*` 请求头校验、`dsh_session_log` 2PC 水位线与 `replayState` 防重放守卫。
 */

import { randomUUID } from 'node:crypto'
import type { StreamChunk } from './stream.ts'

export interface LlmMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly name?: string
}

export interface LlmRequest {
  readonly model: string
  readonly messages: readonly LlmMessage[]
  readonly temperature?: number
  readonly maxTokens?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

export interface LlmAdapter {
  readonly name: string
  stream(request: LlmRequest): AsyncIterable<StreamChunk>
}

// ---------------------------------------------------------------------------
// 指数退避策略
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  readonly maxAttempts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  /** 可选抖动比例（0..1），默认 0 保持确定性。 */
  readonly jitterRatio?: number
}

export function computeBackoffDelayMs(attempt: number, policy: RetryPolicy): number {
  const raw = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1)
  const capped = Math.min(raw, policy.maxDelayMs)
  const jitter = policy.jitterRatio ?? 0
  if (jitter <= 0) return capped
  const offset = (Math.random() * 2 - 1) * jitter * capped
  return Math.max(0, Math.round(capped + offset))
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// 三态熔断器（closed / open / half-open）
// ---------------------------------------------------------------------------

export type CircuitState = 'closed' | 'open' | 'half-open'

export interface CircuitBreakerOptions {
  readonly failureThreshold: number
  readonly cooldownMs: number
  readonly now?: () => number
}

export class CircuitOpenError extends Error {
  readonly providerName: string
  constructor(providerName: string) {
    super(`Provider "${providerName}" 熔断器处于 open 状态，快速拒绝请求`)
    this.name = 'CircuitOpenError'
    this.providerName = providerName
  }
}

export class CircuitBreaker {
  readonly failureThreshold: number
  readonly cooldownMs: number
  private readonly now: () => number
  private state: CircuitState = 'closed'
  private consecutiveFailures = 0
  private openedAt = 0

  constructor(options: CircuitBreakerOptions) {
    this.failureThreshold = options.failureThreshold
    this.cooldownMs = options.cooldownMs
    this.now = options.now ?? (() => Date.now())
  }

  getState(): CircuitState {
    if (this.state === 'open' && this.now() - this.openedAt >= this.cooldownMs) {
      this.state = 'half-open'
    }
    return this.state
  }

  canExecute(): boolean {
    const current = this.getState()
    return current === 'closed' || current === 'half-open'
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0
    this.state = 'closed'
    this.openedAt = 0
  }

  recordFailure(): void {
    const current = this.getState()
    if (current === 'half-open') {
      this.state = 'open'
      this.openedAt = this.now()
      return
    }
    this.consecutiveFailures += 1
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open'
      this.openedAt = this.now()
    }
  }
}

// ---------------------------------------------------------------------------
// 多 Provider 瀑布重试与故障转移网关
// ---------------------------------------------------------------------------

export interface GatewayAttempt {
  readonly provider: string
  readonly attempt: number
  readonly ok: boolean
  readonly latencyMs: number
  readonly error?: string
}

export interface LlmGatewayOptions {
  readonly providers: readonly LlmAdapter[]
  readonly retryPolicy?: RetryPolicy
  readonly breakerOptions?: CircuitBreakerOptions
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

export class LlmGateway {
  private readonly providers: readonly LlmAdapter[]
  private readonly retryPolicy: RetryPolicy
  private readonly breakers = new Map<string, CircuitBreaker>()
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  readonly attempts: GatewayAttempt[] = []

  constructor(options: LlmGatewayOptions) {
    if (options.providers.length === 0) {
      throw new Error('LlmGateway 至少需要配置一个 Provider 适配器')
    }
    this.providers = [...options.providers]
    this.retryPolicy = options.retryPolicy ?? {
      maxAttempts: 2,
      baseDelayMs: 50,
      maxDelayMs: 500,
    }
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => Date.now())
    const breakerOpts = options.breakerOptions ?? {
      failureThreshold: 3,
      cooldownMs: 5000,
      now: this.now,
    }
    for (const adapter of this.providers) {
      this.breakers.set(adapter.name, new CircuitBreaker({ ...breakerOpts, now: breakerOpts.now ?? this.now }))
    }
  }

  getBreakerState(providerName: string): CircuitState | undefined {
    return this.breakers.get(providerName)?.getState()
  }

  /**
   * 按 Provider 顺序执行瀑布式重试与故障转移。
   * 仅当某 Provider 抛出异常或未产出有效流时回退到下一个健康 Provider。
   */
  async *stream(request: LlmRequest): AsyncGenerator<StreamChunk, void, void> {
    const errors: unknown[] = []

    for (const provider of this.providers) {
      const breaker = this.breakers.get(provider.name)
      if (breaker !== undefined && !breaker.canExecute()) {
        errors.push(new CircuitOpenError(provider.name))
        continue
      }

      for (let attempt = 1; attempt <= this.retryPolicy.maxAttempts; attempt++) {
        const started = this.now()
        let emittedAny = false
        try {
          for await (const chunk of provider.stream(request)) {
            emittedAny = true
            yield chunk
          }
          breaker?.recordSuccess()
          this.attempts.push({
            provider: provider.name,
            attempt,
            ok: true,
            latencyMs: this.now() - started,
          })
          return
        } catch (error) {
          breaker?.recordFailure()
          this.attempts.push({
            provider: provider.name,
            attempt,
            ok: false,
            latencyMs: this.now() - started,
            error: error instanceof Error ? error.message : String(error),
          })
          errors.push(error)

          // 若已经向下游吐出部分 chunk，不再静默重放以避免重复文本
          if (emittedAny) {
            throw error
          }
          if (attempt < this.retryPolicy.maxAttempts && breaker?.canExecute() !== false) {
            await this.sleep(computeBackoffDelayMs(attempt, this.retryPolicy))
          } else {
            break
          }
        }
      }
    }

    const detail = errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
    throw new Error(`所有 LLM Provider 均不可用: ${detail}`)
  }
}

// ---------------------------------------------------------------------------
// MockLlmAdapter
// ---------------------------------------------------------------------------

export interface MockLlmAdapterOptions {
  readonly name?: string
  readonly script: (request: LlmRequest, callIndex: number) => AsyncIterable<StreamChunk> | readonly StreamChunk[] | Promise<readonly StreamChunk[]>
}

export class MockLlmAdapter implements LlmAdapter {
  readonly name: string
  readonly recordedRequests: LlmRequest[] = []
  private readonly script: MockLlmAdapterOptions['script']

  constructor(options: MockLlmAdapterOptions) {
    this.name = options.name ?? 'mock'
    this.script = options.script
  }

  async *stream(request: LlmRequest): AsyncGenerator<StreamChunk, void, void> {
    const callIndex = this.recordedRequests.length
    this.recordedRequests.push(request)
    const result = this.script(request, callIndex)
    if (Symbol.asyncIterator in (result as object)) {
      for await (const chunk of result as AsyncIterable<StreamChunk>) {
        yield chunk
      }
      return
    }
    const chunks = await (result as readonly StreamChunk[] | Promise<readonly StreamChunk[]>)
    for (const chunk of chunks) {
      yield chunk
    }
  }
}

// ---------------------------------------------------------------------------
// OpenAICompatibleAdapter（直连 llm-from-scratch SSE 服务或 DeepSeek API）
// ---------------------------------------------------------------------------

export interface OpenAICompatibleAdapterOptions {
  readonly name?: string
  readonly baseUrl: string
  readonly apiKey?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
  readonly extensionRegistry?: DeepSeekWireExtensionRegistry
}

interface OpenAISseChunkPayload {
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_cache_hit_tokens?: number
  }
}

export class OpenAICompatibleAdapter implements LlmAdapter {
  readonly name: string
  private readonly baseUrl: string
  private readonly apiKey: string | undefined
  private readonly defaultHeaders: Readonly<Record<string, string>>
  private readonly fetchImpl: typeof fetch
  private readonly extensionRegistry: DeepSeekWireExtensionRegistry | undefined

  constructor(options: OpenAICompatibleAdapterOptions) {
    this.name = options.name ?? 'openai-compatible'
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.defaultHeaders = options.defaultHeaders ?? {}
    this.fetchImpl = options.fetchImpl ?? fetch
    this.extensionRegistry = options.extensionRegistry
  }

  async *stream(request: LlmRequest): AsyncGenerator<StreamChunk, void, void> {
    const mergedHeaders: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...this.defaultHeaders,
      ...(request.headers ?? {}),
    }
    if (this.apiKey !== undefined && this.apiKey !== '') {
      mergedHeaders['authorization'] = `Bearer ${this.apiKey}`
    }

    if (this.extensionRegistry !== undefined) {
      this.extensionRegistry.validateHeaders(mergedHeaders)
    }

    const url = this.baseUrl.endsWith('/chat/completions')
      ? this.baseUrl
      : `${this.baseUrl}/v1/chat/completions`

    const body = JSON.stringify({
      model: request.model,
      stream: true,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.toolCallId !== undefined ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name !== undefined ? { name: m.name } : {}),
      })),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
    })

    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: mergedHeaders,
      body,
      signal: request.signal,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`OpenAICompatibleAdapter HTTP ${response.status}: ${text}`)
    }
    if (response.body === null) {
      throw new Error('OpenAICompatibleAdapter 响应体为空')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          const rawEvent = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          boundary = buffer.indexOf('\n\n')

          for (const line of rawEvent.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (data === '' || data === '[DONE]') continue
            const payload = JSON.parse(data) as OpenAISseChunkPayload
            for (const chunk of mapOpenAiPayloadToChunks(payload)) {
              yield chunk
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }
}

function mapOpenAiPayloadToChunks(payload: OpenAISseChunkPayload): StreamChunk[] {
  const out: StreamChunk[] = []
  const choice = payload.choices?.[0]
  if (choice?.delta?.reasoning_content) {
    out.push({ type: 'reasoning_delta', text: choice.delta.reasoning_content })
  }
  if (choice?.delta?.content) {
    out.push({ type: 'text_delta', text: choice.delta.content })
  }
  if (choice?.delta?.tool_calls) {
    for (const tc of choice.delta.tool_calls) {
      out.push({
        type: 'tool_call_delta',
        index: tc.index ?? 0,
        ...(tc.id !== undefined ? { id: tc.id } : {}),
        ...(tc.function?.name !== undefined ? { name: tc.function.name } : {}),
        argumentsDelta: tc.function?.arguments ?? '',
      })
    }
  }
  if (payload.usage !== undefined) {
    out.push({
      type: 'usage',
      usage: {
        promptTokens: payload.usage.prompt_tokens ?? 0,
        completionTokens: payload.usage.completion_tokens ?? 0,
        ...(payload.usage.prompt_cache_hit_tokens !== undefined
          ? { cachedPromptTokens: payload.usage.prompt_cache_hit_tokens }
          : {}),
      },
    })
  }
  if (choice?.finish_reason) {
    const reason =
      choice.finish_reason === 'length'
        ? 'length'
        : choice.finish_reason === 'tool_calls'
          ? 'tool_calls'
          : 'stop'
    out.push({ type: 'finish', reason })
  }
  return out
}

// ---------------------------------------------------------------------------
// DeepSeekWireExtensionRegistry（协议扩展头校验 + 2PC 水位线 + replayState 守卫）
// ---------------------------------------------------------------------------

export interface HarnessHeaderSpec {
  readonly name: string
  readonly pattern?: RegExp
  readonly description?: string
}

export interface SessionWatermarkState {
  readonly acceptedSeq: number
  readonly pending?: {
    readonly token: string
    readonly seq: number
  }
  readonly seenTokens: Set<string>
}

export class WireExtensionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WireExtensionError'
  }
}

const HARNESS_HEADER_PREFIX = 'x-deepseek-harness-'

export class DeepSeekWireExtensionRegistry {
  private readonly allowedHeaders = new Map<string, HarnessHeaderSpec>()
  private readonly watermarks = new Map<string, SessionWatermarkState>()

  registerHeader(spec: HarnessHeaderSpec): this {
    const lower = spec.name.toLowerCase()
    if (!lower.startsWith(HARNESS_HEADER_PREFIX)) {
      throw new WireExtensionError(`扩展头必须以 "${HARNESS_HEADER_PREFIX}" 开头: ${spec.name}`)
    }
    this.allowedHeaders.set(lower, { ...spec, name: lower })
    return this
  }

  /**
   * 校验请求头中的所有 `x-deepseek-harness-*` 字段。
   * 未登记的扩展头、CRLF 注入或不符合正则约束的值均会抛出 `WireExtensionError`。
   */
  validateHeaders(headers: Readonly<Record<string, string>>): void {
    for (const [rawName, value] of Object.entries(headers)) {
      const lower = rawName.toLowerCase()
      if (!lower.startsWith(HARNESS_HEADER_PREFIX)) continue

      if (/[\r\n]/.test(value)) {
        throw new WireExtensionError(`请求头 "${rawName}" 含非法换行字符`)
      }
      const spec = this.allowedHeaders.get(lower)
      if (spec === undefined) {
        throw new WireExtensionError(`未注册的协议扩展头: "${rawName}"`)
      }
      if (spec.pattern !== undefined && !spec.pattern.test(value)) {
        throw new WireExtensionError(`请求头 "${rawName}" 值格式不合法: "${value}"`)
      }
    }
  }

  /**
   * `dsh_session_log` 2PC 阶段一：`prepare`。
   * 若存在未决 prepare、或请求水位线不大于已接受水位线，则拒绝。
   */
  prepareWatermark(sessionId: string, watermarkSeq: number): { token: string; seq: number } {
    const state = this.getOrCreateWatermark(sessionId)
    if (state.pending !== undefined) {
      throw new WireExtensionError(
        `会话 "${sessionId}" 存在未决 prepare（token=${state.pending.token}, seq=${state.pending.seq}）`,
      )
    }
    if (watermarkSeq <= state.acceptedSeq) {
      throw new WireExtensionError(
        `会话 "${sessionId}" prepare 水位线回退：${watermarkSeq} <= accepted(${state.acceptedSeq})`,
      )
    }
    const token = `dsh-2pc-${randomUUID()}`
    this.watermarks.set(sessionId, {
      acceptedSeq: state.acceptedSeq,
      pending: { token, seq: watermarkSeq },
      seenTokens: state.seenTokens,
    })
    return { token, seq: watermarkSeq }
  }

  /**
   * `dsh_session_log` 2PC 阶段二：`accept`。
   * 内置 `replayState` 防重放守卫：重复提交或无效 token 均直接拒绝。
   */
  acceptWatermark(sessionId: string, token: string): { acceptedSeq: number } {
    const state = this.getOrCreateWatermark(sessionId)
    if (state.seenTokens.has(token)) {
      throw new WireExtensionError(`replayState 守卫拦截：token "${token}" 已被接受过，禁止重放`)
    }
    if (state.pending === undefined || state.pending.token !== token) {
      throw new WireExtensionError(`会话 "${sessionId}" 的 accept token 不匹配或无待提交事务`)
    }
    const acceptedSeq = state.pending.seq
    state.seenTokens.add(token)
    this.watermarks.set(sessionId, {
      acceptedSeq,
      pending: undefined,
      seenTokens: state.seenTokens,
    })
    return { acceptedSeq }
  }

  abortWatermark(sessionId: string, token: string): void {
    const state = this.getOrCreateWatermark(sessionId)
    if (state.pending !== undefined && state.pending.token === token) {
      this.watermarks.set(sessionId, {
        acceptedSeq: state.acceptedSeq,
        pending: undefined,
        seenTokens: state.seenTokens,
      })
    }
  }

  getAcceptedWatermark(sessionId: string): number {
    return this.watermarks.get(sessionId)?.acceptedSeq ?? -1
  }

  private getOrCreateWatermark(sessionId: string): SessionWatermarkState {
    let state = this.watermarks.get(sessionId)
    if (state === undefined) {
      state = { acceptedSeq: -1, pending: undefined, seenTokens: new Set() }
      this.watermarks.set(sessionId, state)
    }
    return state
  }
}
