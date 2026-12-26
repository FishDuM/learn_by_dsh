/**
 * 阶段 2 完整独立项目演示：Session TimeMachine 全链路验收
 *
 * 运行方式：
 *   pnpm stage2:capstone
 *
 * 一次串联验证 4 大核心链路：
 * 1. 通过 Stage 1 MiniCordis 插件挂载 `SessionService` 并创建主会话，随后执行 Surface Replace 无损遮蔽
 * 2. Fork 出平行分支（自动带 `session/end-seed { inherited: true }` 界碑）并独立落盘
 * 3. 模拟旧版 v0 `.jsonl` 文件无损迁移为规范 v1 `.v1.jsonl`（源档案原封不动保留）
 * 4. 跨会话全文检索（直观展示 `onSurface=false` vs `onSurface=true`）+ 生成自包含 HTML 时光机回放页
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { migrateV0FileToV1 } from './format-migration.ts'
import { loadAllStoredSessions, searchSessions, summarizeSession } from './search-index.ts'
import { createSessionPlugin, type JsonlSessionStore, type Session, type SessionEvent, type SessionService } from './session-engine.ts'
import { renderReplayHtml } from './web-replay-server.ts'

// 使用系统临时目录隔离演示产物，并在 finally 中彻底清理
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s2-capstone-'))

try {
  // 初始化阶段 1 插件微内核，并挂载带 JSONL 持久化的会话服务插件
  const ctx = new MiniContext('stage2-demo')
  ctx.plugin(createSessionPlugin(tmpDir))

  // 订阅插件总线转发的会话事件，演示审计与核心日志解耦
  ctx.on('session/event', (session: Session, ev: SessionEvent) => {
    console.log(`  📡 [审计] session=${session.id} seq=${ev.seq} type=${ev.type}`)
  })

  // 通过依赖注入取出服务实例
  const sessions = ctx.getService<SessionService>('sessions')
  const store = ctx.getService<JsonlSessionStore>('sessionStore')

  // 步骤 1：创建主会话并写入第 1 轮完整对话（记录 u1 / a1 供稍后 replace 区间引用）
  console.log('=== 1. 创建主会话并执行 Surface Replace ===')
  const main = sessions.create('main-session', { cwd: '/workspace' })
  main.append('turn/start', { turn: 1 })
  const u1 = main.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'm1', source: 'user', content: [{ type: 'text', text: '列出当前目录文件' }] },
  })
  const a1 = main.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '目录里有 README.md 和 package.json。' }] },
  })
  main.append('turn/end', { turn: 1, reason: 'completed' })

  // 步骤 2：在主线执行压缩前先 Fork 出平行分支，分支会保留原始第 1 轮并独立演进
  // 注意：fork() 返回的子会话尚未自动注册进 SessionService，需手动 attach 到磁盘存储
  console.log('\n=== 2. Fork 出平行分支并落盘 ===')
  const branch = main.fork('branch-session')
  const detachBranch = store.attach(branch)
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'm2', source: 'user', content: [{ type: 'text', text: '在分支里尝试 Rust 方案' }] },
  })
  // 分支写完后立即解除订阅，避免后续重复持有文件监听器
  detachBranch()

  // 回到主线追加摘要事件，原地遮蔽 [u1.seq, a1.seq]；
  // 原日志、人类 transcript 以及已分叉的 branch 均不受任何破坏
  main.append(
    'user/message',
    {
      turn: 2,
      step: 1,
      message: {
        role: 'user',
        id: 'sum-1',
        source: 'compaction-summary',
        content: [{ type: 'text', text: '[摘要] 已确认目录包含 README.md 与 package.json。' }],
      },
    },
    { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
  )

  // 步骤 3：写入模拟旧版 v0 会话文件（缺少 _header、seq 与 surfaceOp），并执行排他无损迁移为 v1
  console.log('\n=== 3. 模拟旧版 v0 文件无损迁移为 v1 ===')
  const legacyFile = path.join(tmpDir, 'legacy.jsonl')
  fs.writeFileSync(
    legacyFile,
    `${JSON.stringify({ role: 'user', text: '历史老对话关于 KV Cache' })}\n${JSON.stringify({ role: 'assistant', text: '已回答 KV Cache 原理' })}\n`,
    'utf8',
  )
  // 迁移器采用 flag: 'wx' 发布 legacy.v1.jsonl，源 legacy.jsonl 始终原封不动保留
  const migReport = migrateV0FileToV1(legacyFile, 'legacy')
  console.log('  迁移完成:', migReport.migratedEventCount, '条事件 | 源 v0 文件保留:', fs.existsSync(legacyFile))

  // 步骤 4：从磁盘统一加载全部 v1 会话（main / branch / legacy），验证摘要、搜索与 HTML 渲染
  console.log('\n=== 4. 跨会话全文检索 & 生成离线 HTML 回放器 ===')
  // 注意：listStoredSessionIds 仅扫描 *.v1.jsonl，因此只读旧档案 legacy.jsonl 不会被误加载
  const all = loadAllStoredSessions(store)
  for (const s of all) {
    const sum = summarizeSession(s)
    console.log(`  会话 ${sum.id}: events=${sum.eventCount}, surface=${sum.surfaceCount}, transcript=${sum.transcriptCount}`)
  }
  // 预期命中：
  // - branch-session#2 (onSurface=true)：分支仍保留原始第 1 轮回答
  // - main-session#2 (onSurface=false)：主线原回答已被 replace 遮蔽但仍可检索溯源
  // - main-session#4 (onSurface=true)：主线压缩摘要正处于当前活跃 Surface
  const hits = searchSessions(all, 'README')
  console.log(`  搜索 "README" 命中 ${hits.length} 条:`, hits.map((h) => `${h.sessionId}#${h.seq}(onSurface=${h.onSurface})`))

  // 验证自包含 HTML 生成结果长度
  const html = renderReplayHtml(all)
  console.log(`  ✅ 已生成自包含 HTML 回放页（共 ${html.length} 字节），运行 \`pnpm stage2:web\` 可在浏览器打开！`)

  // 触发插件上下文销毁，解绑所有磁盘与事件总线监听器
  ctx.dispose()
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
