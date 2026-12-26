# 1.5 阶段 1 大作业实战：从零构建『MiniCordis 可热插拔自动化宿主引擎』

写一个 30 行的微内核 demo 很容易，但真正检验设计的时刻，是把日志、命令总线、安全护栏、配置热重载和交互式诊断控制台全部作为**平等插件**挂在同一棵作用域树上，然后在运行中不停地禁用、启用、重配置、乱序启动，看节点数是不是依然严格归位。

本讲参考实现位于 `stages/stage-01-plugin-kernel/capstone/`。你可以先跑一遍演示和交互控制台，再回头对照源码复盘每一层的设计取舍：

```bash
pnpm stage1:capstone   # 非交互式全链路演示
pnpm stage1:cli        # 交互式宿主控制台
```

---

## 1. 系统架构与插件清单

整个宿主引擎没有硬编码业务 `if/else`，由 **1 个微内核 + 5 个平等插件 + 1 个动态扩展插件** 组成：

```text
stages/stage-01-plugin-kernel/capstone/
├── mini-cordis.ts                   # 微内核：Context + inject + 5 种事件 + 诊断 + Scope Tree
├── host-app.ts                      # 宿主启动器与交互控制台（支持 /enable /disable /reload）
├── demo.ts                          # 非交互式全链路演示脚本
├── mini-cordis.test.ts              # 6 组 Vitest 验收测试
└── plugins/
    ├── logger-plugin.ts             # 插件 1：结构化审计日志服务 (ctx.logger)
    ├── command-bus-plugin.ts        # 插件 2：命令总线 Seam (ctx.commands + command/execute waterfall)
    ├── rate-limit-plugin.ts         # 插件 3：令牌桶限流 + 黑名单安全护栏中间件
    ├── config-watcher-plugin.ts     # 插件 4：仿 dsh-hmr 的 JSON 配置热重载引擎 (ctx.hmr)
    └── builtin-commands-plugin.ts   # 插件 5：实用与系统诊断命令集 (help/calc/echo/sys:*)
```

### 刻意倒序挂载，验证 `inject` 自动激活

在 `host-app.ts` 里，我们故意把插件的挂载顺序完全倒过来写：

```ts
// 前 3 个插件因缺失依赖先进入 pendingPlugins 等待队列
ctx.plugin(createBuiltinCommandsPlugin())       // 依赖 commands, logger
ctx.plugin(createCommandBusPlugin())            // 依赖 logger
ctx.plugin(createConfigWatcherPlugin(cfgPath))  // 依赖 logger
// 最后才挂载底层 logger；它一就绪，上方 3 个插件会在两轮不动点循环内全部激活
ctx.plugin(createLoggerPlugin({ level: 'info', maxEntries: 100 }))
```

`createLoggerPlugin` 注册出 `ctx.logger` 后，微内核在两轮循环里自动完成激活：

1. 第一轮唤醒 `command-bus`（提供 `ctx.commands`）和 `config-watcher-hmr`（提供 `ctx.hmr`）；
2. 第二轮立刻唤醒 `builtin-commands`（注册 `help`、`echo`、`calc`、`sys:services`、`sys:tree`、`sys:pending`、`sys:logs`）。

### 从内存微内核到生产级启动层

本阶段我们先在内存里把 `Context`、声明式 `inject`、五种事件分发模式、LIFO 作用域回收与增量热重载彻底跑通。到了 **[阶段 9.1（`/stages/stage-09/01-declarative-yaml-profile-and-hmr`）](/stages/stage-09/01-declarative-yaml-profile-and-hmr)**，我们会在这套微内核之上补齐完整启动层：声明式 YAML 配置树、`dsh.profile` / `dsh.bundle` 分层组装、`unwrapExports` 模块解包规范，以及基于真实文件监视的热重载（HMR）。

---

## 2. 分 6 步构建复盘

### Step 1：给微内核加上可观测性（`mini-cordis.ts`）

除了基础的 `provide` / `plugin` / `on` / `effect`，可排障的微内核至少要能回答三个问题：

- `inspectTree()`：当前挂着哪些作用域？各自有几个监听器和几个 disposer？（用来抓 `Proxy Identity` 这类节点泄漏）
- `inspectPendingPlugins()`：有哪些插件卡在等待队列里？具体缺哪个服务？
- `detectCircularDependencies()`：是不是写出了 `A -> B -> A` 循环依赖？

### Step 2：结构化审计日志服务（`plugins/logger-plugin.ts`）

支持四级日志过滤（`debug < info < warn < error`）、固定容量环形缓冲区（防止长跑进程内存无限涨）、可选 JSONL 文件追加落盘，并通过 `ctx.emit('logger/record', record)` 广播给后续可能接入的监控插件。

### Step 3：命令总线 Seam（`plugins/command-bus-plugin.ts`）

所有命令执行统一流经 `command/execute` waterfall 管道，记录毫秒耗时 `durationMs` 和可选拦截者标识 `blockedBy`。关键设计是 `register(def, scopeCtx)` 把命令注册绑定在**调用方插件的作用域**上——这样动态插件 `greeting-ext` 被热卸载时，它的 `greet` 命令会自动从总线上摘除。

### Step 4：令牌桶限流与黑名单安全中间件（`plugins/rate-limit-plugin.ts`）

使用 `{ prepend: true }` 挂到最外层，实现标准的 Token Bucket（令牌桶）算法：

- `capacity` 允许合理突发；
- 按时间差连续补充令牌：`tokens = Math.min(capacity, tokens + elapsedSec * refillPerSec)`；
- 命中黑名单或令牌耗尽时不调用 `next()` 直接短路，并在返回值里写明 `blockedBy`；
- 显式豁免 `help` 与 `sys:*` 诊断命令，保证管理员在限流触发时仍能进控制台排障。

### Step 5：配置驱动热重载引擎（`plugins/config-watcher-plugin.ts`）

维护 `factories`（插件工厂表）和 `mounted`（已挂载实例的 `disposer` + 序列化配置快照）。每次 `applyConfig()` 或 `reloadFromFile()` 时只对新增、移除、配置变更三类条目做增量处理，并返回结构化 `HmrReloadSummary`（`mounted` / `disposed` / `reloaded` / `unchanged`）。

### Step 6：运行控制台并验证真实热插拔

```bash
# 1. 自动化端到端演示
pnpm stage1:capstone

# 2. 阶段 1 全套 6 组单元测试
pnpm test stages/stage-01-plugin-kernel

# 3. 启动交互式宿主控制台
pnpm stage1:cli
```

进入 `host >` 提示符后，按顺序执行下面几条命令，亲眼核对节点变化和拦截行为：

```text
host > help
host > sys:tree
host > greet 小白
host > echo rm -rf /           # 观察黑名单短路拦截与 blockedBy 来源
host > /disable rate-limit     # 运行中热卸载限流与安全守卫
host > sys:tree                # 确认 plugin:rate-limit-guard 节点彻底消失
host > echo rm -rf /           # 守卫已卸载，此时可以正常回显
host > /enable rate-limit      # 重新热挂载，防线立刻恢复
host > sys:logs 8              # 查看结构化审计记录
```

---

## 3. 验收自检清单

- [ ] `pnpm stage1:ex1` ～ `pnpm stage1:ex4` 全部跑通，能讲清每个实验要验证的单一机制
- [ ] `pnpm stage1:capstone` 完整输出乱序激活、限流、黑名单、HMR 变更摘要、作用域树与循环依赖诊断
- [ ] `pnpm test stages/stage-01-plugin-kernel` 显示 `6 passed (6)`
- [ ] 在 `pnpm stage1:cli` 中执行 `/disable rate-limit` 后，通过 `sys:tree` 确认作用域节点数严格减 1
- [ ] 能说清 `dsh` Postmortem 0001 中两个 Bug 的各自成因，以及为什么直接 `ctx.plugin({ name, inject, apply })` 的测试测不出来

---

## 4. 渐进式手敲三里程碑（V1 最小核心 → V2 核心不变量 → V3 完整实现）

按下面三个里程碑推进，不要试图一次性写完微内核和全部 5 个插件。每完成一步都用 `starter/` 红绿测试及时确认边界：

- **V1 最小核心（服务注册与事件派发）**：先在 `mini-cordis.ts` 里实现 `provide()`、`getService()`、`hasService()`、`on()` 以及同步 `emit()`，让独立插件之间能通过共享根上下文通信。
- **V2 核心不变量（乱序激活、洋葱拦截与可逆回收）**：补齐基于 `inject` 的不动点激活队列、`inspectPendingPlugins()` 与 DFS `detectCircularDependencies()` 死锁诊断；实现 `waterfall` / `parallel` / `serial` / `bail` 全部五种分发模式；守住 `effect()` 幂等锁、先子后父 LIFO 销毁，以及构造器里统一 `selfProxy` 身份（杜绝作用域节点泄漏）。
- **V3 完整实现（可热插拔宿主引擎）**：挂载 `logger`、`command-bus`、`rate-limit-guard`、`config-watcher-hmr` 与 `builtin-commands` 五个平等插件，验证倒序挂载自动唤醒、黑名单短路 `blockedBy` 溯源与运行中 `/disable` → `/enable` 增量热重载。

**`starter/` 红绿测试实操命令**：

```bash
# 1. 初次运行查看红灯用例清单（按里程碑逐个点亮）
pnpm test:starter stages/stage-01-plugin-kernel/starter

# 2. 每完成一个里程碑，重跑该命令直到对应测试由红转绿
# 3. 全部变绿后，再跑完整验收测试与端到端演示
pnpm test stages/stage-01-plugin-kernel && pnpm stage1:capstone
```

---

## 5. 进阶拓展挑战

1. **拓展 A：接入真实 `fs.watch` 自动文件热重载**。在 `config-watcher-plugin.ts` 里增加 `startWatching()` 方法，监听配置文件变动并防抖（debounce 150ms）自动调用 `reloadFromFile()`，同时把 `watcher.close()` 包进 `ctx.effect()`。
2. **拓展 B：导出 Mermaid 依赖图**。新增命令 `sys:graph`，遍历活跃插件及其 `inject` / `provides`，输出一段可直接贴进 Markdown 的 `mermaid` DAG 图。
3. **拓展 C：命令超时熔断中间件**。通过 `command/execute` waterfall 给慢命令加上可配置超时限制。
4. **拓展 D：补一条真实入口 e2e 测试**。借鉴 Postmortem 0001 的做法，用子进程启动真实 `host-app.ts`，验证至少一条非模型调用的核心命令与一次 `/disable` -> `/enable` 周期，而不是只测内存里的函数调用。

---

## 6. 下一步启航

到这里，阶段 0（LLM 底层与 SSE 流式对话）和阶段 1（Cordis 插件微内核与宿主引擎）已经完成。你现在手上有两个独立可运行、带自动化测试的项目：`dsh-chat-cli` 和 `mini-cordis-engine`。

接下来进入 **[阶段 2：事件溯源会话日志（Session & Surface）](/stages/stage-02/01-event-sourcing-and-append-only)**，看看 `dsh` 如何把每一次用户消息、模型输出和工具调用都记录成不可篡改的追加式日志，并支持 fork 与版本迁移。

---

<!-- BEGIN FULL-SOURCE:stage1-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`mini-cordis-engine`** 的全部 **9 个完整源文件**，没有任何省略！

#### 文件 1/9：插件微内核 mini-cordis.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/mini-cordis.ts`

```ts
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
```

#### 文件 2/9：结构化审计日志插件 logger-plugin.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/plugins/logger-plugin.ts`

```ts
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
```

#### 文件 3/9：命令总线 Seam 插件 command-bus-plugin.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/plugins/command-bus-plugin.ts`

```ts
/**
 * 插件 2：命令总线能力 Seam（ctx.commands）
 *
 * 核心架构意义：
 * 所有命令执行都统一流经 `command/execute` waterfall 洋葱管道，
 * 因此日志审计、令牌桶限流、黑名单拦截、耗时监控都可以作为完全独立的中间件插件热插拔，
 * 无需修改命令总线或任何具体业务命令一行代码！
 */

import type { Disposer, MiniContext, PluginDefinition } from '../mini-cordis.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 单次命令调用的上下文快照，贯穿整条 `command/execute` waterfall 管道。
 */
export interface CommandInvocation {
  /** 解析后的命令名（输入按空白切分后的首个 token）。 */
  readonly name: string
  /** 除命令名外的参数数组。 */
  readonly args: readonly string[]
  /** 去除首尾空白后的原始命令行字符串，供黑名单关键词匹配或审计日志记录。 */
  readonly rawInput: string
  /** 调用方标识（默认 `'local-user'`）。 */
  readonly callerId: string
  /** 调用进入总线的 Unix 毫秒时间戳。 */
  readonly timestamp: number
}

/**
 * 命令执行统一结果结构。
 */
export interface CommandResult {
  /** 是否执行成功（被中间件拦截、命令不存在或 handler 抛异常时均为 `false`）。 */
  readonly ok: boolean
  /** 面向用户展示的输出文本或错误原因。 */
  readonly output: string
  /** 端到端执行耗时（毫秒）。 */
  readonly durationMs: number
  /** 若被安全/限流中间件短路拦截，记录拦截插件的决策者标识，便于快速排障。 */
  readonly blockedBy?: string
}

/**
 * 单个命令的定义契约。
 */
export interface CommandDefinition {
  /** 全局唯一的命令名（如 `'help'`、`'calc'`、`'sys:tree'`）。 */
  readonly name: string
  /** 命令简短说明，由 `help` 命令汇总展示。 */
  readonly description: string
  /** 可选的用法提示字符串。 */
  readonly usage?: string
  /** 命令实际执行函数；支持同步返回字符串或异步返回 Promise<string>。 */
  handler(args: readonly string[], inv: CommandInvocation): string | Promise<string>
}

/**
 * 挂载到 `ctx.commands` 的命令总线服务契约。
 */
export interface CommandBusService {
  /** 注册命令并绑定到 `scopeCtx`（缺省绑定到总线自身作用域）；作用域销毁时自动注销。 */
  register(def: CommandDefinition, scopeCtx?: MiniContext): Disposer
  /** 按命令名字典序返回当前所有已注册命令。 */
  list(): CommandDefinition[]
  /** 判断指定命令名是否已注册。 */
  has(name: string): boolean
  /** 解析原始输入并通过 `command/execute` waterfall 管道执行命令。 */
  execute(rawInput: string, callerId?: string): Promise<CommandResult>
}

/**
 * 创建命令总线插件定义。
 * 依赖 `logger` 服务以记录命令注册、卸载与执行结果审计日志。
 */
export function createCommandBusPlugin(): PluginDefinition {
  return {
    name: 'command-bus',
    inject: ['logger'],
    provides: ['commands'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 命令注册表：仅保存在本插件闭包内，外部只能通过服务契约受控读写
      const registry = new Map<string, CommandDefinition>()

      const service: CommandBusService = {
        register(def, scopeCtx) {
          // 1. 优先把清理逻辑绑定到调用方插件传入的作用域 `scopeCtx`，
          //    这样动态插件（如 greeting-ext）热卸载时它注册的命令会立刻随之注销
          const owner = scopeCtx ?? ctx
          if (registry.has(def.name)) {
            throw new Error(`命令 "${def.name}" 已注册，不能重复注册`)
          }
          registry.set(def.name, def)
          logger.debug('commands', `注册命令: ${def.name}`)
          // 2. 使用引用相等（=== def）防止陈旧 disposer 在热替换时误删同名新命令
          return owner.effect(() => {
            if (registry.get(def.name) === def) {
              registry.delete(def.name)
              logger.debug('commands', `卸载命令: ${def.name}`)
            }
          })
        },
        list: () => [...registry.values()].sort((a, b) => a.name.localeCompare(b.name)),
        has: (name) => registry.has(name),
        async execute(rawInput, callerId = 'local-user') {
          // 1. 清洗空白输入，避免空命令进入 waterfall 管道无谓消耗令牌桶配额
          const trimmed = rawInput.trim()
          if (!trimmed) {
            return { ok: false, output: '请输入有效命令（输入 help 查看列表）', durationMs: 0 }
          }
          // 2. 按连续空白分词，构建不可变调用上下文快照
          const tokens = trimmed.split(/\s+/)
          const name = tokens[0]!
          const args = tokens.slice(1)
          const inv: CommandInvocation = {
            name,
            args,
            rawInput: trimmed,
            callerId,
            timestamp: Date.now(),
          }
          const startedAt = Date.now()

          // 3. 将命令调用送入 `command/execute` waterfall 洋葱管道：
          //    外层可挂载任意数量的拦截/限流/监控中间件，最内层 `finalHandler` 负责真正分发命令
          const result = await ctx.waterfall<Promise<CommandResult> | CommandResult>(
            'command/execute',
            [inv],
            async (currentInv: CommandInvocation): Promise<CommandResult> => {
              const def = registry.get(currentInv.name)
              if (!def) {
                return {
                  ok: false,
                  output: `未知命令 "${currentInv.name}"，输入 help 查看可用命令。`,
                  durationMs: Date.now() - startedAt,
                }
              }
              try {
                // 统一 await 兼容同步与异步 handler，并在最内层捕获业务异常转化为结构化错误结果
                const output = await def.handler(currentInv.args, currentInv)
                return { ok: true, output, durationMs: Date.now() - startedAt }
              } catch (err) {
                return {
                  ok: false,
                  output: `命令执行异常: ${err instanceof Error ? err.message : String(err)}`,
                  durationMs: Date.now() - startedAt,
                }
              }
            },
          )

          // 4. 统一写入执行审计日志（包含调用者与可能的拦截者标识），方便事后溯源
          logger.info('commands', `执行 ${inv.name} => ok=${result.ok} (${result.durationMs}ms)`, {
            callerId,
            blockedBy: result.blockedBy,
          })
          return result
        },
      }

      // 向根上下文暴露 `commands` 服务能力 Seam
      ctx.provide('commands', service)
    },
  }
}
```

#### 文件 4/9：令牌桶限流与黑名单安全中间件 rate-limit-plugin.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/plugins/rate-limit-plugin.ts`

```ts
/**
 * 插件 3：令牌桶限流 + 敏感命令黑名单安全中间件
 *
 * 架构亮点：
 * - 完全通过 `command/execute` waterfall 无侵入挂载，不耦合命令总线内部实现；
 * - 使用 `{ prepend: true }` 抢占中间件队首，即便热加载进来也能守住最外层安全防线；
 * - 卸载本插件后，限流与黑名单策略立即失效，且父作用域节点与监听器零残留。
 */

import type { PluginDefinition } from '../mini-cordis.ts'
import type { CommandInvocation, CommandResult } from './command-bus-plugin.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 限流与安全守卫插件的可配置参数。
 */
export interface RateLimitOptions {
  /** 桶容量（允许瞬时突发通过的最大请求数），默认 `5`。 */
  readonly capacity?: number
  /** 每秒连续补充的令牌数，决定稳态吞吐上限，默认 `2`。 */
  readonly refillPerSec?: number
  /** 黑名单敏感关键词列表；不区分大小写子串匹配，命中即最高优先级短路拒绝。 */
  readonly blockedKeywords?: readonly string[]
}

/**
 * 创建令牌桶限流与敏感关键词黑名单安全插件。
 * 依赖 `commands`（确认管道语义存在）与 `logger`（记录安全拦截审计日志）。
 */
export function createRateLimitPlugin(options: RateLimitOptions = {}): PluginDefinition {
  const capacity = options.capacity ?? 5
  const refillPerSec = options.refillPerSec ?? 2
  const blockedKeywords = options.blockedKeywords ?? ['rm -rf', 'shutdown', 'drop table']

  return {
    name: 'rate-limit-guard',
    inject: ['commands', 'logger'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 初始化令牌桶为满桶状态，允许启动后的首批合理突发请求
      let tokens = capacity
      let lastRefillAt = Date.now()

      /**
       * 惰性令牌补充：仅在请求到达时按时间差计算应补充的令牌数，
       * 无需维护 `setInterval` 后台定时器，既精准又彻底避免定时器泄漏！
       */
      const refill = (): void => {
        const now = Date.now()
        // 使用 Math.max(0, ...) 防御系统时钟回拨产生负时间差
        const elapsedSec = Math.max(0, (now - lastRefillAt) / 1000)
        tokens = Math.min(capacity, tokens + elapsedSec * refillPerSec)
        lastRefillAt = now
      }

      ctx.on(
        'command/execute',
        (inv: CommandInvocation, next: () => Promise<CommandResult> | CommandResult) => {
          // 1. 黑名单短路拦截（优先级最高，在扣减令牌之前检查，不让恶意探测耗尽正常配额）
          const lower = inv.rawInput.toLowerCase()
          for (const kw of blockedKeywords) {
            if (lower.includes(kw.toLowerCase())) {
              logger.warn('guard', `拦截危险命令: "${inv.rawInput}" (命中 "${kw}")`)
              // 故意不调用 next()，下游命令处理器完全不会被触发，并标记 blockedBy 便于溯源
              return {
                ok: false,
                output: `🛡️ [安全拦截] 命令包含受限关键词 "${kw}"，已被拒绝执行。`,
                durationMs: 0,
                blockedBy: 'rate-limit-guard:blacklist',
              }
            }
          }

          // 2. 系统诊断类命令豁免限流，保证管理员在故障或高负载下始终可查看 help / sys:* 状态
          if (inv.name === 'help' || inv.name.startsWith('sys:')) {
            return next()
          }

          // 3. 令牌桶限流检查：先按流逝时间补齐令牌，不足 1 个则直接短路拒绝
          refill()
          if (tokens < 1) {
            logger.warn('guard', `命令触发限流: "${inv.name}" (剩余令牌=${tokens.toFixed(2)})`)
            return {
              ok: false,
              output: `⏳ [限流保护] 请求过于频繁（容量=${capacity}, 速率=${refillPerSec}/s），请稍后重试。`,
              durationMs: 0,
              blockedBy: 'rate-limit-guard:token-bucket',
            }
          }
          // 4. 扣减 1 个令牌并调用 next() 放行至下游中间件或命令核心处理器
          tokens -= 1
          return next()
        },
        // 抢占队首：确保安全护栏始终位于其他常规中间件之前
        { prepend: true },
      )

      logger.info('guard', `限流与安全守卫已挂载 (capacity=${capacity}, refill=${refillPerSec}/s)`)
    },
  }
}
```

#### 文件 5/9：配置驱动 HMR 热重载引擎 config-watcher-plugin.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/plugins/config-watcher-plugin.ts`

```ts
/**
 * 插件 4：仿 dsh-hmr 的配置驱动动态热重载引擎（ctx.hmr）
 *
 * 读取 JSON 配置中的 `enabledPlugins` 与 `pluginConfigs`，
 * 每次应用配置时只对发生变化的插件执行增量 diff 操作：
 * - 被移除插件：调用 disposer（作用域树递归 LIFO 清理，零泄漏！）；
 * - 新增插件：从工厂创建并挂载，保存其 disposer 与配置序列化快照；
 * - 配置变更插件：先 dispose 旧实例，再用新配置重新挂载；
 * - 未变化插件：保持运行不动，避免无谓的状态丢失与抖动。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Disposer, PluginDefinition } from '../mini-cordis.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 宿主引擎配置文件结构。
 */
export interface HostConfigFile {
  /** 当前期望处于启用状态的插件工厂 ID 列表。 */
  readonly enabledPlugins: readonly string[]
  /** 可选：按插件 ID 索引的独立配置对象映射。 */
  readonly pluginConfigs?: Record<string, Record<string, unknown>>
}

/**
 * 插件工厂函数：接收该插件对应的 JSON 配置对象，返回全新可挂载的 `PluginDefinition`。
 * 每次重载都重新调用工厂，避免旧插件实例的闭包状态残留到新实例。
 */
export type PluginFactory = (config: Record<string, unknown>) => PluginDefinition

/**
 * 一次配置应用/热重载操作的增量变更摘要。
 */
export interface HmrReloadSummary {
  /** 本次新挂载上线的插件 ID 列表。 */
  readonly mounted: string[]
  /** 本次被移除并完成清理的插件 ID 列表。 */
  readonly disposed: string[]
  /** 本次因配置变更而“先卸后挂”完成重载的插件 ID 列表。 */
  readonly reloaded: string[]
  /** 配置未发生任何变化、保持原状运行的插件 ID 列表。 */
  readonly unchanged: string[]
}

/**
 * 挂载到 `ctx.hmr` 的热重载管理服务契约。
 */
export interface ConfigWatcherService {
  /** 解析后的配置文件绝对路径。 */
  readonly configPath: string
  /** 注册一个可被配置文件引用的插件工厂。 */
  registerFactory(id: string, factory: PluginFactory): void
  /** 列出所有已注册工厂 ID（按字典序）。 */
  listFactories(): string[]
  /** 列出当前处于挂载状态的动态插件 ID（按字典序）。 */
  listMounted(): string[]
  /** 根据传入的配置对象执行增量 diff 热挂载/热卸载/热重载。 */
  applyConfig(config: HostConfigFile): HmrReloadSummary
  /** 从磁盘 JSON 文件读取最新配置并立即应用。 */
  reloadFromFile(): HmrReloadSummary
  /** 便捷切换单个插件的启用状态并应用变更。 */
  setPluginEnabled(id: string, enabled: boolean): HmrReloadSummary
  /** 将配置对象格式化写入磁盘 JSON 文件（自动创建父目录）。 */
  saveConfig(config: HostConfigFile): void
}

/** 内部记录：保存已挂载动态插件的清理句柄与上次应用时的配置快照。 */
interface MountedRecord {
  readonly disposer: Disposer
  /** 通过 JSON.stringify 得到的配置指纹，用于快速判断配置是否发生变更。 */
  readonly serializedConfig: string
}

/**
 * 创建配置驱动的热重载引擎插件定义。
 *
 * @param configPath JSON 配置文件路径（内部会转为绝对路径）。
 */
export function createConfigWatcherPlugin(configPath: string): PluginDefinition {
  const resolvedPath = path.resolve(configPath)

  return {
    name: 'config-watcher-hmr',
    inject: ['logger'],
    provides: ['hmr'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 已注册的插件工厂目录：id -> factory
      const factories = new Map<string, PluginFactory>()
      // 当前活跃的动态插件实例记录：id -> { disposer, serializedConfig }
      const mounted = new Map<string, MountedRecord>()
      // 最近一次成功应用的配置快照，供 `setPluginEnabled` 在此基础上增量修改
      let currentConfig: HostConfigFile = { enabledPlugins: [], pluginConfigs: {} }

      const service: ConfigWatcherService = {
        configPath: resolvedPath,
        registerFactory(id, factory) {
          factories.set(id, factory)
        },
        listFactories: () => [...factories.keys()].sort(),
        listMounted: () => [...mounted.keys()].sort(),
        applyConfig(nextConfig) {
          const summary: HmrReloadSummary = { mounted: [], disposed: [], reloaded: [], unchanged: [] }
          const nextSet = new Set(nextConfig.enabledPlugins)
          const nextConfigs = nextConfig.pluginConfigs ?? {}

          // 1. 先卸载被移除的插件（遍历快照以安全地边遍历边从 Map 删除），
          //    优先释放旧服务与旧命令，避免接下来新插件挂载时触发重名冲突
          for (const [id, rec] of [...mounted.entries()]) {
            if (!nextSet.has(id)) {
              rec.disposer()
              mounted.delete(id)
              summary.disposed.push(id)
              logger.info('hmr', `已热卸载插件: ${id}`)
            }
          }

          // 2. 逐项处理目标配置中启用的插件：新增、重载或保持不变
          for (const id of nextConfig.enabledPlugins) {
            const factory = factories.get(id)
            if (!factory) {
              logger.warn('hmr', `配置引用了未知插件工厂: ${id}`)
              continue
            }
            const cfg = nextConfigs[id] ?? {}
            const serialized = JSON.stringify(cfg)
            const prev = mounted.get(id)

            if (!prev) {
              // 2a. 新增插件：挂载到 `ctx.rootContext` 而非 HMR 自身子作用域，
              //     避免动态插件树深嵌套；同时仍由下方 `ctx.effect` 统一兜底清理
              const disposer = ctx.rootContext.plugin(factory(cfg))
              mounted.set(id, { disposer, serializedConfig: serialized })
              summary.mounted.push(id)
              logger.info('hmr', `已热挂载插件: ${id}`)
            } else if (prev.serializedConfig !== serialized) {
              // 2b. 配置变更：严格“先卸载旧实例、再挂载新实例”，确保旧副作用归零且不撞重名保护
              prev.disposer()
              const disposer = ctx.rootContext.plugin(factory(cfg))
              mounted.set(id, { disposer, serializedConfig: serialized })
              summary.reloaded.push(id)
              logger.info('hmr', `配置变更，已热重载插件: ${id}`)
            } else {
              // 2c. 配置完全一致：跳过重建，保留原有运行时状态
              summary.unchanged.push(id)
            }
          }

          // 3. 保存浅拷贝快照，防止调用方后续原地修改入参数组或对象污染内部状态
          currentConfig = {
            enabledPlugins: [...nextConfig.enabledPlugins],
            pluginConfigs: { ...nextConfigs },
          }
          return summary
        },
        reloadFromFile() {
          // 1. 同步读取并解析配置文件，做最小必要的结构校验
          const raw = fs.readFileSync(resolvedPath, 'utf8')
          const parsed = JSON.parse(raw) as HostConfigFile
          if (!Array.isArray(parsed.enabledPlugins)) {
            throw new Error(`配置文件 ${resolvedPath} 缺少 enabledPlugins 数组`)
          }
          // 2. 复用统一的增量 diff 应用流程
          return service.applyConfig(parsed)
        },
        setPluginEnabled(id, enabled) {
          // 基于当前快照使用 Set 去重增删目标插件 ID，并保留其余插件配置不变
          const set = new Set(currentConfig.enabledPlugins)
          if (enabled) set.add(id)
          else set.delete(id)
          const updated: HostConfigFile = {
            enabledPlugins: [...set],
            pluginConfigs: currentConfig.pluginConfigs,
          }
          return service.applyConfig(updated)
        },
        saveConfig(config) {
          fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
          fs.writeFileSync(resolvedPath, JSON.stringify(config, null, 2), 'utf8')
        },
      }

      // 暴露 `hmr` 服务，并注册兜底清理逻辑：
      // 因为动态插件挂载在 `rootContext` 上，当 HMR 插件自身被卸载时，必须显式回收它托管的所有插件
      ctx.provide('hmr', service)
      ctx.effect(() => {
        for (const rec of mounted.values()) {
          rec.disposer()
        }
        mounted.clear()
      })
    },
  }
}
```

#### 文件 6/9：内置实用与系统诊断命令集 builtin-commands-plugin.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/plugins/builtin-commands-plugin.ts`

```ts
/**
 * 插件 5：内置实用与系统诊断命令插件集
 *
 * 集中提供日常体验命令（`help`、`echo`、`calc`）与微内核可观测诊断命令
 * （`sys:services`、`sys:tree`、`sys:pending`、`sys:logs`）。
 * 这些命令本身同样是普通插件注册进 `commands` Seam 的，不享受任何内核特权。
 */

import type { PluginDefinition, ScopeTreeNode } from '../mini-cordis.ts'
import type { CommandBusService } from './command-bus-plugin.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 将 `ScopeTreeNode` 树形快照递归格式化为类似 `tree` 命令的 ASCII 缩进文本，
 * 直观展示每个作用域节点的监听器数量与未执行 disposer 数量。
 *
 * @param node 当前遍历的作用域节点。
 * @param prefix 祖先层级传递下来的缩进前缀（根节点传入空串）。
 * @param isLast 当前节点是否是父节点的最后一个孩子，用于选择 `└──` 或 `├──`。
 */
export function formatScopeTree(node: ScopeTreeNode, prefix = '', isLast = true): string {
  // 1. 根节点无连接线，子节点根据是否末尾分支选择树形符号
  const connector = prefix === '' ? '' : isLast ? '└── ' : '├── '
  const line = `${prefix}${connector}${node.scopeId}  (listeners=${node.listenerCount}, disposers=${node.disposerCount})`
  // 2. 为下层子节点计算缩进：非末尾兄弟需继续绘制竖线 `│   `
  const nextPrefix = prefix === '' ? '  ' : `${prefix}${isLast ? '    ' : '│   '}`
  const childLines = node.children.map((c, idx) =>
    formatScopeTree(c, nextPrefix, idx === node.children.length - 1),
  )
  return [line, ...childLines].join('\n')
}

/**
 * 创建内置命令插件定义。
 * 声明同时依赖 `commands` 与 `logger`：即使最先挂载，也会等二者就绪后才自动激活。
 */
export function createBuiltinCommandsPlugin(): PluginDefinition {
  return {
    name: 'builtin-commands',
    inject: ['commands', 'logger'],
    apply(ctx) {
      // 从共享上下文解析依赖的两个基础服务 Seam；能进入 apply() 说明微内核已保证它们就绪
      const commands = ctx.getService<CommandBusService>('commands')
      const logger = ctx.getService<LoggerService>('logger')

      // 1. 帮助命令：动态读取当前命令注册表，热挂载/卸载插件后列表自动同步更新
      //    注意所有 register() 都传入本插件专属作用域 `ctx`，确保本插件卸载时所有命令自动注销
      commands.register(
        {
          name: 'help',
          description: '列出所有当前已挂载插件注册的可用命令',
          handler: () =>
            // 将命令名右填充至 14 字符对齐，便于在终端等宽字体下整齐展示
            commands
              .list()
              .map((c) => `  ${c.name.padEnd(14)} ${c.description}`)
              .join('\n'),
        },
        ctx,
      )

      // 2. 回显命令：最简单的无副作用命令，适合用来演示令牌桶限流与黑名单拦截
      commands.register(
        {
          name: 'echo',
          description: '原样回显输入参数（可用于测试令牌桶限流）',
          handler: (args) => args.join(' ') || '(空)',
        },
        ctx,
      )

      // 3. 安全四则运算命令：采用显式参数解析而非 `eval`，杜绝任意代码执行风险
      commands.register(
        {
          name: 'calc',
          description: '安全四则运算（用法: calc 12 * 8）',
          handler: (args) => {
            // 3a. 严格限定为三元表达式 `<左数> <运算符> <右数>`，简化解析并避免歧义
            if (args.length !== 3) throw new Error('用法: calc <左数> <+|-|*|/> <右数>')
            const a = Number(args[0])
            const op = args[1]
            const b = Number(args[2])
            // 3b. 拦截非数字输入（如 `calc foo + 1`），抛出的异常会被命令总线统一包装为 ok=false
            if (Number.isNaN(a) || Number.isNaN(b)) throw new Error('操作数必须是有效数字')
            // 3c. 显式分派四则运算符，并对除零做防御检查
            switch (op) {
              case '+':
                return String(a + b)
              case '-':
                return String(a - b)
              case '*':
                return String(a * b)
              case '/':
                if (b === 0) throw new Error('除数不能为 0')
                return String(a / b)
              default:
                throw new Error(`不支持的运算符: ${op}`)
            }
          },
        },
        ctx,
      )

      // 4. 服务目录诊断：查看当前微内核已注册的所有服务键名
      //    在 `rate-limit-plugin.ts` 中，`sys:*` 前缀命令均豁免令牌桶限流
      commands.register(
        {
          name: 'sys:services',
          description: '查看当前微内核已注册的全部服务键名',
          handler: () => `已注册服务: [${ctx.listServices().join(', ')}]`,
        },
        ctx,
      )

      // 5. 作用域树诊断：必须从 `ctx.rootContext` 出发打印整棵节点树，
      //    否则只会看到 `plugin:builtin-commands` 自己这一个孤立叶子节点
      commands.register(
        {
          name: 'sys:tree',
          description: '打印实时作用域树（验证插件挂载与零泄漏卸载）',
          handler: () => formatScopeTree(ctx.rootContext.inspectTree()),
        },
        ctx,
      )

      // 6. 等待队列诊断：列出所有尚未激活的插件及缺失依赖，并附带循环依赖环路检测
      commands.register(
        {
          name: 'sys:pending',
          description: '诊断尚未激活的插件及其缺失的依赖服务',
          handler: () => {
            const pending = ctx.inspectPendingPlugins()
            // 无等待插件时直接早退，跳过循环依赖图遍历开销
            if (pending.length === 0) return '✅ 所有插件均已激活，无阻塞依赖。'
            const cycles = ctx.detectCircularDependencies()
            const lines = pending.map((p) => `  - ${p.name} 缺失依赖: [${p.missing.join(', ')}]`)
            // 若同时存在环路死锁，则在清单末尾追加高亮警告行
            if (cycles.length > 0) {
              lines.push(...cycles.map((c) => `  ⚠️ ${c.description}`))
            }
            return lines.join('\n')
          },
        },
        ctx,
      )

      // 7. 审计日志诊断：从 `logger` 环形缓冲读取最近 N 条记录
      //    使用 `Number.isFinite` 同时过滤 `NaN`、`Infinity` 与 `-Infinity`，异常时安全回退到 10
      commands.register(
        {
          name: 'sys:logs',
          description: '查看最近 N 条结构化审计日志（默认 10 条）',
          handler: (args) => {
            const n = args[0] ? Number(args[0]) : 10
            const items = logger.recent(Number.isFinite(n) ? n : 10)
            if (items.length === 0) return '(暂无日志)'
            return items.map((r) => `  [${r.level.toUpperCase()}][${r.source}] ${r.message}`).join('\n')
          },
        },
        ctx,
      )
    },
  }
}
```

#### 文件 7/9：宿主装配与交互式控制台 host-app.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/host-app.ts`

```ts
/**
 * 阶段 1 完整独立项目：MiniCordis 可热插拔自动化宿主引擎 (交互式控制台)
 *
 * 运行方式：
 *   pnpm stage1:cli
 *
 * 你可以实时敲命令、启用/禁用限流守卫插件、热重载配置、查看作用域树与审计日志，
 * 亲眼验证“零停机热插拔 + 零内存泄漏”的微内核力量！
 */

import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { MiniContext } from './mini-cordis.ts'
import { createBuiltinCommandsPlugin } from './plugins/builtin-commands-plugin.ts'
import { createCommandBusPlugin, type CommandBusService } from './plugins/command-bus-plugin.ts'
import { createConfigWatcherPlugin, type ConfigWatcherService } from './plugins/config-watcher-plugin.ts'
import { createLoggerPlugin } from './plugins/logger-plugin.ts'
import { createRateLimitPlugin } from './plugins/rate-limit-plugin.ts'

/**
 * 组装并启动一个完整的 MiniCordis 宿主引擎实例。
 *
 * 设计亮点：核心基础设施本身全都是平等插件，没有任何写死在宿主里的业务分支；
 * 可选的动态扩展插件（如 `rate-limit`、`greeting-ext`）则交由 `hmr` 插件按配置驱动增删与重载。
 *
 * @param configPath 可选的 JSON 配置文件路径；默认写入系统临时目录并带当前进程 PID 防止并发测试冲突。
 * @returns 根上下文 `ctx`、命令总线 `commands` 与热重载服务 `hmr` 句柄。
 */
export function createHostEngine(configPath?: string) {
  // 1. 准备默认临时配置文件路径，使多次运行或并行测试彼此隔离
  const cfgPath = configPath ?? path.join(os.tmpdir(), `mini-cordis-host-${process.pid}.json`)
  const ctx = new MiniContext('host')

  // 2. 故意打乱挂载顺序，验证微内核的 inject 拓扑自动激活能力：
  //    - builtin-commands 依赖 ['commands', 'logger']
  //    - command-bus 与 config-watcher-hmr 依赖 ['logger']
  //    - logger-audit 最后才挂载；它一就绪，上面三个挂起插件会在两轮循环内自动全部激活
  ctx.plugin(createBuiltinCommandsPlugin())
  ctx.plugin(createCommandBusPlugin())
  ctx.plugin(createConfigWatcherPlugin(cfgPath))
  ctx.plugin(createLoggerPlugin({ level: 'info', maxEntries: 100 }))

  // 3. 此时基础服务已就绪，从上下文取出 HMR 引擎并注册支持热插拔的插件工厂
  const hmr = ctx.getService<ConfigWatcherService>('hmr')
  // 3a. 注册安全与限流中间件工厂：支持动态调整桶容量 `capacity` 与补充速率 `refillPerSec`
  hmr.registerFactory('rate-limit', (cfg) =>
    createRateLimitPlugin({
      capacity: typeof cfg.capacity === 'number' ? cfg.capacity : 4,
      refillPerSec: typeof cfg.refillPerSec === 'number' ? cfg.refillPerSec : 1,
    }),
  )
  // 3b. 注册示例业务扩展工厂：演示如何把动态命令绑定到插件自身的作用域 `c`，
  //     这样热卸载或重载时旧的 `greet` 命令会自动注销，不会发生重名冲突
  hmr.registerFactory('greeting-ext', (cfg) => ({
    name: 'greeting-ext',
    inject: ['commands'],
    apply(c) {
      const prefix = typeof cfg.prefix === 'string' ? cfg.prefix : '你好'
      c.getService<CommandBusService>('commands').register(
        {
          name: 'greet',
          description: '动态热加载的问候插件命令',
          handler: (args) => `${prefix}，${args.join(' ') || '开发者'}！`,
        },
        c,
      )
    },
  }))

  // 4. 写入初始默认配置并立即执行一次配置应用，挂载两个可热插拔插件
  const defaultConfig = {
    enabledPlugins: ['rate-limit', 'greeting-ext'],
    pluginConfigs: {
      'rate-limit': { capacity: 4, refillPerSec: 1 },
      'greeting-ext': { prefix: '欢迎来到 MiniCordis' },
    },
  }
  hmr.saveConfig(defaultConfig)
  hmr.applyConfig(defaultConfig)

  // 5. 返回宿主核心控制面句柄，供 CLI、演示脚本或集成测试调用
  return {
    ctx,
    commands: ctx.getService<CommandBusService>('commands'),
    hmr,
  }
}

/**
 * 交互式命令行 REPL 主循环。
 * 支持两类输入：
 * - 以 `/` 开头的宿主控制指令（`/enable`、`/disable`、`/reload`、`/quit`）；
 * - 普通命令（如 `help`、`calc 12 * 8`、`sys:tree`），统一交由 `command-bus` 的 waterfall 管道执行。
 */
async function main(): Promise<void> {
  // 1. 启动宿主引擎并创建 Promise 风格的标准输入输出读取器
  const engine = createHostEngine()
  const rl = readline.createInterface({ input, output })

  console.log('\x1b[36m==============================================================\x1b[0m')
  console.log('🧩 \x1b[1mMiniCordis 可热插拔自动化宿主引擎\x1b[0m')
  console.log('   输入 help 查看命令 | /enable <id> | /disable <id> | /reload | /quit')
  console.log('   可动态热插拔的插件 ID: rate-limit, greeting-ext')
  console.log('\x1b[36m==============================================================\x1b[0m\n')

  try {
    // 2. 持续读取用户输入；无论正常退出还是异常中断，finally 都会执行优雅销毁
    while (true) {
      const line = (await rl.question('\x1b[32mhost > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 2a. 动态热挂载指定工厂插件
      if (line.startsWith('/enable ')) {
        const id = line.slice(8).trim()
        const s = engine.hmr.setPluginEnabled(id, true)
        console.log('热挂载结果:', JSON.stringify(s), '\n')
        continue
      }
      // 2b. 动态热卸载指定插件（触发作用域树递归 LIFO 清理）
      if (line.startsWith('/disable ')) {
        const id = line.slice(9).trim()
        const s = engine.hmr.setPluginEnabled(id, false)
        console.log('热卸载结果:', JSON.stringify(s), '\n')
        continue
      }
      // 2c. 从磁盘 JSON 重新读取配置并执行增量 diff 重载
      if (line === '/reload') {
        console.log('配置重载结果:', JSON.stringify(engine.hmr.reloadFromFile()), '\n')
        continue
      }

      // 2d. 其他输入全部交由命令总线执行，并附带执行耗时反馈
      const res = await engine.commands.execute(line)
      console.log(res.ok ? res.output : `\x1b[31m${res.output}\x1b[0m`)
      console.log(`\x1b[90m  ↳ (${res.durationMs}ms)\x1b[0m\n`)
    }
  } finally {
    // 3. 关闭终端句柄并销毁根作用域，确保所有插件及其副作用按 LIFO 顺序彻底回收
    rl.close()
    engine.ctx.dispose()
    console.log('👋 宿主引擎已优雅销毁，所有副作用已按 LIFO 顺序清理。')
  }
}

// 仅在直接作为脚本入口运行时启动 REPL，避免被测试或 demo import 时误进入交互循环
const isEntrypoint = process.argv[1]?.endsWith('host-app.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 8/9：非交互式端到端演示 demo.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/demo.ts`

```ts
/**
 * 阶段 1 完整大作业端到端演示：MiniCordis 自动化宿主引擎
 *
 * 运行方式：pnpm stage1:capstone
 *
 * 一次演示完整微内核生命周期：
 * 乱序依赖自动激活 -> 命令总线执行 -> 敏感黑名单短路拦截 -> 令牌桶限流 ->
 * 配置热重载（动态卸载并重载插件） -> 实时作用域树与循环依赖诊断 -> LIFO 优雅销毁。
 */

import { createHostEngine } from './host-app.ts'
import { MiniContext } from './mini-cordis.ts'

/**
 * 依次执行 5 组端到端场景，直观展示微内核的核心不变量与运行时输出。
 */
async function main(): Promise<void> {
  // 1. 验证乱序挂载下的 inject 拓扑激活：此时应能看到 logger / commands / hmr 全部就绪
  console.log('=== 1. 启动宿主引擎（故意打乱插件挂载顺序，由 inject 自动拓扑激活）===')
  const engine = createHostEngine()
  console.log((await engine.commands.execute('sys:services')).output)
  console.log('\n可用命令：\n' + (await engine.commands.execute('help')).output)

  // 2. 验证命令执行、令牌桶突发配额耗尽以及黑名单最高优先级短路拦截
  //    默认桶容量 capacity=4，因此前 4 条普通命令通过，第 5 条触发限流，黑名单命令直接拒绝
  console.log('\n=== 2. 执行业务命令 + 黑名单拦截 + 令牌桶限流 ===')
  for (const cmd of ['calc 12 * 8', 'greet 小白', 'echo 第3次', 'echo 第4次', 'echo 第5次(应触发限流)', 'echo rm -rf /']) {
    const res = await engine.commands.execute(cmd)
    console.log(`  [${cmd}] => ${res.ok ? '✅' : '⛔'} ${res.output}`)
  }

  // 3. 验证配置驱动热重载：
  //    - rate-limit 从 enabledPlugins 中移除 -> disposed 列表包含 'rate-limit'；
  //    - greeting-ext 的 prefix 变更 -> 先卸载旧实例再挂载新实例，reloaded 包含 'greeting-ext'
  console.log('\n=== 3. 配置热重载：热卸载 rate-limit 并修改 greeting-ext 前缀 ===')
  const summary = engine.hmr.applyConfig({
    enabledPlugins: ['greeting-ext'],
    pluginConfigs: {
      'greeting-ext': { prefix: '热重载成功！Hello' },
    },
  })
  console.log('  HMR 变更摘要:', JSON.stringify(summary))
  console.log('  重载后再次执行:', (await engine.commands.execute('greet MiniCordis')).output)

  // 4. 验证实时可观测能力：作用域树中应已彻底移除 plugin:rate-limit-guard，日志记录完整审计轨迹
  console.log('\n=== 4. 实时作用域树与最近审计日志 ===')
  console.log((await engine.commands.execute('sys:tree')).output)
  console.log('\n最近 5 条审计日志：')
  console.log((await engine.commands.execute('sys:logs 5')).output)

  // 5. 在独立诊断上下文中构造 A <-> B 相互依赖，验证未激活清单与循环依赖环路检测
  console.log('\n=== 5. 演示循环依赖死锁诊断 ===')
  const diagCtx = new MiniContext('diag')
  diagCtx.plugin({ name: 'plugin-a', inject: ['svcB'], provides: ['svcA'], apply() {} })
  diagCtx.plugin({ name: 'plugin-b', inject: ['svcA'], provides: ['svcB'], apply() {} })
  console.log('  未激活插件:', diagCtx.inspectPendingPlugins())
  console.log('  循环依赖检测:', diagCtx.detectCircularDependencies())
  diagCtx.dispose()

  // 6. 收尾销毁宿主根作用域，按 DFS 先子后父与 LIFO 逆序释放全部资源
  engine.ctx.dispose()
  console.log('\n🎉 阶段 1 大作业演示完成！运行 `pnpm stage1:cli` 可进入交互控制台！')
}

main()
```

#### 文件 9/9：完整 Vitest 验收测试 mini-cordis.test.ts

完整文件：`stages/stage-01-plugin-kernel/capstone/mini-cordis.test.ts`

```ts
/**
 * 阶段 1 大作业验收测试：覆盖 MiniCordis 微内核核心不变量与宿主引擎集成链路。
 *
 * 每个用例均按 Arrange（准备）/ Act（执行）/ Assert（断言）组织，便于读者对照理解被验证的不变量。
 */

import { describe, expect, it } from 'vitest'
import { createHostEngine } from './host-app.ts'
import { MiniContext } from './mini-cordis.ts'

describe('Stage 1 Capstone: MiniCordis 插件微内核与宿主引擎', () => {
  /**
   * 不变量 1：声明式依赖注入与乱序激活。
   * 验证：消费者先于提供者挂载时必须保持挂起；多依赖场景下仅在最后一个缺失服务注册后激活一次。
   */
  it('支持声明式依赖注入（先挂载消费者，后挂载提供者也能自动激活）', () => {
    // Arrange：创建根上下文并先挂载依赖两个服务的消费者插件
    const ctx = new MiniContext('test')
    const events: string[] = []

    ctx.plugin({
      name: 'consumer',
      inject: ['db', 'cache'],
      apply(c) {
        // 只有 db 与 cache 同时就绪时，这里的 getService 才会安全执行且不会抛错
        events.push(`consumer:${c.getService<string>('db')}+${c.getService<string>('cache')}`)
      },
    })

    // Act & Assert：
    // 1) 两个依赖均缺失 -> 保持挂起，events 为空
    expect(events).toEqual([])
    // 2) 仅提供 db，仍缺 cache -> 依然保持挂起
    ctx.provide('db', 'sqlite')
    expect(events).toEqual([])
    // 3) 补齐 cache -> 立即触发拓扑激活，且恰好执行一次
    ctx.provide('cache', 'memory')
    expect(events).toEqual(['consumer:sqlite+memory'])
    ctx.dispose()
  })

  /**
   * 不变量 2：waterfall 洋葱中间件语义。
   * 验证：参数改写向内传递、返回值包装向外回传，且内层不调 `next()` 时能够跳过核心处理器实现短路拦截。
   */
  it('waterfall 支持洋葱包装、参数改写、短路拦截与多次重试调用 next()', () => {
    // Arrange：注册两层洋葱中间件
    // 外层：把入参 +1 后委托下游，再把返回值 *2
    // 内层：遇负数直接短路返回 -999，不执行核心处理器
    const ctx = new MiniContext('test')
    ctx.on('exec', (val: number, next: (v?: number) => number) => next(val + 1) * 2)
    ctx.on('exec', (val: number, next: (v?: number) => number) => {
      if (val < 0) return -999
      return next()
    })

    // Act & Assert：
    // 1) 正数路径：5 -> 外层改为 6 -> 内层放行 -> 核心 6*10=60 -> 外层 60*2=120
    expect(ctx.waterfall('exec', [5], (v: number) => v * 10)).toBe(120)
    // 2) 短路路径：-5 -> 外层改为 -4 -> 内层短路返回 -999 -> 仍会经过外层返回包装得到 -1998
    expect(ctx.waterfall('exec', [-5], (v: number) => v * 10)).toBe(-1998)
    ctx.dispose()
  })

  /**
   * 不变量 3：`bail`（首个非 undefined 短路）与 `serial`（严格按序异步等待）。
   * 验证：路由匹配在命中首个监听器后立即停止；异步串行钩子即使前慢后快也按注册顺序完成。
   */
  it('支持 bail / serial / parallel 分发模式', async () => {
    // Arrange：注册两条 bail 路由监听器，未命中时返回 undefined 表示“弃权”
    const ctx = new MiniContext('test')
    ctx.on('match', (x: number) => (x === 1 ? 'one' : undefined))
    ctx.on('match', (x: number) => (x === 2 ? 'two' : undefined))
    // Act & Assert（bail）：命中首个非 undefined 值立即返回；全部未命中返回 undefined
    expect(ctx.bail('match', 2)).toBe('two')
    expect(ctx.bail('match', 3)).toBeUndefined()

    // Arrange（serial）：故意让第一个异步监听器更慢（15ms），验证不会发生并发乱序抢跑
    const order: string[] = []
    ctx.on('seq', async () => {
      await new Promise((r) => setTimeout(r, 15))
      order.push('first')
      return 'A'
    })
    ctx.on('seq', async () => {
      order.push('second')
      return 'B'
    })
    // Act & Assert（serial）：完成顺序为 first -> second，且返回最后一个非 undefined 结果 'B'
    const res = await ctx.serial('seq')
    expect(order).toEqual(['first', 'second'])
    expect(res).toBe('B')
    ctx.dispose()
  })

  /**
   * 不变量 4：可逆副作用与 LIFO 逆序销毁。
   * 验证：卸载插件后，它注册的服务自动下线、事件监听彻底失活，自定义 effect 按后进先出顺序清理。
   */
  it('作用域销毁时按 LIFO 顺序撤销所有副作用并移除服务和监听器', () => {
    // Arrange：挂载一个同时提供服务、监听事件并注册两个自定义 effect 的临时插件
    const ctx = new MiniContext('root')
    const cleanupOrder: string[] = []
    let count = 0

    const dispose = ctx.plugin({
      name: 'ephemeral',
      apply(c) {
        // 副作用 #1：注册服务
        c.provide('svc', 42)
        // 副作用 #2：绑定事件监听器
        c.on('ping', () => {
          count += 1
        })
        // 副作用 #3 & #4：自定义清理回调，用于直接观测销毁顺序
        c.effect(() => cleanupOrder.push('first'))
        c.effect(() => cleanupOrder.push('second'))
      },
    })

    // Assert（卸载前）：事件可达且服务在线
    ctx.emit('ping')
    expect(count).toBe(1)
    expect(ctx.hasService('svc')).toBe(true)

    // Act：调用插件 disposer 卸载临时插件
    dispose()
    // Assert（卸载后）：服务自动移除、自定义清理按 LIFO（second -> first）执行、旧监听器彻底失活
    expect(ctx.hasService('svc')).toBe(false)
    expect(cleanupOrder).toEqual(['second', 'first'])

    // 再次广播不应触发已注销的监听器
    ctx.emit('ping')
    expect(count).toBe(1)
  })

  /**
   * 不变量 5：等待队列诊断与环路规范键去重。
   * 验证：A <-> B 相互依赖时，两插件都会被列出，但同一个闭合环路只报告一次而不是两次。
   */
  it('inspectPendingPlugins 与 detectCircularDependencies 能精确诊断依赖死锁', () => {
    // Arrange：构造互相等待的二元循环依赖 A <-> B，并显式声明 provides 建立反向映射
    const ctx = new MiniContext('diag')
    ctx.plugin({ name: 'a', inject: ['B'], provides: ['A'], apply() {} })
    ctx.plugin({ name: 'b', inject: ['A'], provides: ['B'], apply() {} })

    // Act & Assert：两个插件都应处于 pending；且因规范键去重，同一个环只应报告 1 次
    expect(ctx.inspectPendingPlugins()).toHaveLength(2)
    const cycles = ctx.detectCircularDependencies()
    expect(cycles).toHaveLength(1)
    expect(cycles[0]?.description).toContain('循环依赖')
    ctx.dispose()
  })

  /**
   * 不变量 6：完整宿主引擎端到端集成验收。
   * 验证：命令执行、黑名单最高优先级短路、令牌桶限流、HMR 热卸载零节点泄漏以及配置热重载生效。
   */
  it('宿主引擎集成：命令执行、黑名单拦截、令牌桶限流与 HMR 零泄漏热重载', async () => {
    // Arrange：创建完整宿主引擎并记录热卸载前的根子作用域数量（用于验证无 Proxy Identity 泄漏）
    const engine = createHostEngine()
    const treeBefore = engine.ctx.inspectTree().children.length

    // Act & Assert 1：基础算术命令正常执行；黑名单命令被最外层 guard 短路拦截
    expect((await engine.commands.execute('calc 6 * 7')).output).toBe('42')
    const blocked = await engine.commands.execute('echo rm -rf /')
    expect(blocked.ok).toBe(false)
    expect(blocked.blockedBy).toBe('rate-limit-guard:blacklist')

    // Act & Assert 2：消耗完令牌（前面 calc 用掉 1 个，容量 4 -> 再连续 3 次成功，第 4 次触发限流）
    // 注意：黑名单命令在扣令牌前就已短路返回，因此没有消耗令牌
    expect((await engine.commands.execute('echo 2')).ok).toBe(true)
    expect((await engine.commands.execute('echo 3')).ok).toBe(true)
    expect((await engine.commands.execute('echo 4')).ok).toBe(true)
    const limited = await engine.commands.execute('echo 5')
    expect(limited.ok).toBe(false)
    expect(limited.blockedBy).toBe('rate-limit-guard:token-bucket')

    // Act & Assert 3：热卸载 rate-limit 后应立刻恢复畅通，且父级 children 节点数严格减少 1（零节点泄漏）
    const summary = engine.hmr.setPluginEnabled('rate-limit', false)
    expect(summary.disposed).toEqual(['rate-limit'])
    expect(engine.ctx.inspectTree().children.length).toBe(treeBefore - 1)
    expect((await engine.commands.execute('echo unlocked')).ok).toBe(true)

    // Act & Assert 4：热重载 greeting-ext 配置，确认旧实例被替换、新前缀立即生效
    const reload = engine.hmr.applyConfig({
      enabledPlugins: ['greeting-ext'],
      pluginConfigs: { 'greeting-ext': { prefix: 'Hi' } },
    })
    expect(reload.reloaded).toEqual(['greeting-ext'])
    expect((await engine.commands.execute('greet Dev')).output).toBe('Hi，Dev！')

    // 清理测试创建的根上下文
    engine.ctx.dispose()
  })
})
```

<!-- END FULL-SOURCE:stage1-capstone-all -->
