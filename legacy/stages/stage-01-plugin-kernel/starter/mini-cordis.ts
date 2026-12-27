/**
 * 阶段 1 练习骨架：MiniCordis —— 仿 DeepSeek Harness (Cordis) 插件微内核
 *
 * 使用方法：
 * 1. 运行 `pnpm test:starter stages/stage-01-plugin-kernel/starter/starter.test.ts` 看到红灯；
 * 2. 按下面各方法的中文 TODO 提示逐步实现依赖注入、5 种事件分发与作用域回收；
 * 3. 卡住时可对照参考实现 `../capstone/mini-cordis.ts`。
 */

/** 无参清理函数：调用后撤销对应副作用。 */
export type Disposer = () => void

/** 通用事件监听器签名。 */
export type EventListener = (...args: any[]) => any

/** 事件监听注册选项。 */
export interface ListenerOptions {
  /** 是否插入队首（用于安全护栏、限流或最外层计时器）。 */
  prepend?: boolean
}

/** 插件定义契约。 */
export interface PluginDefinition {
  /** 插件名称，用于生成子作用域 ID（`plugin:<name>`）及诊断。 */
  name: string
  /** 启动前必须就绪的服务键名列表。 */
  inject?: readonly string[]
  /** 可选：声明该插件提供的服务键名，用于循环依赖诊断。 */
  provides?: readonly string[]
  /** 插件激活入口；若返回清理函数，微内核会自动将其登记为 `effect()`。 */
  apply(ctx: MiniContext): void | Disposer
}

/** 作用域树快照节点。 */
export interface ScopeTreeNode {
  readonly scopeId: string
  readonly disposed: boolean
  readonly listenerCount: number
  readonly disposerCount: number
  readonly children: ScopeTreeNode[]
}

/** 尚未激活插件的诊断信息。 */
export interface PendingPluginInfo {
  readonly name: string
  readonly targetScopeId: string
  readonly required: readonly string[]
  readonly missing: string[]
}

/** 循环依赖诊断报告。 */
export interface CircularDependencyReport {
  readonly cycle: string[]
  readonly description: string
}

/**
 * MiniCordis 插件上下文 & 作用域树节点。
 *
 * 架构不变量：
 * - 服务表 `services`、事件总线 `listeners` 与等待队列 `pendingPlugins` 集中放在根节点 `root`；
 * - `disposers` 与 `children` 归属于各自的作用域节点，卸载时 DFS 先子后父 + LIFO 倒序回收；
 * - 使用 `Proxy` 支持 `ctx.myService` 动态读取已注册服务，且务必保存 `selfProxy` 保证 `Set` 引用一致。
 */
export class MiniContext {
  readonly scopeId: string
  readonly parent: MiniContext | null
  private readonly root: MiniContext

  /** 允许通过 `ctx.<serviceKey>` 动态访问已注册服务。 */
  [serviceKey: string]: any

  /**
   * TODO 实现步骤：
   * 1. 设置 `this.scopeId = scopeId`、`this.parent = parent`、`this.root = parent ? parent.root : this`；
   * 2. 创建 `Proxy(this, { get(target, prop, receiver) { ... } })`：
   *    - 若 `typeof prop === 'string' && !(prop in target)` 且 `target.hasService(prop)`，返回 `target.getService(prop)`；
   *    - 否则 `return Reflect.get(target, prop, receiver)`；
   * 3. 保存 `this.selfProxy = proxy`；若存在 `parent`，把 `proxy` 加入 `parent.children`；
   * 4. 返回 `proxy`。
   */
  constructor(scopeId = 'root', parent: MiniContext | null = null) {
    this.scopeId = scopeId
    this.parent = parent
    this.root = parent ? parent.root : this
  }

  /** 当前作用域是否已销毁。 */
  get disposed(): boolean {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 返回整个作用域树的根上下文。 */
  get rootContext(): MiniContext {
    return this.root
  }

  /**
   * 创建子作用域（`scopeId` 拼接为 `${this.scopeId}/${name}`）。
   * TODO：先检查 `!this.disposed`，再返回 `new MiniContext(...)`。
   */
  scope(name: string): MiniContext {
    void name
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 注册可逆副作用，返回幂等且会自摘除的清理函数。
   * TODO：
   * 1. 检查当前作用域存活；
   * 2. 包装 `safeDisposer`，内部用 `called` 锁保证只执行一次；
   * 3. 先从 `this.disposers` 摘除自己，再执行真实 `disposer()`。
   */
  effect(disposer: Disposer): Disposer {
    void disposer
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 向根上下文提供服务并触发等待插件激活。
   * TODO：
   * 1. 若同名服务已注册则抛错；
   * 2. 写入 `root.services`，广播 `internal/service-ready`，并调用 `tryActivatePendingPlugins()`；
   * 3. 通过 `this.effect()` 返回清理函数（仅当注册表中仍是同一个对象引用时才删除）。
   */
  provide<T>(key: string, service: T): Disposer {
    void key
    void service
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 判断服务是否已注册。 */
  hasService(key: string): boolean {
    void key
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 读取服务实例；若未注册应抛出清晰错误。 */
  getService<T = unknown>(key: string): T {
    void key
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 挂载插件定义（支持乱序依赖注入）。
   * TODO：
   * 1. 把插件加入 `root.pendingPlugins`；
   * 2. 调用不动点激活循环 `tryActivatePendingPlugins()`（先置 `activated = true` 再调 `apply(pluginScope)` 防重入）；
   * 3. 若 `apply()` 返回函数，自动登记为 `pluginScope.effect(...)`；
   * 4. 返回用于卸载该插件并销毁 `childScope` 的 disposer。
   */
  plugin(def: PluginDefinition): Disposer {
    void def
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 注册事件监听器（支持 `{ prepend: true }` 抢占队首）。
   * TODO：监听记录需包含 `scopeId`，并返回从队列摘除（空队列顺手删 Map 键）的 disposer。
   */
  on(event: string, listener: EventListener, options?: ListenerOptions): Disposer {
    void event
    void listener
    void options
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 模式 1：`emit` —— 遍历快照同步广播，无返回值。 */
  emit(event: string, ...args: unknown[]): void {
    void event
    void args
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 模式 2：`waterfall` —— 洋葱模型（环绕中间件）。
   * TODO：监听器签名为 `(...args, next) => result`；支持改写参数、短路拦截与多次调用 `next()` 重试。
   */
  waterfall<R>(event: string, args: unknown[], finalHandler: (...args: any[]) => R): R {
    void event
    void args
    void finalHandler
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 模式 3：`parallel` —— 并发扇出执行所有监听器并 `await Promise.all(...)`。 */
  async parallel(event: string, ...args: unknown[]): Promise<void> {
    void event
    void args
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 模式 4：`serial` —— 按序串行 `await`，返回最后一个非 `undefined` 的结果。 */
  async serial<R = void>(event: string, ...args: unknown[]): Promise<R | undefined> {
    void event
    void args
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 模式 5：`bail` —— 同步按序询问，遇到第一个非 `undefined` 结果立即短路返回。 */
  bail<R>(event: string, ...args: unknown[]): R | undefined {
    void event
    void args
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 列出所有已注册服务键名。 */
  listServices(): string[] {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 查看每个事件通道当前的监听器数量。 */
  listEvents(): Record<string, number> {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 递归导出作用域树快照。 */
  inspectTree(): ScopeTreeNode {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 诊断所有尚未激活的插件及缺失依赖。 */
  inspectPendingPlugins(): PendingPluginInfo[] {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /** 使用 DFS 检测未激活插件之间的声明级循环依赖（去重规范键）。 */
  detectCircularDependencies(): CircularDependencyReport[] {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }

  /**
   * 销毁当前作用域。
   * TODO：
   * 1. 幂等守卫：已销毁直接 return；
   * 2. 先 DFS 递归销毁所有 `children`（遍历快照）；
   * 3. 再 LIFO 逆序执行所有 `disposers`；
   * 4. 最后用 `selfProxy` 从 `parent.children` 中删除自己。
   */
  dispose(): void {
    throw new Error('TODO: 请按阶段 1 教程完成实现')
  }
}
