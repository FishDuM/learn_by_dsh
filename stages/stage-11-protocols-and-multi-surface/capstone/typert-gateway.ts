/**
 * ============================================================================
 * Stage 11 · Typert 类型化 RPC 网关与会话读状态
 * ----------------------------------------------------------------------------
 * 本模块实现多端通信的核心控制面：
 * 1. 可合并扩展的 `TypertLookupMap` / `TypertContextMap` 接口与 `TypertRegistry`：
 *    即使某个 resolver 已被卸载，wire lookup 声明仍然保留，避免类型与协议契约漂移。
 * 2. `InvocationDescriptor`：同时描述一元调用（unary）与双向流（`RemoteStream`），
 *    内建严格运行时校验与带外 `AbortSignal`。
 * 3. `TypertGateway` & `createRemoteClient`：管理连接代次（`generation`），
 *    `$events` 首帧固定发送 `ready`；断线重连后独立逻辑流自动重开，并支持
 *    作用域化 `ctx.remote.$on()` 瀑布流事件转发。
 * 4. `SessionReferenceManager`：遵循 `refCount === 0 && inflight === 0` 驱逐铁律。
 * 5. `SessionReadStateStore`：完全独立于模型历史的已读状态存储，支持
 *    `read` / `unread` / `acknowledge` 与 `follow()`（先发 `baseline` 再推 `changed`）。
 * ============================================================================
 */

import crypto from 'node:crypto'

// ============================================================================
// 一、可合并扩展的 Typert 注册表
// ============================================================================

/** 供插件通过 `declare module` 合并扩展的 Lookup 类型映射 */
export interface TypertLookupMap {}

/** 供插件通过 `declare module` 合并扩展的 Context 类型映射 */
export interface TypertContextMap {}

/** Lookup Wire 声明（与运行时 resolver 生命周期解耦） */
export interface TypertLookupDeclaration {
  name: string
  wireKey: string
  description?: string
}

/** 严格运行时参数校验器 */
export type RuntimeValidator<T> = (value: unknown) => value is T

/** 远程流契约（Out 为服务端推送，In 为客户端回传） */
export interface RemoteStream<Out = unknown, In = unknown> {
  readonly streamId: string
  readonly generation: number
  /** 订阅服务端推送帧，返回取消函数 */
  onData: (listener: (frame: Out) => void) => () => void
  /** 向服务端写入上行帧 */
  send: (frame: In) => Promise<void>
  /** 主动关闭逻辑流 */
  close: () => void
}

/** 调用描述符（支持 unary 与 stream 两种模式） */
export interface InvocationDescriptor<Args = unknown, Result = unknown> {
  name: string
  mode: 'unary' | 'stream'
  validateArgs: RuntimeValidator<Args>
  handler: (args: Args, ctx: { signal: AbortSignal; generation: number }) => Promise<Result> | Result
}

/**
 * Typert 注册表
 *
 * 核心不变量：卸载 resolver 时**只移除执行体，保留 wire lookup 声明**，
 * 以便网关对已知但暂不可用的能力给出精确的诊断错误而非未知方法。
 */
export class TypertRegistry {
  private readonly declarations = new Map<string, TypertLookupDeclaration>()
  private readonly resolvers = new Map<string, () => unknown>()
  private readonly descriptors = new Map<string, InvocationDescriptor<unknown, unknown>>()

  /** 声明一个 lookup wire 契约 */
  declareLookup(decl: TypertLookupDeclaration): void {
    this.declarations.set(decl.name, { ...decl })
  }

  /** 注册 lookup resolver，返回仅卸载 resolver 的 disposer（保留声明） */
  registerResolver(name: string, resolver: () => unknown): () => void {
    if (!this.declarations.has(name)) {
      this.declarations.set(name, { name, wireKey: name })
    }
    this.resolvers.set(name, resolver)
    return () => {
      if (this.resolvers.get(name) === resolver) {
        this.resolvers.delete(name)
      }
    }
  }

  getDeclaration(name: string): TypertLookupDeclaration | undefined {
    return this.declarations.get(name)
  }

  resolveLookup(name: string): unknown {
    const fn = this.resolvers.get(name)
    return fn ? fn() : undefined
  }

  hasDeclaration(name: string): boolean {
    return this.declarations.has(name)
  }

  hasResolver(name: string): boolean {
    return this.resolvers.has(name)
  }

  /** 注册方法调用描述符 */
  registerInvocation<Args, Result>(descriptor: InvocationDescriptor<Args, Result>): () => void {
    this.descriptors.set(descriptor.name, descriptor as InvocationDescriptor<unknown, unknown>)
    return () => {
      if (this.descriptors.get(descriptor.name) === descriptor) {
        this.descriptors.delete(descriptor.name)
      }
    }
  }

  getInvocation(name: string): InvocationDescriptor<unknown, unknown> | undefined {
    return this.descriptors.get(name)
  }

  listDeclarations(): TypertLookupDeclaration[] {
    return Array.from(this.declarations.values())
  }
}

// ============================================================================
// 二、TypertGateway 与连接代次客户端
// ============================================================================

export interface GatewayEventFrame {
  type: 'ready' | 'event' | 'stream-data' | 'stream-reopened' | 'closed'
  generation: number
  topic?: string
  streamId?: string
  payload?: unknown
  serverTime?: number
}

export type RemoteEventMiddleware = (
  topic: string,
  payload: unknown,
  next: (nextPayload?: unknown) => Promise<void> | void,
) => Promise<void> | void

interface LogicalStreamSpec {
  streamId: string
  topic: string
  listeners: Set<(frame: unknown) => void>
  closed: boolean
}

/**
 * Typert 网关
 *
 * 维护递增的连接代次（`generation`），向客户端提供：
 * - `$events` 首帧 `ready` 握手；
 * - 一元 RPC 严格运行时参数校验与带外 `AbortSignal`；
 * - 独立逻辑流推送；
 * - 重连时自增代次并重开未关闭的逻辑流。
 */
export class TypertGateway {
  readonly registry: TypertRegistry
  private generation = 0
  private readonly eventListeners = new Set<(frame: GatewayEventFrame) => void>()
  private readonly scopedHandlers = new Map<string, RemoteEventMiddleware[]>()

  constructor(registry = new TypertRegistry()) {
    this.registry = registry
  }

  get currentGeneration(): number {
    return this.generation
  }

  /** 建立一次新的连接代次，首帧固定发出 `{ type: 'ready', generation }` */
  openConnection(): {
    generation: number
    subscribe: (listener: (frame: GatewayEventFrame) => void) => () => void
  } {
    this.generation += 1
    const gen = this.generation

    return {
      generation: gen,
      subscribe: (listener) => {
        this.eventListeners.add(listener)
        // `$events` 首帧必须为 ready
        listener({
          type: 'ready',
          generation: gen,
          serverTime: Date.now(),
        })
        return () => {
          this.eventListeners.delete(listener)
        }
      },
    }
  }

  /**
   * 作用域化 `ctx.remote.$on()` 瀑布流订阅。
   * 多个中间件按注册顺序包裹执行，可变换 payload 或短路拦截。
   */
  $on(topic: string, middleware: RemoteEventMiddleware): () => void {
    const list = this.scopedHandlers.get(topic) ?? []
    list.push(middleware)
    this.scopedHandlers.set(topic, list)
    return () => {
      const current = this.scopedHandlers.get(topic)
      if (!current) return
      const idx = current.indexOf(middleware)
      if (idx >= 0) current.splice(idx, 1)
    }
  }

  /** 广播事件（先经过 `$on` 瀑布流中间件，再推送到 `$events` 连接） */
  async emitEvent(topic: string, payload: unknown): Promise<unknown> {
    const middlewares = (this.scopedHandlers.get(topic) ?? []).slice()
    let currentPayload = payload

    const runAt = async (index: number): Promise<void> => {
      const mw = middlewares[index]
      if (!mw) return
      await mw(topic, currentPayload, async (nextPayload) => {
        if (nextPayload !== undefined) currentPayload = nextPayload
        await runAt(index + 1)
      })
    }

    await runAt(0)

    const frame: GatewayEventFrame = {
      type: 'event',
      generation: this.generation,
      topic,
      payload: currentPayload,
    }
    for (const listener of this.eventListeners) {
      listener(frame)
    }
    return currentPayload
  }

  /** 向指定逻辑流推送数据帧 */
  pushStreamData(streamId: string, payload: unknown): void {
    const frame: GatewayEventFrame = {
      type: 'stream-data',
      generation: this.generation,
      streamId,
      payload,
    }
    for (const listener of this.eventListeners) {
      listener(frame)
    }
  }

  /** 执行一次一元 RPC 调用（含严格运行时校验与带外 AbortSignal） */
  async invoke<Args = unknown, Result = unknown>(
    name: string,
    args: Args,
    signal?: AbortSignal,
  ): Promise<Result> {
    const desc = this.registry.getInvocation(name)
    if (!desc) {
      throw new Error(`Unknown Typert invocation: ${name}`)
    }
    if (!desc.validateArgs(args)) {
      throw new Error(`Invalid arguments for Typert invocation: ${name}`)
    }

    const effectiveSignal = signal ?? new AbortController().signal
    if (effectiveSignal.aborted) {
      throw effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error(`Typert invocation aborted: ${name}`)
    }

    const result = await Promise.race([
      Promise.resolve(desc.handler(args, { signal: effectiveSignal, generation: this.generation })),
      new Promise<never>((_, reject) => {
        effectiveSignal.addEventListener(
          'abort',
          () => {
            reject(
              effectiveSignal.reason instanceof Error
                ? effectiveSignal.reason
                : new Error(`Typert invocation aborted: ${name}`),
            )
          },
          { once: true },
        )
      }),
    ])

    return result as Result
  }
}

export interface RemoteClient {
  readonly generation: number
  readonly readyFrames: GatewayEventFrame[]
  readonly reopenedStreams: string[]
  invoke: <Args = unknown, Result = unknown>(
    name: string,
    args: Args,
    signal?: AbortSignal,
  ) => Promise<Result>
  openStream: <Out = unknown, In = unknown>(topic: string) => RemoteStream<Out, In>
  reconnect: () => void
  onEvent: (listener: (frame: GatewayEventFrame) => void) => () => void
  dispose: () => void
}

/**
 * 创建支持连接代次与独立逻辑流重开的 Typert 客户端
 */
export function createRemoteClient(gateway: TypertGateway): RemoteClient {
  let generation = 0
  let unsubscribe: (() => void) | null = null
  const readyFrames: GatewayEventFrame[] = []
  const reopenedStreams: string[] = []
  const logicalStreams = new Map<string, LogicalStreamSpec>()
  const eventListeners = new Set<(frame: GatewayEventFrame) => void>()

  const attachConnection = (isReconnect: boolean) => {
    unsubscribe?.()
    const conn = gateway.openConnection()
    generation = conn.generation

    unsubscribe = conn.subscribe((frame) => {
      if (frame.type === 'ready') {
        readyFrames.push(frame)
        if (isReconnect) {
          for (const spec of logicalStreams.values()) {
            if (!spec.closed) {
              reopenedStreams.push(spec.streamId)
              for (const l of eventListeners) {
                l({
                  type: 'stream-reopened',
                  generation: conn.generation,
                  streamId: spec.streamId,
                  topic: spec.topic,
                })
              }
            }
          }
        }
      }

      if (frame.type === 'stream-data' && frame.streamId) {
        const spec = logicalStreams.get(frame.streamId)
        if (spec && !spec.closed) {
          for (const l of spec.listeners) {
            l(frame.payload)
          }
        }
      }

      for (const l of eventListeners) {
        l(frame)
      }
    })
  }

  attachConnection(false)

  return {
    get generation() {
      return generation
    },
    readyFrames,
    reopenedStreams,
    invoke: (name, args, signal) => gateway.invoke(name, args, signal),
    openStream<Out = unknown, In = unknown>(topic: string): RemoteStream<Out, In> {
      const streamId = `strm-${crypto.randomUUID().slice(0, 8)}`
      const spec: LogicalStreamSpec = {
        streamId,
        topic,
        listeners: new Set(),
        closed: false,
      }
      logicalStreams.set(streamId, spec)

      return {
        streamId,
        get generation() {
          return generation
        },
        onData(listener) {
          spec.listeners.add(listener as (frame: unknown) => void)
          return () => {
            spec.listeners.delete(listener as (frame: unknown) => void)
          }
        },
        async send(frame: In) {
          if (spec.closed) throw new Error(`Stream ${streamId} is closed`)
          await gateway.emitEvent(`${topic}:in`, { streamId, frame })
        },
        close() {
          spec.closed = true
          logicalStreams.delete(streamId)
        },
      }
    },
    reconnect() {
      attachConnection(true)
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    dispose() {
      unsubscribe?.()
      unsubscribe = null
      logicalStreams.clear()
      eventListeners.clear()
    },
  }
}

// ============================================================================
// 三、SessionReferenceManager（严格驱逐铁律）
// ============================================================================

interface SessionRefEntry {
  refCount: number
  inflight: number
}

/**
 * 会话引用管理器
 *
 * 驱逐铁律：只有当 `refCount === 0 && inflight === 0` 同时成立时，
 * 才允许将对应会话从内存热集驱逐。
 */
export class SessionReferenceManager {
  private readonly entries = new Map<string, SessionRefEntry>()
  private readonly evicted: string[] = []

  acquire(sessionId: string): () => void {
    const entry = this.entries.get(sessionId) ?? { refCount: 0, inflight: 0 }
    entry.refCount += 1
    this.entries.set(sessionId, entry)

    let released = false
    return () => {
      if (released) return
      released = true
      entry.refCount = Math.max(0, entry.refCount - 1)
    }
  }

  beginInflight(sessionId: string): () => void {
    const entry = this.entries.get(sessionId) ?? { refCount: 0, inflight: 0 }
    entry.inflight += 1
    this.entries.set(sessionId, entry)

    let ended = false
    return () => {
      if (ended) return
      ended = true
      entry.inflight = Math.max(0, entry.inflight - 1)
    }
  }

  getState(sessionId: string): SessionRefEntry {
    const entry = this.entries.get(sessionId)
    return entry ? { ...entry } : { refCount: 0, inflight: 0 }
  }

  /** 判断指定会话是否满足安全驱逐条件 */
  canEvict(sessionId: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    return entry.refCount === 0 && entry.inflight === 0
  }

  /** 尝试驱逐所有满足 `refCount === 0 && inflight === 0` 的空闲会话 */
  evictIdle(): string[] {
    const newlyEvicted: string[] = []
    for (const [sessionId, entry] of this.entries) {
      if (entry.refCount === 0 && entry.inflight === 0) {
        this.entries.delete(sessionId)
        this.evicted.push(sessionId)
        newlyEvicted.push(sessionId)
      }
    }
    return newlyEvicted
  }

  get activeSessionIds(): string[] {
    return Array.from(this.entries.keys())
  }

  get evictedHistory(): string[] {
    return this.evicted.slice()
  }
}

// ============================================================================
// 四、SessionReadStateStore（独立于模型历史的已读状态）
// ============================================================================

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

/**
 * 会话已读状态存储
 *
 * 严格与模型历史解耦：标记已读/未读/确认失败**绝对不会**修改会话事件日志。
 */
export class SessionReadStateStore {
  private readonly states = new Map<string, SessionReadState>()
  private readonly followers = new Set<(frame: SessionReadStateFrame) => void>()

  private getOrCreate(sessionId: string): SessionReadState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        completedTurn: 0,
        failed: false,
        readTurn: 0,
        manualUnread: false,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  private emitChanged(state: SessionReadState): void {
    const snapshot = { ...state }
    for (const listener of this.followers) {
      listener({ type: 'changed', state: snapshot })
    }
  }

  /** 记录某会话完成了一个新的 turn */
  recordTurnCompleted(sessionId: string, turn: number): SessionReadState {
    const state = this.getOrCreate(sessionId)
    state.completedTurn = Math.max(state.completedTurn, turn)
    this.emitChanged(state)
    return { ...state }
  }

  /** 记录某会话运行失败状态 */
  recordFailed(sessionId: string, failed = true): SessionReadState {
    const state = this.getOrCreate(sessionId)
    state.failed = failed
    this.emitChanged(state)
    return { ...state }
  }

  /** 更新已读标记：`read` | `unread` | `acknowledge` */
  mark(sessionId: string, action: SessionReadMarkAction): SessionReadState {
    const state = this.getOrCreate(sessionId)
    switch (action) {
      case 'read':
        state.readTurn = state.completedTurn
        state.manualUnread = false
        state.failed = false
        break
      case 'unread':
        state.manualUnread = true
        break
      case 'acknowledge':
        state.failed = false
        state.readTurn = Math.max(state.readTurn, state.completedTurn)
        break
    }
    this.emitChanged(state)
    return { ...state }
  }

  get(sessionId: string): SessionReadState {
    return { ...this.getOrCreate(sessionId) }
  }

  /** 推导当前会话是否需要显示未读/告警角标 */
  isUnread(sessionId: string): boolean {
    const state = this.states.get(sessionId)
    if (!state) return false
    return state.manualUnread || state.completedTurn > state.readTurn || state.failed
  }

  /** 订阅读状态变更：立即发送 `baseline`，随后增量推送 `changed` */
  follow(listener: (frame: SessionReadStateFrame) => void): () => void {
    this.followers.add(listener)
    listener({
      type: 'baseline',
      states: Array.from(this.states.values()).map((s) => ({ ...s })),
    })
    return () => {
      this.followers.delete(listener)
    }
  }
}
