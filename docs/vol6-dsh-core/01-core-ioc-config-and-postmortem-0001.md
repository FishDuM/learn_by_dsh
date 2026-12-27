# 01 微内核 IoC、分层配置与 Postmortem 0001

在单文件原型里，启动一个 Agent 往往就是把 LLM 客户端、工具表、会话数组和事件发射器全塞进同一个 `main()` 函数。一旦工程扩展到几十个包、上百个插件，这种“全局单例互相 import”的结构会在两个地方同时崩塌：第一，模块初始化顺序变成脆弱的隐式约定，循环依赖导致运行时拿到 `undefined`；第二，热重载、测试隔离与多实例并发无从谈起，因为没有任何一条清晰的边界能回答“某个插件注册的监听器和定时器到底归谁管”。

`@my-dsh/core` 选择了一条克制但极其扎实的微内核路线：借鉴 Cordis 的轻量 Proxy IoC（控制反转）模型，把整个系统收拢为**上下文（Context）、服务注册表（Service Registry）、作用域（Scope）与五种事件分发语义**四个原语，并在其上叠加 YAML 分层配置、热重载（HMR）以及类型安全的 `SettingsRegistry`。本章还会完整复盘一起真实发生的微内核事故——**Postmortem 0001**：一个看似无害的 `default export` 重构如何让插件声明的 `inject` 依赖静默丢失，并在生产环境中演变为难以定位的竞态故障。

---

## Cordis Proxy IoC：服务发现、隐式代理与依赖注入

传统面向对象的 IoC 容器通常要求开发者编写大量装饰器（Decorator）、令牌（Token）和元数据反射逻辑，不仅增加运行时开销，还会把 TypeScript 类型推导切得支离破碎。Cordis 风格的 Proxy IoC 走了另一条路：**所有服务都是挂载在 `Context` 上的具名属性，而插件看到的 `ctx` 实际上是一个按需拦截读写的 JavaScript `Proxy`**。

当插件在 `apply(ctx)` 中访问 `ctx.logger` 或 `ctx.session` 时，代理层会依次完成三件事：

1. **解析符号与作用域归属**：检查当前插件是否在 `inject` 列表中显式声明了该服务。如果声明了可选依赖（`optional`），服务未就绪时返回 `undefined`；如果访问了未在 `inject` 中声明的必填服务，在严格模式下直接抛出或记录告警，避免插件在不知情的情况下建立隐式耦合。
2. **绑定调用方上下文**：如果取出的对象是一个 `Service` 实例且带有 `Symbol.for('dsh.ctx')` 标记，代理可以返回一个轻量绑定视图，让服务内部在记录日志、发射事件或注册清理函数时，依然知道**是谁**在调用自己，从而把生命周期追踪归属到正确的子作用域。
3. **动态代理与延迟就绪**：借助 `inject` 声明，微内核构建出一张服务依赖有向无环图（DAG）。插件不会在 `apply` 阶段盲目执行，而是由内核等待它所依赖的全部服务状态进入 `active` 后才真正激活；一旦上游服务被卸载或重启，依赖它的下游插件也会按逆拓扑顺序被自动回滚与挂起。

![@my-dsh/core 的 Proxy IoC 与 Postmortem 0001 根因链路](/images/v6-core-ioc-and-pm0001.svg)

下面这段核心骨架展示了 `Context` 如何通过 `Proxy` 隔离服务表与插件视图，并把 `inject` 校验固化在读取路径上：

```ts
export interface PluginMeta {
  name?: string
  inject?: string[] | { required?: string[]; optional?: string[] }
  apply(ctx: Context, config?: unknown): void | Promise<void>
}

export interface NormalizedInject {
  required: string[]
  optional: string[]
}

export function normalizeInject(raw?: PluginMeta['inject']): NormalizedInject {
  if (!raw) return { required: [], optional: [] }
  if (Array.isArray(raw)) return { required: [...raw], optional: [] }
  return {
    required: [...(raw.required ?? [])],
    optional: [...(raw.optional ?? [])],
  }
}

export class Context {
  readonly services = new Map<string, unknown>()
  readonly root: Context

  constructor(root?: Context) {
    this.root = root ?? this
  }

  provide<T>(name: string, impl: T): () => void {
    if (this.root.services.has(name)) {
      throw new Error(`Service "${name}" is already registered`)
    }
    this.root.services.set(name, impl)
    return () => {
      if (this.root.services.get(name) === impl) {
        this.root.services.delete(name)
      }
    }
  }

  createView(allowed: Set<string>, strict = true): Context {
    const target = this
    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string' && !Reflect.has(obj, prop)) {
          if (strict && !allowed.has(prop)) {
            throw new Error(
              `Undeclared service access "${prop}". Add it to plugin.inject.`,
            )
          }
          return obj.root.services.get(prop)
        }
        return Reflect.get(obj, prop, receiver)
      },
    })
  }
}
```

这里有一个工程细节值得反复体会：`createView` 并不会把服务引用提前拷贝到插件闭包里，而是每次访问都走 `obj.root.services.get(prop)`。这意味着当某个服务通过热重载被替换成新实现后，如果上游插件遵循“按需经由 `ctx.xxx` 调用”的约定，它会在下一轮调用时自然拿到新实例，而不是死死抓着已经被销毁的旧对象。反过来，如果某个插件在 `apply` 顶部直接写 `const llm = ctx.llm` 并缓存到长生命周期闭包里，它就必须在服务卸载钩子中同步重建自己的状态。

---

## 五种事件分发语义：为什么单一 `EventEmitter` 不够用

Node.js 自带的 `EventEmitter` 只有一种分发方式：同步顺序调用所有监听器，返回值全部丢弃，异步 Promise 无人等待，中途抛出异常会直接炸断后续监听器。在 Agent 运行时里，这种单一语义根本无法表达复杂的扩展点契约。比如，“工具执行前安全校验”要求任何一个监听器只要否决就立刻终止，“上下文拼接”要求每个中间件按顺序改写并把结果传递下去，“后台指标上报”则应该并发扇出且绝不能拖慢主链路。

因此，`@my-dsh/core` 在事件总线上明确区分了五种分发语义，并在 API 命名层就强制调用方表达自己的意图：

| 分发方法 | 执行模型 | 返回值与短路规则 | 典型使用场景 |
| --- | --- | --- | --- |
| `emit` | 同步依次调用，异常隔离或按配置上报 | 忽略返回值，不等待 Promise | 轻量状态通知、UI 徽标刷新、日志旁路 |
| `parallel` | 并发启动全部监听器并 `Promise.allSettled` | 收集所有结果与错误，彼此不阻塞 | 会话结束后的索引更新、遥测上报、异步刷盘 |
| `serial` | 严格 `await` 串联，依次等待前一个完成 | 遇到首个非 `undefined` 的返回值立即短路 | 权限审批链、工具参数拦截、快捷命令抢占 |
| `waterfall` | 严格串联，将上一个返回的新值传给下一个 | 每一步转换并传递同一份 payload，最终输出终态 | 系统提示词装配、LLM 请求体改写、输出脱敏 |
| `bail` | 同步依次调用，遇到首个真值/非 `undefined` 立即返回 | 零异步开销的快速决策与短路 | 按键映射匹配、路由规则命中、缓存快速路径 |

把 `serial` 与 `waterfall` 分开是减少认知负担的关键设计。`serial` 表达的是“谁先给出权威裁决，就听谁的”，只要前面的守卫返回了 `{ decision: 'deny', reason: '...' }`，后续审批人根本不需要再被调用；`waterfall` 表达的则是“流水线加工”，上一个插件把 `systemPrompt` 追加了一段项目规范，下一个插件必须在上一步的结果上继续追加。如果两者混用同一个 API，插件作者很快就会因为误返回 `undefined` 或忘记 `return next(value)` 而把上游的修改整段吞掉。

---

## `Scope` 生命周期与严格 LIFO 清理

几乎所有长期运行的桌面应用和 CLI 守护进程，都会在运行数小时后遇到同类症状：热重载插件三次，文件监听器就多出三份；中断一次子任务，后台心跳定时器却还在疯狂打印错误。根因在于资源的“申请”和“释放”被拆散在两个互不感知的角落，一旦中途抛出异常，`dispose` 代码就永远不会被执行。

`@my-dsh/core` 用 `Scope` 把每一个插件实例、每一次会话或每一轮临时执行都抽象为一棵有父子关系的作用域树。所有具有副作用的操作——事件订阅（`ctx.on`）、服务提供（`ctx.provide`）、定时器（`ctx.setTimeout` / `ctx.setInterval`）、子插件挂载（`ctx.plugin`）——都会把对应的逆操作（`Disposer`）压入当前 `Scope` 的栈中。

当作用域触发 `dispose()` 时，它必须严格遵循 **LIFO（后进先出）** 的逆序执行规则：

- **幂等性**：同一个 `Scope` 多次调用 `dispose()` 只会真正清理一次，重复调用直接返回同一个完成 Promise，避免并发退出时的双重释放。
- **子作用域优先**：父作用域销毁时，先递归销毁所有尚未退出的子作用域，再执行父作用域自己注册的逆操作。这保证了下游消费者一定在它依赖的上游服务和底层数据库连接关闭之前停止工作。
- **错误聚合而非中断**：第 5 个 `Disposer` 抛出异常时，绝对不能跳过第 4、3、2、1 个清理函数。所有错误被收集进数组，全部逆操作执行完毕后再统一通过 `AggregateError` 向上抛出或交给内核诊断通道记录。
- **关闭态防御**：一旦某个 `Scope` 进入 `disposing` 或 `disposed` 状态，此时如果仍有异步回调迟到并试图向它注册新资源，内核应立即同步执行该回调返回的清理函数，防止出现“刚关完门又漏进一个定时器”的幽灵泄漏。

```ts
export type Disposer = () => void | Promise<void>

export class Scope {
  private readonly disposers: Disposer[] = []
  private readonly children = new Set<Scope>()
  private disposePromise: Promise<void> | null = null
  private closed = false

  constructor(private readonly parent?: Scope) {
    parent?.children.add(this)
  }

  fork(): Scope {
    if (this.closed) {
      throw new Error('Cannot fork a disposed Scope')
    }
    return new Scope(this)
  }

  effect(fn: Disposer): void {
    if (this.closed) {
      void Promise.resolve(fn()).catch(() => undefined)
      return
    }
    this.disposers.push(fn)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.closed = true
    this.disposePromise = this.runDispose()
    return this.disposePromise
  }

  private async runDispose(): Promise<void> {
    const errors: unknown[] = []

    const childList = [...this.children].reverse()
    this.children.clear()
    for (const child of childList) {
      try {
        await child.dispose()
      } catch (err) {
        errors.push(err)
      }
    }

    for (let i = this.disposers.length - 1; i >= 0; i--) {
      const fn = this.disposers[i]
      try {
        await fn()
      } catch (err) {
        errors.push(err)
      }
    }
    this.disposers.length = 0
    this.parent?.children.delete(this)

    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Multiple errors during Scope.dispose')
    }
  }
}
```

这套不到 60 行的 `Scope` 原语支撑起了整个 monorepo 的可靠性：测试套件可以给每个用例 fork 一个独立作用域，跑完 `await scope.dispose()` 就能保证内存、句柄与事件总线彻底复位；热重载时也只需销毁旧插件的子作用域，再在原父作用域下重新挂载新版本。

---

## YAML 分层配置、Profile 合并与热重载

在一个真实的 AI 工具工程里，配置从来不是一份扁平的 JSON 文件。团队有仓库级的默认策略，开发者个人有全局偏好（比如默认模型和主题），CI 或临时排障时又有环境变量和命令行参数覆盖。如果所有配置混在一个文件里，要么导致个人 API Key 不小心被提交进 Git，要么让排查“为什么这个参数没生效”变成猜谜游戏。

`@my-dsh/core` 采用**从低到高五层确定性覆盖**的模型，并将最终合并结果连同每个字段的来源（provenance）一起保留在内存快照中：

![YAML 分层配置合并、Profile 覆盖与 HMR 原子切换](/images/v6-yaml-profile-layers.svg)

合并时遵循一条严格的语义规则：**普通对象做深度递归合并（deep merge），标量与数组默认整项替换（replace），显式 `null` 用于撤销低层配置中的可选项**。为什么要强调数组整项替换而不是拼接？试想你在默认配置里声明了 `enabledTools: ['read', 'grep', 'edit']`，在某个只读审查 Profile 里写成 `enabledTools: ['read', 'grep']`，如果合并引擎擅自做数组拼接，审查模式就会意外保留写权限。

当文件监听器（watcher）检测到某层 YAML 文件发生变化时，HMR（热模块替换）流程必须守住“原子快照”底线：

1. **防抖合并（debounce）**：编辑器保存文件时常伴随 `write -> rename -> chmod` 多次文件系统事件，通常需要 80~150ms 的防抖窗口将它们折叠为一次重载。
2. **先解析与校验，后切换**：新文件在独立对象中完成 YAML 解析、Profile 展开与 Schema 校验。一旦遇到语法错误或类型不匹配（例如把 `maxRetries: 3` 写成 `"three"`），直接拒绝这次变更并输出精确到路径的诊断信息，线上运行中的插件继续使用上一份**完好无损的快照**。
3. **差异比对（diff）与定向通知**：仅对发生实际变化的命名空间触发 `SettingsRegistry` 订阅回调。变更了日志级别时，不需要顺带重启 HTTP 连接池和 LSP 子进程。

---

## `SettingsRegistry`：Schema 驱动的类型安全配置面

散落在各个业务模块里的 `process.env.FOO` 和 `config?.timeout ?? 30000` 有一条共同的坏味道：**没有任何一个地方能完整回答“当前系统到底支持哪些配置项、各自的类型/默认值/约束是什么、哪些变更支持热生效、哪些必须重启”**。这不仅让文档必然过期，也让 CLI `/config` 面板与 Desktop 设置页只能靠手工硬编码表单。

`SettingsRegistry` 把配置声明收拢为一个可被内核、CLI、Web UI 与 LLM 诊断工具共同读取的单一事实源。每个插件在自己的 `Scope` 内注册一个带命名空间的 `SettingDescriptor`，内核自动负责三件事：校验输入值、合并默认分层快照、以及在插件卸载时随 `Scope` 自动注销对应描述符。

```ts
export type SettingScope = 'hot' | 'session' | 'restart'

export interface SettingDescriptor<T = unknown> {
  key: string
  description: string
  defaultValue: T
  applyMode: SettingScope
  validate: (value: unknown) => T
  secret?: boolean
}

export class SettingsRegistry {
  private readonly descriptors = new Map<string, SettingDescriptor>()
  private readonly values = new Map<string, unknown>()
  private readonly watchers = new Map<string, Set<(next: unknown, prev: unknown) => void>>()

  register<T>(desc: SettingDescriptor<T>, scope: Scope): void {
    if (this.descriptors.has(desc.key)) {
      throw new Error(`Duplicate setting key: ${desc.key}`)
    }
    this.descriptors.set(desc.key, desc)
    if (!this.values.has(desc.key)) {
      this.values.set(desc.key, desc.defaultValue)
    }
    scope.effect(() => {
      this.descriptors.delete(desc.key)
      this.watchers.delete(desc.key)
    })
  }

  set(key: string, raw: unknown): void {
    const desc = this.descriptors.get(key)
    if (!desc) throw new Error(`Unknown setting key: ${key}`)
    const validated = desc.validate(raw)
    const prev = this.values.get(key)
    if (Object.is(prev, validated)) return
    this.values.set(key, validated)
    for (const cb of this.watchers.get(key) ?? []) {
      cb(validated, prev)
    }
  }

  get<T>(key: string): T {
    return this.values.get(key) as T
  }

  watch<T>(key: string, cb: (next: T, prev: T) => void, scope: Scope): void {
    let bucket = this.watchers.get(key)
    if (!bucket) {
      bucket = new Set()
      this.watchers.set(key, bucket)
    }
    const wrapped = cb as (next: unknown, prev: unknown) => void
    bucket.add(wrapped)
    scope.effect(() => {
      bucket?.delete(wrapped)
    })
  }
}
```

注意 `applyMode: 'hot' | 'session' | 'restart'` 和 `secret?: boolean` 这两个字段。前者让设置界面能准确告诉用户“这项修改需要开启新会话后生效”，后者让诊断导出、日志打印和配置快照在遇到密钥字段时自动脱敏，避免把敏感凭据明文写进排障包。

---

## Postmortem 0001：`default export` 静默丢失 `inject`

在 `@my-dsh/core` 演进早期，发生过一起非常有代表性的微内核事故。某个核心插件原本采用具名导出函数并把元数据挂在函数属性上：

```ts
export const name = 'telemetry-bridge'
export const inject = ['session', 'logger']

export function apply(ctx: Context) {
  ctx.session.on('event', (ev) => {
    ctx.logger.info('session.event', ev.type)
  })
}
```

在一次代码风格统一重构中，作者顺手将其改写为 ES Module 的 `default export`：

```ts
export default function apply(ctx: Context) {
  ctx.session.on('event', (ev) => {
    ctx.logger.info('session.event', ev.type)
  })
}
export const name = 'telemetry-bridge'
export const inject = ['session', 'logger']
```

**发生了什么？** 改写后，所有单元测试在“手动按顺序注册好 mock 服务”的情况下全部通过，但在真实 CLI 启动时，大约有 15% 的概率会在初始化阶段突然崩溃，报错为 `TypeError: Cannot read properties of undefined (reading 'on')`——更糟糕的是，当它没有崩溃时，事件监听似乎也完全正常，导致问题在复现时像幽灵一样时有时无。

**根因链条：** 插件加载器在解析模块对象 `mod` 时，使用了一段看似防御性的分支逻辑：

```ts
const plugin = typeof mod.default === 'function' ? mod.default : mod
```

在重构前的写法里，`mod.default` 不存在，加载器取到的是整个 ESM namespace 对象 `mod`，因此 `plugin.name`、`plugin.inject`、`plugin.apply` 全部存在。而在重构后，`mod.default` 是一个普通函数，加载器直接把 `mod.default` 当作完整的插件对象返回；函数对象本身并没有挂载 `.inject` 和 `.name` 属性，于是：

1. `normalizeInject(plugin.inject)` 读到了 `undefined`，静默退化为空依赖数组 `[]`；
2. 调度器认为该插件**没有任何前置依赖**，将其放入第 0 批立即执行；
3. 如果碰巧 `session` 服务在这一帧之前已经被同步注册（另外 85% 的情况），插件看似运行正常；一旦加载顺序发生微小的 I/O 抖动（那 15% 的情况），`ctx.session` 就是 `undefined`，或者在非严格视图下绕过了生命周期绑定。

**修复与防回归机制：** 这起事故最终推动 `@my-dsh/core` 落下了三条硬性不变量，而非仅仅给那一个插件补回 `apply.inject = ...`：

1. **禁止丢弃命名导出元数据**：加载器检测到 `typeof mod.default === 'function'` 时，会同时检查 `mod.inject`、`mod.name`、`mod.reusable` 等命名导出。如果两者发生分裂（默认导出了函数，但 `inject` 写在命名导出上），在开发与严格模式下直接抛出 `PluginMetadataSplitError`，从根本上杜绝静默退化。
2. **严格服务访问代理**：在插件的 `apply` 执行期内，默认开启 `strict: true` 的 `Proxy` 视图。即使插件意外丢失了 `inject` 声明，只要它试图触碰 `ctx.session`，第一行就会立刻以确定性的 `Undeclared service access "session"` 失败，而不再依赖运气去赌服务注册的先后顺序。
3. **拓扑扰动测试（Shuffle Boot Test）**：在 CI 中对所有核心插件执行多轮随机排列的注册顺序启动测试。任何依赖了隐式注册顺序却漏写 `inject` 的插件，都会在合入主干前稳定暴露。

这正是 Postmortem 0001 最值得记住的工程教训：**当一个系统把“元数据缺失”静默解释为“无依赖”，它其实是在用随机性掩盖配置错误。宁可启动时大声失败，也不要带着半残的依赖图继续跑下去。**

---

## 动手练习

1. **验证 Proxy 严格模式**：基于本章的 `Context` 与 `normalizeInject` 实现两个插件 `pluginA`（提供 `math` 服务）和 `pluginB`（不声明 `inject` 但访问 `ctx.math`）。分别在 `strict: false` 和 `strict: true` 下运行，观察报错信息的确定性差异。
2. **编写 `Scope` LIFO 泄漏测试**：创建一个父 `Scope` 和两个子 `Scope`，分别注册会记录执行顺序的 `Disposer`，并在中间故意让一个 `Disposer` 抛出错误。断言：(a) 所有其他 `Disposer` 依然全部执行完毕；(b) 执行顺序严格为逆序（子先于父、后注册先于先注册）；(c) 再次调用 `dispose()` 不会重复触发任何回调。
3. **复现 Postmortem 0001**：构造一个包含 `export default function apply(ctx)` 与 `export const inject = ['session']` 的模拟模块对象，先用有缺陷的 `typeof mod.default === 'function' ? mod.default : mod` 观察依赖被静默吞掉的现象，再补上元数据分裂校验逻辑使其在加载期立即抛出明确错误。
4. **思考题**：如果某个配置项的 `applyMode` 为 `'session'`，而用户在一次长对话中途修改了该配置，为什么 `SettingsRegistry` 不应该直接覆盖当前运行中会话所读取的快照？你会如何设计“全局默认快照”与“会话冻结快照”的边界？
