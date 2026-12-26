# 1.4 作用域树、可逆副作用与零停机热重载（HMR）

一次性的 CLI 脚本跑完就 `process.exit(0)`，操作系统会顺手回收内存、文件描述符和定时器。但一个长期在线的 Agent 宿主（`dsh web`、Electron 桌面端、驻留后台的团队机器人）往往要连续运行几周不重启。在此期间：

- 临时创建的子代理（Subagent）会反复挂载和销毁；
- 提示词、MCP 工具、限流规则会反复热启用与热禁用；
- 初始化中途失败时，需要把已经注册了一半的服务和监听器完整回滚。

如果卸载流程只是事后补丁，很快就会遇到三类典型故障：

1. **重复响应**：热重载三次限流插件后，一条命令进来被扣了三次令牌、写了三条日志。
2. **已销毁作用域继续拦截**：子代理早结束了，但它注册的 `tools/pre-execute` 监听器还挂在总线上，误拦主代理的调用。
3. **节点与句柄缓慢泄漏**：内存曲线一路缓慢爬升，直到进程 OOM。

Cordis 的应对方式很朴素：**把每一次注册（服务、监听器、工具、定时器、文件监听）都抽象成一项可逆副作用（Effect），并与所属作用域绑定。**

---

## 1. `effect()` 的幂等包装与两阶段 LIFO 销毁

打开 `stages/stage-01-plugin-kernel/capstone/mini-cordis.ts` 的 `effect()`：

```ts
effect(disposer: Disposer): Disposer {
  this.assertAlive('effect()')
  // 幂等锁：保证清理逻辑无论被手动调用还是随作用域销毁触发，都只执行一次
  let called = false
  const safeDisposer: Disposer = () => {
    if (called) return
    called = true
    // 提前释放时立刻从当前作用域栈中摘除，防止数组长期膨胀
    const idx = this.disposers.indexOf(safeDisposer)
    if (idx !== -1) this.disposers.splice(idx, 1)
    disposer()
  }
  this.disposers.push(safeDisposer)
  return safeDisposer
}
```

这里有三个容易忽略但很关键的设计点：

1. **幂等性（`if (called) return`）**：即使调用方手动调了两次 disposer，或者先手动释放一次、父作用域销毁时又再调一次，底层清理函数也只会执行一次。
2. **主动摘除（`splice`）**：提前释放的短期资源会立刻从 `this.disposers` 里删掉，不会让父作用域的清理数组无限增长。
3. **存活守卫（`assertAlive`）**：防止代码往一个已经销毁的作用域里继续偷偷挂新资源。

再看 `dispose()` 的两阶段顺序：

```ts
dispose(): void {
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

为什么要坚持「先子后父、后进先出（LIFO）」？看一个简单的依赖顺序就明白了：先建立数据库连接（disposer #1），再挂载依赖该连接的子查询插件（disposer #2）。如果按正序销毁，数据库先关掉了，子查询插件再尝试刷回缓冲数据就会当场报错。先子后父加 LIFO 保证了依赖方总是先于被依赖方释放。

这里也有一个教学实现刻意保留的简化点：当前 `for` 循环没有 `try/catch`。如果第 `i` 个 disposer 抛了异常，剩下的 `i - 1 ... 0` 会被中断。如果要把它放进生产环境，你需要收集错误、继续跑完其余 disposer，再决定是聚合抛出还是写入诊断日志。

---

## 2. 真实踩坑：一个隐蔽的 JS `Proxy Identity` 泄漏 Bug

我们在为阶段 1 编写 `inspectTree().children.length` 断言测试时，实际抓出了一个很容易被忽视的 JavaScript 陷阱。

最初 `MiniContext` 的构造函数是这样写的：

```ts
// 错误写法：在返回 Proxy 的类构造器里直接把 this 存入 Set
constructor(scopeId = 'root', parent: MiniContext | null = null) {
  this.scopeId = scopeId
  this.parent = parent
  if (parent) {
    parent.children.add(this) // 这里存入的是原始对象 raw target
  }
  return new Proxy(this, { ... }) // 外部拿到并调用 .dispose() 的却是 Proxy 对象
}
```

问题出在 `dispose()` 执行 `this.parent.children.delete(this)` 的时候：

- `parent.children` 里存的是原始 `raw target`；
- 经由 Proxy 调用方法时，方法内部的 `this` 指向的是 `proxy`；
- 在 JavaScript 里，`proxy === rawTarget` 永远是 `false`。

结果热卸载一个插件后，它的监听器和服务确实都清理干净了，但空壳作用域节点却永远留在了 `parent.children` 里。每次热重载都会多漏一个节点。

修复方案是在构造函数里显式保存并使用同一个 `selfProxy` 引用：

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
  parent.children.add(proxy)
}
return proxy

// dispose() 中：
if (this.parent) {
  this.parent.children.delete(this.selfProxy)
}
```

> [!IMPORTANT]
> 只要你在 JS/TS 里使用 `return new Proxy(this, ...)` 这种构造器模式，任何涉及对象身份比较（`Set`/`Map` 键、`===`）的地方都必须统一使用同一个 `selfProxy` 引用。

---

## 3. 用 100 行代码实现增量热重载（仿 `dsh-hmr`）

一旦每个插件的所有副作用都收敛进自己的 `pluginScope` 和一个 `disposer` 函数，配置驱动的 HMR 逻辑就很直接了。

在 `stages/stage-01-plugin-kernel/capstone/plugins/config-watcher-plugin.ts` 里，核心 `applyConfig()` 只做三步 diff：

1. **旧有新无**：调用 `rec.disposer()` 并从 `mounted` 移除，对应服务、监听器、命令和作用域节点一次性清空。
2. **新有旧无**：调用 `ctx.rootContext.plugin(factory(cfg))`，记录新 `disposer` 和配置快照。
3. **配置变化**（`prev.serializedConfig !== serialized`）：先调用旧 `prev.disposer()`，再用新配置重新挂载。

没发生变化的插件完全不动，审计日志缓冲区和正在运行的其他命令也保持原样。

---

## 4. 从内存热重载走向生产级 Fiber 与真实入口测试

内存版的 `MiniCordis` 已经完整跑通了可逆副作用与增量配置重载。到了 **[阶段 9.1（声明式 YAML 配置树、Profile/Bundle 与文件监视热重载）](/stages/stage-09/01-declarative-yaml-profile-and-hmr)**，我们会把这套模型进一步升级为完整启动层：用 **Fiber** 管理每个插件实例的状态机（active / pending / unloading）与异步 disposer；通过 YAML 配置树叠放 `dsh.profile` 与 `dsh.bundle`；遵守 `unwrapExports` 模块导出规则；并用文件监视器驱动真正的「卸载旧 fiber → 挂载新 fiber」。同时，每个存活的 `Agent` 都拥有独立的 `agent.ctx` 子作用域：会话关闭或子代理退出时，它专属的提示词片段、工具限制和事件监听会随之回收。

最后再呼应一次 **1.2 节**提到的 Postmortem 0001。除了修复代码本身，还有两道很务实的防线值得在自己的插件宿主项目里常驻：

1. **无 API key 的真实 Loader e2e 测试**：以子进程方式通过真实的 `dsh --profile acp` 启动并发送 `session/new`。因为创建会话本身不调模型，它可以在没有 API key 的 CI 环境里稳定跑通，专门拦截 `Loader.unwrapExports` 丢导出这类问题。
2. **显式设置 `TSX_TSCONFIG_PATH`**：当 e2e 子进程在临时目录 `cwd` 下启动时，`tsx` 向上搜索不到仓库根目录的 tsconfig `paths` 映射，会静默回退到可能陈旧的已构建 `lib/` 产物。把 `TSX_TSCONFIG_PATH` 显式指向仓库 tsconfig，才能保证测试跑的是当前源码而不是旧构建。

---

## 5. 动手实验与思考题

运行配套实验，观察插件卸载前后服务表与监听器行为的变化：

```bash
pnpm stage1:ex3
```

**思考题：**

1. 如果某个插件在 `apply()` 里开了 `setInterval(...)`，却忘了把它包进 `ctx.effect(() => clearInterval(timer))`，热重载 10 次后会发生什么？
2. 为什么在 `config-watcher-plugin.ts` 的末尾专门写了一句 `ctx.effect(() => { for (const rec of mounted.values()) rec.disposer(); mounted.clear() })`？
3. 结合 Postmortem 0001：如果一个 e2e 测试只在本地通过、在 CI 被跳过，或者在临时目录里跑子进程却没指定 `TSX_TSCONFIG_PATH`，它可能会掩盖哪类问题？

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

## 6. 拓展：异步卸载与错误隔离

当前的 `effect()` 是同步函数 `() => void`。如果插件持有的资源需要异步优雅关闭（例如等待 HTTP 连接池排空、把 SQLite WAL 日志异步 `flush()` 落盘），就需要设计 `asyncDispose(): Promise<void>`，并配合错误收集或 `Promise.allSettled` 保证单个资源释放失败不会卡死其余清理步骤。

下一讲是阶段 1 的大作业实战：**[1.5 从零构建『MiniCordis 可热插拔自动化宿主引擎』](/stages/stage-01/05-capstone-plugin-host-engine)**。
