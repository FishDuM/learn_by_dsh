/**
 * 示例 02：Shell 融合截止时间（timedOut vs aborted 互斥）、持久化终端隔离与后台作业
 * 运行方式：`pnpm stage10:ex2`
 */

import {
  JobService,
  LocalShellExecutor,
  TerminalSessionService,
} from '../capstone/shell-and-terminals.ts'

async function main(): Promise<void> {
  const shell = new LocalShellExecutor()

  // 1. 正常命令与超时命令
  const ok = await shell.run({ command: 'echo "stdout ok"; echo "stderr ok" >&2' })
  console.log('1. shell ok:', { exitCode: ok.exitCode, stdout: ok.stdout.trim(), stderr: ok.stderr.trim() })

  const timed = await shell.run({ command: 'sleep 2', timeoutMs: 80 })
  console.log('2. shell timeout:', { timedOut: timed.timedOut, aborted: timed.aborted })

  // 2. 持久化交互终端（绑定精确 ownerAgentId）
  const terminals = new TerminalSessionService()
  const tid = terminals.create({ ownerAgentId: 'agent-1' })
  try {
    const res = await terminals.startSend(tid, 'agent-1', 'echo "inside terminal"\n', {
      idleMs: 100,
      timeoutMs: 2_000,
    })
    console.log('3. terminal send:', { waitReason: res.waitReason, output: res.output.trim() })
  } finally {
    terminals.disposeOwner('agent-1')
  }

  // 3. 后台作业表
  const jobs = new JobService(shell)
  const jid = jobs.start({ command: 'echo "job start"; sleep 0.2; echo "job done"' })
  await new Promise((r) => setTimeout(r, 120))
  console.log('4. job list:', jobs.list())
  console.log('5. job stdout:', jobs.read(jid, 0).stdout.text.trim())
  jobs.stop(jid)
}

void main()
