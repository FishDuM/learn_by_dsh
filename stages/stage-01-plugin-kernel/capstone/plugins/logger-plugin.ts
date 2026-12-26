/**
 * 插件 1：结构化审计日志服务（ctx.logger）
 *
 * 职责与设计取舍：
 * - 为其他所有插件提供统一的日志能力 Seam，避免各插件散落硬编码 `console.log`；
 * - 使用固定容量环形缓冲（FIFO 淘汰最早记录）保存最近 N 条日志，防止长期运行内存无限增长；
 * - 支持运行期动态调整 `level` 阈值、可选同步落盘 JSONL 文件，并通过 `logger/record` 事件向外广播。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { PluginDefinition } from '../mini-cordis.ts'

/** 支持的四级日志严重程度，按从低到高排序为 `debug < info < warn < error`。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * 日志级别数值权重映射表。
 * 间隔取 10 是常见工程约定，方便未来在不改动现有级别的前提下插入中间级别。
 */
const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

/**
 * 单条结构化审计日志记录。
 */
export interface LogRecord {
  /** ISO-8601 UTC 时间戳字符串，便于跨时区排序与 JSONL 持久化。 */
  readonly time: string
  /** 本条记录的严重级别。 */
  readonly level: LogLevel
  /** 产生日志的模块或插件标识（如 `'commands'`、`'guard'`、`'hmr'`）。 */
  readonly source: string
  /** 人类可读的日志正文。 */
  readonly message: string
  /** 可选的结构化附加字段（如调用者 ID、拦截者标识 `blockedBy`）。 */
  readonly meta?: Record<string, unknown>
}

/**
 * 挂载到 `ctx.logger` 的公共服务接口契约。
 */
export interface LoggerService {
  /** 当前生效的最低输出级别；支持运行期动态读写切换。 */
  level: LogLevel
  /** 写入一条指定级别的日志记录。 */
  log(level: LogLevel, source: string, message: string, meta?: Record<string, unknown>): void
  /** `info` 级别便捷方法。 */
  info(source: string, message: string, meta?: Record<string, unknown>): void
  /** `warn` 级别便捷方法。 */
  warn(source: string, message: string, meta?: Record<string, unknown>): void
  /** `error` 级别便捷方法。 */
  error(source: string, message: string, meta?: Record<string, unknown>): void
  /** `debug` 级别便捷方法。 */
  debug(source: string, message: string, meta?: Record<string, unknown>): void
  /** 返回最近 `limit` 条日志记录（默认 20 条，至少 1 条）。 */
  recent(limit?: number): LogRecord[]
  /** 清空内存环形缓冲中的全部历史日志。 */
  clear(): void
}

/**
 * 日志插件初始化选项。
 */
export interface LoggerPluginOptions {
  /** 初始最低日志级别，默认为 `'info'`。 */
  readonly level?: LogLevel
  /** 内存环形缓冲保留的最大记录数，默认为 `200`。 */
  readonly maxEntries?: number
  /** 可选的 JSONL 追加落盘文件路径；省略则仅保留内存缓冲。 */
  readonly logFilePath?: string
  /** 是否静默控制台标准输出；默认 `true` 以避免干扰交互式命令行提示符或测试输出。 */
  readonly silent?: boolean
}

/**
 * 创建审计日志插件定义。
 *
 * @param options 日志级别、缓冲上限、落盘路径及控制台静默选项。
 * @returns 可挂载到 `MiniContext` 的插件定义对象。
 */
export function createLoggerPlugin(options: LoggerPluginOptions = {}): PluginDefinition {
  const maxEntries = options.maxEntries ?? 200
  const silent = options.silent ?? true

  return {
    name: 'logger-audit',
    provides: ['logger'],
    apply(ctx) {
      // 1. 初始化插件私有的环形缓冲与可变级别状态
      const buffer: LogRecord[] = []
      let currentLevel: LogLevel = options.level ?? 'info'

      // 2. 若配置了落盘路径，提前确保父目录存在（recursive: true 幂等无副作用）
      if (options.logFilePath) {
        fs.mkdirSync(path.dirname(path.resolve(options.logFilePath)), { recursive: true })
      }

      // 3. 构造并暴露 logger 服务契约对象
      const service: LoggerService = {
        get level() {
          return currentLevel
        },
        set level(next: LogLevel) {
          currentLevel = next
        },
        log(level, source, message, meta) {
          // 3a. 低于当前级别阈值的日志直接丢弃，节省序列化与 I/O 开销
          if (LEVEL_RANK[level] < LEVEL_RANK[currentLevel]) return
          const record: LogRecord = {
            time: new Date().toISOString(),
            level,
            source,
            message,
            // 仅在传入 meta 时才挂载该属性，保持 JSONL 输出整洁紧凑
            ...(meta ? { meta } : {}),
          }
          // 3b. 写入缓冲；超出上限时移除队首最旧记录
          buffer.push(record)
          if (buffer.length > maxEntries) buffer.shift()
          // 3c. 可选追加写入 JSONL 文件（每行一个独立 JSON 对象，便于流式分析）
          if (options.logFilePath) {
            fs.appendFileSync(path.resolve(options.logFilePath), `${JSON.stringify(record)}\n`, 'utf8')
          }
          // 3d. 非静默模式下同步打印到控制台
          if (!silent) {
            console.log(`[${level.toUpperCase()}][${source}] ${message}`)
          }
          // 3e. 同步广播给外部观测者（例如未来的指标统计或告警插件），不等待订阅方返回
          ctx.emit('logger/record', record)
        },
        info: (s, m, meta) => service.log('info', s, m, meta),
        warn: (s, m, meta) => service.log('warn', s, m, meta),
        error: (s, m, meta) => service.log('error', s, m, meta),
        debug: (s, m, meta) => service.log('debug', s, m, meta),
        // 使用 Math.max(1, limit) 防止传入 0 或负数时 `slice(-0)` 返回整份数组
        recent: (limit = 20) => buffer.slice(-Math.max(1, limit)),
        clear: () => {
          buffer.length = 0
        },
      }

      // 4. 向根上下文注册服务（随本插件作用域销毁而自动移除）并记录启动日志
      ctx.provide('logger', service)
      service.info('logger', `审计日志插件已启动 (level=${currentLevel}, maxEntries=${maxEntries})`)
    },
  }
}
