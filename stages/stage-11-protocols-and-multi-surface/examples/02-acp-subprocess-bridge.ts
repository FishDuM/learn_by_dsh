/**
 * 示例 02：ACP NDJSON 子进程桥接与优雅退出
 *
 * 演示要点：
 * 1. 通过 `stdin` / `stdout` NDJSON 管道驱动 `sample-acp-agent.ts` 子进程；
 * 2. 订阅 `session/update` 异步通知帧；
 * 3. 调用 `dispose()` 先关闭 stdin 再在宽限期内等待子进程自然退出。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpSubprocessBridge } from '../capstone/protocols-hub.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

async function main() {
  const scriptPath = path.resolve(__dirname, '../capstone/sample-acp-agent.ts')
  const bridge = new AcpSubprocessBridge(scriptPath)
  bridge.onNotification((note) => {
    console.log('[通知]', note.method, note.params)
  })

  try {
    await bridge.start()
    const init = await bridge.request('initialize')
    console.log('[initialize]', init)

    const session = await bridge.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const result = await bridge.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: '你好 ACP 子进程',
    })
    console.log('[session/prompt]', result)
  } finally {
    const exit = await bridge.dispose()
    console.log('[dispose]', exit)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
