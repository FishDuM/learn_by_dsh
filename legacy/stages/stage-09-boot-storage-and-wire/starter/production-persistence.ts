/**
 * 阶段 9 Starter 骨架 2：压缩代际会话持久化与单写锁
 * 请按教程要求补全每个标有 TODO 的函数与方法实现。
 */

export type SessionId = string & { readonly __brand: 'SessionId' }
export type SessionPersistenceRevision = string & { readonly __brand: 'SessionPersistenceRevision' }
export type SessionFormatVersion = 0 | 1 | 2
export type SessionAccessMode = 'read' | 'write'

export class SessionAlreadyOwnedError extends Error {}
export class SessionReadOnlyError extends Error {}
export class SessionHandleClosedError extends Error {}
export class SessionFormatUnsupportedError extends Error {}
export class SessionPersistenceCorruptionError extends Error {}

export interface PersistedSessionHeader {
  readonly kind: 'session/header'
  readonly sessionId: SessionId
  readonly formatVersion: SessionFormatVersion
  readonly createdAt: string
  readonly inheritedEventCount: number
}

export interface ProductionSessionEvent {
  readonly seq: number
  readonly type: string
  readonly ts: string
  readonly data: unknown
}

export interface SessionHandle extends AsyncDisposable {
  readonly id: SessionId
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly access: SessionAccessMode
  read(offset?: number, length?: number): Promise<ProductionSessionEvent[]>
  append(events: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[]): Promise<ProductionSessionEvent[]>
  flush(): Promise<void>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export function asSessionId(_id: string): SessionId {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export function generationFileName(_version: SessionFormatVersion): string {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export class ProductionSessionStore {
  constructor(_options: { baseDir: string; batchWindowMs?: number }) {
    // 骨架构造函数
  }

  async open(_id: SessionId, _options: { access: SessionAccessMode; createIfMissing?: boolean }): Promise<SessionHandle> {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }

  stat(_id: SessionId): { id: SessionId; revision: SessionPersistenceRevision; header: PersistedSessionHeader } | null {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }

  list(): { id: SessionId; revision: SessionPersistenceRevision; header: PersistedSessionHeader }[] {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}
