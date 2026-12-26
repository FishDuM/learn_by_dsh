/**
 * Stage 11 Starter · Typert RPC 网关与会话状态骨架（TDD 练习）
 */

export interface TypertLookupMap {}
export interface TypertContextMap {}

export interface TypertLookupDeclaration {
  name: string
  wireKey: string
  description?: string
}

export type RuntimeValidator<T> = (value: unknown) => value is T

export interface RemoteStream<Out = unknown, In = unknown> {
  readonly streamId: string
  readonly generation: number
  onData: (listener: (frame: Out) => void) => () => void
  send: (frame: In) => Promise<void>
  close: () => void
}

export interface InvocationDescriptor<Args = unknown, Result = unknown> {
  name: string
  mode: 'unary' | 'stream'
  validateArgs: RuntimeValidator<Args>
  handler: (args: Args, ctx: { signal: AbortSignal; generation: number }) => Promise<Result> | Result
}

export class TypertRegistry {
  declareLookup(_decl: TypertLookupDeclaration): void {
    throw new Error('TODO: implement TypertRegistry.declareLookup')
  }

  registerResolver(_name: string, _resolver: () => unknown): () => void {
    throw new Error('TODO: implement TypertRegistry.registerResolver')
  }

  hasDeclaration(_name: string): boolean {
    throw new Error('TODO: implement TypertRegistry.hasDeclaration')
  }

  hasResolver(_name: string): boolean {
    throw new Error('TODO: implement TypertRegistry.hasResolver')
  }

  registerInvocation<Args, Result>(_descriptor: InvocationDescriptor<Args, Result>): () => void {
    throw new Error('TODO: implement TypertRegistry.registerInvocation')
  }
}

export class TypertGateway {
  readonly registry: TypertRegistry
  constructor(registry = new TypertRegistry()) {
    this.registry = registry
  }

  async invoke<Args = unknown, Result = unknown>(_name: string, _args: Args, _signal?: AbortSignal): Promise<Result> {
    throw new Error('TODO: implement TypertGateway.invoke')
  }
}

export class SessionReferenceManager {
  acquire(_sessionId: string): () => void {
    throw new Error('TODO: implement SessionReferenceManager.acquire')
  }

  beginInflight(_sessionId: string): () => void {
    throw new Error('TODO: implement SessionReferenceManager.beginInflight')
  }

  evictIdle(): string[] {
    throw new Error('TODO: implement SessionReferenceManager.evictIdle')
  }
}

export interface SessionReadState {
  sessionId: string
  completedTurn: number
  failed: boolean
  readTurn: number
  manualUnread: boolean
}

export type SessionReadMarkAction = 'read' | 'unread' | 'acknowledge'

export type SessionReadStateFrame =
  | { type: 'baseline'; states: SessionReadState[] }
  | { type: 'changed'; state: SessionReadState }

export class SessionReadStateStore {
  recordTurnCompleted(_sessionId: string, _turn: number): SessionReadState {
    throw new Error('TODO: implement SessionReadStateStore.recordTurnCompleted')
  }

  mark(_sessionId: string, _action: SessionReadMarkAction): SessionReadState {
    throw new Error('TODO: implement SessionReadStateStore.mark')
  }

  isUnread(_sessionId: string): boolean {
    throw new Error('TODO: implement SessionReadStateStore.isUnread')
  }

  follow(_listener: (frame: SessionReadStateFrame) => void): () => void {
    throw new Error('TODO: implement SessionReadStateStore.follow')
  }
}
