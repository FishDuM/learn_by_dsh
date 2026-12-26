/**
 * 插件 2：命令总线能力 Seam（ctx.commands）
 *
 * 核心架构意义：
 * 所有命令执行都统一流经 `command/execute` waterfall 洋葱管道，
 * 因此日志审计、令牌桶限流、黑名单拦截、耗时监控都可以作为完全独立的中间件插件热插拔，
 * 无需修改命令总线或任何具体业务命令一行代码！
 */

import type { Disposer, MiniContext, PluginDefinition } from '../mini-cordis.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 单次命令调用的上下文快照，贯穿整条 `command/execute` waterfall 管道。
 */
export interface CommandInvocation {
  /** 解析后的命令名（输入按空白切分后的首个 token）。 */
  readonly name: string
  /** 除命令名外的参数数组。 */
  readonly args: readonly string[]
  /** 去除首尾空白后的原始命令行字符串，供黑名单关键词匹配或审计日志记录。 */
  readonly rawInput: string
  /** 调用方标识（默认 `'local-user'`）。 */
  readonly callerId: string
  /** 调用进入总线的 Unix 毫秒时间戳。 */
  readonly timestamp: number
}

/**
 * 命令执行统一结果结构。
 */
export interface CommandResult {
  /** 是否执行成功（被中间件拦截、命令不存在或 handler 抛异常时均为 `false`）。 */
  readonly ok: boolean
  /** 面向用户展示的输出文本或错误原因。 */
  readonly output: string
  /** 端到端执行耗时（毫秒）。 */
  readonly durationMs: number
  /** 若被安全/限流中间件短路拦截，记录拦截插件的决策者标识，便于快速排障。 */
  readonly blockedBy?: string
}

/**
 * 单个命令的定义契约。
 */
export interface CommandDefinition {
  /** 全局唯一的命令名（如 `'help'`、`'calc'`、`'sys:tree'`）。 */
  readonly name: string
  /** 命令简短说明，由 `help` 命令汇总展示。 */
  readonly description: string
  /** 可选的用法提示字符串。 */
  readonly usage?: string
  /** 命令实际执行函数；支持同步返回字符串或异步返回 Promise<string>。 */
  handler(args: readonly string[], inv: CommandInvocation): string | Promise<string>
}

/**
 * 挂载到 `ctx.commands` 的命令总线服务契约。
 */
export interface CommandBusService {
  /** 注册命令并绑定到 `scopeCtx`（缺省绑定到总线自身作用域）；作用域销毁时自动注销。 */
  register(def: CommandDefinition, scopeCtx?: MiniContext): Disposer
  /** 按命令名字典序返回当前所有已注册命令。 */
  list(): CommandDefinition[]
  /** 判断指定命令名是否已注册。 */
  has(name: string): boolean
  /** 解析原始输入并通过 `command/execute` waterfall 管道执行命令。 */
  execute(rawInput: string, callerId?: string): Promise<CommandResult>
}

/**
 * 创建命令总线插件定义。
 * 依赖 `logger` 服务以记录命令注册、卸载与执行结果审计日志。
 */
export function createCommandBusPlugin(): PluginDefinition {
  return {
    name: 'command-bus',
    inject: ['logger'],
    provides: ['commands'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 命令注册表：仅保存在本插件闭包内，外部只能通过服务契约受控读写
      const registry = new Map<string, CommandDefinition>()

      const service: CommandBusService = {
        register(def, scopeCtx) {
          // 1. 优先把清理逻辑绑定到调用方插件传入的作用域 `scopeCtx`，
          //    这样动态插件（如 greeting-ext）热卸载时它注册的命令会立刻随之注销
          const owner = scopeCtx ?? ctx
          if (registry.has(def.name)) {
            throw new Error(`命令 "${def.name}" 已注册，不能重复注册`)
          }
          registry.set(def.name, def)
          logger.debug('commands', `注册命令: ${def.name}`)
          // 2. 使用引用相等（=== def）防止陈旧 disposer 在热替换时误删同名新命令
          return owner.effect(() => {
            if (registry.get(def.name) === def) {
              registry.delete(def.name)
              logger.debug('commands', `卸载命令: ${def.name}`)
            }
          })
        },
        list: () => [...registry.values()].sort((a, b) => a.name.localeCompare(b.name)),
        has: (name) => registry.has(name),
        async execute(rawInput, callerId = 'local-user') {
          // 1. 清洗空白输入，避免空命令进入 waterfall 管道无谓消耗令牌桶配额
          const trimmed = rawInput.trim()
          if (!trimmed) {
            return { ok: false, output: '请输入有效命令（输入 help 查看列表）', durationMs: 0 }
          }
          // 2. 按连续空白分词，构建不可变调用上下文快照
          const tokens = trimmed.split(/\s+/)
          const name = tokens[0]!
          const args = tokens.slice(1)
          const inv: CommandInvocation = {
            name,
            args,
            rawInput: trimmed,
            callerId,
            timestamp: Date.now(),
          }
          const startedAt = Date.now()

          // 3. 将命令调用送入 `command/execute` waterfall 洋葱管道：
          //    外层可挂载任意数量的拦截/限流/监控中间件，最内层 `finalHandler` 负责真正分发命令
          const result = await ctx.waterfall<Promise<CommandResult> | CommandResult>(
            'command/execute',
            [inv],
            async (currentInv: CommandInvocation): Promise<CommandResult> => {
              const def = registry.get(currentInv.name)
              if (!def) {
                return {
                  ok: false,
                  output: `未知命令 "${currentInv.name}"，输入 help 查看可用命令。`,
                  durationMs: Date.now() - startedAt,
                }
              }
              try {
                // 统一 await 兼容同步与异步 handler，并在最内层捕获业务异常转化为结构化错误结果
                const output = await def.handler(currentInv.args, currentInv)
                return { ok: true, output, durationMs: Date.now() - startedAt }
              } catch (err) {
                return {
                  ok: false,
                  output: `命令执行异常: ${err instanceof Error ? err.message : String(err)}`,
                  durationMs: Date.now() - startedAt,
                }
              }
            },
          )

          // 4. 统一写入执行审计日志（包含调用者与可能的拦截者标识），方便事后溯源
          logger.info('commands', `执行 ${inv.name} => ok=${result.ok} (${result.durationMs}ms)`, {
            callerId,
            blockedBy: result.blockedBy,
          })
          return result
        },
      }

      // 向根上下文暴露 `commands` 服务能力 Seam
      ctx.provide('commands', service)
    },
  }
}
