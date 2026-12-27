/**
 * 示例 02：在 AgentLoop 内直接调用 Stage 10 的 TypeScript 诊断与 Shell 工具，
 * 并演示 PlanModeController 的只读拦截策略。
 */

import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'cli',
    sessionId: 'example-02-stage10',
  })

  try {
    // 1. 正常执行 TS 诊断与 Shell 命令
    const tsRes = await dsh.runPrompt('请运行 ts 类型诊断')
    console.log('TS 诊断回复:', tsRes.reply)

    const shRes = await dsh.runPrompt('请执行 shell 命令 echo ok')
    console.log('Shell 回复:', shRes.reply)

    // 2. 切换至 Plan 只读模式后，验证 run_shell 被拦截而 ts_diagnostics 仍放行
    console.log('进入 Plan 模式:', await dsh.executeSlashCommand('/plan'))
    const tools = dsh.ctx.getService<ToolRegistry>('tools')
    const check = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c1', name: 'run_shell', arguments: JSON.stringify({ command: 'echo blocked' }) },
        { type: 'tool-call', id: 'c2', name: 'ts_diagnostics', arguments: JSON.stringify({ filePath: '__inline.ts', code: 'const x: number = 1;' }) },
      ],
      session: dsh.session,
      scopeId: dsh.agent.ctx.scopeId,
    })
    console.log('run_shell 在 Plan 模式下:', check.results[0]?.errorCode, check.results[0]?.errorReason)
    console.log('ts_diagnostics 在 Plan 模式下 isError =', check.results[1]?.isError)
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
