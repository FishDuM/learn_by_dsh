/**
 * 阶段 7 练习验收测试（TDD Starter）：
 * 请先完成 `./compaction.ts` 与 `./goal-engine.ts` 中的全部 TODO，再运行：
 *   pnpm test:starter -- stages/stage-07-teams-and-goals/starter/starter.test.ts
 */

import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  CompactionService,
  createCompactionPlugin,
  isToolPairingBalancedAt,
  pruneOldToolResults,
} from './compaction.ts'
import { createGoalPlugin, deriveGoalView, GoalService } from './goal-engine.ts'

describe('Stage 7 Starter: Compaction & Goal Engine TDD 练习', () => {
  it('isToolPairingBalancedAt 拒绝切断 tool-call 与 tool/result 配对', () => {
    const s = new Session('pair-starter')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    s.append('user/message', { turn: 1, step: 1, message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] } })
    s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] } })
    s.append('tool/result', { turn: 1, step: 1, message: { role: 'tool-result', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'data' }] } })
    s.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })

    const nodes = s.surfaceNodes()
    expect(isToolPairingBalancedAt(nodes, 3)).toBe(false)
    expect(isToolPairingBalancedAt(nodes, 4)).toBe(true)
  })

  it('pruneOldToolResults 仅剪枝旧的超长工具结果，保留尾部最近节点', () => {
    const s = new Session('prune-starter')
    s.append('tool/result', {
      turn: 1,
      step: 1,
      message: { role: 'tool-result', toolCallId: 'old1', toolName: 'read', content: [{ type: 'text', text: 'a'.repeat(1000) }] },
    })
    s.append('tool/result', {
      turn: 1,
      step: 2,
      message: { role: 'tool-result', toolCallId: 'new1', toolName: 'read', content: [{ type: 'text', text: 'b'.repeat(1000) }] },
    })

    const count = pruneOldToolResults(s, { keepRecentNodes: 1, maxChars: 200 })
    expect(count).toBe(1)

    const surface = s.surfaceNodes()
    const oldText = (surface[0]?.data as { message: { content: Array<{ text: string }> } }).message.content[0]?.text ?? ''
    const newText = (surface[1]?.data as { message: { content: Array<{ text: string }> } }).message.content[0]?.text ?? ''
    expect(oldText).toContain('剪枝')
    expect(newText.length).toBe(1000)
  })

  it('CONTEXT_OVERFLOW 在开放步骤内自动压缩重试且不重复写入 user/message', async () => {
    const s = new Session('overflow-starter')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    s.append('user/message', { turn: 1, step: 1, message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] } })
    s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] } })
    s.append('tool/result', { turn: 1, step: 1, message: { role: 'tool-result', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(800) }] } })
    s.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })

    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createCompactionPlugin({ tokenThreshold: 99999, keepRecentNodes: 1, maxOverflowRetries: 1 }))

    let calls = 0
    ctx.getService<LlmRuntime>('llm').registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) return { failWith: { code: 'CONTEXT_OVERFLOW', message: 'too long', retryable: false } }
        return { text: 'recovered-after-compact' }
      }),
    )

    const handle = await ctx.getService<AgentLoopService>('agents').create({
      existingSession: s,
      options: { provider: 'mock', model: 'm1' },
    })
    handle.agent.followup('继续总结')
    await handle.agent.whenIdle()

    expect(calls).toBe(2)
    expect(s.events().some((e) => e.type === 'compaction/summary')).toBe(true)
    expect(
      s.events().filter((e) => e.type === 'user/message' && (e.data as { message: { source: string } }).message.source === 'user'),
    ).toHaveLength(2)

    const cmp = new CompactionService()
    expect(cmp.maxOverflowRetries).toBe(1)

    await handle.dispose()
    ctx.dispose()
  })

  it('GoalService 支持事件重放、CAS 乐观锁冲突检测与 clear 墓碑', () => {
    const ctx = new MiniContext('root')
    const goals = new GoalService(ctx)
    const s = new Session('goal-cas-starter')

    const created = goals.create(s, { objective: '完成重构', maxGoalRounds: 3 })
    expect(created.revision).toBe(1)
    expect(created.phase).toBe('active')

    expect(() => goals.update(s, { expectedRevision: 99, phase: 'paused' })).toThrow('GOAL_REVISION_CONFLICT')

    const paused = goals.update(s, { expectedRevision: 1, phase: 'paused' })
    expect(paused.revision).toBe(2)
    expect(deriveGoalView(s)?.phase).toBe('paused')

    goals.clear(s, 2)
    expect(deriveGoalView(s)).toBeUndefined()
    ctx.dispose()
  })

  it('Goal 插件在 agent/turn-stopping 达 maxGoalRounds 上限后优雅进入 blocked', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createGoalPlugin())

    ctx.getService<LlmRuntime>('llm').registerAdapter(new MockLlmAdapter(() => ({ text: 'working' })))
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      options: { provider: 'mock', model: 'm1' },
    })
    const goals = ctx.getService<GoalService>('goals')
    goals.create(handle.agent.session, { objective: '修绿全部测试', maxGoalRounds: 2 })

    handle.agent.followup('开始')
    await handle.agent.whenIdle()

    const endGoal = goals.current(handle.agent.session)
    expect(endGoal?.roundsStarted).toBe(2)
    expect(endGoal?.phase).toBe('blocked')
    expect(endGoal?.blockedReason?.code).toBe('max-rounds-reached')

    await handle.dispose()
    ctx.dispose()
  })
})
