/**
 * 阶段 4 大作业单元测试：验证受守卫工具流水线的 5 条核心安全与调度不变式。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import {
  createToolRegistryPlugin,
  defineTool,
  projectToolSchema,
  type ApprovalService,
  type ToolExecutionEnvelope,
  type ToolRegistry,
} from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

describe('Stage 4 Capstone: Guarded Workspace Runner', () => {
  it('projectToolSchema 只保留面向模型字段，并对参数执行严格校验', async () => {
    /**
     * 验证不变式：
     * 1. projectToolSchema() 采用白名单投影，绝不会将 timeoutMs、execute 等宿主字段泄漏给模型；
     * 2. 参数类型为 integer 时拒绝浮点数 1.5，且失败以结构化 INVALID_ARGS 返回而非抛出异常。
     */
    // Arrange 1：初始化独立的插件上下文并挂载工具注册表
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')

    // Arrange 2：注册一个同时带有宿主配置（timeoutMs、isConcurrencySafe）和 integer 参数的工具
    const def = defineTool<{ count: number }>({
      name: 'repeat',
      description: '重复',
      parameters: { count: { type: 'integer', required: true } },
      // 以下字段仅宿主可见，不应出现在面向模型的 Schema 中
      timeoutMs: 1000,
      isConcurrencySafe: true,
      async execute(args) {
        return 'ok'.repeat(args.count)
      },
    })
    tools.register(def)

    // Act 1：调用白名单投影函数生成面向模型的 ToolSchema
    const schema = projectToolSchema(def)
    // Act 2：故意传入浮点数 1.5，验证 validateToolArgs() 会精确区分 number 与 integer
    const bad = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c1', name: 'repeat', arguments: '{"count": 1.5}' }],
    })

    // Assert 1：确认宿主内部字段已被彻底剥离
    expect('timeoutMs' in schema).toBe(false)
    expect('execute' in schema).toBe(false)
    // Assert 2：确认非法参数被转化为可供模型自愈的 INVALID_ARGS 错误结果
    expect(bad.results[0]?.isError).toBe(true)
    expect(bad.results[0]?.errorCode).toBe('INVALID_ARGS')
    ctx.dispose()
  })

  it('单调守卫不可被 pre-execute 审批覆盖，缺席审批服务默认 fail-closed', async () => {
    /**
     * 验证不变式：
     * 1. pre-execute 返回 ask 但宿主未挂载 ctx.approval 时，必须 fail-closed 返回 APPROVAL_UNAVAILABLE；
     * 2. 单调守卫（MonotonicGuard）在审批之后依然生效，即便审批服务始终放行也无法覆盖 GUARD_DENIED。
     */
    // Arrange 1：挂载工具注册表并注册需要测试的 open 工具
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')

    tools.register(
      defineTool<{ path: string }>({
        name: 'open',
        description: '打开',
        parameters: { path: { type: 'string', required: true } },
        async execute(args) {
          return args.path
        },
      }),
    )

    // Arrange 2：在 pre-execute waterfall 上把 need-ask 标记为需要审批，其余放行给 next()
    ctx.on('tools/pre-execute', (env: ToolExecutionEnvelope, next: () => unknown) => {
      if (env.arguments.path === 'need-ask') return { action: 'ask', reason: '需要确认' }
      return next()
    })

    // Act 1：在没有挂载 ctx.approval 的情况下触发 ask 决策
    const noApproval = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c1', name: 'open', arguments: '{"path":"need-ask"}' }],
    })
    // Assert 1：无审批服务时绝不能默许放行，必须返回 APPROVAL_UNAVAILABLE
    expect(noApproval.results[0]?.errorCode).toBe('APPROVAL_UNAVAILABLE')

    // Arrange 3：挂载始终同意的审批服务，并注册一条针对 secret 的单调守卫红线
    ctx.provide<ApprovalService>('approval', { ask: async () => true })
    tools.addGuard((env) => (env.arguments.path === 'secret' ? { action: 'deny', reason: '绝密' } : { action: 'abstain' }))

    // Act 2：同批执行“仅需审批”的调用与“触碰红线”的调用
    const guarded = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c2', name: 'open', arguments: '{"path":"need-ask"}' },
        { type: 'tool-call', id: 'c3', name: 'open', arguments: '{"path":"secret"}' },
      ],
    })

    // Assert 2：need-ask 经审批放行成功，而 secret 被单调守卫强制拦截
    expect(guarded.results[0]?.isError).toBe(false)
    expect(guarded.results[1]?.errorCode).toBe('GUARD_DENIED')
    ctx.dispose()
  })

  it('并发安全工具并行执行且独占工具形成屏障，结果保持模型顺序并支持 ToolRestriction', async () => {
    /**
     * 验证不变式：
     * 1. 连续的 isConcurrencySafe === true 工具会并行重叠执行（fast 早于 slow 结束）；
     * 2. isConcurrencySafe === false 工具构成独占屏障（必须等前面并行组全部结束才启动）；
     * 3. 结果提交顺序严格保持模型原始调用顺序 ['1', '2', '3']；
     * 4. ToolRestriction 白名单会正确过滤子作用域继承的工具集合。
     */
    // Arrange 1：创建上下文与事件时间线记录器
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')
    const events: string[] = []

    // Arrange 2：注册并发安全的 read 工具（按入参 ms 模拟异步延迟并埋点）
    tools.register(
      defineTool<{ name: string; ms: number }>({
        name: 'read',
        description: '读',
        parameters: { name: { type: 'string', required: true }, ms: { type: 'number', required: true } },
        isConcurrencySafe: true,
        async execute(args) {
          events.push(`start:${args.name}`)
          await new Promise((r) => setTimeout(r, args.ms))
          events.push(`end:${args.name}`)
          return args.name
        },
      }),
    )
    // Arrange 3：注册非并发安全的 write 工具（作为独占屏障）
    tools.register(
      defineTool<{ name: string }>({
        name: 'write',
        description: '写',
        parameters: { name: { type: 'string', required: true } },
        isConcurrencySafe: false,
        async execute(args) {
          events.push(`start:${args.name}`)
          events.push(`end:${args.name}`)
          return args.name
        },
      }),
    )

    // Act 1：按 slow(40ms) -> fast(5ms) -> barrier 的顺序发起批次调用
    const session = new Session('batch-test')
    const res = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: '1', name: 'read', arguments: '{"name":"slow","ms":40}' },
        { type: 'tool-call', id: '2', name: 'read', arguments: '{"name":"fast","ms":5}' },
        { type: 'tool-call', id: '3', name: 'write', arguments: '{"name":"barrier"}' },
      ],
    })

    // Assert 1：并行组内 fast 提前完成，证明两者确有并发重叠
    expect(events.indexOf('end:fast')).toBeLessThan(events.indexOf('end:slow'))
    // Assert 2：独占屏障 barrier 严格在 slow 结束后才启动，杜绝读写竞态
    expect(events.indexOf('start:barrier')).toBeGreaterThan(events.indexOf('end:slow'))
    // Assert 3：尽管完成顺序被打乱，返回结果仍严格按模型原始顺序排列
    expect(res.results.map((r) => r.callId)).toEqual(['1', '2', '3'])

    // Act 2 & Assert 4：给子作用域挂 allow: ['read'] 后，应只继承到 read 而看不到 write
    const child = ctx.scope('child')
    tools.restrict(child.scopeId, { allow: ['read'] }, child)
    expect(tools.listSchemas(child.scopeId).map((s) => s.name)).toEqual(['read'])
    ctx.dispose()
  })

  it('支持 Spill 自动溢写与按行精准回读（零信息丢失）', async () => {
    /**
     * 验证不变式：
     * 1. 超出 maxInlineChars 的输出在 post-execute 阶段自动落盘并改写为紧凑摘要；
     * 2. 凭不透明 locator 调用 read_spill 可精准取回中段关键行，且不丢失任何原始信息。
     */
    // Arrange 1：创建隔离临时目录作为 Spill 落盘位置，并设置低阈值 maxInlineChars=120 便于触发
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-spill-test-'))
    try {
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createSpillPolicyPlugin({ spillDir: tmpDir, maxInlineChars: 120, previewChars: 30 }))
      const tools = ctx.getService<ToolRegistry>('tools')
      const spills = ctx.getService<SpillStoreService>('spillStore')

      // Arrange 2：注册一个返回 40 行文本的工具，在第 25 行（下标 24）埋入关键标记 NEEDLE_FOUND
      tools.register(
        defineTool({
          name: 'big_log',
          description: '大日志',
          parameters: {},
          async execute() {
            return Array.from({ length: 40 }, (_, i) => `ROW-${i + 1}:${i === 24 ? 'NEEDLE_FOUND' : 'ok'}`).join('\n')
          },
        }),
      )

      // Act 1：调用 big_log 触发 post-execute 自动溢写策略
      const first = await tools.executeBatch({ calls: [{ type: 'tool-call', id: 'b1', name: 'big_log', arguments: '{}' }] })

      // Assert 1：返回给模型的内容已转为溢写摘要，存储索引新增 1 条记录
      expect((first.results[0]?.content[0] as { text: string }).text).toContain('Spill 自动溢写')
      expect(spills.list()).toHaveLength(1)

      // Act 2：读取记录的不透明 locator，调用 read_spill 精准请求第 25 行
      const locator = spills.list()[0]!.locator
      const page = await tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'b2', name: 'read_spill', arguments: JSON.stringify({ locator, startLine: 25, maxLines: 1 }) }],
      })

      // Assert 2：回读内容精准包含中段标记 NEEDLE_FOUND，证明无信息丢失
      expect((page.results[0]?.content[0] as { text: string }).text).toContain('NEEDLE_FOUND')
      ctx.dispose()
    } finally {
      // 清理测试创建的临时 Spill 目录
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('工作区工具强制 Read-Before-Edit 并支持 allow-session 记忆审批', async () => {
    /**
     * 验证不变式：
     * 1. 未经过 ws_read 记录 observedFiles 的文件，即使通过审批也必须被 ws_edit 拒绝盲改；
     * 2. allow-session 会在同一会话内缓存工具授权，后续连续编辑不再重复调用 askHandler。
     */
    // Arrange 1：创建临时工作区与初始源码文件 a.ts，并准备审批调用次数探针
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-ws-test-'))
    fs.writeFileSync(path.join(tmpWork, 'a.ts'), 'const x = 1;\n', 'utf8')
    let askCalls = 0
    try {
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createWorkspaceToolsPlugin(tmpWork))
      // Arrange 2：将 ws_edit 设为高风险工具，审批回调固定返回 allow-session 并累加调用次数
      ctx.plugin(
        createApprovalPolicyPlugin({
          riskyTools: ['ws_edit'],
          askHandler: () => {
            askCalls += 1
            return 'allow-session'
          },
        }),
      )
      const tools = ctx.getService<ToolRegistry>('tools')

      // Act 1：在未调用 ws_read 的情况下直接发起 ws_edit（模拟模型凭记忆盲改）
      const blind = await tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'e1', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"1","replaceText":"2"}' }],
      })
      // Assert 1：审批放行 1 次后仍被工具内的 Read-Before-Edit 校验拦截
      expect(blind.results[0]?.isError).toBe(true)
      expect((blind.results[0]?.content[0] as { text: string }).text).toContain('READ_BEFORE_EDIT')
      expect(askCalls).toBe(1)

      // Act 2：先 ws_read 登记 observedFiles，再在同一批次内连续两次串行编辑 a.ts
      const ok = await tools.executeBatch({
        calls: [
          { type: 'tool-call', id: 'r1', name: 'ws_read', arguments: '{"path":"a.ts"}' },
          { type: 'tool-call', id: 'e2', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"1","replaceText":"2"}' },
          { type: 'tool-call', id: 'e3', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"2","replaceText":"3"}' },
        ],
      })

      // Assert 2：两次编辑全部成功、askHandler 复用 allow-session 未再触发（仍为 1），磁盘结果正确
      expect(ok.results[1]?.isError).toBe(false)
      expect(ok.results[2]?.isError).toBe(false)
      expect(askCalls).toBe(1)
      expect(fs.readFileSync(path.join(tmpWork, 'a.ts'), 'utf8')).toBe('const x = 3;\n')
      ctx.dispose()
    } finally {
      // 清理临时工作区目录
      fs.rmSync(tmpWork, { recursive: true, force: true })
    }
  })
})
