/**
 * 阶段 3 大作业模块：多模型 Token 计量、延迟遥测与预算熔断护栏（ctx.quotaMeter）
 *
 * 为什么必须使用 `{ prepend: true }` 挂载在最外层？
 * - 保证用户只发起 1 次请求时，即使内层触发重试或主备切换，计量器也只统计 1 次顶层请求；
 * - 保证超预算请求在进入 Retry / Failover / 真实适配器前就被立刻短路拒绝，避免继续产生费用！
 *
 * 核心功能：
 * - 发起请求前检查累计美元费用是否超出 `maxBudgetUsd`，超限立刻短路返回 `BUDGET_EXCEEDED`（且标为不可重试）；
 * - 流式转发过程中无侵入定格首字延迟 TTFT，流结束时记录总耗时、输入/输出 Token 与估算费用，供网关观测台展示！
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { LlmRequest, StreamChunk } from './llm-runtime.ts'

/** 单个模型的计费单价卡（单位：美元 / 百万 Tokens）。 */
export interface ModelRateCard {
  /** 输入（Prompt）每 1M Tokens 的单价（USD） */
  readonly inputPerMillion: number
  /** 输出（Completion）每 1M Tokens 的单价（USD） */
  readonly outputPerMillion: number
}

/** 单次请求完成后的遥测明细记录（用于定长最近列表与观测台表格）。 */
export interface RequestMetricEntry {
  /** ISO-8601 UTC 时间戳 */
  readonly time: string
  /** 实际请求的初始 provider */
  readonly provider: string
  /** 调用的模型名 */
  readonly model: string
  /** 是否未遭遇错误终态 */
  readonly ok: boolean
  /** 首字延迟 Time To First Token（ms）；若全程无可见输出则回退为总耗时 */
  readonly ttftMs: number
  /** 请求端到端总耗时（ms） */
  readonly totalMs: number
  /** 服务端返回的输入 Token 数（或被预算拦截时为 0） */
  readonly inputTokens: number
  /** 服务端返回的输出 Token 数（或被预算拦截时为 0） */
  readonly outputTokens: number
  /** 根据单价卡估算出的本次请求美元费用 */
  readonly costUsd: number
  /** 失败时的错误码（例如 'BUDGET_EXCEEDED' 或 'NETWORK_ERROR'） */
  readonly errorCode?: string
}

/** 暴露给观测台与 `/api/metrics` 的累计配额与延迟汇总快照。 */
export interface QuotaSummary {
  /** 累计处理的总请求数（含失败与超预算拦截） */
  readonly totalRequests: number
  /** 累计失败请求数 */
  readonly failedRequests: number
  /** 累计输入 Token 总量 */
  readonly totalInputTokens: number
  /** 累计输出 Token 总量 */
  readonly totalOutputTokens: number
  /** 累计估算总费用（USD） */
  readonly totalCostUsd: number
  /** 若配置了硬预算上限，返回上限金额（USD） */
  readonly maxBudgetUsd?: number
  /** 若配置了硬预算上限，返回剩余可用预算（USD，下限为 0） */
  readonly remainingBudgetUsd?: number
  /** 最近请求明细（倒序排列，最新请求在最前） */
  readonly recent: RequestMetricEntry[]
}

/** 配额计量插件配置项。 */
export interface QuotaMeterOptions {
  /** 可选：累计预算上限（USD）。超限后拒绝新请求 */
  readonly maxBudgetUsd?: number
  /** 最多保留多少条最近请求记录（默认 50，防止长期运行内存无限增长） */
  readonly maxRecentEntries?: number
  /** 可选：自定义各模型单价表（USD / 1M Tokens），覆盖默认表中的同名模型 */
  readonly rateCards?: Record<string, ModelRateCard>
}

/** 内置默认参考单价表（USD / 1M Tokens） */
const DEFAULT_RATES: Record<string, ModelRateCard> = {
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19 },
}

/** Token 计量、费用估算与预算守卫服务（挂载在 `ctx.quotaMeter`）。 */
export class QuotaMeterService {
  private readonly maxBudgetUsd?: number
  private readonly maxRecentEntries: number
  private readonly rateCards: Record<string, ModelRateCard>
  private totalRequests = 0
  private failedRequests = 0
  private totalInputTokens = 0
  private totalOutputTokens = 0
  private totalCostUsd = 0
  /** 定长最近请求明细列表（超出上限后淘汰最旧记录） */
  private readonly recent: RequestMetricEntry[] = []

  constructor(options: QuotaMeterOptions = {}) {
    this.maxBudgetUsd = options.maxBudgetUsd
    this.maxRecentEntries = options.maxRecentEntries ?? 50
    this.rateCards = { ...DEFAULT_RATES, ...(options.rateCards ?? {}) }
  }

  /** 判断累计费用是否已达到或超过预算上限；未配置上限时始终返回 `false`。 */
  isBudgetExceeded(): boolean {
    return this.maxBudgetUsd !== undefined && this.totalCostUsd >= this.maxBudgetUsd
  }

  /** 按模型单价卡估算单次请求的美元费用；未知模型回退使用 `deepseek-chat` 参考价。 */
  estimateCost(model: string, inputTokens: number, outputTokens: number): number {
    const rate = this.rateCards[model] ?? { inputPerMillion: 0.27, outputPerMillion: 1.1 }
    return (inputTokens / 1_000_000) * rate.inputPerMillion + (outputTokens / 1_000_000) * rate.outputPerMillion
  }

  /** 写入一条请求遥测记录并更新累计指标；超出 `maxRecentEntries` 时淘汰队首最旧记录。 */
  record(entry: Omit<RequestMetricEntry, 'costUsd'>): RequestMetricEntry {
    const costUsd = this.estimateCost(entry.model, entry.inputTokens, entry.outputTokens)
    const full: RequestMetricEntry = { ...entry, costUsd }
    this.totalRequests += 1
    if (!entry.ok) this.failedRequests += 1
    this.totalInputTokens += entry.inputTokens
    this.totalOutputTokens += entry.outputTokens
    this.totalCostUsd += costUsd
    this.recent.push(full)
    if (this.recent.length > this.maxRecentEntries) this.recent.shift()
    return full
  }

  /** 生成只读汇总快照，并将 `recent` 浅拷贝后倒序返回（防止外部修改内部数组）。 */
  summary(): QuotaSummary {
    return {
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalCostUsd: this.totalCostUsd,
      ...(this.maxBudgetUsd !== undefined
        ? {
            maxBudgetUsd: this.maxBudgetUsd,
            remainingBudgetUsd: Math.max(0, this.maxBudgetUsd - this.totalCostUsd),
          }
        : {}),
      recent: [...this.recent].reverse(),
    }
  }
}

/**
 * 创建配额计量与硬预算护栏插件。
 * 通过 `ctx.on('llm/stream', ..., { prepend: true })` 插到拦截链最外层，
 * 确保预算检查优先于重试与熔断切换执行，且真实测量端到端 TTFT 与总耗时。
 */
export function createQuotaMeterPlugin(options: QuotaMeterOptions = {}): PluginDefinition {
  return {
    name: 'llm-quota-meter',
    inject: ['llm'],
    provides: ['quotaMeter'],
    apply(ctx: MiniContext) {
      const meter = new QuotaMeterService(options)
      ctx.provide('quotaMeter', meter)

      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* meteredStream(): AsyncIterable<StreamChunk> {
            // 1. 硬预算守卫：若累计费用已达上限，立即记录拦截事件并短路返回不可重试错误
            if (meter.isBudgetExceeded()) {
              meter.record({
                time: new Date().toISOString(),
                provider: request.config.provider,
                model: request.config.model,
                ok: false,
                ttftMs: 0,
                totalMs: 0,
                inputTokens: 0,
                outputTokens: 0,
                errorCode: 'BUDGET_EXCEEDED',
              })
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: 'UNKNOWN',
                    message: `已超出网关预算上限 (\$${options.maxBudgetUsd?.toFixed(6)})，请求已短路拒绝`,
                    // 标记为不可重试，杜绝内层中间件因重试或切备继续消耗预算
                    retryable: false,
                  },
                },
              }
              return
            }

            // 2. 启动计时器并准备流式指标收集变量
            const startedAt = Date.now()
            let ttftMs = 0
            let inputTokens = 0
            let outputTokens = 0
            let ok = true
            let errorCode: string | undefined

            // 3. 零缓冲透传下游流：边转发 chunk 边记录首字延迟、usage 与终态错误
            for await (const chunk of next(request, signal)) {
              if (
                ttftMs === 0 &&
                (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')
              ) {
                // 首次收到任一可见 delta 时立刻定格 TTFT
                ttftMs = Date.now() - startedAt
              }
              if (chunk.type === 'usage') {
                // 优先捕获服务端权威返回的真实 Token 数
                inputTokens = chunk.usage.inputTokens
                outputTokens = chunk.usage.outputTokens
              }
              if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                ok = false
                errorCode = chunk.reason.failure.code
              }
              yield chunk
            }

            // 4. 流结束记账：写入总耗时与用量（若全程未收到可见输出，TTFT 回退为总耗时）
            const totalMs = Date.now() - startedAt
            meter.record({
              time: new Date().toISOString(),
              provider: request.config.provider,
              model: request.config.model,
              ok,
              ttftMs: ttftMs || totalMs,
              totalMs,
              inputTokens,
              outputTokens,
              ...(errorCode ? { errorCode } : {}),
            })
          }

          return meteredStream()
        },
        // prepend: true 是本插件的核心设计：确保位于 Retry 与 Failover 的最外层入口
        { prepend: true },
      )
    },
  }
}
