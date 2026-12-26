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
