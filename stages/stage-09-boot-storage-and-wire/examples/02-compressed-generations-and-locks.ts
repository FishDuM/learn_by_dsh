/**
 * 示例 02：gzip 压缩代际文件、单写锁与静态迁移链 v0 -> v1 -> v2
 * 运行命令：`pnpm stage9:ex2`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  deriveMessagesFromProductionEvents,
  ProductionSessionStore,
  SessionAlreadyOwnedError,
} from '../capstone/production-persistence.ts'

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-ex2-'))
  try {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('ex2-session')

    // 1. 构造一份历史 v0 压缩代际文件
    store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'v0 示例' },
      [{ type: 'msg', text: '旧格式用户消息' }],
    )
    console.log('1) 初始代际文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))

    // 2. 只读打开：纯内存迁移，磁盘仍只有 v0
    const reader = await store.open(sid, { access: 'read' })
    console.log('2) 只读打开后磁盘文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    await reader.close()

    // 3. 写入打开：在原文件旁独占发布 v2，并锁定单写租约
    await using writer = await store.open(sid, { access: 'write' })
    try {
      await store.open(sid, { access: 'write' })
    } catch (err) {
      console.log('3) 并发写锁拦截:', err instanceof SessionAlreadyOwnedError ? err.message : err)
    }

    await writer.append([
      {
        type: 'assistant/attempt',
        data: { attemptIndex: 1, provider: 'deepseek', model: 'deepseek-chat', errorMessage: 'timeout', durationMs: 300 },
      },
      {
        type: 'assistant/message',
        data: {
          content: [{ type: 'text', text: '迁移成功并完成回答！' }],
          stream: [{ offsetMs: 12, kind: 'text', delta: '迁移成功' }],
        },
      },
    ])
    await writer.flush()

    const events = await writer.read()
    console.log('4) 写后磁盘代际文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    console.log(`5) 事件总数=${events.length}，可见消息数=${deriveMessagesFromProductionEvents(events).length}`)
    console.log('6) stat(id) 头部摘要:', store.stat(sid)?.revision)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
