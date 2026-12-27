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
