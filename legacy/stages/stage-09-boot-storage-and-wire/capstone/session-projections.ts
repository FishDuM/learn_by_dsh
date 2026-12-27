/**
 * 阶段 9 核心模块 3：`ctx.sessionProjections` 同步折叠与缓存注册中心
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/projections.ts（同步状态折叠、引用一致性门控、错误隔离）
 * - packages/core/session/src/projection-cache.ts（基于 header 的快速缓存命中判定）
 *
 * 核心教学目标：
 * 1. 定义声明式 `ProjectionDefinition<K, S>`，将事件流纯函数折叠为可订阅视图。
 * 2. 严格执行 `Object.is` 引用相等检查：若 `apply()` 返回同一引用，绝不向下游广播变更。
 * 3. 故障隔离：单个投影单元在某个事件抛出异常时，状态冻结在异常前的 `seq`，
 *    并在 `meta[key].error = true` 上标红，不影响其他投影单元继续前进。
 * 4. `dispose()` 注销后，已发放的 `readerFor()` 读取器仍可安全读取最后一份快照，避免 UI 悬空崩溃。
 * 5. `summaryKeys()` 自动剔除 `wire.summary === false` 的投影键，减小列表接口载荷。
 * 6. `SessionProjectionCache.getProjectionsFromCache()` 返回显式 `hit | unknown` 状态，
 *    支持 `acceptLowerFormatVersion` 版本兼容开关。
 */

import type { PersistedSessionHeader, ProductionSessionEvent } from './production-persistence.ts'

// ===================== 1. 投影定义与句柄类型 =====================

/** 投影在线路协议层的可选元数据 */
export interface ProjectionWireOptions {
  /** 对应对外暴露的视图名 */
  readonly view: string
  /** 是否允许进入列表摘要载荷；设为 false 时会被 `summaryKeys()` 排除 */
  readonly summary?: boolean
}

/** 单个投影单元的声明式定义 */
export interface ProjectionDefinition<K extends string = string, S = unknown> {
  readonly key: K
  readonly stateVersion: number
  /** 根据会话头与继承事件数构造初始状态 */
  init(header: PersistedSessionHeader, inheritedEventCount: number): S
  /** 同步纯函数折叠单条事件；若无变化应返回原 `state` 引用以触发 `Object.is` 去重 */
  apply(state: S, event: ProductionSessionEvent): S
  readonly wire?: ProjectionWireOptions
}

/** 单个投影的运行时元信息 */
export interface ProjectionMeta {
  readonly stateVersion: number
  readonly asOfSeq: number
  readonly error?: boolean
  readonly errorMessage?: string
}

/** `getProjections()` 返回的统一快照 */
export interface ProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
  readonly meta: Record<string, ProjectionMeta>
  readonly error?: string
}

/** 投影目标会话的最小只读接口 */
export interface ProjectableSession {
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly events: readonly ProductionSessionEvent[]
}

/** 可读取的会话投影读取器（在注销后仍可安全读取最后快照） */
export interface ProjectionReader<S> {
  read(): S | undefined
  readonly key: string
}

/** 注册后返回给插件的句柄 */
export interface ProjectionHandle<S> {
  readonly key: string
  stateOf(session: ProjectableSession): S
  readerFor(session: ProjectableSession): ProjectionReader<S>
  dispose(): void
}

/** 投影变更监听回调 */
export type ProjectionChangeListener = (key: string, sessionId: string, asOfSeq: number, value: unknown) => void

interface RegisteredEntry {
  def: ProjectionDefinition<string, unknown>
  disposed: boolean
}

interface CachedCell {
  state: unknown
  asOfSeq: number
  error: boolean
  errorMessage?: string
  /** 用于在 `dispose()` 后继续向已有 reader 返回最后状态 */
  lastKnown: unknown
}

// ===================== 2. 同步投影注册中心 =====================

/**
 * `ctx.sessionProjections` 同步折叠注册中心。
 */
export class SessionProjectionRegistry {
  private readonly entries = new Map<string, RegisteredEntry>()
  /** 按 `sessionId -> key -> CachedCell` 维护增量折叠状态 */
  private readonly cells = new Map<string, Map<string, CachedCell>>()
  private readonly listeners = new Set<ProjectionChangeListener>()

  /** 订阅状态真正发生变化（`!Object.is(prev, next)`）的通知 */
  onChange(listener: ProjectionChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 注册一个投影单元，并返回包含 `stateOf` / `readerFor` / `dispose` 的句柄 */
  register<K extends string, S>(def: ProjectionDefinition<K, S>): ProjectionHandle<S> {
    if (this.entries.has(def.key)) {
      throw new Error(`投影键 "${def.key}" 已注册，禁止重复注册`)
    }
    const entry: RegisteredEntry = {
      def: def as unknown as ProjectionDefinition<string, unknown>,
      disposed: false,
    }
    this.entries.set(def.key, entry)

    const readerFor = (session: ProjectableSession): ProjectionReader<S> => {
      const sessionId = session.header.sessionId
      // 若注册仍活跃，先同步计算一次确保拿到最新值
      if (!entry.disposed) {
        this.evaluateSingle(entry.def, session)
      }
      return {
        key: def.key,
        read: () => {
          const cell = this.cells.get(sessionId)?.get(def.key)
          return (cell ? cell.lastKnown : undefined) as S | undefined
        },
      }
    }

    return {
      key: def.key,
      stateOf: (session: ProjectableSession): S => {
        const cell = this.evaluateSingle(entry.def, session)
        return cell.state as S
      },
      readerFor,
      dispose: () => {
        if (entry.disposed) return
        entry.disposed = true
        this.entries.delete(def.key)
        // 注意：有意保留 `this.cells` 中的 `lastKnown`，保证已有 reader 注销后仍可安全读取
      },
    }
  }

  /** 返回所有允许进入摘要列表载荷的投影键（排除 `wire.summary === false`） */
  summaryKeys(): string[] {
    const keys: string[] = []
    for (const [key, entry] of this.entries.entries()) {
      if (entry.def.wire?.summary === false) continue
      keys.push(key)
    }
    return keys
  }

  /** 批量获取会话投影快照；单单元异常不会阻塞其他投影 */
  getProjections(session: ProjectableSession, keys?: readonly string[]): ProjectionSnapshot {
    const targetKeys = keys ?? Array.from(this.entries.keys())
    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}
    let minAsOf = session.events.length > 0 ? session.events[session.events.length - 1]!.seq : 0
    const errors: string[] = []

    for (const key of targetKeys) {
      const entry = this.entries.get(key)
      if (!entry) continue
      const cell = this.evaluateSingle(entry.def, session)
      values[key] = cell.state
      meta[key] = {
        stateVersion: entry.def.stateVersion,
        asOfSeq: cell.asOfSeq,
        ...(cell.error ? { error: true, errorMessage: cell.errorMessage } : {}),
      }
      if (cell.asOfSeq < minAsOf) {
        minAsOf = cell.asOfSeq
      }
      if (cell.error) {
        errors.push(`${key}: ${cell.errorMessage ?? 'unknown error'}`)
      }
    }

    return {
      asOfSeq: minAsOf,
      values,
      meta,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    }
  }

  private getSessionCells(sessionId: string): Map<string, CachedCell> {
    let map = this.cells.get(sessionId)
    if (!map) {
      map = new Map()
      this.cells.set(sessionId, map)
    }
    return map
  }

  private evaluateSingle(def: ProjectionDefinition<string, unknown>, session: ProjectableSession): CachedCell {
    const sessionId = session.header.sessionId
    const sessionCells = this.getSessionCells(sessionId)
    let cell = sessionCells.get(def.key)

    if (!cell) {
      const initial = def.init(session.header, session.inheritedEventCount)
      cell = {
        state: initial,
        asOfSeq: 0,
        error: false,
        lastKnown: initial,
      }
      sessionCells.set(def.key, cell)
    }

    // 已经处于错误隔离态时，保持在出错前的 seq 不再继续前进
    if (cell.error) {
      return cell
    }

    for (const event of session.events) {
      if (event.seq <= cell.asOfSeq) continue
      try {
        const prev = cell.state
        const next = def.apply(prev, event)
        cell.asOfSeq = event.seq
        // 严格使用 Object.is 判断引用是否变化；未变化时绝不触发下游通知
        if (!Object.is(prev, next)) {
          cell.state = next
          cell.lastKnown = next
          for (const listener of this.listeners) {
            listener(def.key, sessionId, cell.asOfSeq, next)
          }
        }
      } catch (err) {
        cell.error = true
        cell.errorMessage = err instanceof Error ? err.message : String(err)
        break
      }
    }

    return cell
  }
}

// ===================== 3. 头部投影缓存判定器 =====================

/** 缓存查询选项 */
export interface ProjectionCacheQueryOptions {
  /** 是否允许命中低于当前注册版本号的历史格式缓存 */
  acceptLowerFormatVersion?: boolean
}

/** 显式缓存查询结果（绝不用 `null` 模糊表达未命中） */
export type ProjectionCacheLookupResult =
  | {
      readonly status: 'hit'
      readonly values: Record<string, unknown>
      readonly meta: Record<string, ProjectionMeta>
    }
  | {
      readonly status: 'unknown'
      readonly reason: string
    }

/**
 * 基于会话头部 `header.projectionCache` 的轻量缓存读取器。
 * 无需解压并重放正文事件，即可判定列表页所需的投影摘要是否命中。
 */
export class SessionProjectionCache {
  private readonly registry: SessionProjectionRegistry

  constructor(registry: SessionProjectionRegistry) {
    this.registry = registry
  }

  /**
   * 尝试直接从 `header` 读取投影缓存。
   */
  getProjectionsFromCache(
    header: PersistedSessionHeader,
    keys?: readonly string[],
    options: ProjectionCacheQueryOptions = {},
  ): ProjectionCacheLookupResult {
    const cache = header.projectionCache
    if (!cache) {
      return { status: 'unknown', reason: '会话头未携带 projectionCache' }
    }

    const targetKeys = keys ?? this.registry.summaryKeys()
    if (targetKeys.length === 0) {
      return { status: 'unknown', reason: '没有可查询的目标投影键' }
    }

    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}

    for (const key of targetKeys) {
      const entry = cache[key]
      if (!entry) {
        return { status: 'unknown', reason: `缓存缺少投影键 "${key}"` }
      }
      if (!options.acceptLowerFormatVersion && entry.stateVersion < 1) {
        return { status: 'unknown', reason: `投影键 "${key}" 版本过低 (v${entry.stateVersion})` }
      }
      if (header.formatVersion < 2 && !options.acceptLowerFormatVersion) {
        return {
          status: 'unknown',
          reason: `会话格式版本 v${header.formatVersion} 低于要求且未开启 acceptLowerFormatVersion`,
        }
      }
      values[key] = entry.value
      meta[key] = {
        stateVersion: entry.stateVersion,
        asOfSeq: entry.asOfSeq,
      }
    }

    return { status: 'hit', values, meta }
  }
}
