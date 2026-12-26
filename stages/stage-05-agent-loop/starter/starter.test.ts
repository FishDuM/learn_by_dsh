/**
 * 阶段 5 练习验收测试（TDD Starter）：
 * 请先完成 `./agent-loop.ts` 中的全部 TODO，再运行：
 *   pnpm test:starter -- stages/stage-05-agent-loop/starter/starter.test.ts
 */

import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../capstone/system-prompt.ts'
import { createAgentLoopPlugin, type AgentLoopService, type MiniAgent } from './agent-loop.ts'

function setupApp() {
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  return {
    ctx,
    sp: ctx.getService<SystemPromptService>('systemPrompt'),
    tools: ctx.getService<ToolRegistry>('tools'),
    llm: ctx.getService<LlmRuntime>('llm'),
    agents: ctx.getService<AgentLoopService>('agents'),
  }
}

describe('Stage 5 Starter: AgentLoop TDD 练习', () => {
  it('完成多步 ReAct 循环：工具调用 -> 结果写回 -> 二次推理 -> turn/end', async () => {
    const { ctx, sp, tools, llm, agents } = setupApp()
    sp.section({ name: 'base', order: 1, text: 'Helper on {{model}}' })

    tools.register(
      defineTool<{ x: number }>({
        name: 'double',
        description: '翻倍',
        parameters: { x: { type: 'number', required: true } },
        isConcurrencySafe: true,
        async execute(args) {
          return args.x * 2
        },
      }),
    )

    llm.registerAdapter(
      new MockLlmAdapter((req) => {
        const tr = req.messages.find((m) => m.role === 'tool-result')
        if (!tr) {
          return { toolCalls: [{ id: 'tc1', name: 'double', arguments: { x: 21 } }] }
        }
        return { text: `答案是 ${(tr.content[0] as { text: string }).text}` }
      }),
    )

    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('21 翻倍是多少')
    await handle.agent.whenIdle()

    const types = handle.agent.session.events().map((e) => e.type)
    expect(types[0]).toBe('turn/start')
    expect(types.at(-1)).toBe('turn/end')
    expect(types.filter((t) => t === 'step/start')).toHaveLength(2)
    expect(types).toContain('tool/call')
    expect(types).toContain('tool/result')

    const lastMsg = handle.agent.session.deriveMessages().at(-1)
    expect((lastMsg?.content[0] as { text: string }).text).toBe('答案是 42')

    await handle.dispose()
    ctx.dispose()
  })

  it('inject() 静默入队不唤醒空闲 Agent，followup() 到达时一并带入', async () => {
    const { ctx, llm, agents } = setupApp()
    let seenTexts: string[] = []
    llm.registerAdapter(
      new MockLlmAdapter((req) => {
        seenTexts = req.messages
          .filter((m) => m.role === 'user')
          .map((m) => (m.content[0] as { text: string }).text)
        return { text: '收到' }
      }),
    )

    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.inject('后台文件已更新', 'context')
    await new Promise((r) => setTimeout(r, 20))
    expect(handle.agent.status).toBe('idle')
    expect(handle.agent.session.events()).toHaveLength(0)

    handle.agent.followup('请继续')
    await handle.agent.whenIdle()

    expect(seenTexts).toContain('后台文件已更新')
    expect(seenTexts).toContain('请继续')

    await handle.dispose()
    ctx.dispose()
  })

  it('支持中途 cancel() 并保留已流出的 interrupted 前缀', async () => {
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        text: '这是一段很长很长很长很长很长很长很长很长很长的流式输出内容',
        chunkDelayMs: 25,
      })),
    )

    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('讲个长故事')
    await new Promise((r) => setTimeout(r, 40))
    handle.agent.cancel('user-stop')
    await handle.agent.whenIdle()

    const events = handle.agent.session.events()
    const turnEnd = events.at(-1)
    expect(turnEnd?.type).toBe('turn/end')
    expect((turnEnd?.data as { reason: string }).reason).toBe('cancelled')

    const assistantEv = events.find((e) => e.type === 'assistant/message')
    expect(assistantEv).toBeDefined()
    expect((assistantEv?.data as { interrupted?: boolean }).interrupted).toBe(true)

    await handle.dispose()
    ctx.dispose()
  })

  it('agent/pre-step 返回 reject 时关闭零步骤空轮次', async () => {
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: '不应该被调用' })))

    ctx.on('agent/pre-step', () => ({ action: 'reject', reason: '维护中' }))

    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('你好')
    await handle.agent.whenIdle()

    const types = handle.agent.session.events().map((e) => e.type)
    expect(types).toEqual(['turn/start', 'turn/end'])
    await handle.dispose()
    ctx.dispose()
  })

  it('agent/request-finish 支持在开放步骤内原地 retry 且不重复写入 user/message', async () => {
    const { ctx, llm, agents } = setupApp()
    let calls = 0
    llm.registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) return { failWith: { code: 'CONTEXT_OVERFLOW', message: 'overflow', retryable: false } }
        return { text: 'retried-ok' }
      }),
    )

    let didRetry = false
    ctx.on('agent/request-finish', (_a: MiniAgent, _r: unknown, _m: unknown, next: () => unknown) => {
      if (!didRetry) {
        didRetry = true
        return { kind: 'retry', reason: 'recover' }
      }
      return next()
    })

    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('test retry')
    await handle.agent.whenIdle()

    expect(calls).toBe(2)
    expect(handle.agent.session.events().filter((e) => e.type === 'user/message')).toHaveLength(1)
    expect(handle.agent.session.events().filter((e) => e.type === 'assistant/attempt')).toHaveLength(1)
    await handle.dispose()
    ctx.dispose()
  })
})
