# 1.3 五种事件分发模式与 Waterfall 洋葱中间件

在插件微内核里，新手排查起来最浪费时间的两类问题，几乎都跟事件分发模式用错有关：

1. 给一个需要异步初始化的钩子（例如 `agent/created`）用同步 `emit()` 广播，结果监听器里的 `await` 还没执行完，主流程就已经拿着半成品状态往下冲了。
2. 写了一个只负责记录耗时的 `waterfall` 中间件，结尾忘了写 `return next()`，整条命令链或工具调用链就像断电一样安静地返回了 `undefined`。

Node.js 的 `EventEmitter` 只有一个 `emit()` 方法，而在 Agent 运行时里，不同扩展点之间的契约差别很大。把这些契约显式区分成五种分发模式，是为了让调用方和监听器从函数签名的那一刻起就对齐预期。

---

## 1. 五种分发模式全景对比

| 模式 | 是否 `await` 异步 | 执行顺序 | 返回值 | 能否短路下游 | `dsh` 典型场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `emit` | 否（同步） | 按注册顺序逐个通知 | 无 | 否 | `session/event`、`agent/status`、`tools/result` |
| `waterfall` | 视 handler 返回值 | 洋葱环绕（`(...args, next)`） | 有 | 是（不调 `next()`） | `llm/stream`、`tools/pre-execute`、`tools/post-execute`、`agent/pre-step` |
| `parallel` | 是 | 并发扇出（`Promise.all`） | 无 | 否 | 多路异步资源观测与通知 |
| `serial` | 是 | 严格串行逐个等待 | 有（最后非空值） | 否 | `agent/created`、`agent/turn-stopping` |
| `bail` | 否（同步） | 依次询问，遇首个非 `undefined` 即停 | 有 | 是 | 路由分发、首个匹配策略裁决 |

> [!WARNING]
> 在官方 `deepseek-harness` 中，每个公开事件都在 JSDoc 里用 `@mode` 严格标注了自己唯一的分发模式，甚至配合脚本交叉核验声明点与调用点。在业务代码里，绝对不要把一个 `serial` 事件误用 `emit` 派发。

---

## 2. 拆解 `waterfall`：14 行代码与四种常见用法

在 `MiniCordis` 里，`waterfall` 的核心实现只有十余行：

```ts
waterfall<R>(event: string, args: unknown[], finalHandler: (...args: any[]) => R): R {
  // 捕获执行瞬间的监听器快照，保证整条洋葱调用链结构稳定
  const list = [...(this.root.listeners.get(event) ?? [])]
  const dispatch = (index: number, currentArgs: unknown[]): R => {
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

同一个原语在工程里有四种典型用法：

### 用法一：环绕观测（不改参数、不改结果）

```ts
ctx.on('command/execute', async (inv, next) => {
  const start = Date.now()
  const result = await next()
  console.log(`[耗时监控] ${inv.name} 耗时 ${Date.now() - start}ms`)
  return result // 必须把下游返回值原样 return 出去
})
```

### 用法二：参数改写与结果后置加工

```ts
ctx.on('tools/post-execute', (env, out, next) => {
  const res = next()
  // 对超长文本返回做浅拷贝截断，避免直接原地修改下游对象
  if (res.text.length > 4000) {
    return { ...res, text: res.text.slice(0, 4000) + '\n...[已截断]' }
  }
  return res
})
```

### 用法三：安全短路拦截

在阶段 1 大作业 `stages/stage-01-plugin-kernel/capstone/plugins/rate-limit-plugin.ts` 里，当令牌桶耗尽或命令命中敏感黑名单时，中间件直接 `return` 拦截结果而不调用 `next()`：

```ts
if (tokens < 1) {
  logger.warn('guard', `命令触发限流: "${inv.name}"`)
  // 故意不调用 next()，下游命令处理器不会被触达
  return {
    ok: false,
    output: '[限流保护] 请求过于频繁，请稍后重试。',
    durationMs: 0,
    blockedBy: 'rate-limit-guard:token-bucket',
  }
}
tokens -= 1
return next()
```

留意 `blockedBy: 'rate-limit-guard:token-bucket'` 这个字段。当一条调用链上叠了十几个中间件时，如果某次请求被悄悄拦掉了却没有记录决策者身份，排障成本会非常高。在拦截返回值里留下明确的来源标识，是事件驱动架构里很划算的一笔小投资。

### 用法四：循环多次调用 `next()` 实现自动重试

一个有意思的演进细节：最初版本的 `MiniCordis` 曾给 `next()` 加过「单次调用锁」，禁止同一个监听器重复调用 `next()`。但到了阶段 3 实现 `llm-retry` 插件时，我们发现**异步自动重试本质上就是在 `while (true)` 里重新调用一次 `next()`**。于是去掉了单次调用限制，让 `waterfall` 可以直接表达重试语义。

代价也很清楚：放开重复调用后，如果你在某个插件里不小心写错了条件，可能会在一次请求里意外把下游执行体跑两次。因此编写重试类中间件时，必须明确区分可重试错误（如 429 / 503）和不可重试的副作用错误。

---

## 3. `prepend: true` 的使用边界与三大事件域

### 3.1 `prepend: true` 不是万能开关

默认情况下，监听器按注册顺序排队（FIFO）。只有当某个插件必须在所有常规插件之前介入（例如安全黑名单护栏、全局耗时遥测、最外层错误捕获）时，才应传入 `{ prepend: true }`：

```ts
ctx.on('command/execute', securityGuardMiddleware, { prepend: true })
```

在 `rate-limit-plugin.ts` 里我们就是这样做的：即便限流插件是后来通过 HMR 动态挂载上来的，它也能抢到最外层。但它的副作用也显而易见——如果有两个插件都认为自己是「第一道防线」并同时使用 `prepend: true`，那么**后挂载的那个**会排到更前面。顺序冲突无法靠一个布尔值彻底消除，工程上必须控制 `prepend` 的使用面。

### 3.2 `dsh` 的三大事件域

在 `dsh` 的整体架构中，全系统事件被清晰地划分为三个域：

1. **会话事件（Session Events）**：如 `turn/start`、`step/start`、`user/message`、`tool/call`、`tool/result`。它们会被追加进会话日志并通过 `session/event` 广播，代表需要跨重启持久化的历史事实。
2. **Agent 事件（Agent Events）**：如 `agent/created`、`agent/status`、`agent/pre-step`、`agent/request-finish`、`agent/turn-stopping`、`agent/assistant-stream`。它们承载活跃 Agent 的运行期控制流。
3. **能力事件（Capability Events）**：如 `llm/stream`、`tools/pre-execute`、`tools/execute`、`tools/post-execute`、`fs/write-intent`。它们允许在不引入包间循环依赖的前提下，向某个 capability seam 挂接策略和适配器。

这种划域让新来的工程师很容易回答「我该在哪里监听」：凡是要在重新加载后仍然存在的事实，进会话事件；凡是要干预正在进行的轮次或请求，进 Agent 事件；凡是面向某个底层能力的拦截或策略，进能力事件。

---

## 4. 动手实验与思考题

运行配套实验，观察五种分发模式的实际执行顺序与异步行为差异：

```bash
pnpm stage1:ex2
```

**思考题：**

1. 假设监听器 A 以 `{ prepend: false }` 先注册，监听器 B 以 `{ prepend: true }` 后注册。触发 `waterfall` 时，「进入阶段」和「返回阶段」的打印顺序分别是什么？
2. 为什么在 `emit()` 里我们遍历快照 `for (const { fn } of [...list])`，而不是直接 `for (const { fn } of list)`？如果某个监听器在执行期间把自己卸载了，直接遍历原数组会发生什么？
3. 在 `rate-limit-plugin.ts` 中，为什么我们显式豁免了 `help` 和 `sys:*` 命令不受限流保护？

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

## 5. 拓展：给事件管道加上最小可观测性

解耦系统最怕「出了错不知道是谁干的」。除了前面提到的 `blockedBy` 字段，你还可以尝试在 `MiniContext.waterfall` 上加一个轻量的调试钩子：记录事件名、监听器索引、进入深度和单层耗时。不需要引入完整的 OpenTelemetry，十几行代码就能回答「哪一层中间件变慢了」和「哪一层短路了请求」。

下一讲：**[1.4 作用域树、可逆副作用与零停机热重载（HMR）](/stages/stage-01/04-scope-tree-effects-and-hmr)**，我们来处理长期运行进程里最容易积攒的泄漏问题，并复盘我们在写单元测试时实际踩到的一个 JS `Proxy Identity` 泄漏 Bug。
