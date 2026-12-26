# 5.2 异步收件箱状态机：`followup`、`steer` 与 `inject` 三种投递语义

> **本讲目标**：彻底告别“Agent 跑着跑着就锁死界面、用户想插句话改方向只能干瞪眼或暴力强杀”的糟糕体验！读完本讲，你将掌握 `deepseek-harness` 精妙的 **双队列异步收件箱（`nextTurn` + `nextStep`）**、`followup` / `steer` / `inject` 三种正交语义、单驱动协程收敛机制（`wake()` + `drainLoop()`），以及 `whenIdle()` 的真实契约边界。
>
> **配套实验**：`pnpm stage5:ex2`

---

## 1. 为什么 `agent.run(input)` 同步请求函数注定不够用？

几乎所有入门教程都把 Agent 接口写成这样：

```ts
// ❌ 阻塞式玩具接口：一次只收一条输入，运行期间彻底失聪！
const answer = await agent.run("帮我重构 auth 模块")
```

一旦真实用起来，你立刻会遇到 4 个尴尬场景：
1. **用户急着纠偏**：Agent 正在跑第 2 步扫描全仓库，你突然想起“哎呀，别扫 `legacy/` 目录！”。在阻塞接口下，你只能按 `Ctrl+C` 把前面 30 秒的工作全砸了重来！
2. **后台插件想喂信息**：文件监听插件发现用户刚刚在 VS Code 里手动改了 `math.ts`，想悄悄告诉 Agent 一声“文件已更新”——但如果此时 Agent 正在空闲发呆，**你绝不希望它半夜自己醒过来烧 Token 乱回一句“收到！”**
3. **连续发多条任务**：用户连发了两条问题：“先查 A” 和 “再查 B”。如果直接并发启动两个 `run()` 协程，它们会同时读写同一个 `Session`，把工具配对顺序搅成一锅粥！
4. **子代理异步回报**：后台子代理干完调研任务，需要把报告安全投递进父代理收件箱，等父代理当前这步工具跑完后立刻看到！

**`deepseek-harness` 的答案非常优雅：把 Agent 设计成一个单消费者 Actor（单驱动器 + 双队列收件箱）！**

![阶段 5：Inbox 双队列异步状态机与 KV-Cache 友好 Context 布局](/images/stage5-inbox-and-kvcache.svg)

---

## 2. 拆解三种投递语义：`followup` vs `steer` vs `inject`

请用一张表把这三个方法的 **队列归属** 与 **唤醒策略** 彻底刻进脑海：

| 方法 | 进入哪个队列 | 是否唤醒空闲 Agent (`wakeup`) | `source` 标记 | 典型业务场景 |
| :--- | :--- | :---: | :--- | :--- |
| **`followup(text)`** | **`nextTurn`**（下一轮队尾） | ✅ **是** | `'user'` | 普通人类提问：每轮 Turn 开始时**严格只领 1 条**，保证多轮对话有序推进 |
| **`steer(text)`** | **`nextStep`**（下一步队尾） | ✅ **是** | `'steer'` | **中途引导纠偏**：运行中不打断当前工具，在**紧邻的下一个 Step 边界**立刻插队生效！空闲时则直接开启新轮次 |
| **`inject(text)`** | **`nextStep`**（下一步队尾） | ❌ **否（静默）** | `'context'` / `'subagent-result'` | 后台静默上下文（文件变更通知、定时提醒、子代理回报）：等待下次自然唤醒时**顺便整批带入**，绝不白烧 Token！ |

**请仔细观察 `AgentInbox` 的代码——只有 30 行，却极其精密！**

```ts
/** 双队列异步收件箱：区分“下一轮排队消息”与“下一步插队消息” */
class AgentInbox {
  /** followup() 写入：每开启新 Turn 严格只认领队首 1 条 */
  readonly nextTurn: UserMessage[] = []
  /** steer() / inject() 写入：每次认领时整批全部取走 */
  readonly nextStep: UserMessage[] = []

  /** 只要任一队列非空，驱动器就必须继续运转或重新唤醒 */
  hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  claimForTurnStart(): UserMessage[] {
    const batch: UserMessage[] = []
    // 1. 先整批领走所有待消费的 nextStep（包括此前 inject 的静默背景 + steer）
    if (this.nextStep.length > 0) {
      batch.push(...this.nextStep.splice(0))
    }
    // 2. 再从 nextTurn 队首仅领取 1 条普通排队消息，保证多轮任务边界清晰！
    if (this.nextTurn.length > 0) {
      batch.push(this.nextTurn.shift()!)
    }
    return batch
  }

  /** 在同一 Turn 内的下一个 Step 边界，一次领走期间到达的全部纠偏与背景消息 */
  claimForNextStep(): UserMessage[] {
    if (this.nextStep.length === 0) return []
    return this.nextStep.splice(0)
  }

  /** 清空全部待办消息（默认 cancel() 时调用） */
  clear(): void {
    this.nextTurn.length = 0
    this.nextStep.length = 0
  }
}
```

### 为什么 `claimForTurnStart()` 从 `nextTurn` **只领 1 条**，却把 `nextStep` **整批领走**？

设想用户连续快速发了两条 `followup`：
- 消息 1：`"先帮我总结 README"`
- 消息 2：`"然后帮我翻译成英文"`

如果把两条 `nextTurn` 一次性全塞进第 1 轮，模型容易漏掉或把两件事混在一起；每轮严格 `shift()` **1 条** `nextTurn`，就能让两条任务像排队的乘客一样各自拥有独立的 `turn/start ... turn/end` 边界！
而 `nextStep` 里放的是“文件变了”“目录更新了”“用户刚刚插话补充说只查 `stages/`”这类即时上下文，**整批一起在最近一步送给模型**，才能让模型拥有最完整的当前世界视图！

---

## 3. 单驱动协程与唤醒收敛：`wake()` + `drainLoop()` + `whenIdle()`

在异步编程里，最可怕的并发 Bug 就是“两个 `drainLoop()` 同时跑起来了”！看看 `MiniAgent` 如何用仅仅 15 行代码做到 100% 并发安全：

```ts
/** 幂等唤醒单驱动协程：任意时刻最多只有一个 drainLoop() 在运行 */
wake(): void {
  // 已销毁、已有活跃驱动器或收件箱为空时直接短路返回，防止并发写坏 Session
  if (this._disposed || this.driverPromise || !this.inbox.hasPending()) return
  this.driverPromise = this.drainLoop().finally(() => {
    this.driverPromise = null
    this.setStatus('idle')
    // 关键边界防护：若收尾瞬间又有新消息进来，自动再唤醒一次，杜绝“遗漏唤醒”！
    if (!this._disposed && this.inbox.hasPending()) {
      this.wake()
    }
  })
}

/** 等待驱动器彻底静止；必须用 while 循环防止新旧 driverPromise 接班瞬间过早返回 */
async whenIdle(): Promise<void> {
  while (this.driverPromise) {
    await this.driverPromise
  }
}
```

### 留意 `whenIdle()` 为什么用了 `while (this.driverPromise)` 而不是 `if`！

设想这个时间线：
1. 调用方正在 `await agent.whenIdle()` 等待 Turn 1 结束；
2. 就在 Turn 1 的 `finally` 刚把 `driverPromise` 清空、重新唤醒 Turn 2 的那一微秒，Turn 1 的 Promise 刚好 resolve 了；
3. 如果只用 `if`，`whenIdle()` 会**过早返回**——此时 Agent 其实已经切入 Turn 2 `running` 状态了！
4. 用 **`while (this.driverPromise)`**：醒来后重新检查是否还有接班的新驱动器在跑，确保 `whenIdle()` 返回的那一刻，Agent **真正处于完全静止的 `idle` 状态！**

---

## 4. 反面踩坑对比：为什么 `followup()` 不直接返回一个 `Promise<string>`？

```ts
// ❌ 很多初学者问：“为什么不让 const reply = await agent.followup('你好') 直接返回答案？”
```

这是 `deepseek-harness` 刻意做出的**重要架构取舍**（见 `docs/subsystems/core.zh.md#the-agent-handle`）：
1. 一次 `followup` 可能在排到它之前就被用户 `cancel()` 清空了；
2. 它运行过程中可能被另一条 `steer()` 动态改变了方向，甚至触发 `agent/turn-stopping` 额外续跑 3 步；
3. 如果把 `followup()` 绑死在单个返回字符串上，CLI、Web UI、SDK 三种载体就会被迫各自维护一套不一致的取消与流式监听。

因此，`followup()` 的职责极其纯粹——**投递消息并唤醒驱动器**；所有的实时输出与持久事实，统一通过 `agent/assistant-stream`、`agent/status` 与 `session/event` 观察！

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/core/agent/src/types.ts` 与 `packages/core/agent-loop/src/inbox.ts`：
- 官方统一的底层入口就是 `agent.send(message, target: 'next-turn' | 'next-step', wakeup: boolean)`，而 `followup`、`steer`、`inject` 只是它的三个语义别名！
- 官方甚至把每次收件箱变化都持久化成 `agent/inbox/spliced` 事件并配合标准投影——这意味着**哪怕进程重启，你排队还没来得及跑的 `followup` 消息也不会丢失！**
- 如果某轮在 `step/start` 之前就因故障中断且保留了队列，官方 `inbox` 还会把刚刚领取的那批消息**原样放回队首**等待下次唤醒。

---

## 6. 动手实验与思考题

运行本讲实验脚本，亲眼观察 `inject` 后状态仍是 `idle`、`followup` 后切为 `running`、以及工具运行中途发来的 `steer` 如何在 Step 2 精准抵达模型视野！

```bash
pnpm stage5:ex2
```

**思考题：**
1. 如果一个 Agent 正处于 `idle` 状态，你先调用 2 次 `agent.inject(...)`，然后调用 1 次 `agent.followup('开始吧')`，在 Step 1 模型会同时看到几条 `user` 消息？顺序是什么？
2. 如果你不想等 `slow_step` 工具跑完，而是想**立刻**让 `steer` 生效，应该怎么做？（提示：配合 `cancel('resteer', { keepInbox: true })`——保留收件箱只打断当前步骤！）
3. 为什么 `inject` 的 `source` 标记要与 `'user'` 区分开？这对人类前端 UI 渲染和调试回放有什么好处？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-05-agent-loop/examples/02-inbox-followup-steer-inject.ts` 实验脚本，零省略可直接跟着敲运行。

<!-- BEGIN FULL-SOURCE:stage5-ex2 -->

### 完整可运行源码（followup / steer / inject 三种收件箱语义）

#### 示例 5-2：收件箱双队列异步实验

完整文件：`stages/stage-05-agent-loop/examples/02-inbox-followup-steer-inject.ts`

```ts
/**
 * 示例 5-2：收件箱机制 —— followup vs steer vs inject
 *
 * 运行：pnpm stage5:ex2
 *
 * 体验 DeepSeek Harness 中三种向 Agent 投递消息的队列归属与唤醒语义差别：
 * 1. `inject()`: 写入 `nextStep` 队列，静默注入背景信息，**不唤醒**空闲的 Agent
 * 2. `followup()`: 写入 `nextTurn` 队列并**立即唤醒** Agent（连同此前 inject 的背景一并消费！）
 * 3. `steer()`: 写入 `nextStep` 队列并唤醒 Agent（运行中会在紧邻的下一 Step 边界立刻插队纠偏！）
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../capstone/system-prompt.ts'

async function main() {
  // 1. 装配 Stage 2～5 最小运行时环境（Session + LLM + ToolRegistry + SystemPrompt + AgentLoop）
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())

  const tools = ctx.getService<ToolRegistry>('tools')
  const llm = ctx.getService<LlmRuntime>('llm')
  const agents = ctx.getService<AgentLoopService>('agents')

  // 2. 注册一个耗时 40ms 的模拟工具，为运行中途的 `steer()` 留出插队观察窗口
  tools.register(
    defineTool<{ task: string }>({
      name: 'slow_step',
      description: '模拟一个耗时工具',
      parameters: { task: { type: 'string', required: true } },
      async execute(args) {
        await new Promise((r) => setTimeout(r, 40))
        return `完成 ${args.task}`
      },
    }),
  )

  // 3. 注册两步 Mock 模型剧本，并在每一步打印模型实际看到的全部 user 消息列表
  llm.registerAdapter(
    new MockLlmAdapter((req, idx) => {
      const lastUserTexts = req.messages
        .filter((m) => m.role === 'user')
        .map((m) => (m.content[0] as { text?: string })?.text ?? '')
      if (idx === 0) {
        // Step 1 预期同时看到：[inject 的背景信息, followup 的用户提问]
        console.log('  [模型 Step 1 看到的 user 消息]:', lastUserTexts)
        return { toolCalls: [{ id: 'c1', name: 'slow_step', arguments: { task: '第一步扫描' } }] }
      }
      // Step 2 预期新增看到工具执行期间插队进来的 steer 消息
      console.log('  [模型 Step 2 看到的 user 消息]:', lastUserTexts)
      return { text: '收到你的中途引导（steer），我已调整方案并完成任务！' }
    }),
  )

  const handle = await agents.create({ options: { provider: 'mock', model: 'mock-1' } })

  // 4. 实验步骤 A：`inject()` 静默注入背景，预期打印 `idle`（不会白烧 Token 自动唤醒）
  handle.agent.inject('【系统背景】当前项目使用 TypeScript 5.7')
  console.log('inject 之后 Agent 状态:', handle.agent.status)

  // 5. 实验步骤 B：`followup()` 唤醒驱动器，预期状态立刻切为 `running`
  handle.agent.followup('帮我检查项目')
  console.log('followup 之后 Agent 状态:', handle.agent.status)

  // 6. 实验步骤 C：在 `slow_step` 工具执行期间（15ms < 40ms），发来一条中途引导 `steer()`
  //    观察它不会强杀当前工具，而是在工具结束后紧邻的 Step 2 边界精准进入模型视野
  setTimeout(() => {
    console.log('  👉 [用户中途插队 steer]: 顺便只检查 stages/ 目录！')
    handle.agent.steer('顺便只检查 stages/ 目录！')
  }, 15)

  // 7. 等待驱动器彻底进入完全静止的 `idle` 状态并释放资源
  await handle.agent.whenIdle()
  console.log('最终 Agent 状态:', handle.agent.status)
  await handle.dispose()
  ctx.dispose()
}

main()
```

<!-- END FULL-SOURCE:stage5-ex2 -->

---

## 8. 2026 前沿拓展实验室

1. **实时协作 / 多端并发发消息**：一旦 Agent 拥有了异步 Actor 收件箱，你可以同时让 **Web UI 聊天框**、**飞书/Slack 机器人适配器**、**后台定时任务（Cron）** 和 **子代理回调** 往同一个 `Agent` 安全投递消息——完全无需自己手写锁！
2. **动手挑战**：打开 `stages/stage-05-agent-loop/capstone/agent-loop.ts`，为 `AgentInbox` 加上一个 `peek()` 只读预览方法，并给 `MiniAgent` 增加 `queueLength()` 便于 UI 展示“还有 N 条排队消息”。
3. **下一讲预告**：**[5.3 Turn 与 Step 双层状态机：完整拆解 ReAct 自主驱动循环](/stages/stage-05/03-turn-step-react-lifecycle)**！
