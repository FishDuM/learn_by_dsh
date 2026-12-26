/**
 * 示例 2-4：按 seq 精确 Fork 分叉平行宇宙 + v0 -> v1 旧格式无损迁移
 *
 * 运行：pnpm stage2:ex4
 *
 * 本实验演示两项高阶生命周期能力：
 * 1. 指定 `upToSeq` 从历史任意位置切出平行分支，并验证 `session/end-seed` 继承界碑；
 * 2. 把早期精简版 v0 `.jsonl` 文件排他迁移为规范 `.v1.jsonl`，同时保留原档案只读不动。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { migrateV0FileToV1 } from '../capstone/format-migration.ts'
import { JsonlSessionStore, Session } from '../capstone/session-engine.ts'

// 创建独立临时目录，并在 finally 中确保清理干净
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s2-ex4-'))

try {
  // === 实验 1：精确边界 Fork ===
  console.log('=== 1. 在指定 seq 边界 Fork 平行宇宙 ===')
  const parent = new Session('arch-main')
  parent.append('turn/start', { turn: 1 })
  parent.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '我们该选哪种存储引擎？' }] },
  })
  // 记录第 1 轮助手回答作为分叉点
  const forkPoint = parent.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '可以考虑 JSONL 或 SQLite。' }] },
  })
  // 主线继续推进到第 2 轮（选择了 JSONL）
  parent.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2a', source: 'user', content: [{ type: 'text', text: '主线决定先用 JSONL' }] },
  })

  // 从 forkPoint 切出平行分支：只继承 [0, forkPoint.seq]，不包含主线的第 2 轮选择！
  const branch = parent.fork('arch-sqlite-branch', forkPoint.seq)
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2b', source: 'user', content: [{ type: 'text', text: '分支决定验证 SQLite WAL' }] },
  })
  // 观察输出：主线与分支各自演进互不干扰，且分支日志中包含 session/end-seed { inherited: true } 界碑
  console.log('  主线最新消息:', JSON.stringify(parent.deriveMessages().at(-1)?.content))
  console.log('  分支最新消息:', JSON.stringify(branch.deriveMessages().at(-1)?.content))
  console.log('  分支是否含 session/end-seed 界碑:', branch.events().some((e) => e.type === 'session/end-seed'))

  // === 实验 2：v0 -> v1 排他无损迁移 ===
  console.log('\n=== 2. 将旧版 v0 日志无损迁移为规范 v1 格式 ===')
  const legacyPath = path.join(tmpDir, 'legacy-chat.jsonl')
  // 构造不含 _header、seq、surfaceOp 的早期精简 { role, text } 行
  const legacyLines = [
    JSON.stringify({ role: 'system', text: '你是历史版本的助手' }),
    JSON.stringify({ role: 'user', text: '老版本存的提问' }),
    JSON.stringify({ role: 'assistant', text: '老版本存的回答' }),
  ]
  fs.writeFileSync(legacyPath, `${legacyLines.join('\n')}\n`, 'utf8')

  // 执行迁移：生成同目录下的 legacy-chat.v1.jsonl（flag: 'wx' 排他创建，绝不改动原文件）
  const report = migrateV0FileToV1(legacyPath, 'legacy-chat', { label: '已迁移会话' })
  console.log('  迁移报告:', report)
  console.log('  原 v0 文件是否仍完整保留:', fs.existsSync(legacyPath))

  // 通过规范 v1 存储重新打开迁移后的会话，验证事件数与派生消息数完全自洽
  // （system/message + turn/start + user/message + assistant/message + turn/end + session/end-seed = 6 条事件，3 条可见消息）
  const store = new JsonlSessionStore(tmpDir)
  const opened = store.open('legacy-chat')
  console.log('  迁移后打开事件数:', opened.length, '| 派生消息数:', opened.deriveMessages().length)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
