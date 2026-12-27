/**
 * 模型流式块封闭联合类型 `StreamChunk`、支持取消前缀保留的 `StreamAssembler` 与 `TokenMeter` 用量/成本统计器。
 */

export interface TokenUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly reasoningTokens?: number
  readonly cachedPromptTokens?: number
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'cancelled' | 'error'

/**
 * 封闭联合类型：所有适配器（OpenAI 兼容、Mock 等）统一输出此流式结构。
 */
export type StreamChunk =
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'reasoning_delta'; readonly text: string }
  | {
      readonly type: 'tool_call_delta'
      readonly index: number
      readonly id?: string
      readonly name?: string
      readonly argumentsDelta: string
    }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'finish'; readonly reason: FinishReason; readonly error?: string }

export interface AssembledToolCall {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly arguments: string
}

export interface AssembledStream {
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: readonly AssembledToolCall[]
  readonly usage: TokenUsage | undefined
  readonly finishReason: FinishReason | undefined
  readonly error: string | undefined
  readonly cancelled: boolean
}

interface MutableToolCall {
  index: number
  id: string
  name: string
  arguments: string
}

/**
 * 增量流式组装器。
 *
 * 取消前缀保留语义：一旦调用 `cancel()`，已收到的文本、推理过程和工具调用参数前缀会被冻结保留，
 * 后续到达的任何 delta 块都会被忽略，`finishReason` 固定为 `'cancelled'`。
 */
export class StreamAssembler {
  private text = ''
  private reasoning = ''
  private readonly toolCalls = new Map<number, MutableToolCall>()
  private usage: TokenUsage | undefined
  private finishReason: FinishReason | undefined
  private error: string | undefined
  private cancelled = false

  push(chunk: StreamChunk): void {
    if (this.cancelled) {
      return
    }

    switch (chunk.type) {
      case 'text_delta':
        this.text += chunk.text
        break
      case 'reasoning_delta':
        this.reasoning += chunk.text
        break
      case 'tool_call_delta': {
        let existing = this.toolCalls.get(chunk.index)
        if (existing === undefined) {
          existing = {
            index: chunk.index,
            id: chunk.id ?? `call_${chunk.index}`,
            name: chunk.name ?? '',
            arguments: '',
          }
          this.toolCalls.set(chunk.index, existing)
        } else {
          if (chunk.id !== undefined) existing.id = chunk.id
          if (chunk.name !== undefined) existing.name += chunk.name
        }
        existing.arguments += chunk.argumentsDelta
        break
      }
      case 'usage':
        this.usage = { ...chunk.usage }
        break
      case 'finish':
        this.finishReason = chunk.reason
        if (chunk.error !== undefined) {
          this.error = chunk.error
        }
        if (chunk.reason === 'cancelled') {
          this.cancelled = true
        }
        break
    }
  }

  /**
   * 取消当前流式接收，保留此前已经累积的全部前缀内容。
   */
  cancel(): AssembledStream {
    if (!this.cancelled) {
      this.cancelled = true
      this.finishReason = 'cancelled'
    }
    return this.snapshot()
  }

  snapshot(): AssembledStream {
    const orderedCalls = Array.from(this.toolCalls.values())
      .sort((a, b) => a.index - b.index)
      .map((tc) => Object.freeze({ ...tc }))

    return Object.freeze({
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: Object.freeze(orderedCalls),
      usage: this.usage !== undefined ? Object.freeze({ ...this.usage }) : undefined,
      finishReason: this.finishReason,
      error: this.error,
      cancelled: this.cancelled,
    })
  }
}

// ---------------------------------------------------------------------------
// TokenMeter 用量与成本统计器
// ---------------------------------------------------------------------------

/** 单模型价格配置（单位：美元 / 百万 Token）。 */
export interface ModelPricing {
  readonly inputPerMillion: number
  readonly cachedInputPerMillion?: number
  readonly outputPerMillion: number
}

export interface UsageBucket {
  readonly calls: number
  readonly promptTokens: number
  readonly cachedPromptTokens: number
  readonly completionTokens: number
  readonly reasoningTokens: number
  readonly estimatedCostUsd: number
}

export interface TokenMeterSummary extends UsageBucket {
  readonly byModel: Record<string, UsageBucket>
}

interface MutableBucket {
  calls: number
  promptTokens: number
  cachedPromptTokens: number
  completionTokens: number
  reasoningTokens: number
  estimatedCostUsd: number
}

const DEFAULT_PRICING: Record<string, ModelPricing> = {
  'deepseek-chat': { inputPerMillion: 0.27, cachedInputPerMillion: 0.07, outputPerMillion: 1.1 },
  'deepseek-reasoner': { inputPerMillion: 0.55, cachedInputPerMillion: 0.14, outputPerMillion: 2.19 },
}

/**
 * 跨调用、跨模型的 Token 与成本计量器。
 */
export class TokenMeter {
  private readonly pricing = new Map<string, ModelPricing>()
  private readonly buckets = new Map<string, MutableBucket>()

  constructor(customPricing?: Record<string, ModelPricing>) {
    for (const [model, price] of Object.entries(DEFAULT_PRICING)) {
      this.pricing.set(model, price)
    }
    if (customPricing !== undefined) {
      for (const [model, price] of Object.entries(customPricing)) {
        this.pricing.set(model, price)
      }
    }
  }

  setPricing(model: string, price: ModelPricing): void {
    this.pricing.set(model, price)
  }

  computeCost(model: string, usage: TokenUsage): number {
    const price = this.pricing.get(model)
    if (price === undefined) return 0
    const cached = Math.min(usage.cachedPromptTokens ?? 0, usage.promptTokens)
    const uncached = Math.max(0, usage.promptTokens - cached)
    const cachedRate = price.cachedInputPerMillion ?? price.inputPerMillion
    const outputTotal = usage.completionTokens + (usage.reasoningTokens ?? 0)
    return (
      (uncached * price.inputPerMillion +
        cached * cachedRate +
        outputTotal * price.outputPerMillion) /
      1_000_000
    )
  }

  record(model: string, usage: TokenUsage): UsageBucket {
    let bucket = this.buckets.get(model)
    if (bucket === undefined) {
      bucket = {
        calls: 0,
        promptTokens: 0,
        cachedPromptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        estimatedCostUsd: 0,
      }
      this.buckets.set(model, bucket)
    }

    const cost = this.computeCost(model, usage)
    bucket.calls += 1
    bucket.promptTokens += usage.promptTokens
    bucket.cachedPromptTokens += usage.cachedPromptTokens ?? 0
    bucket.completionTokens += usage.completionTokens
    bucket.reasoningTokens += usage.reasoningTokens ?? 0
    bucket.estimatedCostUsd += cost

    return { ...bucket }
  }

  getByModel(model: string): UsageBucket | undefined {
    const bucket = this.buckets.get(model)
    return bucket !== undefined ? { ...bucket } : undefined
  }

  getSummary(): TokenMeterSummary {
    const byModel: Record<string, UsageBucket> = {}
    let calls = 0
    let promptTokens = 0
    let cachedPromptTokens = 0
    let completionTokens = 0
    let reasoningTokens = 0
    let estimatedCostUsd = 0

    for (const [model, b] of this.buckets.entries()) {
      byModel[model] = { ...b }
      calls += b.calls
      promptTokens += b.promptTokens
      cachedPromptTokens += b.cachedPromptTokens
      completionTokens += b.completionTokens
      reasoningTokens += b.reasoningTokens
      estimatedCostUsd += b.estimatedCostUsd
    }

    return {
      calls,
      promptTokens,
      cachedPromptTokens,
      completionTokens,
      reasoningTokens,
      estimatedCostUsd,
      byModel,
    }
  }

  reset(): void {
    this.buckets.clear()
  }
}
