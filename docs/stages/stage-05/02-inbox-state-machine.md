# 5.2 异步收件箱状态机：`followup`、`steer` 与 `inject` 三种投递语义

> **本讲目标**：把 Agent 从阻塞式 `run(input)` 升级成单消费者 Actor。读完本讲，你会掌握双队列异步收件箱（`nextTurn` + `nextStep`）、`followup` / `steer` / `inject` 的队列与唤醒规则、单驱动协程收敛（`wake()` + `drainLoop()` + `whenIdle()`），以及 `deepseek-harness` 中 `agent/inbox/spliced` 与 `agent/inbox/claimed` 的精确时序。
>
> **配套实验**：`pnpm stage5:ex2`

---

## 1. 一个真实的并发与丢失消息故障

如果你把 Agent 接口写成 `const reply = await agent.run(prompt)`，在单人演示里一切正常。一进真实应用，很快就会撞上两类典型事故：

1. **并发写坏会话日志**：用户刚发了“总结 README”，两秒后又补发一句“顺便翻成英文”。如果前端把两次请求直接并发推进 `run()`，两个协程会同时往同一个 `Session` 里写 `step/start` 和 `assistant/message`，工具配对顺序立刻乱套。
2. **遗漏唤醒（Lost Wakeup）**：更难查的是收尾竞态——Turn 1 正在 `finally` 里把 `driverPromise` 置空、准备切回 `idle` 的那一微秒，外部刚好投递了一条新消息。如果 `wake()` 只检查 `if (this.driverPromise) return`，这条消息就会安静地躺在队列里，直到下次有人再发消息才被顺带拖出来。

此外还有两个产品层面的基本需求：
- 用户在工具执行中途想补一句“别扫 `legacy/` 目录”，不应该被迫 `Ctrl+C` 砸掉前面 30 秒的工作；
- 文件监听插件在空闲时想通报“用户刚改了 `math.ts`”，不应该把空闲的 Agent 吵醒去白烧一轮 Token。

要同时解决这四件事，最稳妥的模型是单消费者 Actor：**任意时刻只有一个驱动协程读取收件箱并写 `Session`，外部所有入口只负责往队列投递消息。**

![阶段 5：Inbox 双队列异步状态机与 KV-Cache 友好 Context 布局](/images/stage5-inbox-and-kvcache.svg)

---

## 2. 三种投递语义：`followup`、`steer` 与 `inject`

这三个方法在队列归属和唤醒策略上是正交的：

| 方法 | 目标队列 | 是否唤醒空闲 Agent (`wakeup`) | `source` 标记 | 典型业务场景 |
| :--- | :--- | :---: | :--- | :--- |
| `followup(text)` | `nextTurn`（下一轮队尾） | 是 | `'user'` | 普通人类提问：每轮 Turn 开始时只领 1 条，保持多轮边界清晰 |
| `steer(text)` | `nextStep`（下一步队尾） | 是 | `'steer'` | 中途引导纠偏：运行中不打断当前工具，在紧邻的下一个 Step 边界插队生效 |
| `inject(text)` | `nextStep`（下一步队尾） | 否（静默） | `'context'` / `'subagent-result'` | 后台静默上下文（文件变更、子代理回报、质检反馈）：等下次自然唤醒时整批带入 |

`AgentInbox` 的核心实现不到 30 行：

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
    // 2. 再从 nextTurn 队首仅领取 1 条普通排队消息，保证多轮任务边界清晰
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

### 为什么 `nextTurn` 只领 1 条，`nextStep` 却整批领走？

假设用户连续发了两条 `followup`：“先总结 README” 和 “再翻译成英文”。如果一次性把两条都塞进第 1 轮，模型经常漏掉第二项或把两件事混在一起回答；每次 `shift()` 一条，两条任务就各自拥有独立的 `turn/start ... turn/end` 边界。

相反，`nextStep` 里装的是“文件变了”“目录切了”“用户补充说只查 `stages/`”这类即时上下文。把它们整批取走送进最近一步，才能让模型拿到完整的当前状态，代价只是多几条轻量 `user/message`。

---

## 3. 单驱动协程收敛：`wake()`、`drainLoop()` 与 `whenIdle()`

防止并发驱动和遗漏唤醒的关键，在于 `driverPromise` 的收尾检查与 `whenIdle()` 的循环等待：

```ts
/** 幂等唤醒单驱动协程：任意时刻最多只有一个 drainLoop() 在运行 */
wake(): void {
  // 已销毁、已有活跃驱动器或收件箱为空时直接短路返回，防止并发写坏 Session
  if (this._disposed || this.driverPromise || !this.inbox.hasPending()) return
  this.driverPromise = this.drainLoop().finally(() => {
    this.driverPromise = null
    this.setStatus('idle')
    // 若收尾瞬间又有新消息进来，自动再唤醒一次，避免遗漏唤醒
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

留意 `whenIdle()` 里的 `while (this.driverPromise)`。如果改成 `if`，当 Turn 1 结束、Turn 2 在 `finally` 中刚好接班的那个微秒，`await` 返回后调用方就会误以为 Agent 已经静止，但实际上 `agent.status` 已经再次变成 `running` 了。用 `while` 重检，才能保证 `whenIdle()` 返回时队列和驱动器都确实停了下来。

---

## 4. 为什么 `followup()` 不直接返回 `Promise<string>`？

不少开发者刚接触时会想让 `const reply = await agent.followup('你好')` 直接返回最终文本。`deepseek-harness` 刻意没有这么设计，原因很务实：

1. 一条排队的 `followup` 可能在轮到它之前就被 `cancel()` 清空了；
2. 执行中途可能被 `steer()` 改向，甚至因为 `agent/turn-stopping` 多续跑好几步，单次请求的“最终答案”边界会不断变化；
3. 如果把 `followup()` 绑死在返回 Promise 上，CLI、Web UI、SDK 三种载体就会被迫各自维护一套不一致的取消和流式订阅语义。

因此，投递入口只负责入队和唤醒；实时增量通过 `agent/assistant-stream` 观察，持久结果统一从 `session/event` 读取。

---

## 5. 收件箱事件协议与拒绝语义

为了方便前端队列视图和持久化投影实时同步，完整 `dsh` 收件箱模型还会把队列变更事件化：

1. **投递阶段的两个事件**：调用 `followup(content)` 入队时，Agent 会依次发布 `agent/inbox/spliced` 与 `agent/inbox/inserted { message }`，让前端队列视图和持久化投影可以实时同步待办列表。
2. **认领阶段的纯删除与逐条认领**：驱动器被唤醒、`agent/status` 切到 `running` 并写入 `turn/start` 之后，会原子地认领待处理的 `next-step` 输入外加最多 1 条排队 prompt。此时先发布一次纯删除的 `agent/inbox/spliced`，再对每条被领走的消息发布 `agent/inbox/claimed { message, turn }`。
3. **步骤被拒绝后的队列语义**：如果提议的步骤被 `agent/pre-step` 拒绝、首批次变空，或 `pre-step` 失败，**已经被认领的这批消息保持从收件箱移除状态，当前已打开的轮次不消耗任何步骤并直接结束**。这避免了同一条触发策略拒绝的坏消息在驱动循环里反复自旋。
4. **独立于生命周期的投影**：`inbox` 投影记录队列和为尚未开启的步骤领取的消息，即使 Agent 还在处理或刚切换状态，外部 UI 也能通过 `getProjections()` 一致地读取队列视图。

---

## 6. 动手实验与思考题

运行本讲实验脚本，观察 `inject` 后状态仍为 `idle`、`followup` 后切为 `running`，以及工具运行期间发来的 `steer` 如何在 Step 2 进入模型视野：

```bash
pnpm stage5:ex2
```

**思考题：**
1. 如果一个 Agent 正处于 `idle` 状态，你先调用 2 次 `agent.inject(...)`，再调用 1 次 `agent.followup('开始吧')`，在 Step 1 模型会同时看到几条 `user` 消息？顺序是什么？
2. 如果你不想等 `slow_step` 工具跑完，而是想立刻让 `steer` 生效，应该配合哪个参数调用 `cancel()`？
3. 如果 `agent/pre-step` 拒绝了本轮刚认领的这批消息，为什么选择让它们“保持移除、零步骤关闭轮次”而不是自动塞回 `nextTurn` 队首重试？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-05-agent-loop/examples/02-inbox-followup-steer-inject.ts` 实验脚本。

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
