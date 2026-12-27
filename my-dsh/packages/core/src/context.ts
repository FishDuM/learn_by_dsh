/**
 * Cordis 风格的轻量 IoC 容器：
 * - Proxy 属性查找：通过 `ctx.serviceName` 直接访问已注入服务；
 * - `provide` / `get`：注册与查询命名服务；
 * - `inject` 延迟激活：依赖尚未就绪时挂起，待全部依赖提供后自动在子作用域内激活；
 * - `Scope` 树与 `effect()`：子作用域先销毁，自身清理函数按 LIFO 逆序执行；
 * - 5 种事件分发模式：`emit`、`parallel`、`serial`、`bail`、`waterfall`。
 */

/** 资源清理函数。允许同步或异步返回。 */
export type Disposer = () => void | Promise<void>

/** 作用域内副作用函数。若返回函数，该函数将被登记为清理回调。 */
export type EffectFn = () => void | Disposer | Promise<void | Disposer>

/** 通用事件监听器类型。 */
export type EventListener = (...args: unknown[]) => unknown

/** 延迟插件定义。 */
export interface PluginDefinition {
  /** 可选插件名称，便于日志定位。 */
  name?: string
  /** 启动前必须就绪的服务名列表。 */
  inject?: readonly string[]
  /** 插件主体逻辑。 */
  apply: (ctx: Context, config?: unknown) => void | Disposer | Promise<void | Disposer>
}

interface DeferredRegistration {
  readonly name: string
  readonly deps: readonly string[]
  readonly callback: (ctx: Context) => void | Disposer | Promise<void | Disposer>
  readonly scope: Scope
  readonly context: Context
  activated: boolean
  cancelled: boolean
}

/**
 * 生命周期作用域树。
 *
 * 销毁时遵循确定性顺序：
 * 1. 先逆序销毁所有未销毁的子作用域；
 * 2. 再按 LIFO（后进先出）顺序执行本作用域通过 `effect()` 登记的清理函数。
 */
export class Scope {
  readonly name: string
  readonly parent: Scope | undefined
  private readonly children: Set<Scope> = new Set()
  private readonly disposers: Disposer[] = []
  private disposed = false

  constructor(name = 'root', parent?: Scope) {
    this.name = name
    this.parent = parent
    if (parent !== undefined) {
      parent.children.add(this)
    }
  }

  /** 当前作用域是否已经销毁。 */
  get isDisposed(): boolean {
    return this.disposed
  }

  /** 创建一个挂在当前作用域下的子作用域。 */
  createChild(name = 'child'): Scope {
    if (this.disposed) {
      throw new Error(`无法在已销毁的作用域 "${this.name}" 下创建子作用域 "${name}"`)
    }
    return new Scope(name, this)
  }

  /**
   * 登记一个清理函数。若当前作用域已销毁，则立即执行该清理函数以防泄漏。
   */
  onDispose(disposer: Disposer): void {
    if (this.disposed) {
      void disposer()
      return
    }
    this.disposers.push(disposer)
  }

  /**
   * 在当前作用域内登记副作用。
   * 同步返回的清理函数会立即加入 LIFO 栈；异步返回的清理函数若在作用域销毁后才完成，也会立即补执行。
   */
  effect(fn: EffectFn): Disposer {
    let innerDisposer: Disposer | undefined
    let removed = false

    const wrapper: Disposer = () => {
      if (removed) return
      removed = true
      if (innerDisposer !== undefined) {
        return innerDisposer()
      }
      return undefined
    }

    this.onDispose(wrapper)

    const result = fn()
    if (typeof result === 'function') {
      if (removed || this.disposed) {
        void result()
      } else {
        innerDisposer = result
      }
    } else if (result !== undefined && typeof result.then === 'function') {
      void result.then((resolved) => {
        if (typeof resolved === 'function') {
          if (removed || this.disposed) {
            void resolved()
          } else {
            innerDisposer = resolved
          }
        }
      })
    }

    return () => {
      if (removed) return
      const idx = this.disposers.indexOf(wrapper)
      if (idx !== -1) {
        this.disposers.splice(idx, 1)
      }
      void wrapper()
    }
  }

  /**
   * 幂等销毁作用域：先递归销毁子作用域，再按 LIFO 逆序执行本层清理函数。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    if (this.parent !== undefined) {
      this.parent.children.delete(this)
    }

    const childList = Array.from(this.children).reverse()
    this.children.clear()
    for (const child of childList) {
      await child.dispose()
    }

    const pending = this.disposers.splice(0, this.disposers.length).reverse()
    for (const disposer of pending) {
      await disposer()
    }
  }
}

interface SharedRuntime {
  readonly services: Map<string, unknown>
  readonly listeners: Map<string, EventListener[]>
  readonly deferred: Set<DeferredRegistration>
}

/**
 * Cordis 风格上下文。
 *
 * 实例本身通过 `Proxy` 包装，访问未知属性时自动转查服务表，从而支持 `ctx.logger` 等写法。
 */
export class Context {
  readonly scope: Scope
  private readonly runtime: SharedRuntime
  private readonly localServices: Map<string, unknown>

  constructor(scope?: Scope, runtime?: SharedRuntime, localServices?: Map<string, unknown>) {
    this.scope = scope ?? new Scope('root')
    this.runtime = runtime ?? {
      services: new Map(),
      listeners: new Map(),
      deferred: new Set(),
    }
    this.localServices = localServices ?? new Map()

    return new Proxy(this, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          const service = target.get(prop)
          if (service !== undefined) {
            return service
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
      has(target, prop) {
        if (typeof prop === 'string' && target.has(prop)) {
          return true
        }
        return Reflect.has(target, prop)
      },
    })
  }

  /** 创建一个继承当前服务可见性的子上下文，并绑定独立子作用域。 */
  fork(name = 'child'): Context {
    const childScope = this.scope.createChild(name)
    return new Context(childScope, this.runtime, new Map(this.localServices))
  }

  /**
   * 提供命名服务。
   * 注册完成后立即检查所有等待该服务的 `inject` 回调，并在当前作用域销毁时自动撤回（仅全局/同层）。
   */
  provide<T>(name: string, service: T, options?: { local?: boolean }): this {
    const isLocal = options?.local === true
    const store = isLocal ? this.localServices : this.runtime.services
    const hadPrevious = store.has(name)
    const previous = store.get(name)

    store.set(name, service)

    if (this.scope.parent !== undefined) {
      this.scope.onDispose(() => {
        if (store.get(name) === service) {
          if (hadPrevious) {
            store.set(name, previous)
          } else {
            store.delete(name)
          }
        }
      })
    }

    this.flushDeferred()
    return this
  }

  /** 获取服务（优先查局部覆盖，再查全局服务表）。 */
  get<T = unknown>(name: string): T | undefined {
    if (this.localServices.has(name)) {
      return this.localServices.get(name) as T
    }
    return this.runtime.services.get(name) as T | undefined
  }

  /** 判断指定服务是否已注册。 */
  has(name: string): boolean {
    return this.localServices.has(name) || this.runtime.services.has(name)
  }

  /**
   * 在当前上下文作用域内登记副作用函数。
   */
  effect(fn: EffectFn): Disposer {
    return this.scope.effect(fn)
  }

  /**
   * 延迟激活：当 `deps` 中所有服务均已就绪时，在子作用域中调用 `callback`。
   * 若依赖尚未齐全，则保持挂起直到对应服务被 `provide()` 注入。
   */
  inject(
    deps: readonly string[],
    callback: (ctx: Context) => void | Disposer | Promise<void | Disposer>,
    name = 'inject',
  ): Scope {
    const childCtx = this.fork(name)
    const registration: DeferredRegistration = {
      name,
      deps: [...deps],
      callback,
      scope: childCtx.scope,
      context: childCtx,
      activated: false,
      cancelled: false,
    }

    childCtx.scope.onDispose(() => {
      registration.cancelled = true
      this.runtime.deferred.delete(registration)
    })

    if (this.areDepsReady(registration.context, registration.deps)) {
      this.activateRegistration(registration)
    } else {
      this.runtime.deferred.add(registration)
    }

    return childCtx.scope
  }

  /**
   * 安装一个插件定义。若插件声明了 `inject`，则走延迟激活机制。
   */
  plugin(definition: PluginDefinition, config?: unknown): Scope {
    const deps = definition.inject ?? []
    const label = definition.name ?? 'anonymous-plugin'
    return this.inject(deps, (childCtx) => definition.apply(childCtx, config), label)
  }

  /**
   * 订阅事件。返回取消订阅函数，同时随当前作用域销毁自动解绑。
   */
  on(event: string, listener: EventListener): Disposer {
    let list = this.runtime.listeners.get(event)
    if (list === undefined) {
      list = []
      this.runtime.listeners.set(event, list)
    }
    list.push(listener)

    const unsubscribe: Disposer = () => {
      const current = this.runtime.listeners.get(event)
      if (current === undefined) return
      const idx = current.indexOf(listener)
      if (idx !== -1) {
        current.splice(idx, 1)
      }
      if (current.length === 0) {
        this.runtime.listeners.delete(event)
      }
    }

    this.scope.onDispose(unsubscribe)
    return unsubscribe
  }

  /** 模式 1：同步广播，不等待异步结果。 */
  emit(event: string, ...args: unknown[]): void {
    const list = this.snapshotListeners(event)
    for (const listener of list) {
      listener(...args)
    }
  }

  /** 模式 2：并发等待全部监听器完成。 */
  async parallel(event: string, ...args: unknown[]): Promise<unknown[]> {
    const list = this.snapshotListeners(event)
    return Promise.all(list.map((listener) => listener(...args)))
  }

  /** 模式 3：按注册顺序串行等待全部监听器完成。 */
  async serial(event: string, ...args: unknown[]): Promise<unknown[]> {
    const list = this.snapshotListeners(event)
    const results: unknown[] = []
    for (const listener of list) {
      results.push(await listener(...args))
    }
    return results
  }

  /** 模式 4：短路返回第一个非 `undefined` 的返回值。 */
  async bail(event: string, ...args: unknown[]): Promise<unknown> {
    const list = this.snapshotListeners(event)
    for (const listener of list) {
      const value = await listener(...args)
      if (value !== undefined) {
        return value
      }
    }
    return undefined
  }

  /**
   * 模式 5：瀑布流链式变换。
   * 每个监听器接收 `(currentValue, ...extraArgs)`，返回非 `undefined` 值时更新当前值。
   */
  async waterfall<T>(event: string, initialValue: T, ...extraArgs: unknown[]): Promise<T> {
    const list = this.snapshotListeners(event)
    let current = initialValue
    for (const listener of list) {
      const next = await listener(current, ...extraArgs)
      if (next !== undefined) {
        current = next as T
      }
    }
    return current
  }

  /** 销毁当前上下文对应作用域及其全部子作用域。 */
  async dispose(): Promise<void> {
    await this.scope.dispose()
  }

  private snapshotListeners(event: string): EventListener[] {
    const list = this.runtime.listeners.get(event)
    return list === undefined ? [] : [...list]
  }

  private areDepsReady(ctx: Context, deps: readonly string[]): boolean {
    return deps.every((dep) => ctx.has(dep))
  }

  private flushDeferred(): void {
    const pending = Array.from(this.runtime.deferred)
    for (const reg of pending) {
      if (reg.cancelled || reg.activated) {
        this.runtime.deferred.delete(reg)
        continue
      }
      if (this.areDepsReady(reg.context, reg.deps)) {
        this.runtime.deferred.delete(reg)
        this.activateRegistration(reg)
      }
    }
  }

  private activateRegistration(reg: DeferredRegistration): void {
    reg.activated = true
    reg.scope.effect(() => reg.callback(reg.context))
  }
}

/** 便于扩展 Proxy 属性访问的辅助类型。 */
export type ContextWithServices<TServices extends Record<string, unknown>> = Context & TServices
