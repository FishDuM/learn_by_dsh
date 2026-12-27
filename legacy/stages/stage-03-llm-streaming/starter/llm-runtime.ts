/**
 * 阶段 3 练习骨架：LLM 流式协议与适配器层 (LLM Seam)
 *
 * 使用方法：
 * 1. 运行 `pnpm test:starter stages/stage-03-llm-streaming/starter/starter.test.ts` 看到红灯；
 * 2. 按各函数/类的中文 TODO 步骤实现 `assembleStream`、`LlmRuntime`、`createLlmRetryPlugin`、`MockLlmAdapter` 等；
 * 3. 卡住时可对照参考实现 `../capstone/llm-runtime.ts`。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ContentBlock, Message, TokenUsage } from '../../stage-02-session-log/capstone/session-engine.ts'

// ===================== 1. 协议与类型定义 =====================

export interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface LlmCallConfig {
  readonly provider: string
  readonly model: string
  readonly temperature?: number
  readonly maxTokens?: number
}

export interface LlmRequest {
  readonly config: LlmCallConfig
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
}

export interface LlmFailure {
  readonly code: 'RATE_LIMIT' | 'NETWORK_ERROR' | 'CONTEXT_OVERFLOW' | 'AUTH_ERROR' | 'NO_ADAPTER' | 'ABORTED' | 'UNKNOWN'
  readonly message: string
  readonly status?: number
  readonly retryable: boolean
  readonly retryAfterMs?: number
}

export type FinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'error'; readonly failure: LlmFailure }
  | { readonly kind: 'aborted'; readonly failure: LlmFailure }

export type StreamChunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: ContentBlock['type'] }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | {
      readonly type: 'tool-call-delta'
      readonly index: number
      readonly id: string
      readonly name?: string
      readonly argumentsDelta: string
    }
  | { readonly type: 'block-end'; readonly index: number; readonly block: ContentBlock }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'finish'; readonly reason: FinishReason }

export interface LlmAdapter {
  readonly provider: string
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>
}

export interface AssembledResponse {
  readonly blocks: ContentBlock[]
  readonly usage?: TokenUsage
  readonly finishReason: FinishReason
  readonly rawChunks: StreamChunk[]
}

// ===================== 2. StreamAssembler（流组装器） =====================

/**
 * 消费 `AsyncIterable<StreamChunk>`，把零碎的 delta 组装为完整的 `ContentBlock[]`。
 *
 * TODO 实现步骤：
 * 1. 维护 `completed = new Map<number, ContentBlock>()` 与 `partials` 草稿表；
 * 2. 逐帧将 `chunk` 推入 `rawChunks` 并调用可选回调 `onChunk?.(chunk)`；
 * 3. `switch (chunk.type)` 分别处理 `block-start`、`text-delta`、`reasoning-delta`、`tool-call-delta`、
 *    `block-end`（写入 `completed` 并从 `partials` 删除）、`usage`、`finish`；
 * 4. 流结束后遍历仍未闭合的 `partials`：保留非空 `text`/`reasoning` 前缀，丢弃残缺 `tool-call`；
 * 5. 按 `index` 数值升序排列返回 `{ blocks, usage, finishReason, rawChunks }`。
 */
export async function assembleStream(
  stream: AsyncIterable<StreamChunk>,
  onChunk?: (chunk: StreamChunk) => void,
): Promise<AssembledResponse> {
  void stream
  void onChunk
  throw new Error('TODO: 请按阶段 3 教程完成实现')
}

// ===================== 3. LlmRuntime（提供 ctx.llm 服务） =====================

/**
 * LLM 运行时服务（挂载在 `ctx.llm`）。
 *
 * TODO 实现步骤：
 * 1. `registerAdapter(adapter)`：禁止重复注册同名 `provider`，并通过 `ctx.effect()` 自动清理；
 * 2. `hasAdapter(provider)`：判断注册表中是否存在目标适配器；
 * 3. `stream(request, signal)`：同步通过 `ctx.waterfall('llm/stream', [request, signal], ...)` 返回 `AsyncIterable<StreamChunk>`；
 * 4. 最内层 `dispatchToAdapter()` 将缺失适配器、取消信号与未捕获异常统一收敛为 `finish(error|aborted)`。
 */
export class LlmRuntime {
  constructor(ctx: MiniContext) {
    void ctx
  }

  registerAdapter(adapter: LlmAdapter): Disposer {
    void adapter
    throw new Error('TODO: 请按阶段 3 教程完成实现')
  }

  hasAdapter(provider: string): boolean {
    void provider
    throw new Error('TODO: 请按阶段 3 教程完成实现')
  }

  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    void request
    void signal
    throw new Error('TODO: 请按阶段 3 教程完成实现')
  }
}

export function createLlmRuntimePlugin(): PluginDefinition {
  throw new Error('TODO: 请按阶段 3 教程完成实现')
}

// ===================== 4. 重试中间件插件 =====================

export interface RetryOptions {
  maxRetries?: number
  baseDelayMs?: number
}

/**
 * 创建自动重试中间件插件，通过 `llm/stream` waterfall 零侵入挂载。
 *
 * TODO 实现步骤：
 * 1. 声明 `inject: ['llm']` 并监听 `'llm/stream'`；
 * 2. 在 `while (true)` 重试循环中缓冲下游 chunk；
 * 3. 一旦收到 `text-delta` / `reasoning-delta` / `tool-call-delta` 置 `emittedAnyVisible = true`；
 * 4. 仅当 `retryableFailure && !emittedAnyVisible && attempt < maxRetries && !signal?.aborted` 时，
 *    广播 `llm/retry` 并退避重试，否则原样释放缓冲的 chunk 与终态。
 */
export function createLlmRetryPlugin(options: RetryOptions = {}): PluginDefinition {
  void options
  throw new Error('TODO: 请按阶段 3 教程完成实现')
}

// ===================== 5. 内置适配器 A：MockLlmAdapter =====================

export interface MockScriptedTurn {
  reasoning?: string
  text?: string
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  failWith?: LlmFailure
  chunkDelayMs?: number
}

export type MockResponder = (request: LlmRequest, callIndex: number) => MockScriptedTurn

/**
 * 内置离线 Mock 适配器：无需 API Key 即可完整模拟 `StreamChunk` 生命周期。
 *
 * TODO 实现步骤：
 * 1. 每次调用递增 `callIndex` 并调用 `responder(request, callIndex++)` 获取剧本；
 * 2. 若 `turn.failWith` 存在，直接 yield `{ type: 'finish', reason: { kind: 'error', failure: turn.failWith } }`；
 * 3. 依次流式输出 `reasoning`、`text` 与 `toolCalls`（每块包含 `block-start` -> deltas -> `block-end`）；
 * 4. 最后 yield `usage` 与 `finish`（有 toolCalls 时为 `{ kind: 'tool-calls' }`，否则 `{ kind: 'stop' }`）。
 */
export class MockLlmAdapter implements LlmAdapter {
  readonly provider: string

  constructor(responder: MockResponder, provider = 'mock') {
    this.provider = provider
    void responder
  }

  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    void request
    void signal
    throw new Error('TODO: 请按阶段 3 教程完成实现')
  }
}

// ===================== 6. 内置适配器 B：OpenAICompatibleAdapter =====================

export interface OpenAICompatibleOptions {
  provider?: string
  apiKey: string
  baseUrl?: string
}

export class OpenAICompatibleAdapter implements LlmAdapter {
  readonly provider: string

  constructor(options: OpenAICompatibleOptions) {
    this.provider = options.provider ?? 'deepseek'
    void options
  }

  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    void request
    void signal
    throw new Error('TODO: 请按阶段 3 教程完成实现')
  }
}

/** 启发式估算消息历史的 Token 数量。 */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  void messages
  throw new Error('TODO: 请按阶段 3 教程完成实现')
}
