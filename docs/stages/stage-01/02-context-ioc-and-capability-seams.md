# 1.2 Context IoC、声明式 `inject` 与「能力 Seam 三角模型」

> **本讲目标**：亲手剖析 `MiniContext` 的服务容器与 Proxy 语法糖，彻底搞懂 **`inject` 乱序拓扑激活状态机** 与 **循环依赖死锁诊断算法**，并掌握 DeepSeek Harness 中最核心的解耦武器——**能力 Seam 三角模型（Service Definition + Service Provider + Consumer）**。
>
> **配套实验**：`pnpm stage1:ex1` & `pnpm stage1:ex4`

---

## 1. 告别手动排启动顺序的噩梦

在传统项目里，入口文件 `main.ts` 往往像一场走钢丝表演：

```ts
// ❌ 传统硬编码启动编排：顺序只要调错一行，立刻报 undefined 崩溃！
// 开发者被迫充当“人工拓扑排序器”
const logger = new Logger()
const store = new SessionStore(logger)       // 必须等 logger 就绪
const llm = new LlmRuntime(logger)           // 必须等 logger 就绪
const tools = new ToolRegistry(logger, store) // 必须等 logger 与 store 就绪
const commands = new CommandBus(logger, tools) // 必须等 logger 与 tools 就绪
// 如果某天 logger 反过来也想读取 config，你还要再手动重构整个初始化序列！
```

当插件数量从 5 个涨到 50 个、甚至允许第三方开发者通过配置文件动态增删插件时，**没有任何人类能靠肉眼维护一条完美的启动顺序列表。**

**声明式依赖注入（Declarative `inject`）**彻底反转了控制权：
- 每个插件只声明两件事：**“启动前我需要哪些服务 (`inject`)”** 和 **“我激活后往主板上插了什么逻辑 (`apply`)”**。
- 至于谁先 `ctx.plugin()`、谁后 `ctx.plugin()`，**完全无关紧要**——微内核会在所有依赖齐备的那一刻，自动唤醒等待中的插件！

![阶段 1：MiniCordis 作用域树、拓扑激活队列与 LIFO 逆序销毁](/images/stage1-scope-lifecycle.svg)

---

## 2. 逐行剖析 `MiniContext` 的服务容器与 Proxy 设计

打开 `stages/stage-01-plugin-kernel/capstone/mini-cordis.ts`：

### 2.1 根共享注册表 + Proxy 优雅访问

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

为什么所有子作用域都把 `services`、`listeners`、`pendingPlugins` 存放在 **`this.root`** 上，而不是各自 `new Map()`？
因为插件 A 可能在 `root/plugin:logger` 子作用域里调用 `ctx.provide('logger', svc)`，而插件 B 可能在 `root/plugin:commands` 子作用域里调用 `ctx.getService('logger')`！**服务目录和事件总线必须是整棵作用域树共享的“全局总线”，而资源所有权（disposer / effect）则严格归属于各自的作用域节点！**

再看构造器里的 Proxy 技巧：

```ts
const proxy = new Proxy(this, {
  get(target, prop, receiver) {
    // 1. 仅拦截字符串属性名，且避开类自身已有的字段/方法（防止遮蔽内置 API）
    if (typeof prop === 'string' && !(prop in target)) {
      // 2. 若根服务表中已存在同名服务，直接返回该服务实例
      if (target.hasService(prop)) {
        return target.getService(prop)
      }
    }
    // 3. 其余属性访问原样委托给 Reflect.get，并透传 receiver 保持正确的 this 绑定
    return Reflect.get(target, prop, receiver)
  },
})
```

它让你既可以显式写 `ctx.getService<LoggerService>('logger')`（推荐，类型最安全），也可以像官方 Cordis 一样顺滑地写 `ctx.logger.info(...)`！

### 2.2 `provide()` 的可逆性：拔卡即断电

```ts
provide<T>(key: string, service: T): Disposer {
  // 1. 拒绝在已销毁的作用域上注册新服务
  this.assertAlive(`provide("${key}")`)
  // 2. 重名保护：防止两个提供方静默互相覆盖
  if (this.root.services.has(key)) {
    throw new Error(`服务 "${key}" 已被注册，不能重复提供`)
  }
  // 3. 写入全局服务表，广播就绪事件并立刻尝试唤醒等待中的插件
  this.root.services.set(key, service)
  this.root.emit('internal/service-ready', key, service)
  this.root.tryActivatePendingPlugins()

  // 4. 注册为当前作用域的可逆副作用：卸载时自动移除服务
  return this.effect(() => {
    // 防陈旧 disposer：仅当槽位中仍是当年注册的同一个实例引用时才删除
    if (this.root.services.get(key) === service) {
      this.root.services.delete(key)
      this.root.emit('internal/service-disposed', key)
    }
  })
}
```

请留意返回前注册的那段 `this.effect(...)` 里的一处**防御式判断**：
```ts
// 引用相等守卫：避免旧插件迟到的 disposer 误删已经接管该槽位的新服务
if (this.root.services.get(key) === service) {
  this.root.services.delete(key)
}
```
为什么要对比引用相等（`=== service`）？
设想这样一个并发热切换场景：新插件 B 已经替换上线并接管了 `key`，此时旧插件 A 才迟到完成清理执行 disposer。如果没有引用比对，**旧的 disposer 就会错杀新上线的服务！**（在 `deepseek-harness` 源码 `packages/core/agent-loop/README.zh.md` 里明确把这称为防陈旧 disposer 原则！）

---

## 3. `inject` 拓扑激活状态机与循环依赖诊断

### 3.1 链式激活（A → B → C）

```ts
private tryActivatePendingPlugins(): void {
  // 1. 不动点循环：只要本轮有插件被激活，就再扫一轮，支持链式依赖 A -> B -> C
  let progressed = true
  while (progressed) {
    progressed = false
    // 2. 遍历快照数组，防止 apply() 内部新增/删除插件导致迭代跳项
    for (const entry of [...this.pendingPlugins]) {
      if (entry.activated || entry.disposed || entry.targetCtx.disposed) continue
      const deps = entry.plugin.inject ?? []
      const allReady = deps.every(dep => this.services.has(dep))
      if (!allReady) continue

      // 3. 必须在调用 apply() 前标记 activated = true，防止重入 provide() 导致重复激活
      entry.activated = true
      progressed = true
      // 4. 在挂载目标作用域下创建专属子作用域，用于隔离该插件的全部副作用
      const pluginScope = entry.targetCtx.scope(`plugin:${entry.plugin.name}`)
      entry.childScope = pluginScope
      // 5. 若 apply() 直接返回清理函数，自动登记到该插件作用域的 effect 栈
      const maybeDisposer = entry.plugin.apply(pluginScope)
      if (typeof maybeDisposer === 'function') {
        pluginScope.effect(maybeDisposer)
      }
    }
  }
}
```

留意外层的 `while (progressed)` 和 `entry.activated = true` 写在 `apply()` **之前**！
- **为什么用 `while (progressed)`？** 因为插件 A 激活后可能立刻 `provide('svcA')`，这又满足了插件 B 的 `inject: ['svcA']`；再循环一轮就能立即唤醒插件 B，进而唤醒依赖 `'svcB'` 的插件 C！
- **为什么 `for` 遍历要拷贝 `[...this.pendingPlugins]`？** 因为 `apply()` 内部可能又调用 `pluginCtx.plugin(...)` 往数组里 push 新插件！不拷贝快照很容易产生迭代跳项或死循环。

### 3.2 当插件“卡死不启动”怎么办？—— 依赖诊断与环检测！

声明式依赖注入唯一的调试痛点是：**如果某个插件拼错了依赖名（如写成 `inject: ['loger']`），或者插件 A 依赖 B、B 又依赖 A，它们就会悄悄躺在 `pendingPlugins` 里永远不激活！**

所以我们在升级版 `MiniCordis` 中特意加入了两个生产级诊断 API：
1. **`inspectPendingPlugins()`**：直接打印出每个卡住的插件和它**具体缺失的服务名清单**；
2. **`detectCircularDependencies()`**：基于 DFS 三色遍历检测 `A -> B -> A` 环死锁！

```ts
const dfs = (entry: PendingPlugin, stack: string[], visiting: Set<string>): void => {
  const name = entry.plugin.name
  // 1. 命中当前递归栈中的灰点，说明找到一条循环依赖回边
  if (visiting.has(name)) {
    const start = stack.indexOf(name)
    const cycle = [...stack.slice(start), name]
    // 去掉末尾闭合重复节点再排序，保证 a->b->a 和 b->a->b 生成同一去重键！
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
  // 2. 压栈标记“访问中”，继续沿着未就绪的依赖边搜索其提供方插件
  visiting.add(name)
  stack.push(name)
  for (const dep of entry.plugin.inject ?? []) {
    if (this.root.services.has(dep)) continue
    const provider = providerByService.get(dep)
    if (provider) dfs(provider, stack, visiting)
  }
  // 3. 回溯出栈，避免干扰后续其他分支的环路探索
  stack.pop()
  visiting.delete(name)
}
```

> [!NOTE]
> 看那行 `const key = [...cycle.slice(0, -1)].sort().join('|')`——这是我们写单元测试时亲手抓出来的真实去重细节！如果包含末尾重复节点，`['a', 'b', 'a']` 排序后是 `'a|a|b'`，而 `['b', 'a', 'b']` 排序后是 `'a|b|b'`，同一个环会被误报两次！

---

## 4. `deepseek-harness` 的核心灵魂：「能力 Seam 三角模型」

![阶段 1：能力 Seam 三角模型与 Waterfall 洋葱中间件](/images/stage1-plugin-microkernel.svg)

在 `reference/deepseek-harness/docs/architecture.zh.md#能力-seam` 中，官方把每一项可替换能力严格定义为一个三角契约：

1. **Service Definition（服务定义）**：只声明 TypeScript 接口与 `ctx.<key>` 槽位名（例如 `ctx.llm`、`ctx.fs`、`ctx.sandbox`、`ctx.compaction`）；
2. **Service Provider（服务提供方）**：实现该接口的插件（例如本地文件系统提供方 vs 远程 SSH 文件系统提供方；Mock 适配器 vs DeepSeek 适配器）；
3. **Consumer（消费方）**：只依赖接口、不关心底层是谁的插件（通常是面向大模型的工具或 CLI 命令）。

**立刻运行 `pnpm stage1:ex4` 亲眼体验 Seam 热替换的魔力：**

```bash
pnpm stage1:ex1   # 体验先挂消费者、后挂提供者也能自动激活
pnpm stage1:ex4   # 运行中把 kv-memory-a 无缝热替换为带审计前缀的 kv-audited-b！
```

你会看到：`profile-service`（消费方）全程**一行代码没改、一次没重启**，底层存储就已经从内存 Map 无缝切换到了带审计日志的新实现！

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/capability-seams.zh.md`，你会看到整张 `dsh` 的能力地图：
- `ctx.sessions` / `ctx.sessionData`（记忆 Seam）
- `ctx.llm`（模型推理 Seam）
- `ctx.fs` / `ctx.subprocess` / `ctx.sandbox`（执行世界 Seam）
- `ctx.spillStore`（大输出溢写 Seam）
- `ctx.compaction`（上下文压缩 Seam）
- `ctx.ptcRuntime`（程序化工具调用沙箱 Seam）
- `ctx.skills`（技能渐进式加载 Seam）

**几乎每一个你在 2026 年听过的 AI Agent 概念，在 `dsh` 里都只是同一个三角模型的不同实例。** 学会了这个心智模型，再读任何大型 Agent 框架源码都会有一种“一眼看穿骨架”的通透感！

---

## 6. 动手实验与思考题

1. 在 `stages/stage-01-plugin-kernel/examples/04-capability-seam-hotswap.ts` 中，如果我们**先挂载 `kv-audited-b`、再调用 `disposeA()`**，会发生什么？（提示：查看 `provide()` 里的重名保护抛错！）那么在真实的零停机热切换里，正确的顺序应该是什么？
2. 为什么在 `MiniCordis` 中我们允许 `provides` 字段是可选的，而不是强制要求？如果不声明 `provides`，循环依赖检测会有什么局限？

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

## 7. 2026 前沿拓展实验室

1. **多租户 / 多 Agent 隔离的思考**：我们现在的 `services` Map 放在全局 `root` 上，意味着整个进程内同一个服务名只有一个活跃实例。如果未来你想让“主 Agent 用本地文件系统 `ctx.fs`，同时子 Agent 用远程 SSH 文件系统 `ctx.fs`”，该怎么改造 `services` 存储？（提示：像 Stage 4 的 `ToolRegistry` 一样按作用域链向上查找，也就是官方 Cordis 的 `isolate` Realm 机制！）
2. **下一讲预告**：**[1.3 五种事件分发模式与 Waterfall 洋葱中间件深度实战](/stages/stage-01/03-five-event-dispatch-modes)**——掌握让重试、安全、日志、权限全部解耦的魔法武器！
