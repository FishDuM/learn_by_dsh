# 5.4 优雅取消、`agent/request-finish` 原地重试与 `turn-stopping` 自动续跑

> **本讲目标**：真正把“Demo 级循环”与“生产级 Agent”拉开代差的，永远是**异常与边界路径**！这一讲我们将吃透 `AgentLoop` 中最精妙的 3 个高级生命周期控制点：**`cancel()` 优雅取消（保留前缀 & 清空收件箱开关）**、**`agent/request-finish` 开放步骤原地重试**，以及 **`agent/turn-stopping` 串行终局检查点（长时目标自主续跑的秘密武器！）**。
>
> **配套实验**：`pnpm stage5:ex4`

---

## 1. 为什么“能跑通正常路径”连 40% 的工作都没做完？

用户在使用真实 Agent 时，最常做的三个操作恰恰是“非正常结束”：
1. 看到 Agent 输出了 200 字发现方向偏了，立刻按下 **停止 / Cancel**；
2. Agent 读了一个超大文件突然撞上 **`CONTEXT_OVERFLOW`（上下文窗口溢出）**，希望它能自动压缩历史并**悄悄无缝重试**，而不是直接弹窗报错甩给用户；
3. 用户给了个大目标（比如“把所有单测修绿”），Agent 修完第 1 个就兴冲冲以为结束了准备收工——我们需要一个外部“质检员插件”拦住它说：“还有 2 个失败呢，接着干！”

这三个场景，分别对应 `MiniAgent` 里最性感的 3 个工程机关。

---

## 2. 优雅取消 `cancel(reason, { keepInbox })` 的 4 条安全不变式

看看 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中的取消处理逻辑：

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

而在流式模型请求结束后：

```ts
// 1. 判定本步是否发生取消（兼容流自身返回 aborted 与外部 AbortSignal 已触发两种情况）
const isAborted = assembled.finishReason.kind === 'aborted' || abort.signal.aborted
// 2. 关键：保留已经流出的可见 text/reasoning 前缀，但坚决剔除未派发的残缺 tool-call！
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

**请逐条记住这 4 条极其严谨的不变式：**
1. **默认清空待办队列（`!keepInbox`）**：用户点“停止”通常意味着“停下这一串所有排队任务”；只有当系统想打断当前步骤以便让新 `steer` 立即生效时，才传 `{ keepInbox: true }`！
2. **有可见前缀 → 落盘 `assistant/message` + `interrupted: true`**：让下一轮模型准确知道用户刚才已经看到了哪些文字；
3. **没有任何可见前缀 → 只落盘 `assistant/attempt`**：绝不往模型表面历史里塞一条空无一物的废话消息！
4. **任何被取消的 `tool-call` 绝不裸露在 Surface 上**：要么在模型阶段就被过滤掉，要么在工具批次阶段被补齐 `ABORTED_BEFORE_DISPATCH`，**100% 守住配对不变式！**

---

## 3. `agent/request-finish`：为什么“溢出恢复”不能复用阶段 3 的 `llm-retry`？

很多初学者都会问：“阶段 3 不是已经有一个 `llm-retry` 插件了吗？为什么阶段 5 还要再搞一个 **`agent/request-finish`** waterfall？”

答案非常深刻：**因为两者恢复的层次完全不同！**

| 维度 | 阶段 3 `llm-retry`（传输层重试） | 阶段 5 `agent/request-finish`（会话层原地重试） |
| :--- | :--- | :--- |
| **适用错误** | 429 限流、503 抖动、瞬时断网 | **`CONTEXT_OVERFLOW`（上下文窗口溢出）**、语义校验失败 |
| **需要改历史吗？** | 不需要！原样重发同一份 `request` | **需要！** 必须先调用压缩插件缩减 `Session` 表层，再重新 `session.deriveMessages()`！ |
| **会不会重复写入 `user/message`？** | 不会 | **绝对不会！** 因为重试发生在当前已经打开的 `step` 内部 `while (true)` 里！ |
| **失败尝试如何记账？** | 内部退避重试 | 写入 `assistant/attempt { status: 'retried' }`，审计轨迹一清二楚！ |

运行 `pnpm stage5:ex4`，亲眼核对它的 `Session` 事件轨迹：
```text
[
  'turn/start',
  'step/start',
  'user/message',       <-- 严格只有 1 次！没有重复写入用户提问！
  'assistant/attempt',  <-- 第 1 次溢出失败尝试留痕审计（不污染模型历史）
  'assistant/message',  <-- 压缩后原地重试成功！
  'step/end',
  'turn/end'
]
```

**这就是工业级框架和普通脚本在容错优雅度上的本质差距！**

---

## 4. `agent/turn-stopping`：让 Agent 具备“自我验收与长时续跑”的超能力

在 `runSingleTurn()` 中，每当模型不再调用任何工具、准备自然收工结束轮次之前，循环会触发一个 **`serial` 串行终局检查点**：

```ts
// 串行终局检查点：Goal 插件 / 自动质检插件等可以在此 await 检查并调用 agent.inject(...) 延长当前轮次！
await this.rootCtx.serial('agent/turn-stopping', this, { turn, step })
// 若有任意插件往 nextStep 投递了续跑指令，立即领走并继续下一 Step
if (this.inbox.nextStep.length > 0) {
  pendingMessages = this.inbox.claimForNextStep()
  continue
}
// 真的没有任何插件要求续跑，才自然退出轮次！
break
```

请想想基于这 **5 行钩子代码**，你能无侵入挂出多少神级插件：
1. **Goal 长期目标插件**（`deepseek-harness` 真实内置 `packages/goal/`！）：每当 Agent 停下来时，检查持久目标是不是已经达成 `complete`；若还在 `active` 阶段且未超 `maxGoalRounds`，自动 `agent.inject('请继续推进目标直到所有验收测试通过')`，驱动 Agent 持续迭代数十分钟！
2. **自动测试门禁插件**：只要检测到本轮修改过 `.ts` 文件，就在 `turn-stopping` 里偷偷跑一遍 `pnpm test`；如果有失败测试，立刻把报错文本 `inject` 回 Agent 让它自己接着修！
3. **完成摘要插件**：在长任务结束前督促 Agent 生成一段结构化变更清单。

> [!WARNING]
> **切记为 `turn-stopping` 续跑插件加上最大轮数保险丝！** 就像阶段 7 会专门讲的 `maxGoalRounds` 和本循环自带的 `maxStepsPerTurn`——否则质检插件和模型互相踢皮球，会一直续跑直到触顶熔断！

---

## 5. 反面踩坑对比：为什么 `agent/turn-stopping` 必须是 `serial` 而不是 `emit`？

```ts
// ❌ 致命错误：用同步 emit 触发 turn-stopping
this.rootCtx.emit('agent/turn-stopping', this, { turn, step })
if (this.inbox.nextStep.length > 0) ...
// 如果某个质检插件需要先 `await runTests()` 才能决定要不要 inject()，
// 同步 emit 根本不等它跑完！下一行检查 nextStep 时还是空的，轮次直接提前关闭了！

// ✅ 正确做法：使用 await serial(...) 按序等待所有终局检查插件执行完毕！
```

---

## 6. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/agent-lifecycle.zh.md` 与 `packages/core/agent-loop/README.zh.md`：
- 官方 `dsh-compaction-basic` 正是在 `agent/request-finish` 监听规范的上下文溢出：先剪枝长工具结果、再摘要替换，**只有当 `surfaceGeneration` 真的前进了**才返回 `{ kind: 'retry' }`（否则乖乖以原始错误结束，绝不死循环重试！）；
- 官方的 `turn-stopping` 同样是 **`serial` 终端检查点**（无 `next()`，所有挂钩插件按序检查并决定是否续跑）；
- 取消时 `dsh` 还会把 `AbortSignal.reason` 拷贝为纯净可序列化的 `AgentCancelCause`，防止 Node.js `fetch` 附带的 `stack` 属性污染 JSON 日志！

---

## 7. 动手实验与思考题

运行本讲实验脚本，观察 `agent/request-finish` 在开放步骤内原地重试的完整轨迹：

```bash
pnpm stage5:ex4
```

**思考题：**
1. 如果在 `agent/request-finish` 里一个插件永远无条件返回 `{ kind: 'retry' }`，我们的 `MiniAgent` 里靠哪一行条件防止了无限死循环？
2. 为什么我们在 `MiniAgent.cancel()` 中即使传了 `{ keepInbox: true }`，依然要调用 `this.activeAbort?.abort(reason)`？
3. 在一个正在运行 `Goal` 续跑插件的 Agent 上，如果用户突然按下了停止按钮触发 `cancel()`，`turn-stopping` 还应该继续触发吗？（提示：看代码里 `isAborted` 分支已经直接 `break` 跳出了循环！）

---

## 8. 源码附录说明

下方自动同步块完整嵌入了 `stages/stage-05-agent-loop/examples/04-cancel-and-request-finish-retry.ts` 源文件，零省略可直接跟着敲运行！

## 9. 2026 前沿拓展实验室

1. **Test-Time Verification（验证驱动自主修复闭环）**：2026 年最能提升 Coding Agent 成功率的工程技巧，不是把模型换大 10 倍，而是给 Agent 装上 **“改动后自动跑类型检查 + 单元测试 → 失败即注入报错续跑”** 的 `turn-stopping` 验证插件！哪怕用轻量模型，经过 2～3 轮反馈闭环的通过率也能逼近旗舰模型！
2. **动手挑战**：为 `MiniAgent` 写一个独立的 `createAutoRetryTestPlugin()`，监听 `agent/turn-stopping`：最多自动注入 1 次“请核验你刚才修改的代码是否满足所有边界条件”。
3. **下一讲实战**：阶段 5 的压轴大作业 **[5.5 从零构建『Mini-Claude-Code』全功能 CLI 编程助手](/stages/stage-05/05-capstone-mini-claude-code)**！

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
