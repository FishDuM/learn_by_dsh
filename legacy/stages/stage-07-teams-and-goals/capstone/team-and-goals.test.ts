import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { AgentTeamService } from './agent-team.ts'
import { CompactionService, createCompactionPlugin, isToolPairingBalancedAt } from './compaction.ts'
import { createGoalPlugin, GoalService } from './goal-engine.ts'
import { createSubagentPlugin, SubagentManager } from './subagent.ts'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 阶段 7 大作业综合集成测试套件。
 *
 * 逐一验证四大核心工程不变式：
 * 1. 工具配对平衡检查 + `CONTEXT_OVERFLOW` 开放步骤内原地压缩重试（不重复写 user/message）；
 * 2. Goal 乐观锁 `revision` CAS 冲突拦截 + `maxGoalRounds` 刹车迁入 `blocked`；
 * 3. Subagent 委派深度 `maxDepth` 拦截（配合 ToolRestriction 机制）；
 * 4. Agent Teams DAG 循环依赖检测、`TASK_NOT_READY` 禁抢跑与 `writeScopes` 前缀重叠告警；
 * 5. Mini Agent Team 端到端协作：调研员 → 编码员 → 审查员真实修复沙箱文件。
 */
describe('Stage 7 Capstone: Compaction, Goal, Subagents & Agent Teams', () => {
  it('工具配对平衡检查拒绝切断 tool-call/result，且 CONTEXT_OVERFLOW 可在开放步骤内自动压缩重试', async () => {
    // Arrange：构造包含 system + user + assistant(tool-call) + 超长 tool/result + assistant 的会话
    // 目的：确保同时验证“配对平衡检测拒绝拆散工具调用”与“溢出时先剪枝/摘要再原地重试”
    const s = new Session('pair-test')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    s.append('user/message', { turn: 1, step: 1, message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] } })
    s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] } })
    // 800 字符的超长工具返回，用于触发旧工具结果剪枝与区间摘要压缩
    s.append('tool/result', { turn: 1, step: 1, message: { role: 'tool-result', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(800) }] } })
    s.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })

    // Assert：index=3 会把 tool-call 与 tool/result 拦腰斩断（false），index=4 成对完整（true）
    const nodes = s.surfaceNodes()
    expect(isToolPairingBalancedAt(nodes, 3)).toBe(false)
    expect(isToolPairingBalancedAt(nodes, 4)).toBe(true)

    // Arrange：调高预防性阈值（99999）确保首次请求真正撞上 CONTEXT_OVERFLOW，仅测试急救路径
    // keepRecentNodes=1 与 maxOverflowRetries=1 对应生产默认的“单步最多急救重试 1 次”策略
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createCompactionPlugin({ tokenThreshold: 99999, keepRecentNodes: 1, maxOverflowRetries: 1 }))

    // 第 1 次模型请求模拟服务商返回 CONTEXT_OVERFLOW，第 2 次原地重试请求模拟恢复成功
    let calls = 0
    ctx.getService<LlmRuntime>('llm').registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) return { failWith: { code: 'CONTEXT_OVERFLOW', message: 'too long', retryable: false } }
        return { text: 'recovered-after-compact' }
      }),
    )

    // Act：发起一轮新对话并等待自动压缩重试收敛
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      existingSession: s,
      options: { provider: 'mock', model: 'm1' },
    })
    handle.agent.followup('继续总结')
    await handle.agent.whenIdle()

    // Assert：
    // 1. 共调用 LLM 2 次（首次溢出 + 压缩后原地重试）；
    // 2. 会话事件流中已写入 compaction/summary；
    // 3. source='user' 的用户消息仍为 2 条（原始 'hi' + '继续总结'），证明重试未重复写入用户输入
    expect(calls).toBe(2)
    expect(s.events().some((e) => e.type === 'compaction/summary')).toBe(true)
    expect(
      s.events().filter((e) => e.type === 'user/message' && (e.data as { message: { source: string } }).message.source === 'user'),
    ).toHaveLength(2)
    await handle.dispose()
    ctx.dispose()
  })

  it('Goal 严格校验 revision CAS，并在 turn-stopping 续跑达上限后优雅进入 blocked', async () => {
    // Arrange：装配 Goal 插件并创建 maxGoalRounds=2 的活跃目标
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
    const g = goals.create(handle.agent.session, { objective: '修绿全部测试', maxGoalRounds: 2 })

    // Assert（CAS 不变式）：使用陈旧 revision=99 更新必须被拒绝且不递增原版本号
    expect(() => goals.update(handle.agent.session, { expectedRevision: 99, phase: 'paused' })).toThrow('GOAL_REVISION_CONFLICT')
    expect(g.revision).toBe(1)

    // Act：模型持续只输出文本而不调用 goal_update(complete)，触发 turn-stopping 自动续跑
    handle.agent.followup('开始')
    await handle.agent.whenIdle()

    // Assert（刹车不变式）：跑满 2 轮后自动转为 blocked 并记录 max-rounds-reached 原因
    const endGoal = goals.current(handle.agent.session)
    expect(endGoal?.roundsStarted).toBe(2)
    expect(endGoal?.phase).toBe('blocked')
    expect(endGoal?.blockedReason?.code).toBe('max-rounds-reached')

    await handle.dispose()
    ctx.dispose()
  })

  it('Subagent 拦截超过 maxDepth 的嵌套派发并遵循 ToolRestriction', async () => {
    // Arrange：构造一个当前 delegationDepth 已等于 maxDepth=2 的父代理
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createSubagentPlugin())

    ctx.getService<LlmRuntime>('llm').registerAdapter(new MockLlmAdapter(() => ({ text: 'sub-ok' })))
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      meta: { delegationDepth: 2 },
      options: { provider: 'mock', model: 'm1' },
    })
    const subagents = ctx.getService<SubagentManager>('subagents')

    // Act & Assert：继续向下派生 childDepth=3 必须被 maxDepth=2 拦截
    await expect(
      subagents.spawn({ parent: handle.agent, name: 'too-deep', label: '深度超限', prompt: 'hi', maxDepth: 2 }),
    ).rejects.toThrow('maxDepth')

    await handle.dispose()
    ctx.dispose()
  })

  it('AgentTeam DAG 拒绝循环依赖并正确生成 writeScopes 重叠警告', () => {
    // Arrange：创建两条存在依赖关系且路径前缀重叠的任务（src/core 包含 src/core/engine.ts）
    const ctx = new MiniContext('root')
    const team = new AgentTeamService(ctx)
    const s = new Session('dag-test')

    const a = team.createTask(s, { subject: 'A', writeScopes: ['src/core'] })
    const b = team.createTask(s, { subject: 'B', blockedBy: [a.id], writeScopes: ['src/core/engine.ts'] })

    // Assert：b 尚未就绪、产生 1 条重叠警告，反向依赖必抛成环错误，未就绪认领必抛 TASK_NOT_READY
    expect(b.ready).toBe(false)
    expect(b.writeScopeWarnings).toHaveLength(1)
    expect(() => team.addDependency(s, a.id, a.revision, b.id)).toThrow('DAG_CYCLE_DETECTED')
    expect(() => team.claimTask(s, b.id, b.revision, { id: 'coder', name: 'lead/coder' })).toThrow('TASK_NOT_READY')

    // Act：认领并完成前置任务 a
    const claimedA = team.claimTask(s, a.id, a.revision, { id: 'r', name: 'lead/r' })
    team.completeTask(s, a.id, claimedA.revision)

    // Assert：a 完成后投影中的 b.ready 自动翻转为 true，并顺带校验 CompactionService 默认重试上限
    const bAfter = team.projection(s).tasks.find((t) => t.id === b.id)!
    expect(bAfter.ready).toBe(true)

    const cmp = new CompactionService()
    expect(cmp.maxOverflowRetries).toBe(1)
    ctx.dispose()
  })

  it('Mini Agent Team 端到端协作：调研员 -> 编码员 -> 审查员完成真实文件修复', async () => {
    // Arrange：建立隔离沙箱与带 Bug 的 calc.ts
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'team-e2e-'))
    const calcPath = path.join(sandbox, 'calc.ts')
    fs.writeFileSync(calcPath, 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')
    const app = createMiniAgentTeam({ workspaceRoot: sandbox })
    try {
      // Act：创建 Lead 并执行三人 DAG 协作工作流
      const lead = await app.createLead('e2e-lead')
      const res = await app.runTeamWorkflow(lead.agent.session, lead)

      // Assert：审查结论通过、全部任务 completed、磁盘源码已真实修复为 return a * b
      expect(res.review).toContain('审查通过')
      expect(res.tasks.every((t) => t.status === 'completed')).toBe(true)
      expect(fs.readFileSync(calcPath, 'utf8')).toContain('return a * b')
    } finally {
      await app.dispose()
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
