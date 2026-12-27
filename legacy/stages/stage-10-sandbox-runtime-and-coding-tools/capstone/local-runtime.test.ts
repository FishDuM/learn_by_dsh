import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttachmentError,
  JobService,
  LocalAttachmentStore,
  LocalSandboxProvider,
  LocalShellExecutor,
  LspError,
  LspService,
  PlanModeController,
  SandboxPolicyError,
  SandboxPolicyService,
  SandboxUnavailableError,
  SubprocessOutputReader,
  TerminalError,
  TerminalSessionService,
  TypeScriptCompilerLspProvider,
  WorktreeError,
  WorktreeService,
  classifySandboxRunResult,
  parseImageHeader,
  parsePlanCommand,
  projectSessionWorktree,
  scrubbedParentEnv,
  toOneBasedPosition,
  toZeroBasedPosition,
} from './local-runtime.ts'

const tempDirs: string[] = []

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Stage 10: subprocess, sandbox policy & Postmortem 0004 classifier', () => {
  it('scrubbedParentEnv strips credentials and ambient DSH_* and honors undefined tombstones', () => {
    const env = scrubbedParentEnv(
      {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-123',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        DSH_AMBIENT: 'drop-me',
        SAFE_VAR: 'keep-me',
        DROP_BY_EXPLICIT: 'bye',
      },
      {
        EXPLICIT_VAR: 'explicit',
        DROP_BY_EXPLICIT: undefined,
        OVERRIDE_ME: 'from-explicit',
      },
      {
        DSH_MANAGED: 'ok',
        OVERRIDE_ME: 'from-dsh',
      },
    )

    expect(env.PATH).toBe('/usr/bin')
    expect(env.SAFE_VAR).toBe('keep-me')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.DSH_AMBIENT).toBeUndefined()
    expect(env.DROP_BY_EXPLICIT).toBeUndefined()
    expect(env.EXPLICIT_VAR).toBe('explicit')
    expect(env.DSH_MANAGED).toBe('ok')
    expect(env.OVERRIDE_ME).toBe('from-dsh')
  })

  it('SubprocessOutputReader.readFrom is non-consuming and marks lossy with spillPath on trim', () => {
    const dir = createTempDir('dsh-s10-reader-')
    const spillPath = path.join(dir, 'stdout.log')
    const reader = new SubprocessOutputReader({ maxWindowBytes: 8, spillPath })

    reader.append('012345')
    expect(reader.readFrom(0).text).toBe('012345')
    expect(reader.readFrom(0).lossy).toBe(false)

    reader.append('6789ab')
    const chunk = reader.readFrom(0)
    expect(chunk.lossy).toBe(true)
    expect(chunk.windowStart).toBe(4)
    expect(chunk.text).toBe('456789ab')
    expect(chunk.spillPath).toBe(spillPath)
    expect(fs.readFileSync(spillPath, 'utf8')).toBe('0123456789ab')
  })

  it('SandboxPolicyService enforces precedence and rejects relative/NUL paths', () => {
    const dir = createTempDir('dsh-s10-policy-')
    const policySvc = new SandboxPolicyService({
      defaultMode: 'read-only',
      writableRoots: [dir],
    })

    expect(() => policySvc.registerWritableRoot('relative/path')).toThrow(SandboxPolicyError)
    expect(() => policySvc.registerWritableRoot(`${dir}\0evil`)).toThrow(SandboxPolicyError)

    expect(policySvc.resolve().source).toBe('default')
    expect(policySvc.resolve({ session: { mode: 'workspace-write' } }).source).toBe('session')
    expect(
      policySvc.resolve({
        session: { mode: 'read-only' },
        parent: { mode: 'workspace-write' },
      }).source,
    ).toBe('parent')
    expect(
      policySvc.resolve({
        session: { mode: 'read-only' },
        parent: { mode: 'workspace-write' },
        mode: 'danger-full-access',
      }).source,
    ).toBe('explicit')
  })

  it('LocalSandboxProvider generates real Seatbelt/bwrap argv and fails closed when unavailable', () => {
    const dir = createTempDir('dsh-s10-sandbox-')
    const policy = new SandboxPolicyService({ writableRoots: [dir] }).resolve({ mode: 'workspace-write' })

    const seatbelt = new LocalSandboxProvider({
      backend: 'seatbelt',
      probeBinary: (name) => (name === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
    })
    const sbConfined = seatbelt.confine(['/bin/echo', 'ok'], policy)
    expect(sbConfined.backend).toBe('seatbelt')
    expect(sbConfined.argv[0]).toBe('/usr/bin/sandbox-exec')
    expect(sbConfined.sbplProfile).toContain('(deny default)')
    expect(sbConfined.sbplProfile).toContain('(deny network*)')

    const bwrap = new LocalSandboxProvider({
      backend: 'bwrap',
      probeBinary: (name) => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    })
    const bwConfined = bwrap.confine(['/bin/echo', 'ok'], policy)
    expect(bwConfined.backend).toBe('bwrap')
    expect(bwConfined.argv).toContain('--unshare-net')
    expect(bwConfined.argv).toContain('--bind')
    expect(bwConfined.argv).toContain('--ro-bind')

    const unavailable = new LocalSandboxProvider({ backend: 'unavailable' })
    expect(() => unavailable.confine(['/bin/echo', 'ok'], policy)).toThrow(SandboxUnavailableError)
    try {
      unavailable.confine(['/bin/echo', 'ok'], policy)
    } catch (err) {
      expect((err as SandboxUnavailableError).code).toBe('SANDBOX_UNAVAILABLE')
    }
  })

  it('classifySandboxRunResult checks RunnerFailureRule BEFORE denialSignatures (Postmortem 0004)', () => {
    const confined = {
      denialSignatures: ['operation not permitted', 'permission denied'],
      runnerFailureRule: {
        allowedExitCodes: [1],
        informationalLines: ['INFO: Operation not permitted on virtual entry'],
        fatalSignatures: ['fatal runner crash'],
      },
    }

    // 1. allowedExitCodes 优先，即使 stderr 中存在疑似拒绝词。
    expect(classifySandboxRunResult(1, 'operation not permitted', confined).kind).toBe('success')

    // 2. informationalLines 忽略大小写整行精确排除。
    const filtered = classifySandboxRunResult(
      2,
      'info: operation not permitted on virtual entry\nregular error',
      confined,
    )
    expect(filtered.kind).toBe('command_error')
    expect(filtered.filteredStderrLines).toEqual(['regular error'])

    // 3. fatalSignatures 先于 denialSignatures 命中。
    const runnerFail = classifySandboxRunResult(
      2,
      'fatal runner crash\noperation not permitted',
      confined,
    )
    expect(runnerFail.kind).toBe('runner_failure')
    expect(runnerFail.matchedSignature).toBe('fatal runner crash')

    // 4. 真正的沙箱拒绝。
    const denied = classifySandboxRunResult(137, 'Permission denied by policy', confined)
    expect(denied.kind).toBe('sandbox_denied')
  })
})

describe('Stage 10: shell, persistent terminals & jobs', () => {
  it('LocalShellExecutor enforces mutually exclusive timedOut vs aborted', async () => {
    const shell = new LocalShellExecutor()

    const ok = await shell.run({ command: 'echo out; echo err >&2' })
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout.trim()).toBe('out')
    expect(ok.stderr.trim()).toBe('err')
    expect(ok.timedOut).toBe(false)
    expect(ok.aborted).toBe(false)

    const timeoutRes = await shell.run({ command: 'sleep 2', timeoutMs: 60 })
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.aborted).toBe(false)

    const ac = new AbortController()
    const abortPromise = shell.run({ command: 'sleep 2', timeoutMs: 5_000, signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    const abortRes = await abortPromise
    expect(abortRes.aborted).toBe(true)
    expect(abortRes.timedOut).toBe(false)
  })

  it('TerminalSessionService enforces exact-Agent ownership and cleans up owner sessions', async () => {
    const terminals = new TerminalSessionService()
    const id = terminals.create({ ownerAgentId: 'agent-alpha' })

    try {
      expect(() => terminals.read(id, 'agent-beta')).toThrow(TerminalError)
      try {
        terminals.read(id, 'agent-beta')
      } catch (err) {
        expect((err as TerminalError).code).toBe('OWNER_MISMATCH')
      }

      const sendRes = await terminals.startSend(id, 'agent-alpha', 'echo hi_term\n', {
        idleMs: 80,
        timeoutMs: 2_000,
      })
      expect(['inferred_idle', 'stdin_read', 'timeout', 'session_exit']).toContain(sendRes.waitReason)
      expect(sendRes.output).toContain('hi_term')

      const page = terminals.read(id, 'agent-alpha', 0, 4)
      expect(page.text.length).toBeGreaterThan(0)
      expect(page.hasMore).toBe(true)
    } finally {
      const cleaned = terminals.disposeOwner('agent-alpha')
      expect(cleaned).toBe(1)
      expect(terminals.listByOwner('agent-alpha')).toEqual([])
    }
  })

  it('JobService starts, reads incrementally, lists, and stops background jobs', async () => {
    const jobs = new JobService()
    const jobId = jobs.start({ command: 'echo job_line_1; sleep 0.5' })

    await new Promise((r) => setTimeout(r, 80))
    const read = jobs.read(jobId, 0)
    expect(read.stdout.text).toContain('job_line_1')
    expect(jobs.list().some((j) => j.id === jobId)).toBe(true)

    jobs.stop(jobId)
    expect(jobs.read(jobId).snapshot.status).toBe('stopped')
  })
})

describe('Stage 10: LSP (real ts.createLanguageService) & content-addressed attachments', () => {
  it('LspService atomically reserves provider id and lowercase leading-dot extensions', () => {
    const lsp = new LspService()
    lsp.registerProvider({
      id: 'p1',
      extensions: ['TS', '.tsx'],
      execute: () => null,
    })

    expect(() =>
      lsp.registerProvider({
        id: 'p2',
        extensions: ['.js', '.ts'],
        execute: () => null,
      }),
    ).toThrow(LspError)

    // 原子性验证：虽然 .js 没有冲突，但整个 p2 注册失败后 .js 也不应被写入。
    expect(() => lsp.resolveProvider('/tmp/foo.js')).toThrow(LspError)
    expect(toZeroBasedPosition({ line: 3, character: 5 })).toEqual({ line: 2, character: 4 })
    expect(toOneBasedPosition({ line: 2, character: 4 })).toEqual({ line: 3, character: 5 })
  })

  it('TypeScriptCompilerLspProvider provides real hover, goToDefinition, findReferences & live diagnostics', async () => {
    const dir = createTempDir('dsh-s10-lsp-')
    const file = path.join(dir, 'sample.ts')
    const tsProvider = new TypeScriptCompilerLspProvider()
    const lsp = new LspService()
    lsp.registerProvider(tsProvider)

    try {
      tsProvider.updateFile(
        file,
        ['export function greet(name: string): string {', '  return name', '}', 'const out = greet("dsh")'].join(
          '\n',
        ),
      )

      const defs = await lsp.execute<Array<{ line: number; preview?: string }>>('goToDefinition', {
        filePath: file,
        position: { line: 4, character: 14 },
      })
      expect(defs.length).toBeGreaterThan(0)
      expect(defs[0]?.line).toBe(1)

      const refs = await lsp.execute<Array<{ line: number }>>('findReferences', {
        filePath: file,
        position: { line: 1, character: 18 },
      })
      expect(refs.length).toBeGreaterThanOrEqual(2)

      const hover = await lsp.execute<{ contents: string } | null>('hover', {
        filePath: file,
        position: { line: 4, character: 14 },
      })
      expect(hover?.contents).toContain('function greet')

      expect(await lsp.getDiagnostics(file)).toEqual([])

      // 实时编辑引入类型错误，立即获得语义诊断。
      tsProvider.updateFile(
        file,
        ['export function greet(name: string): string {', '  return name', '}', 'const bad = greet(123)'].join(
          '\n',
        ),
      )
      const diags = await lsp.getDiagnostics(file)
      expect(diags.length).toBeGreaterThan(0)
      expect(diags[0]?.severity).toBe('error')
    } finally {
      tsProvider.dispose()
    }
  })

  it('LocalAttachmentStore parses PNG magic bytes, rejects spoofed MIME & writes content-addressed files', () => {
    const dir = createTempDir('dsh-s10-attach-')
    const store = new LocalAttachmentStore({ rootDir: dir, maxImageDimension: 2048 })
    const png = makePng(32, 16)

    expect(parseImageHeader(png)).toEqual({ mime: 'image/png', width: 32, height: 16 })

    const ref = store.putImage(png, 'image/png')
    expect(ref.width).toBe(32)
    expect(ref.height).toBe(16)
    expect(ref.path).toContain(path.join('attachments', 'v1', 'sha256-'))
    expect(store.has(ref.digest)).toBe(true)

    expect(() => store.putImage(png, 'image/jpeg')).toThrow(AttachmentError)
    expect(() => store.putImage(Buffer.from('not-an-image'), 'image/png')).toThrow(AttachmentError)

    const admitted = store.admitPromptContent([
      { type: 'text', text: 'hello' },
      { type: 'image', data: png, mime: 'image/png' },
    ])
    expect(admitted[0]).toEqual({ type: 'text', text: 'hello' })
    expect(admitted[1]?.type).toBe('image_ref')
  })
})

describe('Stage 10: real git worktrees & plan mode controller', () => {
  it('WorktreeService creates, enters, projects, restores and removes real git worktrees', () => {
    const repo = createTempDir('dsh-s10-git-')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', 'index.ts'], { cwd: repo, stdio: 'ignore' })
    execFileSync(
      'git',
      ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
      { cwd: repo, stdio: 'ignore' },
    )

    const svc = new WorktreeService(repo)
    const wt = svc.create('wt-alpha')
    expect(fs.existsSync(wt.path)).toBe(true)
    expect(fs.readFileSync(path.join(svc.poolDir, '.gitignore'), 'utf8')).toBe('*\n')

    svc.enter('s1', 'wt-alpha')
    expect(() => svc.enter('s1', 'wt-beta')).toThrow(WorktreeError)

    const projection = projectSessionWorktree('s1', svc.getEvents())
    expect(projection.activeName).toBe('wt-alpha')

    const restored = svc.restore('s1', svc.getEvents())
    expect(restored?.name).toBe('wt-alpha')

    expect(() => svc.remove('wt-alpha', { force: true })).toThrow(WorktreeError)
    svc.exit('s1')
    svc.remove('wt-alpha', { force: true })
    expect(svc.list()).toEqual([])
  })

  it('PlanModeController handles queued/committed/cancelled/noop, pre-step flush, policy order 50 & exit_plan_mode', () => {
    const ctrl = new PlanModeController()
    expect(ctrl.set('s1', 'off')).toBe('noop')

    ctrl.setInStep('s1', true)
    expect(ctrl.set('s1', 'plan')).toBe('queued')
    expect(ctrl.get('s1')).toBe('off')

    // 在冲刷前切回 off 会取消排队变更。
    expect(ctrl.set('s1', 'off')).toBe('cancelled')
    expect(ctrl.getPending('s1')).toBeNull()

    // 再次排队并通过 onPreStep 冲刷提交。
    expect(ctrl.set('s1', 'plan')).toBe('queued')
    expect(ctrl.onPreStep('s1')).toBe('committed')
    expect(ctrl.get('s1')).toBe('plan')

    const section = ctrl.buildPolicySection('s1')
    expect(section.id).toBe('plan:policy')
    expect(section.order).toBe(50)
    expect(section.active).toBe(true)

    expect(ctrl.exitPlanMode('s1', 'no heading here', { action: 'approve' }).status).toBe('invalid')
    const rev = ctrl.exitPlanMode('s1', '# Plan\n- step 1', { action: 'revise', feedback: 'add tests' })
    expect(rev).toEqual({ status: 'revise', code: 'PLAN_REVISION_REQUESTED', feedback: 'add tests' })

    const ok = ctrl.exitPlanMode('s1', '# Plan\n- step 1', { action: 'approve' })
    expect(ok.status).toBe('approved')
    expect(ctrl.get('s1')).toBe('off')

    expect(parsePlanCommand('/plan')).toEqual({ kind: 'enter' })
    expect(parsePlanCommand('/plan off')).toEqual({ kind: 'off' })
    expect(parsePlanCommand('/plan design caching')).toEqual({ kind: 'enter', message: 'design caching' })
    expect(parsePlanCommand('hello')).toEqual({ kind: 'not_plan' })
  })
})
