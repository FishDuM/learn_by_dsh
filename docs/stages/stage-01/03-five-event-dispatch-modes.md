# 1.3 五种事件分发模式与 Waterfall 洋葱中间件深度实战

> **本讲目标**：彻底区分并熟练驾驭 Cordis / `MiniCordis` 的 **5 种事件分发模式**（`emit` / `waterfall` / `parallel` / `serial` / `bail`），重点吃透 **`waterfall` 洋葱中间件的 4 大高阶用法**（观测包装、参数改写、安全短路拦截、循环重试），并看懂 `deepseek-harness` 三大事件域的命名约定。
>
> **配套实验**：`pnpm stage1:ex2`（源码位于 `stages/stage-01-plugin-kernel/examples/02-event-dispatch-modes.ts`）

---

## 1. 为什么只有一种 `emit()` 远远不够？

普通的发布订阅库（如 Node.js `EventEmitter`）只有一种广播方法 `emit()`。但在复杂的 AI Agent 运行时里，扩展点之间有 **5 种截然不同的协作契约**：

- 记录日志 → 我只管广播出去，不在乎谁听了，也不用等他写完磁盘（**`emit`**）
- 拦截工具执行 → 我要允许安全插件在执行前检查、**拒绝跳过执行体**、或者在执行后**截断超大返回值**（**`waterfall`**）
- 并行通知多个外部 Webhook / 遥测接收器 → 全部同时发出，等全部结算（**`parallel`**）
- 按注册顺序逐个运行启动钩子或 `agent/turn-stopping` 续跑检查 → 前一个异步干完才能轮到下一个（**`serial`**）
- 斜杠命令路由匹配 → 问一圈插件“谁能处理 `/compact`？”，**第一个认领的立刻拍板**（**`bail`**）

如果全用 `emit()` 硬凑，代码里就会充斥着令人头疼的共享可变对象和乱七八糟的 `Promise.all`！

---

## 2. 五种分发模式全景对比表

| 模式 | 是否 `await` 异步 | 执行顺序 | 有无返回值 | 能否短路中止下游 | `dsh` 典型应用场景 |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **`emit`** | 否（同步） | 按注册顺序依次观察 | 无 | ❌ 否 | `session/event`、`agent/status`、`tools/result` |
| **`waterfall`** | 视 handler 返回值 | **洋葱环绕**（`(...args, next)`） | **有** | ✅ 不调 `next()` 即短路 | `llm/stream`、`tools/pre-execute`、`tools/post-execute`、`agent/pre-step` |
| **`parallel`** | **是** | 并发扇出（`Promise.all`） | 无 | ❌ 否 | 多路异步资源观测与通知 |
| **`serial`** | **是** | 严格串行逐个等待 | 有（最后非空值） | ❌ 否 | `agent/created`、`agent/turn-stopping` |
| **`bail`** | 否（同步） | 依次询问，遇首个非 `undefined` 即停 | **有** | ✅ 返回非 `undefined` 即停 | 路由分发、首个匹配策略裁决 |

> [!WARNING]
> **官方 `dsh` 铁律**：在 `deepseek-harness` 中，每个公开事件都在 JSDoc 里用 `@mode` 严格标注了自己唯一的分发模式，甚至有自动化脚本交叉校验声明点与调用点！**绝对不要**把一个 `serial` 事件误用 `emit` 分发，否则异步初始化还没跑完，主流程就已经冲过去了！

---

## 3. 重点精讲：`waterfall` 洋葱中间件的 4 大高阶玩法

看看 `MiniCordis` 中 `waterfall` 的核心实现——只有短短 14 行，却撑起了整个 Agent 的扩展生态：

```ts
waterfall<R>(event: string, args: unknown[], finalHandler: (...args: any[]) => R): R {
  // 1. 捕获执行瞬间的监听器快照，保证整条洋葱调用链结构稳定
  const list = [...(this.root.listeners.get(event) ?? [])]
  // 2. 递归构造调度器：每层收到当前参数，并注入指向下一层的 next() 函数
  const dispatch = (index: number, currentArgs: unknown[]): R => {
    // 到达洋葱最内层，执行真正的核心业务处理器
    if (index >= list.length) {
      return finalHandler(...currentArgs)
    }
    const listener = list[index]!
    // 传了新参数则替换透传给下游；没传则继续沿用当前层的参数
    const next = (...overrideArgs: unknown[]): R => {
      return dispatch(index + 1, overrideArgs.length > 0 ? overrideArgs : currentArgs)
    }
    return listener.fn(...currentArgs, next)
  }
  return dispatch(0, args)
}
```

### 玩法一：环绕观测（不改参数，不改结果，只记录耗时/日志）

```ts
ctx.on('command/execute', async (inv, next) => {
  // 1. 进入阶段：记录开始时间戳
  const start = Date.now()
  // 2. 委托下游中间件与核心处理器执行
  const result = await next()
  // 3. 返回阶段：输出端到端耗时，且原样透传 result 不破坏下游契约
  console.log(`[耗时监控] ${inv.name} 耗时 ${Date.now() - start}ms`)
  return result // 必须原样 return 下游结果！
})
```

### 玩法二：参数改写与结果后置加工

```ts
ctx.on('tools/post-execute', (env, out, next) => {
  const res = next() // 先让下游产出正常结果
  // 对超长文本返回做浅拷贝截断，避免直接原地修改下游对象
  if (res.text.length > 4000) {
    return { ...res, text: res.text.slice(0, 4000) + '\n...[已截断]' }
  }
  return res
})
```

### 玩法三：安全短路拦截（核心杀招！）

在阶段 1 大作业 `stages/stage-01-plugin-kernel/capstone/plugins/rate-limit-plugin.ts` 中，当令牌桶耗尽或命令命中敏感关键词时，**直接 `return` 拦截结果而不调用 `next()`**：

```ts
if (tokens < 1) {
  logger.warn('guard', `命令触发限流: "${inv.name}"`)
  // 注意：这里故意不调用 next()！下游的命令执行体连碰都不会被碰到！
  return {
    ok: false,
    output: `⏳ [限流保护] 请求过于频繁，请稍后重试。`,
    durationMs: 0,
    // 留下决策者标识，便于审计日志一眼定位是谁拦截了本次调用
    blockedBy: 'rate-limit-guard:token-bucket',
  }
}
// 令牌充足时扣减 1 个并调用 next() 放行至下游
tokens -= 1
return next()
```

### 玩法四：循环多次调用 `next()` 实现自动重试

注意一个绝妙的演进细节：最初版 `MiniCordis` 禁止同一个 `waterfall` 监听器调用 `next()` 超过一次，但到了阶段 3 实现 `llm-retry` 插件时，我们发现**自动重试本质上就是在 `while (true)` 里重新调用一次 `next()`！** 于是我们去掉了单一调用锁，让 `waterfall` 天然支持异步重试中间件。

> [!CAUTION]
> **新手最常犯的 `waterfall` 低级错误**：
> 写了一个只打日志的监听器，**忘了写 `return next()`！**
> 结果下游真正干活的核心处理器直接被静默吞掉了，整个系统像断电一样返回 `undefined`！记住口诀：**观察必 `return next()`，拦截才短路不调 `next()`。**

---

## 4. `prepend: true` 优先级与三大事件域

### 4.1 什么时候才该用 `{ prepend: true }`？

普通监听器按注册顺序排队（FIFO）。只有当某个插件**必须在所有常规插件之前运行**（例如安全黑名单护栏、全局 Token 遥测计时器、最外层错误捕获）时，才传递 `{ prepend: true }` 插入队首：

```ts
// 传入 prepend: true 插入监听器队首，确保安全守卫始终先于常规业务中间件执行
ctx.on('command/execute', securityGuardMiddleware, { prepend: true })
```

在 `rate-limit-plugin.ts` 中我们正是这样做的：哪怕限流插件是后面通过 HMR 动态热加载进来的，它也能牢牢守住第一道大门！

### 4.2 学习 `deepseek-harness` 的三大事件域命名规范

在阅读 `reference/deepseek-harness/docs/architecture.zh.md#事件` 时，你会发现全仓库几百个事件井井有条，分为三大域：
1. **会话持久事件（Session Events）**：如 `turn/start`、`step/start`、`user/message`、`tool/call`、`tool/result`——它们会被写入日志并经由 `session/event` 广播，代表“不可篡改的历史事实”。
2. **实时智能体事件（Agent Events）**：如 `agent/created`、`agent/status`、`agent/pre-step`、`agent/request-finish`、`agent/turn-stopping`、`agent/assistant-stream`——控制进行中的工作流。
3. **能力接缝事件（Capability Events）**：如 `llm/stream`、`tools/pre-execute`、`tools/execute`、`tools/post-execute`、`fs/write-intent`——允许第三方插件无循环依赖地向某个 Seam 挂钩策略与适配器。

---

## 5. 动手实验与思考题

运行本讲实验脚本，亲眼对比 5 种分发模式的真实输出与异步执行顺序：

```bash
pnpm stage1:ex2
```

**思考题：**
1. 如果有两个 `waterfall` 监听器 A 和 B，A 用 `{ prepend: false }` 先注册，B 用 `{ prepend: true }` 后注册。当触发 `waterfall` 时，“进入阶段”和“返回阶段”的执行顺序分别是什么？（提示：画一个洋葱圈！）
2. 为什么在 `emit` 里循环执行监听器时我们写的是 `for (const { fn } of [...list])` 而不是直接 `for (const { fn } of list)`？（提示：如果某个监听器在执行期间把自己 `dispose()` 卸载了，直接遍历原数组会发生什么跳项 Bug？）
3. 在 `rate-limit-plugin.ts` 里，为什么我们专门豁免了 `help` 和 `sys:*` 命令不受限流保护？

---

<!-- BEGIN FULL-SOURCE:stage1-ex2 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 1-2：五种事件分发模式全量对比实验

完整文件：`stages/stage-01-plugin-kernel/examples/02-event-dispatch-modes.ts`

```ts
/**
 * 示例 1-2：五种事件分发模式 (emit / waterfall / parallel / serial / bail)
 *
 * 运行：pnpm stage1:ex2
 *
 * 在 DeepSeek Harness 中，不同扩展点严格约定不同的事件分发模式：
 * - `emit`: 同步广播通知（如 `session/event`），不等待异步、无返回值；
 * - `waterfall`: 洋葱中间件（如 `tools/pre-execute`、`llm/stream`），可改参、包装与短路；
 * - `parallel`: 并发扇出（如通知多个观测器），`Promise.all` 等待全部完成；
 * - `serial`: 按序串行等待（如 `agent/created`、`agent/turn-stopping`）；
 * - `bail`: 同步首个决策短路（如路由匹配、策略拦截）。
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

async function main() {
  const ctx = new MiniContext('events-demo')

  // 1. emit：同步广播——按注册顺序依次触发所有监听器，彼此独立、无返回值
  ctx.on('log', (msg: string) => console.log(`  [emit-A] 收到: ${msg}`))
  ctx.on('log', (msg: string) => console.log(`  [emit-B] 收到: ${msg}`))
  console.log('=== 1. emit 模式 ===')
  ctx.emit('log', 'Agent 已启动')

  // 2. waterfall：环绕中间件（先入后出，像洋葱一样包住核心逻辑）
  // 外层中间件1：进入时给参数加上 `[已审核]` 前缀，返回时在末尾追加 `✅`
  ctx.on('request', (text: string, next: (t?: string) => string) => {
    console.log('  [中间件1-前] 收到:', text)
    const result = next(`[已审核] ${text}`)
    console.log('  [中间件1-后] 包装结果')
    return `${result} ✅`
  })
  // 内层中间件2：命中关键词时直接 return 而不调用 `next()`，实现短路拦截
  ctx.on('request', (text: string, next: (t?: string) => string) => {
    console.log('  [中间件2-前] 收到:', text)
    if (text.includes('危险')) {
      return '⛔ 被中间件2短路拦截！'
    }
    // 未命中则原样透传参数给最终核心处理器
    return next()
  })

  // 观察点 2a：正常路径会依次打印 中间件1-前 -> 中间件2-前 -> 中间件1-后，最终返回被包装过的核心结果
  console.log('\n=== 2. waterfall 模式（正常通过）===')
  const ok = ctx.waterfall('request', ['查询天气'], (t: string) => `核心执行(${t})`)
  console.log('  最终返回:', ok)

  // 观察点 2b：短路路径不会进入 `核心执行(...)`，但外层中间件1仍会收到拦截字符串并完成收尾包装
  console.log('\n=== 2b. waterfall 模式（短路拦截）===')
  const blocked = ctx.waterfall('request', ['执行危险命令'], (t: string) => `核心执行(${t})`)
  console.log('  最终返回:', blocked)

  // 3. bail：谁先返回非 undefined 谁拍板；全都不匹配时返回 undefined
  ctx.on('route', (cmd: string) => (cmd === '/help' ? '帮助文档' : undefined))
  ctx.on('route', (cmd: string) => (cmd === '/status' ? '运行正常' : undefined))
  console.log('\n=== 3. bail 模式 ===')
  // 观察点 3：`/status` 由第二个监听器认领；`/unknown` 无人认领返回 undefined
  console.log('  /status =>', ctx.bail('route', '/status'))
  console.log('  /unknown =>', ctx.bail('route', '/unknown'))

  // 4. serial vs parallel：故意让先注册的步骤耗时更长（30ms > 5ms），直观对比完成顺序
  const trace: string[] = []
  ctx.on('boot', async () => {
    await new Promise((r) => setTimeout(r, 30))
    trace.push('step-1(慢)')
  })
  ctx.on('boot', async () => {
    await new Promise((r) => setTimeout(r, 5))
    trace.push('step-2(快)')
  })

  // 观察点 4：`serial` 会等 step-1 彻底完成后才启动 step-2，输出始终是 ['step-1(慢)', 'step-2(快)']
  console.log('\n=== 4. serial 模式（严格按注册顺序）===')
  await ctx.serial('boot')
  console.log('  执行顺序:', trace)

  // 观察点 5：`parallel` 同时启动两个任务，耗时短的 step-2 先结束，输出为 ['step-2(快)', 'step-1(慢)']
  trace.length = 0
  console.log('\n=== 5. parallel 模式（并发扇出，快的先结束）===')
  await ctx.parallel('boot')
  console.log('  完成顺序:', trace)

  // 清理实验作用域，释放全部监听器
  ctx.dispose()
}

main()
```

<!-- END FULL-SOURCE:stage1-ex2 -->

---

## 6. 2026 前沿拓展实验室

1. **事件驱动架构的可观测痛点**：解耦虽好，但一旦有 15 个插件都监听 `tools/pre-execute`，出 Bug 时怎么知道“到底是谁拦下了这次调用”？
   - 看看我们在 `CommandResult` 上特意加的 **`blockedBy?: string`** 字段！在任何拦截点留下决策者身份，配合审计日志就能一秒定位责任插件！
2. **动手挑战**：给 `MiniContext.waterfall` 添加一个轻量调试开关：打印每个事件进入的深度和耗时，形成一棵简易的中间件执行火焰图（Trace）。
3. **下一讲预告**：**[1.4 作用域树、可逆副作用与零停机热重载（HMR）](/stages/stage-01/04-scope-tree-effects-and-hmr)**——包括一个我们在真实单元测试里抓出来的超经典 **JS Proxy Identity 泄漏陷阱**！
