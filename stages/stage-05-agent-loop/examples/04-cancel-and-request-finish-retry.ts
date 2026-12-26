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
