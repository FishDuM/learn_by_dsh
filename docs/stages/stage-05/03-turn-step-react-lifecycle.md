# 5.3 Turn 与 Step 双层状态机：完整拆解 ReAct 自主驱动循环

> **本讲目标**：把前面 5 个阶段造好的所有核心积木——微内核、事件溯源、流式协议、工具流水线、提示词组装与收件箱——**第一次严丝合缝地拼进一个完整的 ReAct 自主驱动循环！** 读完本讲，你将能像看手掌纹路一样看懂一次完整 `Turn` 内部每个 `Step` 的精确事件时序与扩展钩子。
>
> **配套实验**：`pnpm stage5:ex3`

---

## 1. 先分清两个最核心的术语：`Turn`（轮次） vs `Step`（步骤）

在阅读 `deepseek-harness` 或任何严肃的 Agent 架构文档时，这两个词高频出现，千万不要混为一谈：

- **一个 `Step`（步骤）** = **1 次大模型请求** + **它所请求的那 1 批工具执行**（如果没有调工具，就只是 1 次模型回复）。
- **一个 `Turn`（轮次）** = 响应一次唤醒输入所包含的 **0 个或多个连续 `Step`**！
  - 为什么可以是 **0 个 `Step`**？因为如果 `agent/pre-step` 拦截钩子直接返回 `{ action: 'reject' }`（比如维护中或配额不足），循环会直接关闭一个不含任何 `step/start` 的空轮次！
  - 为什么可以是 **4 个 `Step`**？比如用户说“修复 `math.ts` 的 Bug”：
    - Step 1：调 `ws_list` 看目录；
    - Step 2：调 `ws_read` 读源码；
    - Step 3：调 `ws_edit` 修复 Bug；
    - Step 4：不调工具了，输出最终修复总结 → **自然关闭 `turn/end`！**

![阶段 5：ReAct 智能体循环（Turn & Step 生命周期）](/images/stage5-agent-loop.svg)

---

## 2. 逐站走完一次完整 `Turn` 的 10 个精确节点

打开 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中的 `runSingleTurn()`，对着真实的 `seq` 轨迹一步步看：

```text
seq=0  [turn/start]        开启轮次，原子领取初始输入（nextStep 整批 + 1 条 nextTurn）
  │
  ├─ 组装提示词 & 工具 Schema 快照（ctx.systemPrompt.assemble()）
  ├─ 触发 agent/pre-step waterfall
  │    └─ 若 reject 或首步为空 -> 直接跳到 turn/end（零步骤关闭！）
  │
seq=1  [step/start]        正式开启本步骤
seq=2  [system/message]    仅首次、变更或压缩后写入
       [user/message]      若有变化，追加动态 <runtime-context> 快照
seq=3  [user/message]      写入本步认领的用户 / steer / inject 消息
  │
  ├─ 从 Session 纯函数派生不可变历史：session.deriveMessages()
  ├─ 调用 ctx.llm.stream() 流式请求，同步广播瞬态帧 agent/assistant-stream
  ├─ 触发 agent/request-finish waterfall（支持 keep | retry 原地重试！）
  │
seq=4  [assistant/message] 结算模型回复（中途取消则带 interrupted: true）
  │
  ├─ 若含 tool-call：
seq=5  [tool/call]         经由 ctx.tools.executeBatch() 执行整批（并行池+屏障+守卫）
seq=6  [tool/result]       按模型原序提交工具结果（以及批次末尾的 additionalContexts）
seq=7  [step/end]          关闭 Step 1，领取期间到达的 nextStep -> 回到循环头部开启 Step 2！
  │
  ├─ 若不含 tool-call：
seq=10 [step/end]          关闭最终步骤
  ├─ 若 nextStep 非空 -> 继续下一步
  ├─ 触发 serial 终局检查点：agent/turn-stopping（Goal 插件可在此 inject 续跑！）
  └─ 若仍无待办 -> 跳出循环！
  │
seq=11 [turn/end]          记录结束原因（completed / cancelled / error），回归 idle
```

### 仔细体会这个设计的 3 个“反直觉神来之笔”

1. **为什么 `agent/pre-step` 必须放在 `step/start` 与写入 `user/message` 之前？**
   - 这样压缩插件（`compaction`）可以在**本轮新消息入场前**腾出上下文空间，安全拦截插件也可以直接拒绝非法输入而不把脏消息留进模型历史里！
2. **为什么每一步都要设置 `maxStepsPerTurn` 硬上限（默认 `12`）？**
   - 万一模型因为提示词歧义陷入“读文件 → 报错 → 改参数 → 再读 → 再报错”的死循环，`maxStepsPerTurn` 就像保险丝一样果断跳闸以 `reason: 'error'` 结束轮次，防止把你的 API 余额烧光！
3. **为什么 `agent/assistant-stream` 是进程本地瞬态事件，而不是写进 `Session` 日志的持久事件？**
   - 一次生成可能吐出 2,000 个小 chunk；实时 UI 需要的是毫秒级瞬态推流帧（`start` / `chunk*` / `end`），而持久化回放只需要在结束时写入 **1 条结算事件**（`assistant/message` 或 `assistant/attempt`）！动静分离，既快又省存储！

---

## 3. 看看 `AgentLoopService.create()` 的独立作用域魔法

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

**注意这 8 行里的两个工业级细节：**
1. **用 `this.ctx.rootContext.scope(id)` 创建独立作用域**（而不是 `this.ctx.scope(id)`！）。因为 `AgentLoopService` 自己活在 `root/plugin:agent-loop` 作用域下，如果误用 `this.ctx.scope(id)`，所有 Agent 的作用域链就会多出一层插件前缀，导致阶段 4 的 `ToolRegistry.resolveVisibleTools()` 权限隔离与作用域覆盖逻辑错位！
2. **初始化失败自动回滚 `agentScope.dispose()`**！哪怕业务方传入的 `setup()` 回调抛了错，也不会留下任何半死不活的孤儿监听器或工具限制规则！

---

## 4. 反面踩坑对比：为什么不能直接把 `ctx.agents` 暴露出裸 `MiniAgent` 而不要 `AgentHandle`？

```ts
// ❌ 模糊的所有权：谁都可以随便调 agent.dispose()，一个插件误关了另一个插件正在用的 Agent！

// ✅ 明确的所有权（见 deepseek-harness packages/core/agent/src/index.ts）：
// - agents.create(...) 返回 AgentHandle { agent, dispose() } —— 只有创建者有权销毁它！
// - agents.get(id) 只返回裸 MiniAgent —— 其他观测/UI/钩子插件只能发消息、读状态，无权越界销毁！
```

这正是现代系统工程中非常经典的 **Capability-based Ownership（基于能力的所有权控制）**！

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/agent-lifecycle.zh.md` 与 `packages/core/agent-loop/README.zh.md`：
- 官方画出了极度完整的 Mermaid 时序图，从 `agent/inbox/spliced` 一路追踪到 `agent/status idle`；
- 官方额外支持 `agent/request`（在提交输入前微调采样参数）和 `prepareCall()`（绑定适配器与解析默认值），在任何异步等待阶段被取消都不会提交待写入的系统消息和用户消息；
- `dsh` 的 `AgentLoop` 同样不对外暴露具体类，所有扩展插件只依赖抽象契约 `core/agent`，因此连整个驱动循环本身都能被替换！

---

## 6. 动手实验与思考题

运行本讲实验脚本，逐行核对控制台打印出的 `seq=0` ～ `seq=11` 完整事件轨迹：

```bash
pnpm stage5:ex3
```

**思考题：**
1. 如果模型在 Step 1 调用了 `multiply(123, 456)`，那么 `deriveMessages()` 在 Step 2 发送给大模型时，比 Step 1 多出了哪两条消息？
2. 为什么在 `MiniAgent.runSingleTurn()` 中，`this.session.append('turn/end', ...)` 被放进了 `finally` 块里？
3. 在 `agent/assistant-stream` 中，如果最终模型回复因为 `finishReason.kind === 'error'` 失败了，为什么 `end` 帧里的 `committed` 要标成 `'attempt'` 而不是 `'message'`？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-05-agent-loop/examples/03-minimal-react-loop.ts` 实验脚本，零省略可直接跟着敲运行。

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
