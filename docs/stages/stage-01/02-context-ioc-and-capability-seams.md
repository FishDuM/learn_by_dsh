# 1.2 Context IoC、声明式 `inject` 与 Postmortem 0001 复盘

在讲 `MiniContext` 的实现细节之前，先看一个发生在真实生产环境 `dsh` 中的事故复盘。

ACP 服务器（`dsh --profile acp`、`@deepseek-ai/dsh-acp`）落地时拥有 **178 个全部通过的单元测试和 100% 的行覆盖率**，还有一个无需 API key 的 stdout 纯净性 e2e 测试。然而真实 Zed 编辑器连上来的那一瞬间，它立刻崩溃了：

- 第一个 `session/new` 请求返回：`Internal error: cannot get property "agents" without inject`；
- 修完之后，下一个 `session/load` 请求返回：`cannot get property "sessionPersistence" without inject`。

两个完全独立的根因，藏在同一句报错背后，而且 178 个单测一个都没抓到。把这次事故读透，你对 Cordis 的 `inject`、Loader 和 Proxy 查找边界的理解会比背十遍 API 文档更扎实。

![官方 dsh Postmortem 0001：Loader unwrapExports 丢导出与 traceable shadow 祖先遍历](/images/stage1-cordis-shadow-and-unwrap.svg)

---

## 1. 复盘 Postmortem 0001：为什么 178 个单测没拦住两个致命 Bug

### Bug #1：`export default apply` 让 `Loader.unwrapExports()` 丢掉了兄弟导出

`packages/acp/acp/src/index.ts` 本来是一个标准的命名空间插件，和仓库里其他插件一样把 `name`、`inject`、`Config`、`apply` 作为命名导出。但它多写了一行：

```ts
export const name = 'acp'
export const inject = ['agents', 'sessions', 'sessionPersistence']
export function apply(ctx: Context, config: AcpConfig): void { /* ... */ }
// ...
export default apply // 问题就在这一行
```

当插件通过 `cordis.yml` 真正加载时，Cordis Loader 会调用 `Loader.unwrapExports()`（位于 `vendor/loader/src/index.ts`）对模块做规范化：

```ts
unwrapExports(exports: any) {
  if (isNullable(exports)) return exports
  exports = exports.default ?? exports // 优先取 .default
  if (!exports.__esModule) return exports
  return exports.default ?? exports
}
```

只要存在 `export default apply`，`exports.default ?? exports` 就直接解包成了**裸函数 `apply`**。裸函数身上没有 `name`，没有 `inject`，也没有 `Config`——它们都在被丢弃的模块命名空间对象上。结果 Loader 用空的 `inject` 构建了插件的 Fiber，等 `apply()` 第一行读取 `ctx.agents` 时，Fiber 树一路向上走到 `runtime === null` 的根 Fiber 仍找不到 `agents`，在加载阶段就直接抛错。（这一套声明式 YAML 配置树、`unwrapExports` 规范化与文件级热重载机制，将在 **[阶段 9.1](/stages/stage-09/01-declarative-yaml-profile-and-hmr)** 完整落地。）

**修复方法**：删掉 `export default apply`。在 Cordis Loader 下，命名空间导出形式与默认导出形式是互斥的。

### Bug #2：经由 traceable shadow 代理读取可选兄弟服务失败

删掉 `export default apply` 后，`session/new` 通了，但 `session/load` 依然报 `cannot get property "sessionPersistence" without inject`。这次确实触发了 Cordis 的 traceable proxy / shadow 机制。

`session/load` 调用 `agents.resume(...)`，后者委托给 `AgentLoop.resume()`，内部直接读取了 `this.ctx.sessionPersistence`。但 `AgentLoop` 的 `static inject` **故意没有声明 `sessionPersistence`**——否则在不需要持久化的演示环境里，`AgentLoop` 会永远挂起等待一个不会加载的后端。这个服务由一个兄弟 Fiber 提供，属于机会性可选读取。

问题出在 `vendor/cordis/src/reflect.ts` 的属性访问路径上。当调用方从另一个 Fiber 通过 traceable 代理调用服务方法时，`createShadowMethod`（`vendor/cordis/src/utils.ts`）会把 `this` 绑定到一个 shadow 对象上，而 `reflect.ts` 的 getter 只做**祖先方向**的 Fiber 遍历：

```ts
// reflect.ts get handler（简化示意）
let fiber = (ctx[symbols.shadow] as Context ?? ctx).fiber
while (true) {
  const impl = fiber.store?.[prop]
  if (impl) return getTraceable(ctx, impl.value)
  if (prop in fiber.inject) { /* inactive-context error */ }
  if (!fiber.runtime) throw error // 到达根 Fiber，抛错
  if (fiber.parent[symbols.isolate][prop] !== key) throw error
  fiber = fiber.parent.fiber // 只向祖先方向走，不遍历兄弟节点
}
```

因为 `sessionPersistence` 位于一个**兄弟 Fiber** 上，既不在 `AgentLoop` 自己的 `store` 里，也不在它通往 root 的任何祖先上，所以遍历到根 Fiber 就直接抛错。

**修复方法**：对于未声明在 `static inject` 中的可选服务，改用 `this.ctx.get('sessionPersistence')`。`ctx.get()` 走的是基于 isolate symbol 的全局 store 查找（默认开启严格模式，未激活后端返回 `undefined`，不会在 teardown 期间误返回旧对象），不依赖祖先遍历拓扑。

### 为什么 178 个单元测试全部漏掉了？

原因出奇地一致：所有单元测试都绕过了真实的加载和调用拓扑。

- 内存测试 harness 手动拼装插件对象：`ctx.plugin({ name, inject, apply })`。它直接传入了 `inject`，根本不会经过 `Loader.unwrapExports()`（即使传命名空间对象给 `ctx.plugin()` 也不会触发 Loader 的 unwrap）。
- 同一个 harness 把所有东西平铺挂载在根上下文上。从顶层测试代码直接调用 `ctx.agents.resume(...)` 时，`ctx.fiber.runtime` 为 `null`，`reflect.ts` 会提前走一条绕过路径：

```ts
if (!ctx.fiber.runtime) return ctx.reflect.get(prop, false) // 直接查全局 store，不走 fiber 遍历
```

- 唯一发送真实 stdio 请求的无 key e2e 只测了 `initialize`，根本没触达 `session/new` 和 `session/load`。
- 唯一测了 `session/new`/`session/load` 的测试需要 API key，CI 自动跳过；本地「通过」只是因为模块解析回退到了陈旧的已构建 `lib/` 目录。

记住这条教训：**行覆盖率只能证明代码被执行过，不能证明代码按交付时的真实入口路径工作过。**

---

## 2. 回到我们的教学微内核：`MiniContext` 的 IoC 设计

在理解了生产级 Cordis 的真实边界后，我们来看教学版 `MiniCordis`（`stages/stage-01-plugin-kernel/capstone/mini-cordis.ts`）是如何用最精简的代码建立声明式 `inject` 模型的。

在传统手写启动文件里，开发者不得不充当人工拓扑排序器：

```ts
// 传统硬编码编排：只要调错一行顺序，立刻在启动时崩溃
const logger = new Logger()
const store = new SessionStore(logger)
const llm = new LlmRuntime(logger)
const tools = new ToolRegistry(logger, store)
const commands = new CommandBus(logger, tools)
```

插件一多，靠人眼维护启动顺序很快就会失控。声明式 `inject` 把控制权交还给微内核：每个插件只声明「我需要哪些服务 (`inject`)」和「激活后做什么 (`apply`)」，无论按什么顺序调用 `ctx.plugin()`，微内核都会在依赖齐备时自动唤醒。

![阶段 1：MiniCordis 作用域树、拓扑激活队列与 LIFO 逆序销毁](/images/stage1-scope-lifecycle.svg)

### 2.1 根共享注册表与 Proxy 访问糖

```ts
export class MiniContext {
  // 当前作用域的层级路径标识（如 `root/plugin:logger`）
  readonly scopeId: string
  // 父作用域引用；根节点为 null
  readonly parent: MiniContext | null
  // 统一指向整棵作用域树的根节点，保证服务与事件跨作用域共享
  private readonly root: MiniContext
  // 仅根节点的 Map 实际存放服务实例，键为服务名
  private readonly services = new Map<string, unknown>()
  // 仅根节点的 Map 实际存放事件监听器列表
  private readonly listeners = new Map<string, RegisteredListener[]>()
  // 仅根节点维护的插件等待队列，用于乱序依赖激活与死锁诊断
  private readonly pendingPlugins: PendingPlugin[] = []
```

所有子作用域都共享 `this.root` 上的 `services`、`listeners` 和 `pendingPlugins`，因为提供方插件（如 `root/plugin:logger`）和消费方插件（如 `root/plugin:commands`）通常不在同一个子作用域里。**服务目录和事件总线是整棵树共享的，而资源所有权（disposer / effect）严格归属各自的作用域节点。**

构造器里的 Proxy 则提供了与官方 Cordis 相似的属性访问糖：

```ts
const proxy = new Proxy(this, {
  get(target, prop, receiver) {
    // 仅拦截字符串属性名，且避开类自身已有的字段/方法
    if (typeof prop === 'string' && !(prop in target)) {
      if (target.hasService(prop)) {
        return target.getService(prop)
      }
    }
    return Reflect.get(target, prop, receiver)
  },
})
```

它让你既可以显式调用类型安全的 `ctx.getService<LoggerService>('logger')`（推荐），也可以直接写 `ctx.logger.info(...)`。现阶段我们先专注掌握共享服务目录与声明式 `inject` 的核心机制；多作用域 `isolate` realm 与 traceable shadow 代理隔离将在 **[阶段 9.1](/stages/stage-09/01-declarative-yaml-profile-and-hmr)** 与声明式 Loader 一并接通。

### 2.2 `provide()` 与防陈旧 disposer 守卫

```ts
provide<T>(key: string, service: T): Disposer {
  this.assertAlive(`provide("${key}")`)
  if (this.root.services.has(key)) {
    throw new Error(`服务 "${key}" 已被注册，不能重复提供`)
  }
  this.root.services.set(key, service)
  this.root.emit('internal/service-ready', key, service)
  this.root.tryActivatePendingPlugins()

  return this.effect(() => {
    // 防陈旧 disposer：仅当槽位中仍是当年注册的同一个实例引用时才删除
    if (this.root.services.get(key) === service) {
      this.root.services.delete(key)
      this.root.emit('internal/service-disposed', key)
    }
  })
}
```

引用相等检查 `this.root.services.get(key) === service` 非常关键。如果未来某个热切换场景里新提供方 B 已经接管了 `key`，而旧提供方 A 迟到执行清理逻辑，没有这层守卫就会把新服务误删。在后续构建的 `agent-loop` 插件中，这同样是一条必须守住的不变量。

---

## 3. `inject` 不动点激活与循环依赖诊断

### 3.1 链式激活（A -> B -> C）

```ts
private tryActivatePendingPlugins(): void {
  // 不动点循环：只要本轮有插件被激活，就再扫一轮，支持链式依赖 A -> B -> C
  let progressed = true
  while (progressed) {
    progressed = false
    // 遍历快照数组，防止 apply() 内部新增/删除插件导致迭代跳项
    for (const entry of [...this.pendingPlugins]) {
      if (entry.activated || entry.disposed || entry.targetCtx.disposed) continue
      const deps = entry.plugin.inject ?? []
      const allReady = deps.every(dep => this.services.has(dep))
      if (!allReady) continue

      // 必须在调用 apply() 前标记 activated = true，防止重入 provide() 导致重复激活
      entry.activated = true
      progressed = true
      const pluginScope = entry.targetCtx.scope(`plugin:${entry.plugin.name}`)
      entry.childScope = pluginScope
      const maybeDisposer = entry.plugin.apply(pluginScope)
      if (typeof maybeDisposer === 'function') {
        pluginScope.effect(maybeDisposer)
      }
    }
  }
}
```

这里有两个容易写错的细节：一是 `entry.activated = true` 必须写在 `apply()` 之前，否则 `apply()` 内部调用 `provide()` 会重入 `tryActivatePendingPlugins()` 造成重复激活；二是循环必须遍历快照 `[...this.pendingPlugins]`，避免 `apply()` 动态注册新插件时污染当前迭代。

### 3.2 当插件静默卡住时怎么排障

声明式 `inject` 的代价是：如果你把依赖名拼成了 `'loger'`，或者不小心写出了 `A -> B -> A`，插件不会在挂载瞬间抛错，而是静默躺在 `pendingPlugins` 里。

因此我们在 `MiniCordis` 里内置了两个诊断 API：

- **`inspectPendingPlugins()`**：直接列出每个尚未激活的插件以及它缺少的具体服务名；
- **`detectCircularDependencies()`**：基于 DFS 三色遍历找出循环依赖环路。

```ts
const dfs = (entry: PendingPlugin, stack: string[], visiting: Set<string>): void => {
  const name = entry.plugin.name
  if (visiting.has(name)) {
    const start = stack.indexOf(name)
    const cycle = [...stack.slice(start), name]
    // 去掉末尾闭合重复节点再排序，保证 a->b->a 和 b->a->b 生成同一去重键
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
    if (this.root.services.has(dep)) continue
    const provider = providerByService.get(dep)
    if (provider) dfs(provider, stack, visiting)
  }
  stack.pop()
  visiting.delete(name)
}
```

`cycle.slice(0, -1)` 这个切片是我们在写单元测试时实际抓出的去重 Bug：如果保留末尾闭合节点，`['a', 'b', 'a']` 排序后是 `'a|a|b'`，而从 `b` 开始遍历得到的 `['b', 'a', 'b']` 排序后是 `'a|b|b'`，同一个环会被重复报告两次。

---

## 4. 能力 Seam 三角模型与热替换

![阶段 1：能力 Seam 三角模型与 Waterfall 洋葱中间件](/images/stage1-plugin-microkernel.svg)

`dsh` 架构把每项可替换能力拆成三种角色：

1. **Service Definition（服务定义）**：只定义接口契约和 `ctx.<key>` 槽位名（如 `ctx.llm`、`ctx.fs`、`ctx.sandbox`、`ctx.compaction`）；
2. **Service Provider（服务提供方）**：实现该接口的插件（例如本地文件系统 vs 远程 SSH 文件系统）；
3. **Consumer（消费方）**：只依赖接口、不关心底层实现的插件。

**关键取舍**：消费方每次调用能力时应该动态执行 `ctx.getService('kv')`，而不要在 `apply()` 启动瞬间把提供方对象引用缓存在闭包变量里。否则运行中热替换提供方后，消费方仍会继续打到旧对象上。

立刻运行配套实验，观察消费方在不改动、不重启的情况下完成底层存储切换：

```bash
pnpm stage1:ex1   # 先挂消费者、后挂提供者，自动激活
pnpm stage1:ex4   # 运行中将 kv-memory-a 热替换为 kv-audited-b
```

---

## 5. 动手实验与思考题

1. 在 `stages/stage-01-plugin-kernel/examples/04-capability-seam-hotswap.ts` 中，如果把 `disposeA()` 挪到挂载 `kv-audited-b` **之后**，会发生什么？为什么？
2. 回到 Postmortem 0001：为什么在 `dsh` 里读一个没有写进 `static inject` 的可选服务时，必须写 `ctx.get('sessionPersistence')` 而不是 `ctx.sessionPersistence`？
3. 如果让你给 `dsh` 的某个插件写 CI 测试，为了避免 Postmortem 0001 那种「单测全绿、上线即崩」的情况，你会至少补上哪一类测试？

---

<!-- BEGIN FULL-SOURCE:stage1-ex1-ex4 -->

### 完整可运行源码（从零复现本讲两份实验）

#### 示例 1-1：共享上下文与声明式乱序依赖注入

完整文件：`stages/stage-01-plugin-kernel/examples/01-context-and-service.ts`

```ts
/**
 * 示例 1-1：共享上下文与声明式依赖注入 (Context & inject)
 *
 * 运行：pnpm stage1:ex1
 *
 * 体验 DeepSeek Harness (Cordis) 的核心思想：
 * 即使“消费者插件”比“提供者插件”更早挂载，只要声明了 `inject`，
 * 微内核会自动将其挂起在等待队列中，待服务就绪后再立刻激活消费者，
 * 彻底消除手动编排启动顺序的脆弱代码！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

/** 本实验定义的服务契约：消费者与提供者只通过该接口协作。 */
interface LoggerService {
  info(msg: string): void
}

// 创建整个实验的根上下文（负责集中维护服务表、事件总线与插件等待队列）
const ctx = new MiniContext('app')

// 1. 先挂载“消费者插件”：它声明依赖 `'logger'`，但此时 `'logger'` 尚未注册。
//    微内核不会报错，而是把 `greeter-plugin` 放入 `pendingPlugins` 等待队列，暂不执行 `apply()`。
console.log('[启动] 挂载业务插件（依赖 logger）...')
ctx.plugin({
  name: 'greeter-plugin',
  inject: ['logger'],
  apply(pluginCtx) {
    // 只有当 `'logger'` 已在根注册表就绪时，这一行才会被微内核调用
    const logger = pluginCtx.getService<LoggerService>('logger')
    logger.info('你好！我等 logger 就绪后才被微内核自动激活！')
  },
})

// 观察点 1：输出应为 `[]`，且上面的 `logger.info(...)` 尚未打印
console.log('[状态] 当前已注册服务:', ctx.listServices())

// 2. 再挂载“提供者插件”：一旦它执行 `provide('logger', ...)`，
//    微内核会立刻触发 `tryActivatePendingPlugins()`，当场唤醒等待中的 `greeter-plugin`！
console.log('[启动] 挂载 logger 提供者插件...')
ctx.plugin({
  name: 'console-logger',
  apply(pluginCtx) {
    pluginCtx.provide<LoggerService>('logger', {
      info: (msg) => console.log(`[Logger] ${msg}`),
    })
  },
})

// 观察点 2：此时上方应该已经打印出 `[Logger] 你好！...`，且服务列表输出 `['logger']`
console.log('[状态] 当前已注册服务:', ctx.listServices())

// 3. 销毁根上下文，按先子后父与 LIFO 顺序清理全部插件与服务注册
ctx.dispose()
```

#### 示例 1-4：能力 Seam 三角模型与零停机热切换

完整文件：`stages/stage-01-plugin-kernel/examples/04-capability-seam-hotswap.ts`

```ts
/**
 * 示例 1-4：能力 Seam 三角模型与运行中零停机热切换服务提供方
 *
 * 运行：pnpm stage1:ex4
 *
 * 体会 DeepSeek Harness 最核心的架构美学：
 * 1. Service Definition（抽象接口契约）：`KeyValueStore`；
 * 2. Consumer（消费方）：`profile-service` 只声明 `inject: ['kv']`，绝不直接 import 具体实现；
 * 3. Service Provider（提供方）：我们可以在程序运行过程中把底层存储从 `kv-memory-a`
 *    无缝热切换为带审计前缀的 `kv-audited-b`，消费方一行代码不改！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

// 1. Service Definition（契约定义）：只规定能力签名，不绑定任何具体存储引擎
interface KeyValueStore {
  set(k: string, v: string): void
  get(k: string): string | undefined
}

const ctx = new MiniContext('seam-demo')

// 2. Consumer（消费方：只声明 inject: ['kv']，绝不 import 具体实现）
//    关键细节：每次方法调用都通过 `c.getService<KeyValueStore>('kv')` 动态解析当前在线提供方，
//    而不是在 `apply()` 时把 Provider A 的对象引用缓存到闭包变量里！
//    这样运行中热切换 Provider 后，调用会自动路由到新的 Provider B。
ctx.plugin({
  name: 'profile-service',
  inject: ['kv'],
  provides: ['profiles'],
  apply(c) {
    c.provide('profiles', {
      saveUser(id: string, name: string) {
        c.getService<KeyValueStore>('kv').set(`user:${id}`, name)
      },
      readUser(id: string) {
        return c.getService<KeyValueStore>('kv').get(`user:${id}`)
      },
    })
  },
})

// 3. Provider A：极简内存 Map 实现；挂载后立即唤醒上方的 `profile-service`
const mapA = new Map<string, string>()
const disposeA = ctx.plugin({
  name: 'kv-memory-a',
  provides: ['kv'],
  apply(c) {
    c.provide<KeyValueStore>('kv', {
      set: (k, v) => { mapA.set(k, v) },
      get: (k) => mapA.get(k),
    })
  },
})

// 观察点 1：通过 Proxy 语法糖 `ctx.profiles` 调用服务，写入并读出 Provider A 的数据 `'Alice'`
ctx.profiles.saveUser('101', 'Alice')
console.log('Provider A 读取:', ctx.profiles.readUser('101'))

// 4. 运行中热切换：必须先调用 `disposeA()` 释放 `'kv'` 槽位（避免触发 `provide()` 重名保护），
//    再挂入带审计日志与前缀包装的 Provider B！
disposeA()
const mapB = new Map<string, string>()
ctx.plugin({
  name: 'kv-audited-b',
  provides: ['kv'],
  apply(c) {
    c.provide<KeyValueStore>('kv', {
      set: (k, v) => {
        console.log(`  [AuditKV] 写入 ${k} = ${v}`)
        mapB.set(k, `[audited] ${v}`)
      },
      get: (k) => mapB.get(k),
    })
  },
})

// 观察点 2：`profile-service` 无需重启或改代码，自动切换至 Provider B 并输出 `'[audited] Bob'`
ctx.profiles.saveUser('102', 'Bob')
console.log('Provider B 读取:', ctx.profiles.readUser('102'))
// 观察点 3：子作用域数仍严格为 2（`profile-service` + `kv-audited-b`），证明 Provider A 已零泄漏摘除
console.log('当前作用域树节点数:', ctx.inspectTree().children.length)

ctx.dispose()
```

<!-- END FULL-SOURCE:stage1-ex1-ex4 -->

---

## 6. 拓展：多 Agent 服务隔离（`isolate` Realm）

在教学版 `MiniCordis` 中，`services` Map 放在全局 `root` 上，整个进程里同一个服务名同时只能有一个活跃实现。如果你想让主 Agent 使用本地文件系统 `ctx.fs`，同时让某个子 Agent 使用沙箱或远程文件系统 `ctx.fs`，就需要按作用域链给服务槽位分配独立的隔离键（这就是官方 Cordis 里 `symbols.isolate` 的角色）。

同时，正如 Postmortem 0001 揭示的，隔离机制越强，查表路径就越容易出现直觉盲区。下一讲 **[1.3 五种事件分发模式与 Waterfall 洋葱中间件](/stages/stage-01/03-five-event-dispatch-modes)**，我们将把目光转向插件之间协作的另一条主干：事件系统。
