/**
 * 阶段 3 大作业模块：三态熔断器（Circuit Breaker）与多路由故障转移（Failover）中间件
 *
 * 为什么光靠重试不够？
 * 当主路由出现持续宕机时，无限重试会制造“重试风暴”，让每个用户都干等到超时。
 * 三态熔断器在检测到连续故障后迅速跳闸，配合 Failover 自动将流量切换至健康备路由。
 *
 * 状态机：
 * - CLOSED（闭合）：正常放行主路由；连续失败次数达到 `failureThreshold` 时跳闸进入 OPEN。
 * - OPEN（断开）：冷却期 `cooldownMs` 内直接短路跳过故障主路由，秒切备用路由（Failover）！
 * - HALF_OPEN（半开）：冷却期到期后放行探活请求；若成功则归位 CLOSED，失败则重新进入 OPEN。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { LlmFailure, LlmRequest, StreamChunk } from './llm-runtime.ts'

/** 熔断器三态枚举：闭合(正常) / 断开(短路跳过) / 半开(冷却结束等待探活) */
export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

/** 供观测台与 `/api/metrics` 展示的单路由熔断器只读快照。 */
export interface BreakerSnapshot {
  /** 路由对应的 provider 名称 */
  readonly provider: string
  /** 当前所处状态（若冷却期已到，读取快照时会自动推进到 HALF_OPEN） */
  readonly state: BreakerState
  /** 当前连续失败次数（一次成功即清零） */
  readonly consecutiveFailures: number
  /** 历史累计跳闸进入 OPEN 的总次数 */
  readonly totalTrips: number
  /** 最近一次失败原因摘要（可选） */
  readonly lastFailure?: string
  /** 仅在 OPEN 状态下存在：预计结束冷却、可重新探活的时间戳（ms） */
  readonly nextRetryAt?: number
}

/** 主备故障转移路由规则。 */
export interface FailoverRouteRule {
  /** 首选主路由 provider */
  readonly primary: string
  /** 按优先级顺序尝试的备用路由列表 */
  readonly fallbacks: readonly string[]
}

/** 熔断器与 Failover 插件配置项。 */
export interface CircuitBreakerOptions {
  /** 连续失败多少次后熔断（默认 2） */
  readonly failureThreshold?: number
  /** 熔断后冷却时间毫秒数（默认 10_000） */
  readonly cooldownMs?: number
  /** 主备路由映射表 */
  readonly routes?: readonly FailoverRouteRule[]
}

/**
 * 单个 provider 的三态熔断器状态机。
 * 所有时间相关方法都支持显式传入 `now = Date.now()`，便于单元测试用固定时间戳在 1ms 内验证完整状态流转。
 */
export class ProviderCircuitBreaker {
  readonly provider: string
  /** 连续失败阈值：在 CLOSED 状态下达到该值即跳闸进入 OPEN */
  private readonly failureThreshold: number
  /** 冷却时长（毫秒）：在 OPEN 状态下经过该时间后转入 HALF_OPEN 探活 */
  private readonly cooldownMs: number
  /** 当前熔断器状态 */
  private state: BreakerState = 'CLOSED'
  /** 连续失败计数器（任意一次成功请求都会归零） */
  private consecutiveFailures = 0
  /** 最近一次跳闸进入 OPEN 的时间戳（ms） */
  private openedAt = 0
  /** 历史累计跳闸总次数，用于运维告警与观测统计 */
  private totalTrips = 0
  /** 最近一次失败原因描述 */
  private lastFailure?: string

  constructor(provider: string, failureThreshold = 2, cooldownMs = 10_000) {
    this.provider = provider
    this.failureThreshold = failureThreshold
    this.cooldownMs = cooldownMs
  }

  /**
   * 判断当前时刻是否允许向该 provider 发起请求。
   * 状态转换副作用：当处于 `OPEN` 且冷却期已过时，会自动推进到 `HALF_OPEN` 并返回 `true`。
   */
  canAttempt(now = Date.now()): boolean {
    // CLOSED：正常健康状态，直接放行
    if (this.state === 'CLOSED') return true
    // OPEN：检查是否熬过冷却期；未满则短路拒绝，已满则进入 HALF_OPEN 放行探活
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this.cooldownMs) {
        this.state = 'HALF_OPEN'
        return true
      }
      return false
    }
    // HALF_OPEN：允许当前探活请求
    return true
  }

  /** 记录一次成功响应：清零连续失败计数，并将状态恢复为 `CLOSED`。 */
  recordSuccess(): void {
    this.consecutiveFailures = 0
    this.state = 'CLOSED'
  }

  /**
   * 记录一次失败响应并按规则推进状态机。
   * - `HALF_OPEN` 下探活失败只需 1 次就会立即重新跳闸回 `OPEN` 并重置冷却计时；
   * - `CLOSED` 下连续失败达到 `failureThreshold` 时跳闸进入 `OPEN`。
   */
  recordFailure(reason: string, now = Date.now()): void {
    this.lastFailure = reason
    this.consecutiveFailures += 1
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN'
      this.openedAt = now
      this.totalTrips += 1
    }
  }

  /** 导出当前熔断器的只读状态快照（若冷却期已过会先同步推进至 `HALF_OPEN`）。 */
  snapshot(now = Date.now()): BreakerSnapshot {
    if (this.state === 'OPEN' && now - this.openedAt >= this.cooldownMs) {
      this.state = 'HALF_OPEN'
    }
    return {
      provider: this.provider,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalTrips: this.totalTrips,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
      ...(this.state === 'OPEN' ? { nextRetryAt: this.openedAt + this.cooldownMs } : {}),
    }
  }
}

/**
 * 熔断与多路由转移管理服务（挂载在 `ctx.circuitBreaker`）。
 * 负责维护每个 provider 独立的熔断器实例，以及 `primary -> fallbacks` 候选路由表。
 */
export class FailoverCircuitBreakerService {
  private readonly breakers = new Map<string, ProviderCircuitBreaker>()
  private readonly routeMap = new Map<string, readonly string[]>()
  private readonly failureThreshold: number
  private readonly cooldownMs: number

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 2
    this.cooldownMs = options.cooldownMs ?? 10_000
    for (const rule of options.routes ?? []) {
      // 复制数组以避免调用方后续修改外部数组影响内部路由表
      this.routeMap.set(rule.primary, [...rule.fallbacks])
    }
  }

  /** 动态注册或更新某个主路由对应的备用路由列表。 */
  registerRoute(primary: string, fallbacks: readonly string[]): void {
    this.routeMap.set(primary, [...fallbacks])
  }

  /** 懒加载获取指定 provider 的熔断器实例（首次访问时自动按全局默认阈值创建）。 */
  breakerFor(provider: string): ProviderCircuitBreaker {
    let b = this.breakers.get(provider)
    if (!b) {
      b = new ProviderCircuitBreaker(provider, this.failureThreshold, this.cooldownMs)
      this.breakers.set(provider, b)
    }
    return b
  }

  /** 返回按尝试优先级排列的候选路由列表：`[primary, ...fallbacks]`。 */
  candidatesFor(primary: string): string[] {
    return [primary, ...(this.routeMap.get(primary) ?? [])]
  }

  /** 返回所有已创建熔断器的实时状态快照数组，供观测台展示。 */
  snapshots(): BreakerSnapshot[] {
    return [...this.breakers.values()].map((b) => b.snapshot())
  }
}

/**
 * 创建三态熔断器与自动 Failover 插件，挂载在 `llm/stream` waterfall 上。
 *
 * 推荐挂载顺序（从内到外）：
 * `Retry`（内层，贴近单路由应对瞬时抖动） -> `FailoverCircuitBreaker`（中层，负责跳闸切备） -> `QuotaMeter`（最外层 `prepend: true`，守住总预算与全局 TTFT）。
 *
 * 安全不变式：
 * - 切备路由时使用浅拷贝创建 `routedReq`，绝不原地篡改调用方传入的只读 `request` 对象；
 * - 仅在尚未发出任何可见 delta（`emittedVisible === false`）时才允许切换到备路由。
 */
export function createFailoverCircuitBreakerPlugin(options: CircuitBreakerOptions = {}): PluginDefinition {
  return {
    name: 'llm-failover-circuit-breaker',
    inject: ['llm'],
    provides: ['circuitBreaker'],
    apply(ctx: MiniContext) {
      const svc = new FailoverCircuitBreakerService(options)
      ctx.provide('circuitBreaker', svc)

      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* guardedStream(): AsyncIterable<StreamChunk> {
            // 1. 生成有序候选路由列表：主路由优先，备用路由依次兜底
            const candidates = svc.candidatesFor(request.config.provider)
            let lastFailure: LlmFailure | null = null

            for (const candidateProvider of candidates) {
              const breaker = svc.breakerFor(candidateProvider)
              // 2. 若该候选路由正处于熔断 OPEN 且未过冷却期，直接跳过并发出观测事件
              if (!breaker.canAttempt()) {
                ctx.emit('llm/breaker-skip', { provider: candidateProvider, state: breaker.snapshot().state })
                continue
              }

              // 3. 不可变路由改写：仅在切换至备用路由时浅拷贝 config.provider，保留原 request 纯净
              const routedReq: LlmRequest =
                candidateProvider === request.config.provider
                  ? request
                  : { ...request, config: { ...request.config, provider: candidateProvider } }

              const buffered: StreamChunk[] = []
              let emittedVisible = false
              let failed: LlmFailure | null = null

              // 4. 调用下游（Retry + 真实适配器），缓冲分片并检测是否报错
              for await (const chunk of next(routedReq, signal)) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                  failed = chunk.reason.failure
                  break
                }
                if (
                  chunk.type === 'text-delta' ||
                  chunk.type === 'reasoning-delta' ||
                  chunk.type === 'tool-call-delta'
                ) {
                  emittedVisible = true
                }
                buffered.push(chunk)
              }

              // 5. 若当前路由成功完成：通知熔断器恢复健康（清零失败计数 / 回到 CLOSED）
              if (!failed) {
                breaker.recordSuccess()
                if (candidateProvider !== request.config.provider) {
                  ctx.emit('llm/failover', { from: request.config.provider, to: candidateProvider })
                }
                for (const c of buffered) yield c
                return
              }

              // 6. 当前路由失败：记录失败次数（可能触发熔断跳闸 OPEN）
              //    只有尚未吐出可见内容前出错才安全切换到备路由（防止用户看到拼接混乱的半截回复！）
              breaker.recordFailure(`${failed.code}: ${failed.message}`)
              lastFailure = failed
              if (emittedVisible) {
                for (const c of buffered) yield c
                yield { type: 'finish', reason: { kind: 'error', failure: failed } }
                return
              }
            }

            // 7. 所有候选路由均失败或均处于 OPEN 熔断状态：返回最后一次错误或合成全部熔断错误
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: lastFailure ?? {
                  code: 'NETWORK_ERROR',
                  message: `所有候选路由均处于熔断 OPEN 状态: [${candidates.join(', ')}]`,
                  retryable: false,
                },
              },
            }
          }

          return guardedStream()
        },
      )
    },
  }
}
