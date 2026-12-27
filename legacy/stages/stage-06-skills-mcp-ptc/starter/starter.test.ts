/**
 * 阶段 6 练习验收测试（TDD Starter）：
 * 请先完成 `./skills-registry.ts` 与 `./ptc-runtime.ts` 中的全部 TODO，再运行：
 *   pnpm test:starter -- stages/stage-06-skills-mcp-ptc/starter/starter.test.ts
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { createPtcRuntimePlugin, validateLosslessJson, type NodeVmPtcRuntime } from './ptc-runtime.ts'
import {
  createSkillsPlugin,
  defaultSkillRoots,
  FileSystemSkillProvider,
  InMemorySkillProvider,
  parseSkillFrontmatter,
  type SkillRegistry,
} from './skills-registry.ts'

describe('Stage 6 Starter: Skills & PTC TDD 练习', () => {
  it('parseSkillFrontmatter 正确解析布尔字面量与正文', () => {
    const parsed = parseSkillFrontmatter('---\nname: demo\nmodelInvocable: false\n---\nHello Body')
    expect(parsed.meta.name).toBe('demo')
    expect(parsed.meta.modelInvocable).toBe(false)
    expect(parsed.body).toBe('Hello Body')
  })

  it('SkillRegistry 遵守 rank 优先级、渐进式披露与 modelInvocable 过滤', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-starter-'))
    try {
      const projSkillDir = path.join(tmp, '.dsh', 'skills', 'code-review')
      fs.mkdirSync(projSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(projSkillDir, 'SKILL.md'),
        [
          '---',
          'name: code-review',
          'description: 项目级高优先级代码审查',
          'modelInvocable: true',
          '---',
          'SECRET_BODY_FROM_PROJECT_OVERRIDE',
        ].join('\n'),
        'utf8',
      )

      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createSystemPromptPlugin())
      ctx.plugin(createSkillsPlugin())

      const skills = ctx.getService<SkillRegistry>('skills')
      const bundled = new InMemorySkillProvider('bundled')
      bundled.add({ name: 'code-review', description: '内置低优先级审查', body: 'BUNDLED_BODY', rank: 600 })
      bundled.add({
        name: 'human-only',
        description: '仅人类可见技能',
        body: 'HUMAN_BODY',
        invocation: { modelInvocable: false, userInvocable: true },
      })
      skills.registerProvider(bundled)
      skills.registerProvider(new FileSystemSkillProvider('fs', defaultSkillRoots(tmp)))

      const list = await skills.list()
      expect(list.find((s) => s.name === 'code-review')?.source).toBe('project-dsh')

      const catalog = await skills.renderModelCatalog('root')
      expect(catalog).toContain('code-review')
      expect(catalog).not.toContain('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      expect(catalog).not.toContain('human-only')

      const loaded = await skills.load('code-review')
      expect(loaded?.body).toBe('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      ctx.dispose()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('validateLosslessJson 拒绝 NaN、函数与循环引用', () => {
    expect(validateLosslessJson({ ok: true, count: 3, items: [1, 'a', null] })).toEqual({
      ok: true,
      count: 3,
      items: [1, 'a', null],
    })
    expect(() => validateLosslessJson(Number.NaN)).toThrow()
    expect(() => validateLosslessJson(() => 1)).toThrow()

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => validateLosslessJson(cyclic)).toThrow()
  })

  it('PTC 沙箱捕获语法错误、超时与非 JSON 返回值（不 throw）', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 120 }))
    const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

    const syntaxRes = await ptc.run({ program: 'return {' })
    expect(syntaxRes.error?.kind).toBe('syntax')

    const timeoutRes = await ptc.run({ program: 'while (true) {}', timeoutMs: 80 })
    expect(timeoutRes.error?.kind).toBe('timeout')

    const boundaryRes = await ptc.run({ program: 'return () => 42' })
    expect(boundaryRes.error?.kind).toBe('boundary')

    const okRes = await ptc.run({ program: 'console.log("hi"); return { sum: 1 + 2 }' })
    expect(okRes.error).toBeUndefined()
    expect(okRes.value).toEqual({ sum: 3 })
    expect(okRes.output[0]?.text).toContain('hi')

    ctx.dispose()
  })

  it('PTC tools.* 绑定回流 Stage 4 工具流水线且受 GUARD_DENIED 拦截', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createPtcRuntimePlugin())

    const tools = ctx.getService<ToolRegistry>('tools')
    tools.register(
      defineTool<{ x: number }>({
        name: 'add_one',
        description: '加一',
        parameters: { x: { type: 'number', required: true } },
        isConcurrencySafe: true,
        async execute(args) {
          return args.x + 1
        },
      }),
    )
    tools.register(
      defineTool<Record<string, never>>({
        name: 'secret_op',
        description: '受保护操作',
        parameters: {},
        async execute() {
          return 'secret'
        },
      }),
    )

    ctx.on('tool/guard', (req: { name: string }, _s: unknown, next: () => unknown) => {
      if (req.name === 'secret_op') return { allow: false, reason: '禁止访问敏感操作' }
      return next()
    })

    const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')
    const okRes = await ptc.run({ program: 'return await tools.add_one({ x: 41 })' })
    expect(okRes.error).toBeUndefined()
    expect(okRes.value).toBe(42)

    const deniedRes = await ptc.run({ program: 'return await tools.secret_op({})' })
    expect(deniedRes.error?.kind).toBe('runtime')
    expect(deniedRes.error?.message).toContain('GUARD_DENIED')

    ctx.dispose()
  })
})
