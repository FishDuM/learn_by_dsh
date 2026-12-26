/**
 * 示例 7-2：Goal 事件溯源、CAS revision 冲突检测与 turn-stopping 自主续跑
 *
 * 运行：pnpm stage7:ex2
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { createGoalPlugin, GoalService } from '../capstone/goal-engine.ts'

/**
 * 实验主流程：依次验证 Goal 创建后的事件溯源快照、过期 revision 的 CAS 冲突拦截，
 * 以及模型未主动声明完成时，`agent/turn-stopping` 续跑满 `maxGoalRounds` 后自动刹车进入 `blocked`。
 */
async function main(): Promise<void> {
  // 1. 装配最小运行栈（Session + LLM + Tool + SystemPrompt + AgentLoop + Goal）
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  ctx.plugin(createGoalPlugin())

  // 2. 注册故意“只汇报不调用 goal_update(complete)”的 Mock 模型，用来观察自主续跑刹车
  let turnCount = 0
  ctx.getService<LlmRuntime>('llm').registerAdapter(
    new MockLlmAdapter(() => {
      turnCount += 1
      return { text: `执行第 ${turnCount} 轮推进...` }
    }),
  )

  const handle = await ctx.getService<AgentLoopService>('agents').create({ options: { provider: 'mock', model: 'm1' } })
  const goals = ctx.getService<GoalService>('goals')
  // 3. 创建活跃 Goal（初始 revision=1、roundsStarted=0、上限 maxGoalRounds=2）
  const created = goals.create(handle.agent.session, { objective: '把所有模块迁移到 strict TS', maxGoalRounds: 2 })
  console.log('1. 创建 Goal:', created)

  // 4. 模拟并发冲突：故意携带陈旧 revision=99 更新状态，验证引擎抛出 GOAL_REVISION_CONFLICT
  try {
    goals.update(handle.agent.session, { expectedRevision: 99, phase: 'paused' })
  } catch (err) {
    console.log('2. 拦截陈旧 revision CAS 冲突:', err instanceof Error ? err.message : String(err))
  }

  // 5. 启动对话并等待空闲：预期自动续跑 2 轮后，phase 转为 blocked 且 reason.code='max-rounds-reached'
  handle.agent.followup('开始迁移')
  await handle.agent.whenIdle()
  console.log('3. 自主续跑达上限后自动进入 blocked:', goals.current(handle.agent.session))

  // 6. 释放代理与插件上下文
  await handle.dispose()
  ctx.dispose()
}

main()
