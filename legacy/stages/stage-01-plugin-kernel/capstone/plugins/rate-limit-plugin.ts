/**
 * 插件 3：令牌桶限流 + 敏感命令黑名单安全中间件
 *
 * 架构亮点：
 * - 完全通过 `command/execute` waterfall 无侵入挂载，不耦合命令总线内部实现；
 * - 使用 `{ prepend: true }` 抢占中间件队首，即便热加载进来也能守住最外层安全防线；
 * - 卸载本插件后，限流与黑名单策略立即失效，且父作用域节点与监听器零残留。
 */

import type { PluginDefinition } from '../mini-cordis.ts'
import type { CommandInvocation, CommandResult } from './command-bus-plugin.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 限流与安全守卫插件的可配置参数。
 */
export interface RateLimitOptions {
  /** 桶容量（允许瞬时突发通过的最大请求数），默认 `5`。 */
  readonly capacity?: number
  /** 每秒连续补充的令牌数，决定稳态吞吐上限，默认 `2`。 */
  readonly refillPerSec?: number
  /** 黑名单敏感关键词列表；不区分大小写子串匹配，命中即最高优先级短路拒绝。 */
  readonly blockedKeywords?: readonly string[]
}

/**
 * 创建令牌桶限流与敏感关键词黑名单安全插件。
 * 依赖 `commands`（确认管道语义存在）与 `logger`（记录安全拦截审计日志）。
 */
export function createRateLimitPlugin(options: RateLimitOptions = {}): PluginDefinition {
  const capacity = options.capacity ?? 5
  const refillPerSec = options.refillPerSec ?? 2
  const blockedKeywords = options.blockedKeywords ?? ['rm -rf', 'shutdown', 'drop table']

  return {
    name: 'rate-limit-guard',
    inject: ['commands', 'logger'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 初始化令牌桶为满桶状态，允许启动后的首批合理突发请求
      let tokens = capacity
      let lastRefillAt = Date.now()

      /**
       * 惰性令牌补充：仅在请求到达时按时间差计算应补充的令牌数，
       * 无需维护 `setInterval` 后台定时器，既精准又彻底避免定时器泄漏！
       */
      const refill = (): void => {
        const now = Date.now()
        // 使用 Math.max(0, ...) 防御系统时钟回拨产生负时间差
        const elapsedSec = Math.max(0, (now - lastRefillAt) / 1000)
        tokens = Math.min(capacity, tokens + elapsedSec * refillPerSec)
        lastRefillAt = now
      }

      ctx.on(
        'command/execute',
        (inv: CommandInvocation, next: () => Promise<CommandResult> | CommandResult) => {
          // 1. 黑名单短路拦截（优先级最高，在扣减令牌之前检查，不让恶意探测耗尽正常配额）
          const lower = inv.rawInput.toLowerCase()
          for (const kw of blockedKeywords) {
            if (lower.includes(kw.toLowerCase())) {
              logger.warn('guard', `拦截危险命令: "${inv.rawInput}" (命中 "${kw}")`)
              // 故意不调用 next()，下游命令处理器完全不会被触发，并标记 blockedBy 便于溯源
              return {
                ok: false,
                output: `🛡️ [安全拦截] 命令包含受限关键词 "${kw}"，已被拒绝执行。`,
                durationMs: 0,
                blockedBy: 'rate-limit-guard:blacklist',
              }
            }
          }

          // 2. 系统诊断类命令豁免限流，保证管理员在故障或高负载下始终可查看 help / sys:* 状态
          if (inv.name === 'help' || inv.name.startsWith('sys:')) {
            return next()
          }

          // 3. 令牌桶限流检查：先按流逝时间补齐令牌，不足 1 个则直接短路拒绝
          refill()
          if (tokens < 1) {
            logger.warn('guard', `命令触发限流: "${inv.name}" (剩余令牌=${tokens.toFixed(2)})`)
            return {
              ok: false,
              output: `⏳ [限流保护] 请求过于频繁（容量=${capacity}, 速率=${refillPerSec}/s），请稍后重试。`,
              durationMs: 0,
              blockedBy: 'rate-limit-guard:token-bucket',
            }
          }
          // 4. 扣减 1 个令牌并调用 next() 放行至下游中间件或命令核心处理器
          tokens -= 1
          return next()
        },
        // 抢占队首：确保安全护栏始终位于其他常规中间件之前
        { prepend: true },
      )

      logger.info('guard', `限流与安全守卫已挂载 (capacity=${capacity}, refill=${refillPerSec}/s)`)
    },
  }
}
