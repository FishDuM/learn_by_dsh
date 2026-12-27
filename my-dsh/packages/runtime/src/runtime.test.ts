import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentTeamService,
  CompactionEngine,
  GitWorktreePool,
  GoalService,
  JobService,
  LocalSandboxProvider,
  RevisionConflictError,
  ShellExecutor,
  SshExecHost,
  SubagentManager,
  TerminalSessionService,
  TypeScriptCompilerLspProvider,
  buildBwrapArgv,
  buildSeatbeltArgv,
  classifySandboxRunResult,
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

describe('@my-dsh/runtime sandbox', () => {
  it('builds Seatbelt SBPL and Linux bwrap argv with fail-closed availability check', () => {
    const root = makeTempDir('rt-sbx-')
    const sb = buildSeatbeltArgv(['echo', 'hi'], { workspaceRoot: root, allowNetwork: false })
    expect(sb.platform).toBe('darwin')
    expect(sb.profile).toContain('(deny default)')
    expect(sb.profile).toContain('(deny network*)')
    expect(sb.argv).toContain('-p')

    const bw = buildBwrapArgv(['echo', 'hi'], { workspaceRoot: root, allowNetwork: false })
    expect(bw.platform).toBe('linux')
    expect(bw.argv).toContain('--unshare-net')
    expect(bw.argv).toContain('--die-with-parent')

    const unavailable = new LocalSandboxProvider({
      platform: 'linux',
      binaryExists: () => false,
    })
    const res = unavailable.buildCommand(['ls'], { workspaceRoot: root })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('SANDBOX_UNAVAILABLE')
    }
  })

  it('classifies RunnerFailureRule before denialSignatures (Postmortem 0004)', () => {
    const profileError = classifySandboxRunResult({
      exitCode: 65,
      stdout: '',
      stderr: 'sandbox-exec: syntax error in pattern; Operation not permitted',
    })
    expect(profileError.kind).toBe('runner_failure')
    if (profileError.kind === 'runner_failure') {
      expect(profileError.code).toBe('RUNNER_PROFILE_INVALID')
    }

    const timeoutRes = classifySandboxRunResult({
      exitCode: null,
      stdout: '',
      stderr: 'Permission denied',
      timedOut: true,
    })
    expect(timeoutRes.kind).toBe('runner_failure')
    if (timeoutRes.kind === 'runner_failure') {
      expect(timeoutRes.code).toBe('RUNNER_TIMEOUT')
    }

    const policyDenial = classifySandboxRunResult({
      exitCode: 1,
      stdout: '',
      stderr: 'cat: /etc/secret: Operation not permitted',
    })
    expect(policyDenial.kind).toBe('policy_denial')
  })
})

describe('@my-dsh/runtime terminal and lsp', () => {
  it('executes shell commands with process-group timeout kill, terminal session cwd tracking, and background jobs', async () => {
    const root = makeTempDir('rt-shell-')
    const sub = path.join(root, 'sub')
    fs.mkdirSync(sub)

    const shell = new ShellExecutor()
    const timed = await shell.run('sleep 5', { cwd: root, timeoutMs: 120 })
    expect(timed.timedOut).toBe(true)

    const term = new TerminalSessionService(shell)
    const session = term.create(root)
    await term.exec(session.id, 'cd sub')
    const pwdRes = await term.exec(session.id, 'pwd')
    expect(fs.realpathSync(pwdRes.stdout.trim())).toBe(fs.realpathSync(sub))

    const jobs = new JobService(shell)
    const job = jobs.start('echo job-ok', { cwd: root })
    const jobRes = await jobs.wait(job.id)
    expect(jobRes?.stdout.trim()).toBe('job-ok')
    expect(jobs.get(job.id)?.status).toBe('completed')
  })

  it('produces real live TypeScript diagnostics using ts.createLanguageService', () => {
    const root = makeTempDir('rt-lsp-')
    const file = path.join(root, 'sample.ts')
    const lsp = new TypeScriptCompilerLspProvider()
    try {
      lsp.updateFile(file, 'export const count: number = "not-a-number";\n')
      const diags = lsp.getDiagnostics(file)
      expect(diags.length).toBeGreaterThan(0)
      expect(diags.some((d) => d.code === 2322)).toBe(true)

      lsp.updateFile(file, 'export const count: number = 42;\n')
      expect(lsp.getDiagnostics(file)).toHaveLength(0)

      const hover = lsp.getHoverText(file, 1, 15)
      expect(hover).toContain('count')
    } finally {
      lsp.dispose()
    }
  })
})

describe('@my-dsh/runtime worktree, compaction, goal, subagent, and team', () => {
  it('manages a real git worktree pool with realpathSync normalization', () => {
    const repo = makeTempDir('rt-git-repo-')
    const poolDir = makeTempDir('rt-git-pool-')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' })
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n')
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

    const pool = new GitWorktreePool({ repoRoot: repo, poolDir })
    const wt = pool.acquire('worker-1')
    expect(wt.path).toBe(fs.realpathSync(wt.path))
    expect(fs.existsSync(path.join(wt.path, 'README.md'))).toBe(true)
    expect(pool.listGitWorktrees()).toContain(wt.path)

    expect(pool.release('worker-1', { force: true, deleteBranch: true })).toBe(true)
    expect(pool.listActive()).toHaveLength(0)
  })

  it('builds SSH ExecHost seam argv cleanly', async () => {
    let seenBinary = ''
    let seenArgv: readonly string[] = []
    const host = new SshExecHost({
      host: 'dev.internal',
      user: 'runner',
      port: 2222,
      transport: async (bin, argv) => {
        seenBinary = bin
        seenArgv = argv
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    })
    const res = await host.exec({ command: ['echo', 'hello world'], cwd: '/srv/app' })
    expect(res.exitCode).toBe(0)
    expect(seenBinary).toBe('ssh')
    expect(seenArgv).toContain('runner@dev.internal')
    expect(seenArgv).toContain('2222')
  })

  it('compacts history while keeping tool_call/tool_result pairs balanced', () => {
    const engine = new CompactionEngine()
    const compacted = engine.compact(
      [
        { id: '1', role: 'user', content: 'old question' },
        { id: '2', role: 'assistant', content: 'calling tool', toolCallIds: ['c1'] },
        { id: '3', role: 'tool', content: 'tool result', toolCallId: 'c1' },
        { id: '4', role: 'assistant', content: 'final answer' },
      ],
      2,
    )
    // keepRecentCount=2 原本只保留 id=3 和 id=4，引擎必须向左扩展保留 id=2 以避免孤立 tool_result
    expect(compacted.keptMessages.map((m) => m.id)).toEqual(['2', '3', '4'])
    expect(compacted.droppedCount).toBe(1)
  })

  it('enforces CAS revision on GoalService, least-privilege on SubagentManager, and acyclic DAG on AgentTeamService', () => {
    const goals = new GoalService()
    const g = goals.create('g1', 'Ship v1')
    expect(g.revision).toBe(1)
    const g2 = goals.update('g1', 1, { status: 'paused' })
    expect(g2.revision).toBe(2)
    expect(() => goals.update('g1', 1, { status: 'completed' })).toThrow(RevisionConflictError)

    const subs = new SubagentManager(2)
    subs.registerRoot('root', 'coordinator', ['read', 'write'])
    const child = subs.spawnChild('root', 'c1', 'reader', ['read'])
    expect(child.depth).toBe(1)
    expect(() => subs.spawnChild('c1', 'c2', 'writer', ['write'])).toThrow(/最小权限拒绝/)

    const team = new AgentTeamService()
    team.addTask('A', '设计')
    team.addTask('B', '实现', ['A'])
    expect(() => team.addDependency('A', 'B')).toThrow(/DAG 环检测失败/)
    expect(team.listReady().map((t) => t.id)).toEqual(['A'])
    team.claim('A', 'agent-1')
    team.complete('A')
    expect(team.listReady().map((t) => t.id)).toEqual(['B'])
  })
})
