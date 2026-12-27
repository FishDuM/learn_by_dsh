/**
 * 阶段 5 大作业验收测试：覆盖 ReAct 多步循环、取消前缀保全、零步骤拒绝、
 * 开放步骤原地重试，以及 Mini-Claude-Code 端到端真实文件 Bug 修复闭环。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService, type MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'
import { createSystemPromptPlugin, type SystemPromptService } from './system-prompt.ts'

describe('Stage 5 Capstone: Mini-Claude-Code & Agent Loop', () => {
  /**
   * 组装最小可用的 Stage 1～5 内核测试夹具（不挂工作区工具与审批策略），
   * 返回常用服务引用以便各用例聚焦验证单一循环不变式。
   */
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

  /**
   * 不变式：单次 `followup()` 在模型发出工具调用时必须自动驱动多步 ReAct 循环：
   * `turn/start` -> Step 1（调工具）-> Step 2（基于 tool-result 给出最终答案）-> `turn/end`。
   */
  it('完成多步 ReAct 循环：工具调用 -> 结果写回 -> 二次推理 -> turn/end', async () => {
    // Arrange：注册静态段落、确定性 double 工具及两步 Mock 剧本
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

    // Act：投递问题并等待整个多步轮次收敛至 idle
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('21 翻倍是多少')
    await handle.agent.whenIdle()

    // Assert：验证恰好 2 个 Step、工具调用/结果均已落盘，且最终派生消息正确包含计算结果 42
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

  /**
   * 不变式：流式输出中途调用 `cancel()` 时，轮次必须以 `reason: 'cancelled'` 结束，
   * 且已经吐出的可见文本前缀要以 `interrupted: true` 落盘，供后续轮次准确接续上下文。
   */
  it('支持中途 cancel() 并保留已流出的 interrupted 前缀', async () => {
    // Arrange：配置慢速逐块输出的 Mock 流（每块 25ms），确保 40ms 时已流出部分可见前缀
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        text: '这是一段很长很长很长很长很长很长很长很长很长的流式输出内容',
        chunkDelayMs: 25,
      })),
    )

    // Act：启动流式生成，40ms 后发起取消并等待完全收尾
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('讲个长故事')
    await new Promise((r) => setTimeout(r, 40))
    handle.agent.cancel('user-stop')
    await handle.agent.whenIdle()

    // Assert：验证 turn/end 标记 cancelled，且 assistant/message 保留了 interrupted 前缀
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

  /**
   * 不变式：`agent/pre-step` 返回 `{ action: 'reject' }` 时，
   * 循环必须在 `step/start` 与 `user/message` 落盘前短路，关闭只含 `['turn/start', 'turn/end']` 的零步骤轮次。
   */
  it('agent/pre-step 可以拒绝进入步骤，关闭零步骤轮次', async () => {
    // Arrange：注册必然拒绝的 pre-step 拦截钩子
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: '不应该被调用' })))

    ctx.on('agent/pre-step', () => ({ action: 'reject', reason: '维护中' }))

    // Act：提交消息并等待轮次关闭
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('你好')
    await handle.agent.whenIdle()

    // Assert：严格零步骤、零 user/message、零模型调用
    const types = handle.agent.session.events().map((e) => e.type)
    expect(types).toEqual(['turn/start', 'turn/end'])
    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式：`agent/request-finish` 返回 `{ kind: 'retry' }` 时，
   * 重试必须发生在同一个已打开的步骤内：模型被调用 2 次、审计记录 1 条 `assistant/attempt`，
   * 但 `user/message` 严格只落盘 1 次（不会像重启整步那样重复写入用户提问）。
   */
  it('agent/request-finish 支持在开放步骤内原地 retry 且不重复写入 user/message', async () => {
    // Arrange：第 1 次模拟 CONTEXT_OVERFLOW 失败，拦截钩子触发一次原地 retry，第 2 次返回成功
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

    // Act：投递请求并等待原地重试完成
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('test retry')
    await handle.agent.whenIdle()

    // Assert：模型调用 2 次、user/message 严格 1 条、assistant/attempt 审计 1 条
    expect(calls).toBe(2)
    expect(handle.agent.session.events().filter((e) => e.type === 'user/message')).toHaveLength(1)
    expect(handle.agent.session.events().filter((e) => e.type === 'assistant/attempt')).toHaveLength(1)
    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式（端到端集成）：完整装配的 `Mini-Claude-Code` 能在隔离临时沙箱中，
   * 自主串联 `ws_list` -> `ws_read` -> `ws_edit` 完成对真实磁盘文件 Bug 的精准修复。
   */
  it('Mini-Claude-Code 端到端集成：自主列目录 -> 读源码 -> 修复真实 Bug 文件', async () => {
    // Arrange：创建临时沙箱目录并写入含减法 Bug 的 math.ts
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-cc-test-'))
    const mathFile = path.join(sandbox, 'math.ts')
    fs.writeFileSync(mathFile, 'export function add(a: number, b: number) { return a - b; }\n', 'utf8')
    try {
      // Act：启动完整 Mini-Claude-Code 并下达修复指令
      const app = createMiniClaudeCode({ workspaceRoot: sandbox })
      const handle = await app.createSessionAgent('fix-test')
      handle.agent.followup('请修复 math.ts 的 bug')
      await handle.agent.whenIdle()

      // Assert：直接检查真实磁盘文件内容已从 `a - b` 精准替换为 `a + b`
      const updated = fs.readFileSync(mathFile, 'utf8')
      expect(updated).toContain('return a + b')
      expect(updated).not.toContain('return a - b')
      await app.dispose()
    } finally {
      // 无论断言成败都清理临时沙箱目录，避免残留测试垃圾
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
