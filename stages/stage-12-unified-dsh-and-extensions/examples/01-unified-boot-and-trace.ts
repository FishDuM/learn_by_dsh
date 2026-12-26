/**
 * 示例 01：统一运行时启动与 12 层实时 Trace 观测
 */

import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'cli',
    sessionId: 'example-01-boot',
  })

  try {
    console.log('已注册服务列表:', dsh.ctx.listServices().sort().join(', '))
    const res = await dsh.runPrompt('你好，请汇报当前运行时状态')
    console.log('回复:', res.reply)
    console.log('本轮 Trace 事件:')
    for (const ev of res.trace) {
      console.log(`  [${ev.layer}] ${ev.stage}: ${ev.message}`)
    }
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
