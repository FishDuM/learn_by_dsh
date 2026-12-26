# 5.3 Turn 与 Step 双层状态机：完整拆解 ReAct 自主驱动循环

> **本讲目标**：把前面 5 个阶段造好的模块——微内核、事件溯源、流式协议、工具流水线、提示词组装与收件箱——组装成一个完整的 ReAct 驱动循环。读完本讲，你会看懂一次 `Turn` 内部每个 `Step` 的精确事件时序、准入提交边界，以及 `ToolStep`、`prepareCall()`、`request/header` 等核心契约。
>
> **配套实验**：`pnpm stage5:ex3`

---

## 1. 一个真实的半提交故障：请求还没发出去，用户消息却落盘了

假设用户在你按 Enter 的 100 毫秒后就点击了“停止”。此时驱动器刚好走完 `agent/pre-step`，正在等待模型适配器的 `prepareCall()` 完成鉴权或路由解析。

如果循环一过 `pre-step` 就急着把 `system/message` 和 `user/message` 写进 `Session`，紧接着 `prepareCall()` 被 `AbortSignal` 取消了，你的会话日志里就会凭空多出一对**根本没发出过请求的孤立系统消息和用户消息**。下一轮继续对话时，模型会看到一条“幽灵提问”，回放记录也会和实际调用次数对不上。

把准入提交（admission）和异步准备阶段清晰切开，正是双层 `Turn` / `Step` 状态机设计的出发点。先分清这两个基本概念：

- **一个 `Step`（步骤）** = 1 次模型请求（含其在开放步骤内的重试）+ 它请求的那 1 批工具执行。
- **一个 `Turn`（轮次）** = 响应一次唤醒输入所包含的 0 个或多个连续 `Step`：
  - 可以是 0 个 `Step`：当 `agent/pre-step` 返回 `{ action: 'reject' }` 或首批次为空时，轮次直接关闭，不消耗任何步骤。
  - 可以是多个 `Step`：例如修复一个文件 Bug，Step 1 列目录、Step 2 读源码、Step 3 改代码、Step 4 不再调工具直接总结并关闭 `turn/end`。

![阶段 5：ReAct 智能体循环（Turn & Step 生命周期）](/images/stage5-agent-loop.svg)

---

## 2. 完整时序拆解：从核心 `seq` 轨迹到同步准入边界

先看 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中一次 `Turn` 的紧凑事件顺序：

```text
seq=0  [turn/start]        开启轮次，原子领取初始输入（nextStep 整批 + 1 条 nextTurn）
  │
  ├─ 组装提示词 & 工具 Schema 快照（ctx.systemPrompt.assemble()）
  ├─ 触发 agent/pre-step waterfall
  │    └─ 若 reject 或首步为空 -> 直接跳到 turn/end（零步骤关闭）
  │
seq=1  [step/start]        正式开启本步骤
seq=2  [system/message]    仅首次、变更或压缩后写入
       [user/message]      若有变化，追加动态 <runtime-context> 快照
seq=3  [user/message]      写入本步认领的用户 / steer / inject 消息
  │
  ├─ 从 Session 纯函数派生不可变历史：session.deriveMessages()
  ├─ 调用 ctx.llm.stream() 流式请求，同步广播瞬态帧 agent/assistant-stream
  ├─ 触发 agent/request-finish waterfall（支持 keep | retry 原地重试）
  │
seq=4  [assistant/message] 结算模型回复（取消时保留可见前缀并带 interrupted: true）
  │
  ├─ 若含 tool-call：
seq=5  [tool/call]         经由 ctx.tools.executeBatch() 执行整批（并行池+屏障+守卫）
seq=6  [tool/result]       按模型原序提交工具结果（以及批次末尾的 additionalContexts）
seq=7  [step/end]          关闭 Step 1，领取期间到达的 nextStep -> 进入 Step 2
  │
  ├─ 若不含 tool-call：
seq=10 [step/end]          关闭最终步骤
  ├─ 若 nextStep 非空 -> 继续下一步
  ├─ 触发 serial 终局检查点：agent/turn-stopping（Goal 插件可在此 inject 续跑）
  └─ 若仍无待办 -> 跳出循环
  │
seq=11 [turn/end]          记录结束原因（completed / cancelled / error），回归 idle
```

再看下面这张完整时序图，留意在 `step/start` 与 `llm/stream` 之间设立的那道**同步准入边界**：

![阶段 5：Turn 与 Step 完整时序图（含 ToolStep 捕获、prepareCall 取消边界与结算分流）](/images/stage5-turn-step-sequence.svg)

### 三个容易踩坑的设计取舍

1. **为什么 `agent/pre-step` 必须在 `step/start` 与写入 `user/message` 之前？**
   这样压缩插件可以在本轮新消息入场前腾出上下文空间，安全拦截插件也可以直接拒绝输入而不把脏消息留进模型历史。
2. **为什么每一步都要设置 `maxStepsPerTurn` 上限（默认 `12`）？**
   当模型陷入“读文件 → 报错 → 改参数 → 再读”的循环时，硬上限会以 `reason: 'error'` 熔断，避免持续消耗 Token。代价是极少数超长重构任务需要显式调大该参数或配合续跑机制。
3. **为什么 `agent/assistant-stream` 是进程本地瞬态事件？**
   一次生成可能吐出上千个小 chunk。实时 UI 需要毫秒级推流帧（`start` / `chunk*` / `end`），而持久化回放只需要结算时的一条事件（`assistant/message` 或 `assistant/attempt`）。两者分离后，既不阻塞推流也不会把 JSONL 日志撑爆。

---

## 3. 生产级生命周期的四个关键时序细节

在上面的核心骨架之上，完整 `dsh` 循环还落实了四个关键环节：

### 3.1 `system-prompt/assemble` 前捕获 `ToolStep`
驱动器在调用 `system-prompt/assemble` 之前，先快照 Session 的模型选择与该 Agent 根作用域的工具条目作为本步的 `ToolStep`。如果本步发生重试，这份 `ToolStep` 和渲染后的组装结果会被原样保留，重试期间发生的来源变化留到下一次组装再处理。

### 3.2 `agent/request` 与 `prepareCall(config, signal)` 的异步取消边界
记录 `step/start` 后，已弃用的 `agent/request` waterfall 允许在不改变 provider/model/reasoning-effort 的前提下微调控制参数；紧接着调用 `ctx.llm.prepareCall(config, signal)` 绑定适配器能力。
**只要在这两个异步阶段中的任何一个发生取消，循环既不会提交 `system/message`，也不会提交 `user/message`。** 只有拿到 prepared call 能力后，才会进入同步准入阶段，依次完成：
- `system/message` 逐节点有序协调（压缩后则清空增量并重建头节点）
- 写入本次接纳的 `user/message`
- 按需写入 `request/header`（`startsRequestSeries` 为真时记原因 `series`，若封装同时变化则记原因 `change` 并带 `startsSeries: true`）与 `request/context`
- 从日志派生并冻结不可变请求对象，通过 `llm/stream` waterfall 发起流式调用

### 3.3 `assistant/message` 紧凑带时间流 vs `assistant/attempt`
- **`assistant/message`**：记录每一次**未被 `agent/request-finish` 重试**的成功提供方调用（包括返回空内容或以 `max-tokens` 结束的调用），并嵌入产生其组装内容的精确紧凑带时间 stream。空内容不会进入派生历史。
- **`assistant/attempt`**：记录已到达 settlement 但没有产生 surface message 的失败、重试、取消或 stream-error 尝试。
- 无论哪一种，都是在 `agent/assistant-stream` 发布 committed `end` 帧之前先提交到日志；如果进程在 settlement 之前硬中断，不会留下持久化的 attempt stream。

### 3.4 `AgentLoopService.create()` 的作用域与所有权

```ts
// 1. 必须从 rootContext 派生独立作用域（而非插件所在的 this.ctx），避免多出一层插件前缀
const agentScope = this.ctx.rootContext.scope(id)
const agent = new MiniAgent(id, session, agentScope, this.ctx, req.options)

// 2. 执行局部初始化；若 setup() 抛错，立刻回滚作用域防止孤儿监听器泄漏
try {
  if (req.setup) {
    await req.setup(agentScope, agent)
  }
} catch (err) {
  agentScope.dispose()
  throw err
}
```

这里同时遵守两条约束：
- 用 `this.ctx.rootContext.scope(id)` 而不是 `this.ctx.scope(id)`，否则所有 Agent 的作用域链都会多出一层 `plugin:agent-loop` 前缀，导致工具权限与覆盖规则错位。
- 用 `AgentHandle { agent, dispose() }` 限制销毁权限：只有创建者持有 `dispose()`，观测或 UI 插件通过 `agents.get(id)` 只拿到裸 `MiniAgent`，避免谁都能误关别人的 Agent。

---

## 4. 动手实验与思考题

运行本讲实验脚本，逐行核对控制台打印出的 `seq=0` 至 `seq=11` 事件轨迹：

```bash
pnpm stage5:ex3
```

**思考题：**
1. 如果模型在 Step 1 调用了 `multiply(123, 456)`，那么 `deriveMessages()` 在 Step 2 发送给大模型时，比 Step 1 多出了哪两条消息？
2. 为什么在 `MiniAgent.runSingleTurn()` 中，`this.session.append('turn/end', ...)` 被放进了 `finally` 块里？
3. 如果在 `prepareCall(config, signal)` 等待期间用户触发了取消，日志里会出现 `system/message` 或 `user/message` 吗？如果不会，那 `assistant/message` 与 `assistant/attempt` 分别记录什么场景？

---

## 5. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-05-agent-loop/examples/03-minimal-react-loop.ts` 实验脚本。

<!-- BEGIN FULL-SOURCE:stage5-ex3 -->

### 完整可运行源码（极简多步 ReAct 闭环）

#### 示例 5-3：极简 ReAct 循环

完整文件：`stages/stage-05-agent-loop/examples/03-minimal-react-loop.ts`

```ts
/**
 * 示例 5-3：极简 ReAct 循环（Thought -> Tool Call -> Observation -> Final Answer）
 *
 * 运行：pnpm stage5:ex3
 *
 * 实验目标与预期输出：
 * - 完整演示“思考 -> 调工具 -> 观察结果 -> 继续思考 -> 得出结论”的 2 步自主闭环
 * - 在终端打印 `Session` 不可变事件轨迹，对照 `turn/start` -> `step/start` -> `tool/call` -> `tool/result` -> `step/end` -> `turn/end`
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../capstone/system-prompt.ts'

async function main() {
  // 1. 装配 Stage 2～5 核心插件
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())

  const sp = ctx.getService<SystemPromptService>('systemPrompt')
  const tools = ctx.getService<ToolRegistry>('tools')
  const llm = ctx.getService<LlmRuntime>('llm')
  const agents = ctx.getService<AgentLoopService>('agents')

  // 2. 注册静态系统提示词段落，引导助手始终通过工具完成精确计算
  sp.section({ name: 'core', order: 10, text: '你是一个严谨的数学计算助手，必须用工具完成乘法。' })

  // 3. 注册并发安全的 `multiply` 工具，参数 Schema 会由 `ToolRegistry` 打包后随请求发给模型
  tools.register(
    defineTool<{ a: number; b: number }>({
      name: 'multiply',
      description: '计算两个数的乘积',
      parameters: {
        a: { type: 'number', required: true },
        b: { type: 'number', required: true },
      },
      isConcurrencySafe: true,
      async execute(args) {
        return args.a * args.b
      },
    }),
  )

  // 4. 注册基于 `tool-result` 状态推进的两步 ReAct Mock 剧本：
  //    - Step 1（尚无工具结果）：输出思考链并发起 multiply(123, 456) 工具调用
  //    - Step 2（已拿到工具结果）：读取精确值 56088 并输出最终答复，不再调用工具以自然结束 Turn
  llm.registerAdapter(
    new MockLlmAdapter((req) => {
      const toolResults = req.messages.filter((m) => m.role === 'tool-result')
      if (toolResults.length === 0) {
        return {
          reasoning: '需要先计算 123 * 456，调用 multiply 工具。',
          toolCalls: [{ id: 'calc_1', name: 'multiply', arguments: { a: 123, b: 456 } }],
        }
      }
      const val = (toolResults[0]!.content[0] as { text: string }).text
      return {
        reasoning: `工具已经返回结果 ${val}，现在可以给用户最终答复。`,
        text: `123 × 456 的精确结果是 ${val}。`,
      }
    }),
  )

  // 5. 创建 Agent、提交用户提问并等待完整两步 ReAct 闭环收敛至 `idle`
  const handle = await agents.create({ options: { provider: 'mock', model: 'mock-r1' } })
  handle.agent.followup('请帮我算一下 123 乘以 456 等于多少？')
  await handle.agent.whenIdle()

  // 6. 打印完整事件溯源序列与最终派生出来的助手回复内容块（含 reasoning 与 text）
  console.log('=== Session 完整事件轨迹 ===')
  for (const ev of handle.agent.session.events()) {
    console.log(`  seq=${ev.seq} [${ev.type}]`)
  }
  const finalMsg = handle.agent.session.deriveMessages().at(-1)
  console.log('\n=== 最终回复 ===')
  console.log(finalMsg?.content)

  // 7. 优雅销毁 Agent 句柄与根上下文
  await handle.dispose()
  ctx.dispose()
}

main()
```

<!-- END FULL-SOURCE:stage5-ex3 -->

---

## 8. 2026 前沿拓展实验室

1. **为什么说现代 Coding Agent 的本质是“状态机 + 工具反馈闭环”？** 与单次问答相比，真正让 AI 从“会写 Demo”跃升为“能修真实仓库 Bug”的，正是 `Step 1 (观察) -> Step 2 (读取) -> Step 3 (修改) -> Step 4 (运行测试验证) -> 失败则自动继续 Step 5 修复` 这条不断自我校准的闭环！
2. **动手挑战**：把 `03-minimal-react-loop.ts` 扩展成 3 步闭环——让模型先算出 `123 * 456`，再调用第二个工具 `add(结果, 1000)`，最后输出最终结果并打印全部 `seq` 事件！
3. **下一讲预告**：**[5.4 优雅取消、`agent/request-finish` 原地重试与 `turn-stopping` 自动续跑](/stages/stage-05/04-cancellation-and-turn-stopping)**！
