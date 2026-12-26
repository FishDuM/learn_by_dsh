import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  ToolRegistry,
  createToolRegistryPlugin,
  defineTool,
  projectToolSchema,
  validateToolArgs,
} from './tool-pipeline.ts'

describe('Stage 4 Starter：工具注册表与受守卫流水线', () => {
  const sampleTool = defineTool({
    name: 'read_lines',
    description: '读取指定行数',
    isConcurrencySafe: true,
    timeoutMs: 5000,
    parameters: {
      path: { type: 'string', required: true, description: '文件路径' },
      limit: { type: 'integer', description: '行数上限' },
    },
    async execute(args) {
      return `read:${String(args.path)}:${String(args.limit ?? 10)}`
    },
  })

  it('projectToolSchema 应通过白名单投影屏蔽内部字段', () => {
    const schema = projectToolSchema(sampleTool)
    expect(schema.name).toBe('read_lines')
    expect('timeoutMs' in schema).toBe(false)
    expect('isConcurrencySafe' in schema).toBe(false)
    expect(schema.parameters.required).toEqual(['path'])
  })

  it('validateToolArgs 应拒绝缺失必填字段或非 integer 参数', () => {
    expect(validateToolArgs(sampleTool, {}).ok).toBe(false)
    expect(validateToolArgs(sampleTool, { path: 'a.ts', limit: 1.5 }).ok).toBe(false)
    expect(validateToolArgs(sampleTool, { path: 'a.ts', limit: 20 }).ok).toBe(true)
  })

  it('ToolRegistry 应强制执行单调守卫且不可被 pre-execute 放行绕过', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')
    tools.register(sampleTool)

    ctx.on('tools/pre-execute', () => ({ action: 'allow' as const }))
    tools.addGuard((env) =>
      String(env.arguments.path).includes('.env')
        ? { action: 'deny', reason: '禁止读取敏感凭证文件' }
        : { action: 'abstain' },
    )

    const batch = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c1', name: 'read_lines', arguments: '{"path":".env"}' },
        { type: 'tool-call', id: 'c2', name: 'read_lines', arguments: '{"path":"README.md"}' },
      ],
    })

    expect(batch.results[0]?.isError).toBe(true)
    expect(batch.results[0]?.errorCode).toBe('GUARD_DENIED')
    expect(batch.results[1]?.isError).toBe(false)
  })

  it('ToolRestriction 应仅限制继承工具而不影响子作用域自己注册的工具', () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')
    const subScope = ctx.scope('sub-agent')

    tools.register(sampleTool)
    tools.restrict(subScope.scopeId, { allow: [] }, subScope)
    tools.register(
      defineTool({
        name: 'report_result',
        description: '向父代理汇报结果',
        parameters: {},
        async execute() {
          return 'ok'
        },
      }),
      subScope,
    )

    const visibleNames = [...tools.resolveVisibleTools(subScope.scopeId).keys()]
    expect(visibleNames).toEqual(['report_result'])
  })

  it('executeBatch 应并发执行安全工具并严格按模型原始顺序返回结果', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')
    const started: string[] = []

    tools.register(
      defineTool({
        name: 'slow_read',
        description: '模拟不同耗时只读工具',
        isConcurrencySafe: true,
        parameters: {
          id: { type: 'string', required: true },
          delayMs: { type: 'integer', required: true },
        },
        async execute(args) {
          started.push(String(args.id))
          await new Promise((r) => setTimeout(r, Number(args.delayMs)))
          return String(args.id)
        },
      }),
    )

    const batch = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c1', name: 'slow_read', arguments: '{"id":"first","delayMs":30}' },
        { type: 'tool-call', id: 'c2', name: 'slow_read', arguments: '{"id":"second","delayMs":5}' },
      ],
    })

    expect(started).toEqual(['first', 'second'])
    expect(batch.results.map((r) => r.callId)).toEqual(['c1', 'c2'])
    expect(batch.results.map((r) => r.content[0])).toEqual([
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ])
  })
})
