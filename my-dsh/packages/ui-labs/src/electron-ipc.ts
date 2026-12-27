/**
 * Electron IPC 安全桥接与桌面宿主生命周期（F05）。
 *
 * 设计要点：
 * 1. 通过类型级 `IpcChannelMap` 与运行时白名单集合双重约束可调用通道，
 *    模拟 `contextBridge.exposeInMainWorld` 的最小权限边界；
 * 2. 任何未登记通道（包括原型链属性名）都会在触达底层 transport 前被拒绝；
 * 3. `DesktopHostLifecycle` 用显式状态转移表管理桌面进程生命周期，避免隐式竞态。
 */

export interface IpcChannelMap {
  'session:send': {
    request: { readonly sessionId: string; readonly text: string }
    response: { readonly messageId: string; readonly accepted: boolean }
  }
  'session:list': {
    request: { readonly limit?: number }
    response: { readonly sessions: readonly { readonly id: string; readonly title: string }[] }
  }
  'config:get': {
    request: { readonly key: string }
    response: { readonly key: string; readonly value: string | null }
  }
  'shell:resize': {
    request: { readonly sessionId: string; readonly cols: number; readonly rows: number }
    response: { readonly ok: boolean }
  }
}

export type IpcChannel = keyof IpcChannelMap

export const ALLOWED_IPC_CHANNELS: readonly IpcChannel[] = Object.freeze([
  'session:send',
  'session:list',
  'config:get',
  'shell:resize',
])

const ALLOWED_CHANNEL_SET: ReadonlySet<string> = new Set<string>(ALLOWED_IPC_CHANNELS)

export interface IpcTransport {
  invoke(channel: string, payload: unknown): Promise<unknown>
}

export class UnauthorizedIpcChannelError extends Error {
  readonly channel: string

  constructor(channel: string) {
    super(`IPC 通道未在白名单中登记: ${channel}`)
    this.name = 'UnauthorizedIpcChannelError'
    this.channel = channel
  }
}

export interface TypedPreloadBridge {
  readonly allowedChannels: readonly IpcChannel[]
  invoke<C extends IpcChannel>(
    channel: C,
    payload: IpcChannelMap[C]['request'],
  ): Promise<IpcChannelMap[C]['response']>
  /**
   * 仅供运行时安全检查或负例测试使用的未收敛入口；遇到非白名单通道时会抛错。
   */
  invokeUnsafe(channel: string, payload: unknown): Promise<unknown>
}

/**
 * 构建带通道白名单校验的 preload 桥接对象。
 * 只有 `ALLOWED_IPC_CHANNELS` 中的通道允许穿透到主进程 transport。
 */
export function createTypedPreloadBridge(transport: IpcTransport): TypedPreloadBridge {
  const invokeChecked = async (channel: string, payload: unknown): Promise<unknown> => {
    if (typeof channel !== 'string' || !ALLOWED_CHANNEL_SET.has(channel)) {
      throw new UnauthorizedIpcChannelError(String(channel))
    }
    return transport.invoke(channel, payload)
  }

  return Object.freeze({
    allowedChannels: ALLOWED_IPC_CHANNELS,
    async invoke<C extends IpcChannel>(
      channel: C,
      payload: IpcChannelMap[C]['request'],
    ): Promise<IpcChannelMap[C]['response']> {
      const result = await invokeChecked(channel, payload)
      return result as IpcChannelMap[C]['response']
    },
    invokeUnsafe(channel: string, payload: unknown): Promise<unknown> {
      return invokeChecked(channel, payload)
    },
  })
}

export type HostLifecycleState =
  | 'idle'
  | 'booting'
  | 'ready'
  | 'shutting_down'
  | 'stopped'
  | 'fatal'

const VALID_TRANSITIONS: Readonly<Record<HostLifecycleState, readonly HostLifecycleState[]>> = {
  idle: ['booting'],
  booting: ['ready', 'fatal'],
  ready: ['shutting_down', 'fatal'],
  shutting_down: ['stopped', 'fatal'],
  stopped: [],
  fatal: [],
}

export interface LifecycleTransitionEvent {
  readonly from: HostLifecycleState
  readonly to: HostLifecycleState
  readonly error?: string
  readonly timestamp: number
}

export class InvalidLifecycleTransitionError extends Error {
  readonly from: HostLifecycleState
  readonly to: HostLifecycleState

  constructor(from: HostLifecycleState, to: HostLifecycleState) {
    super(`非法的宿主生命周期状态转换: ${from} -> ${to}`)
    this.name = 'InvalidLifecycleTransitionError'
    this.from = from
    this.to = to
  }
}

/**
 * 桌面宿主生命周期状态机。
 * 状态路径：idle -> booting -> ready -> shutting_down -> stopped（任意运行态均可进入 fatal）。
 */
export class DesktopHostLifecycle {
  private currentState: HostLifecycleState = 'idle'
  private lastError: string | null = null
  private readonly history: LifecycleTransitionEvent[] = []
  private readonly listeners = new Set<(event: LifecycleTransitionEvent) => void>()

  getState(): HostLifecycleState {
    return this.currentState
  }

  getLastError(): string | null {
    return this.lastError
  }

  getHistory(): readonly LifecycleTransitionEvent[] {
    return [...this.history]
  }

  onTransition(listener: (event: LifecycleTransitionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private transition(next: HostLifecycleState, error?: string): LifecycleTransitionEvent {
    const allowed = VALID_TRANSITIONS[this.currentState]
    if (!allowed.includes(next)) {
      throw new InvalidLifecycleTransitionError(this.currentState, next)
    }
    const event: LifecycleTransitionEvent = {
      from: this.currentState,
      to: next,
      ...(error !== undefined ? { error } : {}),
      timestamp: Date.now(),
    }
    this.currentState = next
    if (next === 'fatal') {
      this.lastError = error ?? '未知致命错误'
    }
    this.history.push(event)
    for (const listener of this.listeners) {
      listener(event)
    }
    return event
  }

  boot(): LifecycleTransitionEvent {
    return this.transition('booting')
  }

  markReady(): LifecycleTransitionEvent {
    return this.transition('ready')
  }

  beginShutdown(): LifecycleTransitionEvent {
    return this.transition('shutting_down')
  }

  markStopped(): LifecycleTransitionEvent {
    return this.transition('stopped')
  }

  fail(reason: string): LifecycleTransitionEvent {
    return this.transition('fatal', reason)
  }
}
