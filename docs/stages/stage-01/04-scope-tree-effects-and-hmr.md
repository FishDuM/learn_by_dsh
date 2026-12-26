# 1.4 作用域树、可逆副作用与零停机热重载（HMR）

> **本讲目标**：彻底解决长期运行的 AI Agent 服务中最隐蔽、最致命的工程 Bug——**僵尸监听器、服务残影与内存泄漏**！你将掌握父子作用域树、`effect()` 幂等清理包装、**先子后父（DFS）+ 后进先出（LIFO）** 的销毁顺序数学保证、一个真实发生的 **JS Proxy Identity 泄漏陷阱**，以及仿 `dsh-hmr` 的零停机配置热重载实现。
>
> **配套实验**：`pnpm stage1:ex3`（源码位于 `stages/stage-01-plugin-kernel/examples/03-effect-and-disposal.ts`）

---

## 1. 为什么 Agent 必须把“卸载”设计得和“安装”一样认真？

如果你只写一次性命令行脚本，跑完就 `process.exit(0)`，操作系统会帮你擦屁股释放一切。

但一个真正的 2026 AI Agent 宿主（比如 `dsh web`、Electron 桌面端、长期在线的团队机器人）往往会连续运行几周不重启。在此期间：
- 你会创建和销毁成百上千个临时 **子代理（Subagent）**；
- 你会热更新提示词、热启用/禁用 **MCP 工具** 或限流策略；
- 某次请求失败了，初始化进行到一半，你需要干净地 **回滚** 已经注册了一半的服务和监听！

如果没有自动化的“可逆副作用”机制，一次次创建/卸载之后就会发生经典灾难：
1. **幽灵双倍响应**：热重载了 3 次限流插件，结果一条命令进来被扣了 3 次令牌、写了 3 条重复日志！
2. **已销毁作用域继续污染全局**：子代理早结束了，但它注册的 `tools/pre-execute` 拦截器还活着，把主代理的调用也拦了！
3. **句柄与定时器泄漏**：内存缓慢爬升直到 OOM 崩溃。

**`Cordis` 的回答极其干净：每一次注册（服务、监听器、工具、定时器、文件监听），本质上都是一项“可逆副作用（Reversible Effect）”。**

---

## 2. `effect()` 的幂等安全包装与 LIFO 逆序销毁

看看 `stages/stage-01-plugin-kernel/capstone/mini-cordis.ts` 中的 `effect()`：

```ts
effect(disposer: Disposer): Disposer {
  this.assertAlive('effect()')
  // 1. 幂等锁：保证清理逻辑无论被手动调用还是随作用域销毁触发，都严格只执行一次
  let called = false
  const safeDisposer: Disposer = () => {
    if (called) return
    called = true
    // 2. 提前释放时立刻从当前作用域栈中摘除，防止数组长期膨胀
    const idx = this.disposers.indexOf(safeDisposer)
    if (idx !== -1) this.disposers.splice(idx, 1)
    // 3. 执行调用方传入的实际清理动作
    disposer()
  }
  this.disposers.push(safeDisposer)
  return safeDisposer
}
```

这段不到 15 行的代码藏着 **3 个关键工程细节**：
1. **幂等性（`if (called) return`）**：无论用户手动调了 2 次 disposer，还是先手动调了 1 次、后来父作用域又自动 `dispose()` 了 1 次，真正的清理逻辑 `disposer()` **严格只执行一次**！
2. **自动从数组摘除（`splice`）**：如果你提前单独卸载了某个子资源，它立刻从 `this.disposers` 移除，不会让父作用域的数组无限膨胀！
3. **先判断存活（`assertAlive`）**：阻止在已经销毁的作用域上继续偷偷注册新副作用（防止幽灵复活）。

再看 `dispose()` 的**两阶段销毁顺序**：

```ts
dispose(): void {
  // 幂等守卫：已销毁作用域直接跳过
  if (this._disposed) return
  this._disposed = true

  // 阶段 1：先递归销毁所有子作用域（DFS 先子后父，遍历快照避免迭代期间 Set 变动）
  for (const child of [...this.children]) {
    child.dispose()
  }
  this.children.clear()

  // 阶段 2：按 LIFO（后进先出）顺序执行当前作用域的全部 disposer
  for (let i = this.disposers.length - 1; i >= 0; i--) {
    const fn = this.disposers[i]
    fn?.()
  }
  this.disposers.length = 0

  // 阶段 3：使用同一个 selfProxy 引用从父作用域集合中摘除，防止节点泄漏
  if (this.parent) {
    this.parent.children.delete(this.selfProxy)
  }
}
```

**为什么要“先子后父、后进先出（LIFO）”？**
设想一个真实依赖链：
1. 先创建 `数据库连接`（disposer #1：关闭 DB）；
2. 后挂载 `子查询插件`（disposer #2：向 DB 刷回缓冲数据并注销自己）。

如果按正序（先父后子 / FIFO）销毁，DB 连接先关掉了，子查询插件再尝试刷数据就会当场报错！**LIFO + 先子后父**在数学上保证了：后依赖前者的资源，必然先于前者被安全释放。

---

## 3. 真实踩坑实录：一个隐蔽极深的 JS `Proxy Identity` 泄漏陷阱！

这是我们在为阶段 1 编写自动化测试 `inspectTree().children.length` 时，**真实亲手抓出来的一个经典 JavaScript 陷阱**！

最初我们的 `MiniContext` 构造函数是这样写的：

```ts
// ❌ 隐蔽泄漏！在 Proxy 类里直接存 this 会导致 delete(this) 永远失败！
constructor(scopeId = 'root', parent: MiniContext | null = null) {
  this.scopeId = scopeId
  this.parent = parent
  if (parent) {
    parent.children.add(this) // 注意：这里存进 Set 的是原始对象 raw target！
  }
  return new Proxy(this, { ... }) // 但外部拿到并调用 .dispose() 的是 Proxy 对象！
}
```

结果在 `dispose()` 里执行 `this.parent.children.delete(this)` 时：
- **`this.parent.children` 里存的是 `raw target`**；
- **通过 Proxy 方法调用传入的 `this` 却是 `proxy` 引用！**
- 在 JavaScript 中 `proxy === rawTarget` 永远为 **`false`**！

于是热卸载了 `rate-limit` 插件后，虽然它内部的监听器和服务都清理干净了，但它的**空壳作用域节点永远留在了 `parent.children` 集合里**，每次热重载都会泄漏一个节点！

**正确修复姿势（已合入 `mini-cordis.ts`）：**

```ts
const proxy = new Proxy(this, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && !(prop in target)) {
      if (target.hasService(prop)) {
        return target.getService(prop)
      }
    }
    return Reflect.get(target, prop, receiver)
  },
})
this.selfProxy = proxy

if (parent) {
  parent.children.add(proxy) // 存入 proxy
}
return proxy

// dispose() 中：
if (this.parent) {
  this.parent.children.delete(this.selfProxy) // 删除同一个 proxy 引用！
}
```

> [!IMPORTANT]
> **收获这条血泪经验**：只要你在 TypeScript/JS 中使用 `return new Proxy(this, ...)` 构造器模式，**任何涉及对象身份比较（`Set`/`Map` 键、`===`）的地方，都必须显式保存并使用同一个 `selfProxy` 引用**，并用 `inspectTree()` 之类的单元测试断言节点数严格归位！

---

## 4. 仿 `dsh-hmr`：如何用 100 行代码做出配置驱动热重载引擎？

一旦每个插件的所有副作用都收敛进自己的 `pluginScope` 和一个 `disposer` 函数，**零停机热重载（Hot Module Replacement / HMR）** 突然就变得惊人地简单！

打开 `stages/stage-01-plugin-kernel/capstone/plugins/config-watcher-plugin.ts`，核心 `applyConfig()` 只有 3 步 diff：

1. **被移除的插件**（旧有新无）→ 调用 `rec.disposer()`，从 `mounted` 删除（所有事件、服务、命令、作用域瞬间清零！）；
2. **新增的插件**（新有旧无）→ 调用 `ctx.rootContext.plugin(factory(cfg))`，记录新 `disposer` 和配置快照；
3. **配置发生变化的插件**（`prev.serializedConfig !== serialized`）→ 先调旧 `prev.disposer()`，再用新配置重新 `plugin(factory(cfg))`！

**没改动的插件纹丝不动，正在运行的其他命令和审计日志缓冲毫发无损！**

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/cordis-primer.zh.md` 与 `packages/core/agent-loop/README.zh.md#创建与拆除`：
- 官方 Cordis 用 **Fiber** 对象管理每个插件实例的生命周期、状态机（active / pending / unloading）以及异步 disposer；
- `dsh-hmr` 监视 `cordis.patch.yml` 配置文件变化，触发的正是上面这套“增量卸载旧 fiber → 挂载新 fiber”机制；
- 每个存活的 `Agent` 也拥有自己独立的 `agent.ctx` 子作用域：当一个会话被关闭或子代理任务结束时，`agent.ctx` 被销毁，它专属的提示词段落、工具权限过滤 `ToolRestriction` 和事件监听随之 100% 自动回收！

---

## 6. 动手实验与思考题

运行本讲实验脚本，亲眼见证卸载插件后的全自动清理：

```bash
pnpm stage1:ex3
```

**思考题：**
1. 如果一个插件在 `apply()` 中忘记把 `setInterval(...)` 包进 `ctx.effect(() => clearInterval(timer))`，热重载 10 次后会出现什么后果？
2. 为什么在 `config-watcher-plugin.ts` 的末尾我们专门写了一句 `ctx.effect(() => { for (const rec of mounted.values()) rec.disposer(); mounted.clear() })`？（提示：如果 HMR 插件自身被卸载了，由它动态挂载的插件怎么办？）
3. 在 `dispose()` 里，如果一个插件的某个 disposer 抛出了异常，后面的 disposer 还会执行吗？如果要做工业级加固，你会怎么改造那层 `for` 循环？

---

<!-- BEGIN FULL-SOURCE:stage1-ex3 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 1-3：作用域隔离与可逆副作用清理

完整文件：`stages/stage-01-plugin-kernel/examples/03-effect-and-disposal.ts`

```ts
/**
 * 示例 1-3：作用域隔离与可逆副作用 (Scope & Effect Disposal)
 *
 * 运行：pnpm stage1:ex3
 *
 * 为什么 `dsh` 能够实现热插拔（HMR）以及 Agent 销毁时零内存泄漏？
 * 因为每一次服务提供（`provide`）、事件监听（`on`）、自定义资源句柄（`effect`）
 * 都是绑定在插件子作用域上的“可逆副作用”。
 * 只要卸载插件（调用 disposer），所有副作用会自动按 LIFO（后进先出）顺序撤销！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

// 创建根上下文，模拟长期运行的宿主进程
const root = new MiniContext('root')

// 挂载一个临时插件：在它自己的子作用域中依次注册 3 项副作用：
// 副作用 #1：provide('telemetry', ...)
// 副作用 #2：on('ping', ...)
// 副作用 #3：自定义清理回调 effect(...)
const disposePlugin = root.plugin({
  name: 'temp-telemetry',
  apply(ctx) {
    ctx.provide('telemetry', { count: 0 })

    // 事件监听器绑定在当前插件子作用域上，卸载时会先于 telemetry 服务被摘除
    ctx.on('ping', () => {
      const tel = ctx.getService<{ count: number }>('telemetry')
      tel.count += 1
      console.log(`  [telemetry] 收到第 ${tel.count} 次 ping`)
    })

    // 自定义副作用（实际工程中常用于 clearInterval、关闭文件句柄或数据库连接）
    ctx.effect(() => {
      console.log('  [清理] 关闭遥测连接，释放句柄')
    })
  },
})

// 观察点 1：插件存活期间，两次 ping 正常递增计数，服务表包含 `['telemetry']`
console.log('1) 插件运行中：')
root.emit('ping')
root.emit('ping')
console.log('   已注册服务:', root.listServices())

// 观察点 2：调用 disposer 后，子作用域按 LIFO 逆序清理：
// 先执行自定义清理回调打印 `[清理] ...`，再注销 `ping` 监听器，最后移除 `telemetry` 服务
console.log('\n2) 卸载插件（调用 disposer）：')
disposePlugin()

// 观察点 3：再次广播 `ping` 不会再触发任何回调，服务表恢复为空数组 `[]`
console.log('\n3) 卸载后再发 ping（不会再有任何响应，服务也已移除）：')
root.emit('ping')
console.log('   已注册服务:', root.listServices())
```

<!-- END FULL-SOURCE:stage1-ex3 -->

---

## 7. 2026 前沿拓展实验室

1. **异步卸载（Async Disposal）**：我们当前的 `effect()` 是同步函数 `() => void`。如果某个插件持有一个需要异步优雅关闭的资源（比如等待 HTTP 服务器关闭连接池、或者把 SQLite WAL 日志异步 `flush()` 刷盘），就需要设计 `asyncDispose(): Promise<void>` 并确保用 `Promise.allSettled` 或收集错误列表避免中途失败阻塞其他资源释放！
2. **下一讲实战**：阶段 1 的压轴大作业 **[1.5 从零构建『MiniCordis 可热插拔自动化宿主引擎』](/stages/stage-01/05-capstone-plugin-host-engine)**！
