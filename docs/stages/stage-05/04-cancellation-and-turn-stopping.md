# 5.4 优雅取消、`agent/request-finish` 原地重试与 `turn-stopping` 自动续跑

> **本讲目标**：把正常路径跑通只完成了 Agent 循环的一半。这一讲我们拆解三个最容易出事故的边界控制点：`cancel()` 取消时的消息与前缀保全、`agent/request-finish` 在开放步骤内的原地重试，以及 `agent/turn-stopping` 串行终局检查点。
>
> **配套实验**：`pnpm stage5:ex4`

---

## 1. 三个最常踩雷的边界路径

用户在使用真实编程助手时，高频出现的往往不是“一帆风顺跑完”：

1. 模型输出了 200 字发现跑偏了，用户按下**停止 / Cancel**——如果直接丢弃流式文本，用户刚才亲眼看过的字会凭空消失；如果把残缺的 `tool-call` 也落盘了，下一轮模型会直接报配对校验错误。
2. 读了一个超大文件撞上 `CONTEXT_OVERFLOW`——如果在步骤外层重新发起，日志里会多写一条重复的 `user/message`；如果只是传输层原样重发，上下文长度一点没变，重试几次还是会继续溢出。
3. 给了“把所有单测修绿”的目标，Agent 修完第 1 个就不再调工具准备收工——我们需要一个外部检查点在 `turn/end` 前拦住它，把剩余失败测试喂回去继续干。

![阶段 5：Turn 与 Step 完整时序图（含异步取消边界、重试分流与 turn-stopping 检查点）](/images/stage5-turn-step-sequence.svg)

---

## 2. 优雅取消 `cancel(reason, { keepInbox })` 的四条不变式

查看 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中的取消入口：

```ts
/** 取消当前轮次；默认清空待办队列，传入 { keepInbox: true } 则保留排队消息仅中止当前步骤 */
cancel(reason = 'user-cancelled', options?: { keepInbox?: boolean }): void {
  // 用户点“停止”通常想连排队任务一起停；系统打断慢步骤以立即应用 steer 时才传 keepInbox: true
  if (!options?.keepInbox) {
    this.inbox.clear()
  }
  // 向正在执行的 LLM 流与工具批次广播中止信号
  this.activeAbort?.abort(reason)
}
```

以及流式请求结束后的提交分支：

```ts
// 1. 判定本步是否发生取消（兼容流自身返回 aborted 与外部 AbortSignal 已触发两种情况）
const isAborted = assembled.finishReason.kind === 'aborted' || abort.signal.aborted
// 2. 保留已经流出的可见 text/reasoning 前缀，但剔除未派发的残缺 tool-call
const committedBlocks = isAborted
  ? assembled.blocks.filter((b) => b.type !== 'tool-call')
  : assembled.blocks

// 3. 有可见前缀（或未取消）时写入 assistant/message，并在取消时打上 interrupted: true 标记
if (committedBlocks.length > 0 || !isAborted) {
  this.session.append('assistant/message', {
    turn,
    step,
    message: { role: 'assistant', content: committedBlocks, ... },
    ...(assembled.usage ? { usage: assembled.usage } : {}),
    ...(isAborted ? { interrupted: true as const } : {}),
  })
  this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'message' })
} else {
  // 4. 没有任何可见文字就被取消：仅记录审计用的 assistant/attempt，不往历史塞空消息
  this.session.append('assistant/attempt', { turn, step, status: 'cancelled' })
  this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
}
```

这四条不变式缺一不可：

1. **默认清空待办队列（`!keepInbox`）**：用户按停止通常意味着连排队任务一起停掉；只有系统为了立刻应用 `steer` 而中止慢步骤时，才传 `{ keepInbox: true }`。
2. **有可见前缀 → 落盘 `assistant/message` + `interrupted: true`**：让下一轮模型准确知道用户刚才已经看到了哪些内容。
3. **无可见前缀 → 只落盘 `assistant/attempt`**：不在表面历史里塞一条空消息。
4. **取消的 `tool-call` 绝不裸露**：在模型阶段直接过滤，或是在工具批次阶段补齐 `ABORTED_BEFORE_DISPATCH`，守住工具调用配对不变式。

此外不要忘记 5.3 讲过的更早一层取消边界：如果取消发生在 `agent/request` 或 `prepareCall(config, signal)` 异步等待期间，**既不会提交 `system/message`，也不会提交 `user/message`**。

---

## 3. `agent/request-finish`：为什么不能复用阶段 3 的 `llm-retry`？

两者处理的故障层次不同，职责必须分开：

| 维度 | 阶段 3 `llm-retry`（传输层重试） | 阶段 5 `agent/request-finish`（会话层原地重试） |
| :--- | :--- | :--- |
| 适用错误 | 429 限流、503 抖动、瞬时断网 | `CONTEXT_OVERFLOW`（上下文溢出）、语义校验失败 |
| 是否修改历史 | 否，原样重发同一份 `request` | 是，先触发压缩推进表层代际，再重新派生历史 |
| 是否重复写 `user/message` | 否 | 否，重试留在当前已打开的 `step` 内层循环里 |
| 失败尝试记账 | 内部退避重试 | 写入 `assistant/attempt` 留痕审计，不进入模型历史 |

运行 `pnpm stage5:ex4`，可以看到的 `Session` 事件轨迹是：

```text
[
  'turn/start',
  'step/start',
  'user/message',       // 严格只有 1 次，没有重复写入用户提问
  'assistant/attempt',  // 第 1 次溢出失败尝试留痕审计（不污染模型历史）
  'assistant/message',  // 压缩后原地重试成功
  'step/end',
  'turn/end'
]
```

在完整的上下文压缩链路里：
- `compaction-basic` 在请求前通过 `agent/pre-step` 处理常规压力，而 `agent/request-finish` 仅用于规范的上下文溢出。
- 溢出时先尝试可选的工具结果剪枝，再执行摘要替换；**只有当剪枝或摘要确实推进了 surface replacement generation 时才返回 retry**，否则仍以原始错误结束，避免无限原地重试。
- 重试保留本步原本渲染的组装结果和 `ToolStep`，不重复执行 `system-prompt/assemble`、`agent/pre-step` 或 `user/message` 准入；在已记录压缩摘要后的首次尝试（含重试）中，只通过普通 `system/message` 清空保留的系统增量并重建头节点。
- 如果一次尝试未失败但监听器仍然返回了 retry，驱动器同样会把它记录为 `assistant/attempt` 并发送 `committed end` 帧。

---

## 4. `agent/turn-stopping`：串行终局检查点与长时续跑

当模型不再调用任何工具、准备结束当前轮次前，`runSingleTurn()` 会触发一个 `serial` 串行检查点：

```ts
// 串行终局检查点：Goal 插件 / 自动质检插件等可以在此 await 检查并调用 agent.inject(...) 延长当前轮次
await this.rootCtx.serial('agent/turn-stopping', this, { turn, step })
// 若有任意插件往 nextStep 投递了续跑指令，立即领走并继续下一 Step
if (this.inbox.nextStep.length > 0) {
  pendingMessages = this.inbox.claimForNextStep()
  continue
}
// 真的没有任何插件要求续跑，才自然退出轮次
break
```

基于这几行代码，可以无侵入挂接三类扩展：
- **目标续跑插件（Goal）**：检查持久目标是否已完成；若未完成且未达轮数上限，就 `agent.inject(...)` 推进下一步。
- **自动测试门禁**：检测到修改过 `.ts` 文件时，在 `turn-stopping` 里异步跑 `pnpm test`；有失败就把报错注入回下一轮修复。
- **收尾摘要插件**：在长任务结束前提示模型输出变更清单。

这里必须强调一个工程权衡：自动续跑能明显提高复杂任务的完成率，但一旦质检插件和模型在边界条件下互相踢皮球，就会悄悄烧掉大量预算。因此必须同时配合两道保险丝——插件自己的最大续跑轮数，以及循环自带的 `maxStepsPerTurn`。

### 为什么必须是 `serial` 而不是同步 `emit`？

```ts
// 错误写法：同步 emit 不会等待插件里的 await runTests()，
// 下一行检查 nextStep 时还是空的，轮次会提前结束
this.rootCtx.emit('agent/turn-stopping', this, { turn, step })
if (this.inbox.nextStep.length > 0) ...

// 正确写法：使用 await serial(...) 按序等待所有终局检查插件执行完毕
```

---

## 5. 结算与取消的持久化边界

收尾时牢记三条与持久化直接相关的边界约束：
- `assistant/message` 会嵌入产生其组装内容的精确紧凑带时间 stream，空内容虽落盘但不进入派生历史；失败、重试、取消或 stream-error 尝试到达 settlement 且无 surface message 时，记录为 `assistant/attempt`。进程若在 settlement 前硬中断，不会留下持久化的 attempt stream。
- `agent/turn-stopping` 是 `serial` 事件（没有 `next()`），只在自然停止且 `next-step` 收件箱为空时触发。
- 取消时要把 `AbortSignal.reason` 收敛成干净可序列化的取消原因，避免 Node.js `fetch` 附带的 `stack` 等非确定字段污染 JSON 日志。

---

## 6. 动手实验与思考题

运行本讲实验脚本，观察 `agent/request-finish` 在开放步骤内原地重试的事件序列：

```bash
pnpm stage5:ex4
```

**思考题：**
1. 如果某个插件在 `agent/request-finish` 里永远无条件返回 `{ kind: 'retry' }`，`MiniAgent` 里靠哪一行条件防止死循环？
2. 为什么即使传了 `{ keepInbox: true }`，`cancel()` 依然需要调用 `this.activeAbort?.abort(reason)`？
3. 在挂有 `Goal` 续跑插件的 Agent 上，如果用户按下停止触发 `cancel()`，`turn-stopping` 还应该继续触发吗？

---

## 7. 源码附录说明

下方自动同步块完整嵌入了 `stages/stage-05-agent-loop/examples/04-cancel-and-request-finish-retry.ts` 源文件。

## 8. 2026 前沿拓展实验室

1. **验证驱动自主修复闭环（Test-Time Verification）**：在编码任务里，给 Agent 挂载“改动后自动跑类型检查 + 单元测试 → 失败即注入报错续跑”的 `turn-stopping` 验证插件，往往比单纯换更大模型带来更稳定的通过率提升。
2. **动手挑战**：编写一个独立的 `createAutoRetryTestPlugin()`，监听 `agent/turn-stopping`：最多自动注入 1 次“请核验刚才修改的代码是否满足所有边界条件”。
3. **下一讲实战**：阶段 5 大作业 **[5.5 从零构建『Mini-Claude-Code』全功能 CLI 编程助手](/stages/stage-05/05-capstone-mini-claude-code)**。

---

<!-- BEGIN FULL-SOURCE:stage5-ex4 -->

### 完整可运行源码（开放步骤原地重试与取消前缀保全）

#### 示例 5-4：agent/request-finish 原地重试

完整文件：`stages/stage-05-agent-loop/examples/04-cancel-and-request-finish-retry.ts`

```ts
/**
 * 示例 5-4：agent/request-finish 开放步骤原地重试（不重复写入 user/message）
 *
 * 运行：pnpm stage5:ex4
 *
 * 实验目标与预期输出：
 * - 模拟模型第 1 次返回 `CONTEXT_OVERFLOW`，通过 `agent/request-finish` 返回 `{ kind: 'retry' }`
 * - 观察开放步骤内的原地重试行为：
 *   1. `user/message` 严格只写入 **1 次**（因为重试位于 `user/message` 落盘之后的内层循环）；
 *   2. 第 1 次失败以 `assistant/attempt` 留痕审计，不污染模型对话历史；
 *   3. 第 2 次重试成功写入 `assistant/message` 并正常结束轮次。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService, type MiniAgent } from '../capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../capstone/system-prompt.ts'

async function main(): Promise<void> {
  // 1. 初始化根上下文并装配核心插件
  const ctx = new MiniContext('s5-ex4')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())

  const llm = ctx.getService<LlmRuntime>('llm')
  const agents = ctx.getService<AgentLoopService>('agents')

  // 2. 配置 Mock 适配器：第 1 次故意模拟不可由传输层恢复的 CONTEXT_OVERFLOW，第 2 次返回成功
  let callNum = 0
  llm.registerAdapter(
    new MockLlmAdapter(() => {
      callNum += 1
      if (callNum === 1) {
        return { failWith: { code: 'CONTEXT_OVERFLOW', message: '模拟上下文溢出', retryable: false } }
      }
      return { text: '✅ 开放步骤原地重试成功！' }
    }),
  )

  // 3. 注册 `agent/request-finish` waterfall 钩子：
  //    真实生产环境中会在此先调用压缩插件缩减 Session 表层，确认压缩生效后再返回 `{ kind: 'retry' }`
  let retriedOnce = false
  ctx.on('agent/request-finish', (_agent: MiniAgent, result: { finishReason: { kind: string; failure?: { code: string } } }, meta: { step: number }, next: () => unknown) => {
    if (!retriedOnce && result.finishReason.kind === 'error' && result.finishReason.failure?.code === 'CONTEXT_OVERFLOW') {
      retriedOnce = true
      console.log(`  🔁 [request-finish] 在 step=${meta.step} 检测到 CONTEXT_OVERFLOW，执行原地 retry！`)
      return { kind: 'retry', reason: 'compacted-and-retry' }
    }
    return next()
  })

  // 4. 创建 Agent 并投递请求，等待原地重试收敛
  const h1 = await agents.create({ sessionId: 'retry-demo', options: { provider: 'mock', model: 'm1' } })
  h1.agent.followup('帮我分析一个超大文件')
  await h1.agent.whenIdle()

  // 5. 检查事件轨迹：验证 user/message === 1 且 assistant/attempt === 1
  console.log('=== 1. 原地重试后的 Session 事件轨迹 ===')
  console.log('  事件列表:', h1.agent.session.events().map((e) => e.type))
  console.log('  user/message 写入次数（严格只有 1 次！）:', h1.agent.session.events().filter((e) => e.type === 'user/message').length)
  console.log('  assistant/attempt 审计次数:', h1.agent.session.events().filter((e) => e.type === 'assistant/attempt').length)

  // 6. 释放句柄与根上下文
  await h1.dispose()
  ctx.dispose()
}

main()
```

<!-- END FULL-SOURCE:stage5-ex4 -->
