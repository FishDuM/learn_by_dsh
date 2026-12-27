/**
 * 阶段 9 Starter 骨架 3：`ctx.sessionProjections` 同步折叠与缓存注册中心
 * 请按教程要求补全每个标有 TODO 的函数与方法实现。
 */

import type { PersistedSessionHeader, ProductionSessionEvent } from './production-persistence.ts'

export interface ProjectionDefinition<K extends string = string, S = unknown> {
  readonly key: K
  readonly stateVersion: number
  init(header: PersistedSessionHeader, inheritedEventCount: number): S
  apply(state: S, event: ProductionSessionEvent): S
  readonly wire?: { readonly view: string; readonly summary?: boolean }
}

export interface ProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
  readonly meta: Record<string, { stateVersion: number; asOfSeq: number; error?: boolean }>
  readonly error?: string
}

export interface ProjectableSession {
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly events: readonly ProductionSessionEvent[]
}

export interface ProjectionHandle<S> {
  readonly key: string
  stateOf(session: ProjectableSession): S
  readerFor(session: ProjectableSession): { key: string; read(): S | undefined }
  dispose(): void
}

export class SessionProjectionRegistry {
  register<K extends string, S>(_def: ProjectionDefinition<K, S>): ProjectionHandle<S> {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }

  summaryKeys(): string[] {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }

  getProjections(_session: ProjectableSession, _keys?: readonly string[]): ProjectionSnapshot {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}

export class SessionProjectionCache {
  constructor(_registry: SessionProjectionRegistry) {
    // 骨架构造函数
  }

  getProjectionsFromCache(
    _header: PersistedSessionHeader,
    _keys?: readonly string[],
    _options?: { acceptLowerFormatVersion?: boolean },
  ): { status: 'hit'; values: Record<string, unknown> } | { status: 'unknown'; reason: string } {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}
