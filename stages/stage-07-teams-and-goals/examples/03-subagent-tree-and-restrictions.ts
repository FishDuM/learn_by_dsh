/**
 * 示例 7-3：Subagent 命名树、ToolRestriction 最小权限与 maxDepth 保护
 *
 * 运行：pnpm stage7:ex3
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { createSubagentPlugin, SubagentManager } from '../capstone/subagent.ts'

/**
 * 实验主流程：注册一个安全只读工具和一个高危写工具，派发携带 `allowedTools` 白名单的子代理，
 * 验证子代理模型请求中仅包含被授权的工具，并且树形路径名为 `lead/researcher`。
 */
async function main(): Promise<void> {
  // 1. 装配基础插件栈并挂载 SubagentManager
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  ctx.plugin(createSubagentPlugin())

  // 2. 在全局注册表中同时登记只读工具 read_doc 与危险工具 drop_db
  const tools = ctx.getService<ToolRegistry>('tools')
  tools.register(defineTool({ name: 'read_doc', description: '只读文档', parameters: {}, isConcurrencySafe: true, async execute() { return 'doc' } }))
  tools.register(defineTool({ name: 'drop_db', description: '危险删库', parameters: {}, async execute() { return 'dropped' } }))

  // 3. 让 Mock 模型直接回显本次请求里实际可见的工具清单，直观验证物理权限裁剪效果
  ctx.getService<LlmRuntime>('llm').registerAdapter(
    new MockLlmAdapter((req) => ({
      text: `子代理可见工具数=${req.tools?.length ?? 0} (${(req.tools ?? []).map((t) => t.name).join(', ')})`,
    })),
  )

  const lead = await ctx.getService<AgentLoopService>('agents').create({ options: { provider: 'mock', model: 'm1' } })
  const subagents = ctx.getService<SubagentManager>('subagents')

  // 4. 派发只读调研子代理：通过 allowedTools=['read_doc'] 从菜单物理移除 drop_db
  //    预期输出：fullName='lead/researcher'，可见工具数=1 (read_doc)
  const res = await subagents.spawn({
    parent: lead.agent,
    name: 'researcher',
    label: '安全调研',
    prompt: '汇报你可见的工具清单',
    allowedTools: ['read_doc'],
    maxDepth: 2,
  })
  console.log('1. 只读子代理结果:', res)

  // 5. 销毁根代理与上下文（子代理自身作用域已在 spawn 的 finally 中先行回收）
  await lead.dispose()
  ctx.dispose()
}

main()
