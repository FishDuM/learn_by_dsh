/**
 * 阶段 10 完整独立演示（`pnpm stage10:capstone`）
 *
 * 一次运行串联验证：
 * 1. `scrubbedParentEnv` 环境变量净化 + `SandboxPolicyService` 优先级解析
 * 2. Seatbelt SBPL / Bubblewrap `bwrap` 参数生成 + Postmortem 0004 多证据分类
 * 3. `LocalShellExecutor` 执行真实命令 + `JobService` 后台任务读写
 * 4. `TypeScriptCompilerLspProvider` 真实 `goToDefinition` / `hover` / 实时诊断
 * 5. `LocalAttachmentStore` 内容寻址存储与 PNG 二进制魔数校验
 * 6. `WorktreeService` 真实 `git worktree` 创建/进入/退出/清理
 * 7. `PlanModeController` 排队冲刷、`plan:policy` 与 `exit_plan_mode` 审批流
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LocalSandboxProvider,
  classifySandboxRunResult,
  createLocalStage10Runtime,
  parsePlanCommand,
  scrubbedParentEnv,
} from './local-runtime.ts'

/** 构造一个最小合法 4x2 PNG 缓冲区（含真实 IHDR 魔数与宽高）。 */
function makeTinyPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage10-demo-'))
  try {
    // 初始化临时 git 仓库供真实 git worktree 演示
    execFileSync('git', ['init'], { cwd: tempRoot, stdio: 'ignore' })
    fs.writeFileSync(path.join(tempRoot, 'README.md'), '# Stage 10 Demo\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: tempRoot, stdio: 'ignore' })
    execFileSync(
      'git',
      ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
      { cwd: tempRoot, stdio: 'ignore' },
    )

    const ctx = createLocalStage10Runtime({
      workspaceRoot: tempRoot,
      sandboxOptions: {
        backend: 'seatbelt',
        probeBinary: (name) => (name === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
      },
    })

    // 1. 环境变量净化
    const cleanEnv = scrubbedParentEnv(
      { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', DSH_INTERNAL: 'leak', KEEP_ME: 'ok' },
      { CUSTOM: '1', KEEP_ME: undefined },
      { DSH_SESSION: 'demo' },
    )
    console.log('=== 1. scrubbedParentEnv ===', cleanEnv)

    // 2. 策略解析 + 沙箱 SBPL/bwrap 参数生成 + Postmortem 0004 分类
    const policy = ctx.sandboxPolicy.resolve({
      session: { mode: 'read-only' },
      parent: { mode: 'workspace-write', writableRoots: [tempRoot] },
    })
    const confined = ctx.sandbox.confine(['/bin/echo', 'hi'], policy, undefined, {
      allowedExitCodes: [1],
      informationalLines: ['INFO: no matches found'],
      fatalSignatures: ['fatal runner crash'],
    })
    const linuxPreview = new LocalSandboxProvider({
      backend: 'bwrap',
      probeBinary: (name) => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    }).confine(['/bin/echo', 'hi'], policy)
    console.log('=== 2. Sandbox ===', {
      policySource: policy.source,
      seatbeltArgs: confined.argv.slice(0, 2),
      bwrapPreview: linuxPreview.argv.slice(0, 6),
      classified: classifySandboxRunResult(1, 'INFO: no matches found\nOperation not permitted', confined),
    })

    // 3. Shell 执行
    const shellRes = await ctx.shell.run({ command: 'echo "hello stage10"', cwd: tempRoot })
    console.log('=== 3. Shell ===', {
      exitCode: shellRes.exitCode,
      stdout: shellRes.stdout.trim(),
      timedOut: shellRes.timedOut,
      aborted: shellRes.aborted,
    })

    // 4. 真实 TypeScript Compiler API LSP
    const virtualFile = path.join(tempRoot, 'math.ts')
    ctx.tsLsp.updateFile(
      virtualFile,
      ['export function add(a: number, b: number): number {', '  return a + b', '}', 'const sum = add(1, 2)'].join('\n'),
    )
    const hover = await ctx.lsp.execute<{ contents: string } | null>('hover', {
      filePath: virtualFile,
      position: { line: 4, character: 13 },
    })
    const diagsClean = await ctx.lsp.getDiagnostics(virtualFile)
    console.log('=== 4. TS Compiler LSP ===', { hover: hover?.contents, diagnostics: diagsClean.length })

    // 5. 内容寻址附件 + PNG 魔数校验
    const admitted = ctx.attachments.admitPromptContent([
      { type: 'text', text: '请看这张截图' },
      { type: 'image', data: makeTinyPng(4, 2), mime: 'image/png' },
    ])
    console.log('=== 5. Attachments ===', admitted[1])

    // 6. 真实 git worktree
    const wt = ctx.worktrees.create('feat-sandbox')
    ctx.worktrees.enter('session-1', wt.name)
    console.log('=== 6. Worktree ===', {
      name: wt.name,
      branch: wt.branch,
      gitignore: fs.readFileSync(path.join(ctx.worktrees.poolDir, '.gitignore'), 'utf8'),
    })
    ctx.worktrees.exit('session-1')
    ctx.worktrees.remove(wt.name, { force: true })

    // 7. Plan 模式状态机
    const cmd = parsePlanCommand('/plan 先分析沙箱分类器')
    ctx.planMode.setInStep('session-1', true)
    const q = ctx.planMode.set('session-1', 'plan')
    const flushed = ctx.planMode.onPreStep('session-1')
    const section = ctx.planMode.buildPolicySection('session-1')
    const exitRes = ctx.planMode.exitPlanMode('session-1', '# 沙箱优化计划\n\n1. 增加测试', { action: 'approve' })
    console.log('=== 7. PlanMode ===', { cmd, q, flushed, order: section.order, exitStatus: exitRes.status })

    ctx.dispose('demo-agent')
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

void main()
