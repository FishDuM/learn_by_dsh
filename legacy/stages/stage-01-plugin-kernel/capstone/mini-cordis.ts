/**
 * 阶段 1 大作业：MiniCordis —— 仿 DeepSeek Harness (Cordis) 插件微内核
 *
 * 对应 dsh 源码：vendor/cordis/ 与 docs/cordis-primer.zh.md
 *
 * 核心设计目标：
 * 1. 万物皆插件（Everything is a Plugin）：所有能力通过插件挂载到共享 Context 上。
 * 2. 声明式依赖注入（inject）：插件只需声明依赖哪些服务 key，内核自动等待服务就绪后再激活。
 * 3. 五种事件分发模式：emit / waterfall / parallel / serial / bail。
 * 4. 作用域隔离与可逆副作用（scope & effect）：子作用域卸载时，按 LIFO 顺序自动撤销所有注册。
 *
 * 阅读建议：
 * - 先看类型定义，理解插件契约与诊断数据结构；
 * - 再看 MiniContext 构造函数中的 Proxy 与 selfProxy，理解身份一致性问题；
 * - 然后按 provide -> plugin -> tryActivatePendingPlugins -> 5 种事件分发 -> dispose 的顺序通读。
 */

/** 无参清理函数：调用后撤销对应的副作用（如移除服务、注销监听器或关闭资源）。 */
export type Disposer = () => void

/**
 * 通用事件监听器签名。
 * 由于 5 种分发模式允许不同事件携带任意参数并返回任意类型，这里用宽泛签名保持微内核简洁。
 */
export type EventListener = (...args: any[]) => any

/**
 * 事件监听注册选项。
 */
export interface ListenerOptions {
  /** 是否插入到监听器队列最前面执行（例如安全护栏、限流或最外层计时器需要抢占队首）。 */
  prepend?: boolean
}

/**
 * 插件定义契约：微内核只依赖这一份最小接口，不内置任何业务特权逻辑。
 */
export interface PluginDefinition {
  /** 插件名称，用于生成子作用域 ID（`plugin:<name>`）及调试/循环依赖日志追踪。 */
  name: string
  /** 声明该插件启动前必须就绪的服务键名列表（例如 `['sessions', 'llm']`）。缺任一项都会先挂起等待。 */
  inject?: readonly string[]
  /** 可选：声明该插件将提供的服务键名列表，仅用于静态/动态循环依赖诊断建模 `service -> plugin` 映射。 */
  provides?: readonly string[]
  /**
   * 插件激活入口函数。
   * - 参数 `ctx` 是内核为本插件单独创建的子作用域，而不是父上下文或根上下文；
   * - 若直接返回一个函数，微内核会自动把它登记为该插件作用域的 `effect()`，卸载时一并回收。
   */
  apply(ctx: MiniContext): void | Disposer
}

/**
 * 作用域树快照节点，供 `inspectTree()` 输出可视化树结构与内存泄漏核查使用。
 */
export interface ScopeTreeNode {
  /** 当前作用域的层级路径标识（如 `host/plugin:rate-limit-guard`）。 */
  readonly scopeId: string
  /** 该作用域是否已经完成销毁。 */
  readonly disposed: boolean
  /** 归属于当前作用域的事件监听器数量（不含子作用域）。 */
  readonly listenerCount: number
  /** 当前作用域上仍未执行的 disposer 数量（每卸载一项应同步递减）。 */
  readonly disposerCount: number
  /** 直接子作用域快照列表。 */
  readonly children: ScopeTreeNode[]
}

/**
 * 尚未激活插件的诊断信息，用来排查依赖名拼写错误或缺失提供方。
 */
export interface PendingPluginInfo {
  /** 未激活插件的名称。 */
  readonly name: string
  /** 该插件被挂载到的目标作用域 ID。 */
  readonly targetScopeId: string
  /** 插件通过 `inject` 声明的全部必需服务键名。 */
  readonly required: readonly string[]
  /** 当前仍未在根注册表中就绪的缺失服务键名。 */
  readonly missing: string[]
}

/**
 * 循环依赖诊断报告。
 */
export interface CircularDependencyReport {
  /** 形成闭合环路的插件名序列，首尾元素相同（如 `['plugin-a', 'plugin-b', 'plugin-a']`）。 */
  readonly cycle: string[]
  /** 面向人类阅读的中文死锁描述。 */
  readonly description: string
}

/** 内部保存的事件监听器记录：记录 `scopeId` 便于按作用域精准统计 `listenerCount`。 */
interface RegisteredListener {
  fn: EventListener
  scopeId: string
}

/** 内部保存的插件挂载记录：跟踪插件在等待队列中的生命周期状态。 */
interface PendingPlugin {
  plugin: PluginDefinition
  /** 插件最初被挂载的父作用域；激活时会在它下面创建 `plugin:<name>` 子作用域。 */
  targetCtx: MiniContext
  /** 防止同一插件因多次服务就绪广播而被重复激活。 */
  activated: boolean
  /** 标记该插件已被外部 disposer 卸载，即使其依赖日后就绪也不会再被激活。 */
  disposed: boolean
  /** 激活后创建的专属子作用域；卸载插件时只需销毁它即可连带回收全部副作用。 */
  childScope?: MiniContext
}

/**
 * MiniContext 是插件与服务的共享容器，同时也是父子作用域树（Scope Tree）的节点。
 *
 * 关键架构不变量：
 * - 服务目录 `services`、事件总线 `listeners` 与等待队列 `pendingPlugins` 集中保存在根节点 `this.root` 上，
 *   确保任意子作用域之间都能跨作用域发现服务和通信；
 * - 资源所有权（`disposers` 与 `children`）严格保存在各自的作用域节点上，
 *   确保卸载某个插件或子作用域时，只会精准撤销它自己产生的副作用。
 */
export class MiniContext {
  /** 当前作用域的层级 ID（根节点默认为 `'root'`，子作用域拼接为 `'父/子'`）。 */
  readonly scopeId: string
  /** 父作用域引用；根节点为 `null`。 */
  readonly parent: MiniContext | null

  /** 根上下文引用：所有注册表与全局总线都统一委托到该节点。 */
  private readonly root: MiniContext
  /** 全局服务注册表：仅根节点的 Map 实际存放数据，键为服务名，值为服务实例。 */
  private readonly services = new Map<string, unknown>()
  /** 全局事件总线表：仅根节点的 Map 实际存放数据，键为事件名，值为按优先级排列的监听器数组。 */
  private readonly listeners = new Map<string, RegisteredListener[]>()
  /** 插件等待与激活记录表：仅根节点维护，用于支持乱序依赖唤醒与死锁诊断。 */
  private readonly pendingPlugins: PendingPlugin[] = []

  /** 当前作用域拥有的副作用清理函数栈（销毁时按 LIFO 倒序执行）。 */
  private readonly disposers: Disposer[] = []
  /** 当前作用域拥有的直接子作用域集合（存储的是代理引用 `selfProxy`，而非原始 `this`）。 */
  private readonly children = new Set<MiniContext>()
  /** 构造器返回给外部的 Proxy 引用本身，用于保证 `Set` 添加与删除时的引用一致性。 */
  private readonly selfProxy: MiniContext
  /** 作用域是否已销毁；置为 `true` 后阻止再次挂载插件、注册服务或添加副作用。 */
  private _disposed = false;

  /**
   * 索引签名：配合下方 `Proxy` 的 `get` 拦截器，允许使用 `ctx.tools` / `ctx.llm`
   * 这样的属性读取语法直接访问已注册服务。保留上方分号避免 TS 把它解析成属性访问。
   */
  [serviceKey: string]: any

  /**
   * 构造一个根作用域或子作用域，并返回包装后的 Proxy 实例。
   *
   * @param scopeId 作用域标识名（根节点默认 `'root'`）。
   * @param parent 父作用域；省略或传 `null` 时表示创建全新的根上下文。
   */
  constructor(scopeId = 'root', parent: MiniContext | null = null) {
    this.scopeId = scopeId
    this.parent = parent
    // 1. 根节点指向自身，所有子作用域沿父链直接缓存根节点引用，避免每次访问都递归上溯
    this.root = parent ? parent.root : this

    // 2. 用 Proxy 拦截属性读取：先查自身属性/原型方法，找不到再回退到服务容器
    //    这样 `ctx.getService('foo')` 与 `ctx.foo` 等价，同时不会遮蔽 `ctx.on`、`ctx.dispose` 等内置方法
    const proxy = new Proxy(this, {
      get(target, prop, receiver) {
        // 仅拦截字符串属性名，且避开类自身已有的字段和方法（避免覆盖符号属性或内置原型属性）
        if (typeof prop === 'string' && !(prop in target)) {
          if (target.hasService(prop)) {
            return target.getService(prop)
          }
        }
        // 使用 Reflect.get 并透传 receiver，确保 getter 与方法调用保持正确的 `this` 绑定
        return Reflect.get(target, prop, receiver)
      },
    })
    // 3. 显式保存代理对象引用：JS 中 `proxy !== rawTarget`！
    //    如果在下方 `parent.children.add(this)` 而销毁时 `parent.children.delete(proxy)`（反之亦然），
    //    会导致子作用域永远无法从父节点的 Set 中移除，造成隐蔽的空壳节点内存泄漏
    this.selfProxy = proxy

    // 4. 若存在父作用域，把同一个 proxy 引用登记为父节点的子节点
    if (parent) {
      parent.children.add(proxy)
    }

    // 5. 返回 proxy，使得 `new MiniContext(...)` 的调用方拿到的始终是可动态访问服务的代理对象
    return proxy
  }

  /** 当前作用域是否已被销毁（只读访问器）。 */
  get disposed(): boolean {
    return this._disposed
  }

  /** 返回整个作用域树的根上下文（用于跨插件全局注册或从子插件中创建顶层作用域）。 */
  get rootContext(): MiniContext {
    return this.root
  }

  /**
   * 存活守卫：禁止在已销毁的作用域上继续挂载资源，避免“幽灵注册”复活或泄漏。
   *
   * @param action 正在尝试执行的操作名，用于拼接清晰的报错信息。
   */
  private assertAlive(action: string): void {
    if (this._disposed) {
      throw new Error(`无法在已销毁的作用域 "${this.scopeId}" 上执行 ${action}`)
    }
  }

  /**
   * 创建子作用域（例如为每个插件或每个独立会话创建隔离的作用域）。
   * 父作用域销毁时，所有子作用域会先于父作用域被递归销毁。
   *
   * @param name 子作用域短名，会自动拼接到父 `scopeId` 之后。
   * @returns 新建的子作用域代理实例。
   */
  scope(name: string): MiniContext {
    this.assertAlive('scope()')
    return new MiniContext(`${this.scopeId}/${name}`, this)
  }

  /**
   * 注册一个可逆副作用：在当前作用域 `dispose()` 时自动执行清理函数。
   * 返回的包装函数具备幂等性与自摘除能力，既可提前手动调用，也可交由作用域统一回收。
   *
   * @param disposer 实际的资源释放逻辑。
   * @returns 幂等、安全、会自动从当前作用域 `disposers` 中摘除的清理函数。
   */
  effect(disposer: Disposer): Disposer {
    this.assertAlive('effect()')
    // 1. 幂等锁：确保无论是手动调用还是作用域销毁触发，底层 disposer 严格只执行一次
    let called = false
    const safeDisposer: Disposer = () => {
      if (called) return
      called = true
      // 2. 提前释放时立刻从当前作用域的列表中摘除，防止长生命周期父作用域数组无限膨胀
      const idx = this.disposers.indexOf(safeDisposer)
      if (idx !== -1) this.disposers.splice(idx, 1)
      // 3. 最后执行真正的清理逻辑
      disposer()
    }
    this.disposers.push(safeDisposer)
    return safeDisposer
  }

  /**
   * 向共享上下文提供一项服务（例如 `ctx.provide('llm', llmRuntime)`）。
   * 服务注册本身也是一项可逆副作用：提供者作用域销毁时，该服务会被自动移除。
   *
   * @param key 全局唯一的服务键名。
   * @param service 服务实例对象。
   * @returns 用于提前注销该服务的幂等 disposer。
   * @throws 若同名服务已注册则抛错，防止新旧提供方互相静默覆盖。
   */
  provide<T>(key: string, service: T): Disposer {
    this.assertAlive(`provide("${key}")`)
    // 1. 重名保护：同一时刻一个服务槽位只允许一个活跃提供方
    if (this.root.services.has(key)) {
      throw new Error(`服务 "${key}" 已被注册，不能重复提供`)
    }
    // 2. 写入根服务表并广播就绪事件，方便观测者实时感知服务上线
    this.root.services.set(key, service)
    this.root.emit('internal/service-ready', key, service)
    // 3. 立刻尝试唤醒因缺少该服务而挂起的等待插件（支持乱序挂载与链式激活）
    this.root.tryActivatePendingPlugins()

    // 4. 返回与当前作用域绑定的清理函数
    return this.effect(() => {
      // 防陈旧 disposer 原则：仅当注册表里仍是当年注册的同一个对象引用时才删除，
      // 避免热切换场景下旧提供方迟到的清理逻辑误删新上线服务
      if (this.root.services.get(key) === service) {
        this.root.services.delete(key)
        this.root.emit('internal/service-disposed', key)
      }
    })
  }

  /**
   * 判断指定服务键名是否已在根上下文中注册。
   */
  hasService(key: string): boolean {
    return this.root.services.has(key)
  }

  /**
   * 读取已注册的服务实例；若尚未注册则显式抛出错误，避免下游拿到 `undefined` 后才在深处崩溃。
   */
  getService<T = unknown>(key: string): T {
    if (!this.root.services.has(key)) {
      throw new Error(`服务 "${key}" 尚未注册`)
    }
    return this.root.services.get(key) as T
  }

  /**
   * 挂载一个插件定义。
   * 若插件声明了 `inject` 且存在尚未就绪的依赖服务，则进入等待队列，待所有依赖齐备后自动激活。
   *
   * @param def 插件定义对象。
   * @returns 用于卸载该插件并递归回收其全部副作用的幂等 disposer。
   */
  plugin(def: PluginDefinition): Disposer {
    this.assertAlive(`plugin("${def.name}")`)
    // 1. 构造等待记录并绑定挂载目标作用域（不是激活时的根作用域）
    const entry: PendingPlugin = {
      plugin: def,
      targetCtx: this,
      activated: false,
      disposed: false,
    }
    this.root.pendingPlugins.push(entry)
    // 2. 立即尝试一轮激活；若无依赖或依赖已就绪，本次调用内就会同步完成 apply()
    this.root.tryActivatePendingPlugins()

    // 3. 将插件生命周期登记到当前作用域，支持随时卸载或随父作用域自动连带销毁
    return this.effect(() => {
      if (entry.disposed) return
      entry.disposed = true
      const idx = this.root.pendingPlugins.indexOf(entry)
      if (idx !== -1) this.root.pendingPlugins.splice(idx, 1)
      // 销毁该插件专属子作用域：它注册的服务、事件监听、子插件与 effect 会全部按 LIFO 撤销
      entry.childScope?.dispose()
    })
  }

  /**
   * 拓扑激活循环：反复扫描等待队列，直到没有任何新插件满足激活条件为止。
   * 必须在根上下文上调用，因为 `this.services` 与 `this.pendingPlugins` 仅根节点维护数据。
   */
  private tryActivatePendingPlugins(): void {
    // 1. 使用 `progressed` 不动点循环，支持链式依赖 A -> B -> C 在一次服务就绪后连续激活
    let progressed = true
    while (progressed) {
      progressed = false
      // 2. 拷贝数组快照再遍历：插件 apply() 内部可能继续调用 plugin() 往队列末尾追加新条目，
      //    或调用 disposer 移除旧条目；使用快照可避免遍历过程跳项或死循环
      for (const entry of [...this.pendingPlugins]) {
        if (entry.activated || entry.disposed || entry.targetCtx.disposed) continue
        const deps = entry.plugin.inject ?? []
        const allReady = deps.every(dep => this.services.has(dep))
        if (!allReady) continue

        // 3. 必须在调用 apply() 之前置为 activated = true！
        //    因为 apply() 内部如果调用 provide()，会重入触发 tryActivatePendingPlugins()，
        //    提前标记状态可杜绝同一插件被重入递归激活两次
        entry.activated = true
        progressed = true
        // 4. 在目标父作用域下隔离出专属子作用域，并保存引用以便日后精准卸载
        const pluginScope = entry.targetCtx.scope(`plugin:${entry.plugin.name}`)
        entry.childScope = pluginScope
        // 5. 执行插件逻辑；若直接返回清理函数，自动登记为该插件子作用域的 effect
        const maybeDisposer = entry.plugin.apply(pluginScope)
        if (typeof maybeDisposer === 'function') {
          pluginScope.effect(maybeDisposer)
        }
      }
    }
  }

  /**
   * 监听事件。监听器自动绑定到当前作用域，作用域销毁时自动注销。
   *
   * @param event 事件名称。
   * @param listener 事件回调函数。
   * @param options 可选配置；传 `{ prepend: true }` 可插入队首获得最高执行优先级。
   * @returns 用于提前注销该监听器的幂等 disposer。
   */
  on(event: string, listener: EventListener, options?: ListenerOptions): Disposer {
    this.assertAlive(`on("${event}")`)
    // 1. 按需初始化该事件通道的监听器队列
    let list = this.root.listeners.get(event)
    if (!list) {
      list = []
      this.root.listeners.set(event, list)
    }
    const record: RegisteredListener = { fn: listener, scopeId: this.scopeId }
    // 2. 高优先级策略插件（如安全黑名单/限流）插入队首，普通插件追加队尾
    if (options?.prepend) {
      list.unshift(record)
    } else {
      list.push(record)
    }

    // 3. 注册可逆注销逻辑：若该事件通道最后一个监听器被移除，顺手删除 Map 键避免空数组残留
    return this.effect(() => {
      const current = this.root.listeners.get(event)
      if (!current) return
      const idx = current.indexOf(record)
      if (idx !== -1) current.splice(idx, 1)
      if (current.length === 0) this.root.listeners.delete(event)
    })
  }

  /**
   * 模式 1：`emit` —— 同步广播观察，不等待异步结果，无返回值。
   * 适用于 `session/event`、`logger/record` 等“只通知不拦截”的扩展点。
   */
  emit(event: string, ...args: unknown[]): void {
    const list = this.root.listeners.get(event)
    if (!list) return
    // 遍历快照：防止某个监听器在回调中把自己 disposer 卸载，导致原数组索引前移而跳过下一个监听器
    for (const { fn } of [...list]) {
      fn(...args)
    }
  }

  /**
   * 模式 2：`waterfall` —— 洋葱模型（环绕中间件）。
   * 每个监听器签名为 `(...args, next) => result`：
   * - 调用 `next()` 会继续委托给下游中间件或最终处理器 `finalHandler`；
   * - 调用 `next(newArg1, ...)` 可在向下传递前改写参数；
   * - 不调用 `next()` 直接返回即实现短路拦截（例如权限拒绝、限流或黑名单）；
   * - 允许在循环或 catch 中多次调用 `next()`，从而天然支持重试中间件。
   */
  waterfall<R>(event: string, args: unknown[], finalHandler: (...args: any[]) => R): R {
    // 1. 捕获执行瞬间的监听器快照，保证整条洋葱链条在执行途中结构稳定
    const list = [...(this.root.listeners.get(event) ?? [])]
    // 2. 递归构造调度函数：第 index 层负责调用第 index 个监听器，并注入指向 index + 1 的 next
    const dispatch = (index: number, currentArgs: unknown[]): R => {
      // 到达洋葱最内层：调用业务核心处理函数
      if (index >= list.length) {
        return finalHandler(...currentArgs)
      }
      const listener = list[index]!
      // 若调用 next() 时传入了覆盖参数则替换之，否则继续沿用上一层的 currentArgs
      const next = (...overrideArgs: unknown[]): R => {
        return dispatch(index + 1, overrideArgs.length > 0 ? overrideArgs : currentArgs)
      }
      return listener.fn(...currentArgs, next)
    }
    return dispatch(0, args)
  }

  /**
   * 模式 3：`parallel` —— 并发扇出执行所有监听器并 `await` 全部完成。
   * 适用于多个彼此独立的异步通知器或观测器；不收集返回值。
   */
  async parallel(event: string, ...args: unknown[]): Promise<void> {
    const list = [...(this.root.listeners.get(event) ?? [])]
    // 用 Promise.resolve 包裹，兼容同步监听器与返回 Promise 的异步监听器
    await Promise.all(list.map(({ fn }) => Promise.resolve(fn(...args))))
  }

  /**
   * 模式 4：`serial` —— 按注册顺序逐个串行 `await` 监听器，返回最后一个非 `undefined` 的结果。
   * 适用于启动钩子、状态机收尾检查等必须保证先后时序的异步流程。
   */
  async serial<R = void>(event: string, ...args: unknown[]): Promise<R | undefined> {
    const list = [...(this.root.listeners.get(event) ?? [])]
    let lastResult: R | undefined
    for (const { fn } of list) {
      const res = await fn(...args)
      // 忽略没有表达意见（返回 undefined）的监听器，保留最近一个有效返回值
      if (res !== undefined) lastResult = res as R
    }
    return lastResult
  }

  /**
   * 模式 5：`bail` —— 同步按序询问，遇到第一个返回非 `undefined` 的监听器立即短路返回。
   * 适用于命令路由匹配、首个策略裁决等“谁先认领谁拍板”的场景。
   */
  bail<R>(event: string, ...args: unknown[]): R | undefined {
    const list = [...(this.root.listeners.get(event) ?? [])]
    for (const { fn } of list) {
      const res = fn(...args)
      if (res !== undefined) return res as R
    }
    return undefined
  }

  /** 列出当前根上下文中所有已注册的服务键名（用于调试与诊断命令）。 */
  listServices(): string[] {
    return [...this.root.services.keys()]
  }

  /** 查看每个事件通道上当前挂载的监听器数量（用于内存泄漏排查与可观测）。 */
  listEvents(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [name, list] of this.root.listeners.entries()) {
      out[name] = list.length
    }
    return out
  }

  /** 递归导出当前作用域及其所有子作用域的树形快照，便于验证热卸载后节点数严格归位。 */
  inspectTree(): ScopeTreeNode {
    // 1. 统计精确归属于当前 `scopeId` 的监听器数量
    let listenerCount = 0
    for (const list of this.root.listeners.values()) {
      for (const rec of list) {
        if (rec.scopeId === this.scopeId) listenerCount += 1
      }
    }
    // 2. 递归采集子节点快照，构建完整作用域树
    return {
      scopeId: this.scopeId,
      disposed: this._disposed,
      listenerCount,
      disposerCount: this.disposers.length,
      children: [...this.children].map((c) => c.inspectTree()),
    }
  }

  /** 诊断所有尚未激活的插件，精确列出每个插件缺失的依赖服务名。 */
  inspectPendingPlugins(): PendingPluginInfo[] {
    const pending: PendingPluginInfo[] = []
    for (const entry of this.root.pendingPlugins) {
      if (entry.activated || entry.disposed) continue
      const deps = entry.plugin.inject ?? []
      const missing = deps.filter((d) => !this.root.services.has(d))
      pending.push({
        name: entry.plugin.name,
        targetScopeId: entry.targetCtx.scopeId,
        required: deps,
        missing,
      })
    }
    return pending
  }

  /**
   * 检测尚未激活插件之间是否存在声明级循环依赖（例如 A inject B 且 B inject A）。
   * 插件需声明可选的 `provides` 字段，内核才能建立 `service -> plugin` 的反向依赖映射。
   *
   * @returns 去重后的循环依赖报告数组；无环时返回空数组。
   */
  detectCircularDependencies(): CircularDependencyReport[] {
    // 1. 仅筛选仍处于等待状态的有效插件，并构建“服务名 -> 提供该服务的未激活插件”索引
    const activePending = this.root.pendingPlugins.filter((e) => !e.activated && !e.disposed)
    const providerByService = new Map<string, PendingPlugin>()
    for (const entry of activePending) {
      for (const svc of entry.plugin.provides ?? []) {
        providerByService.set(svc, entry)
      }
    }

    const reports: CircularDependencyReport[] = []
    const seenKeys = new Set<string>()

    // 2. 深度优先搜索（DFS）：用 `stack` 记录当前递归路径，用 `visiting` 标记灰点（仍在栈中）
    const dfs = (entry: PendingPlugin, stack: string[], visiting: Set<string>): void => {
      const name = entry.plugin.name
      if (visiting.has(name)) {
        // 遇到正在访问中的节点说明找到一条回边，截取从首次出现位置到当前闭合节点的完整环路
        const start = stack.indexOf(name)
        const cycle = [...stack.slice(start), name]
        // 关键去重细节：先切片去掉末尾闭合的重复节点，再按字典序排序拼接成规范键！
        // 否则 `['a', 'b', 'a']` 会得到 `'a|a|b'`，而 `['b', 'a', 'b']` 会得到 `'a|b|b'`，同一个环会被重复上报
        const key = [...cycle.slice(0, -1)].sort().join('|')
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          reports.push({
            cycle,
            description: `检测到循环依赖死锁: ${cycle.join(' -> ')}`,
          })
        }
        return
      }
      visiting.add(name)
      stack.push(name)
      for (const dep of entry.plugin.inject ?? []) {
        // 若该服务已经在线，就不会造成等待阻塞，跳过该边
        if (this.root.services.has(dep)) continue
        const provider = providerByService.get(dep)
        if (provider) {
          dfs(provider, stack, visiting)
        }
      }
      // 3. 回溯出栈，恢复状态以继续探索其他分支路径
      stack.pop()
      visiting.delete(name)
    }

    for (const entry of activePending) {
      dfs(entry, [], new Set())
    }
    return reports
  }

  /**
   * 销毁当前作用域（DFS 先子后父 + LIFO 后进先出）：
   * 1. 先递归销毁所有子作用域，保证依赖父作用域资源的子插件先安全退场；
   * 2. 再按 LIFO 顺序执行当前作用域上的全部 disposer，保证后注册的副作用先释放；
   * 3. 最后用 `this.selfProxy` 把自己从父作用域的 `children` 集合中摘除。
   */
  dispose(): void {
    // 1. 幂等守卫：重复调用 dispose() 直接返回，防止循环引用或重复清理
    if (this._disposed) return
    this._disposed = true

    // 2. 阶段一（DFS 先子后父）：遍历快照，避免子作用域销毁时反向 delete 影响遍历
    for (const child of [...this.children]) {
      child.dispose()
    }
    this.children.clear()

    // 3. 阶段二（LIFO 逆序）：从数组末尾向前执行，确保资源释放顺序与初始化顺序严格相反
    for (let i = this.disposers.length - 1; i >= 0; i--) {
      const fn = this.disposers[i]
      fn?.()
    }
    this.disposers.length = 0

    // 4. 阶段三：必须使用与构造器 `parent.children.add(proxy)` 相同的 `selfProxy` 引用执行删除，
    //    彻底消除 Proxy Identity 不一致导致的作用域节点泄漏
    if (this.parent) {
      this.parent.children.delete(this.selfProxy)
    }
  }
}
