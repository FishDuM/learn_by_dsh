import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttachmentStore,
  AttachmentValidationError,
  Inbox,
  PlanModeController,
  ReadBeforeEditGuard,
  SpillStore,
  SystemPromptService,
  TodoService,
  ToolPipeline,
  UserQuestionsService,
  defineTool,
  detectImageMimeType,
  evaluateMonotonicGuard,
  runAgentLoop,
  validateToolArgs,
} from './index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('@my-dsh/tools pipeline', () => {
  it('validates whitelist schema and rejects unknown properties', () => {
    const schema = {
      properties: {
        filePath: { type: 'string' as const, required: true, minLength: 1 },
        lines: { type: 'number' as const, integer: true, min: 1 },
      },
      additionalProperties: false as const,
    }

    expect(validateToolArgs(schema, { filePath: 'a.ts', lines: 10 }).ok).toBe(true)

    const bad = validateToolArgs(schema, { filePath: 'a.ts', bypassGuard: true })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.issues[0]?.path).toBe('bypassGuard')
    }
  })

  it('enforces Postmortem 0002 monotonic security guard against autonomous preset and ptc source', () => {
    const root = makeTempDir('tools-guard-')
    const envDecision = evaluateMonotonicGuard({
      workspaceRoot: root,
      paths: ['.env.production'],
      source: 'ptc',
      preset: 'autonomous',
    })
    expect(envDecision.allowed).toBe(false)
    expect(envDecision.code).toBe('SECRET_PATH_BLOCKED')

    const overrideDecision = evaluateMonotonicGuard({
      workspaceRoot: root,
      paths: ['README.md'],
      source: 'js',
      preset: 'autonomous',
      requestedDisableGuard: true,
    })
    expect(overrideDecision.allowed).toBe(false)
    expect(overrideDecision.code).toBe('GUARD_OVERRIDE_DENIED')

    const escapeDecision = evaluateMonotonicGuard({
      workspaceRoot: root,
      paths: ['../outside.txt'],
      source: 'model',
      preset: 'autonomous',
    })
    expect(escapeDecision.allowed).toBe(false)
    expect(escapeDecision.code).toBe('PATH_OUTSIDE_WORKSPACE')
  })

  it('enforces Read-Before-Edit hash guard and blocks stale edits', async () => {
    const root = makeTempDir('tools-rbe-')
    const spillDir = path.join(root, '.spill')
    const targetFile = path.join(root, 'note.txt')
    fs.writeFileSync(targetFile, 'v1')

    const guard = new ReadBeforeEditGuard()
    const pipeline = new ToolPipeline({
      workspaceRoot: root,
      preset: 'autonomous',
      spillDir,
      readBeforeEditGuard: guard,
    })

    pipeline.register(
      defineTool({
        name: 'editFile',
        description: '编辑文件',
        effect: 'write',
        concurrencySafe: false,
        schema: {
          properties: {
            path: { type: 'string', required: true },
            content: { type: 'string', required: true },
          },
        },
        extractEditPaths: (args) => [String(args.path)],
        execute: (args) => {
          const full = path.resolve(root, String(args.path))
          fs.writeFileSync(full, String(args.content))
          return { written: true }
        },
      }),
    )

    // 未读取前直接编辑应被拒绝
    const unRead = await pipeline.execute({
      callId: 'c1',
      name: 'editFile',
      args: { path: 'note.txt', content: 'v2' },
    })
    expect(unRead.ok).toBe(false)
    expect(unRead.errorCode).toBe('READ_BEFORE_EDIT_BLOCKED')

    // 读取后若磁盘内容被外部修改，哈希不匹配也应拒绝
    guard.recordReadFromDisk(targetFile)
    fs.writeFileSync(targetFile, 'v1-external')
    const stale = await pipeline.execute({
      callId: 'c2',
      name: 'editFile',
      args: { path: 'note.txt', content: 'v2' },
    })
    expect(stale.ok).toBe(false)
    expect(stale.errorCode).toBe('READ_BEFORE_EDIT_BLOCKED')

    // 重新读取后编辑应成功
    guard.recordReadFromDisk(targetFile)
    const okRes = await pipeline.execute({
      callId: 'c3',
      name: 'editFile',
      args: { path: 'note.txt', content: 'v2' },
    })
    expect(okRes.ok).toBe(true)
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('v2')
  })

  it('schedules safe tools in parallel and exclusive tools as barriers', async () => {
    const root = makeTempDir('tools-batch-')
    const pipeline = new ToolPipeline({
      workspaceRoot: root,
      preset: 'autonomous',
      spillDir: path.join(root, '.spill'),
    })

    const timeline: string[] = []

    pipeline.register(
      defineTool({
        name: 'readSlow',
        description: '只读并发安全工具',
        effect: 'read',
        concurrencySafe: true,
        schema: { properties: { id: { type: 'string', required: true } } },
        execute: async (args) => {
          const id = String(args.id)
          timeline.push(`start:${id}`)
          await new Promise((r) => setTimeout(r, 25))
          timeline.push(`end:${id}`)
          return id
        },
      }),
    )

    pipeline.register(
      defineTool({
        name: 'writeExclusive',
        description: '独占屏障工具',
        effect: 'write',
        concurrencySafe: false,
        schema: { properties: { id: { type: 'string', required: true } } },
        execute: async (args) => {
          const id = String(args.id)
          timeline.push(`start:${id}`)
          await new Promise((r) => setTimeout(r, 10))
          timeline.push(`end:${id}`)
          return id
        },
      }),
    )

    const outcomes = await pipeline.executeBatch([
      { callId: '1', name: 'readSlow', args: { id: 'r1' } },
      { callId: '2', name: 'readSlow', args: { id: 'r2' } },
      { callId: '3', name: 'writeExclusive', args: { id: 'w1' } },
    ])

    expect(outcomes.every((o) => o.ok)).toBe(true)
    expect(timeline.indexOf('start:r2')).toBeLessThan(timeline.indexOf('end:r1'))
    expect(timeline.indexOf('start:w1')).toBeGreaterThan(timeline.indexOf('end:r1'))
    expect(timeline.indexOf('start:w1')).toBeGreaterThan(timeline.indexOf('end:r2'))
  })

  it('spills oversized tool outputs to disk', () => {
    const spillDir = makeTempDir('tools-spill-')
    const store = new SpillStore({ dir: spillDir, maxInlineBytes: 120 })
    const big = 'A'.repeat(1000)
    const result = store.storeIfOversized(big)
    expect(result.spilled).toBe(true)
    expect(result.spillPath).toBeTruthy()
    expect(fs.readFileSync(result.spillPath!, 'utf8')).toBe(big)
    expect(result.inlineText).toContain('输出已截断')
  })
})

describe('@my-dsh/tools attachments', () => {
  it('stores content-addressed images and verifies PNG/GIF/JPEG/WEBP magic bytes', () => {
    const store = new AttachmentStore({ rootDir: makeTempDir('tools-attach-') })
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])

    expect(detectImageMimeType(png)).toBe('image/png')
    expect(detectImageMimeType(gif)).toBe('image/gif')
    expect(detectImageMimeType(jpeg)).toBe('image/jpeg')
    expect(detectImageMimeType(webp)).toBe('image/webp')

    const m1 = store.put(png, { declaredMimeType: 'image/png', originalName: 'a.png' })
    const m2 = store.put(png, { declaredMimeType: 'image/png', originalName: 'dup.png' })
    expect(m1.id).toMatch(/^sha256-[a-f0-9]{64}$/)
    expect(m1.id).toBe(m2.id)
    expect(store.get(m1.id)?.data.equals(png)).toBe(true)

    expect(() => store.put(Buffer.from('not-an-image'))).toThrow(AttachmentValidationError)
    expect(() => store.put(png, { declaredMimeType: 'image/jpeg' })).toThrow(AttachmentValidationError)
  })
})

describe('@my-dsh/tools agent-loop', () => {
  it('splits system prompt into 64-token aligned static prefix and dynamic suffix', () => {
    const svc = new SystemPromptService(['You are a deterministic coding harness.'])
    const split1 = svc.build(['timestamp=100'])
    const split2 = svc.build(['timestamp=200'])
    expect(split1.staticHash).toBe(split2.staticHash)
    expect(split1.alignedStaticTokens % 64).toBe(0)
    expect(split1.dynamicSuffix).not.toBe(split2.dynamicSuffix)
  })

  it('runs Turn/Step ReAct loop with Inbox, PlanModeController, TodoService, and UserQuestionsService', async () => {
    const root = makeTempDir('tools-loop-')
    const pipeline = new ToolPipeline({
      workspaceRoot: root,
      preset: 'autonomous',
      spillDir: path.join(root, '.spill'),
    })

    pipeline.register(
      defineTool({
        name: 'writeNote',
        description: '写入文件',
        effect: 'write',
        concurrencySafe: false,
        schema: { properties: { text: { type: 'string', required: true } } },
        execute: (args) => `wrote:${String(args.text)}`,
      }),
    )

    const inbox = new Inbox()
    const planMode = new PlanModeController('plan')
    const todo = new TodoService()
    todo.upsert({ id: 't1', title: '确认方案', status: 'in_progress' })

    const systemPrompt = new SystemPromptService(['Base instructions'])
    inbox.push('followup', '第二轮收尾')

    let seenStep = 0
    const result = await runAgentLoop('开始任务', {
      pipeline,
      inbox,
      planMode,
      systemPrompt,
      todoService: todo,
      modelStep: async ({ turn, step, messages }) => {
        seenStep += 1
        if (turn === 1 && step === 1) {
          // 处于 plan 模式时调用写工具应被拦截
          return {
            assistantText: '尝试写入',
            toolCalls: [{ callId: 'tc1', name: 'writeNote', args: { text: 'blocked' } }],
          }
        }
        if (turn === 1 && step === 2) {
          planMode.exitPlanMode('方案确认完成')
          return {
            assistantText: '已退出计划模式并执行写入',
            toolCalls: [{ callId: 'tc2', name: 'writeNote', args: { text: 'allowed' } }],
          }
        }
        return {
          assistantText: `done:turn=${turn},msgs=${messages.length}`,
        }
      },
    })

    expect(result.turnsExecuted).toBe(2)
    expect(seenStep).toBe(4)
    expect(result.events.some((e) => e.type === 'tool_blocked_by_plan')).toBe(true)
    expect(result.messages.some((m) => m.role === 'tool' && m.content.includes('wrote:allowed'))).toBe(true)

    const uq = new UserQuestionsService()
    const { question, promise } = uq.ask('选择部署环境', ['staging', 'prod'])
    expect(uq.listPending()).toHaveLength(1)
    expect(uq.answer(question.id, 'staging')).toBe(true)
    await expect(promise).resolves.toBe('staging')
    expect(uq.listPending()).toHaveLength(0)
  })
})
