/**
 * 阶段 2 大作业单元测试：Session TimeMachine 核心不变式验收
 *
 * 覆盖 5 大关键契约：
 * 1. 事件不可变（deepFreeze）与 `deriveMessages()` 纯函数投影
 * 2. `surfaceOp: replace` 无损遮蔽（`surfaceGeneration` 递增且 `transcript()` 完整保留原始消息）
 * 3. `fork()` 谱系与 `session/end-seed` 界碑 + JSONL 崩溃尾部自动修复（`turn/end interrupted`）
 * 4. `v0 -> v1` 无损迁移、源档案只读保留以及 `flag: 'wx'` 排他发布防覆盖
 * 5. 跨会话全文检索（`onSurface` 标记）、摘要统计、Markdown 导出及真实本地 HTTP 回放端点
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { migrateV0FileToV1, migrateV0RecordsToV1Events } from './format-migration.ts'
import { exportSessionTimelineMarkdown, searchSessions, summarizeSession } from './search-index.ts'
import { createSessionPlugin, JsonlSessionStore, Session, type SessionService } from './session-engine.ts'
import { createReplayServer, renderReplayHtml } from './web-replay-server.ts'

describe('Stage 2 Capstone: Session TimeMachine', () => {
  // 不变式 1：仅追加事件在入库后被深冻结，deriveMessages 仅投影消息类事件而跳过 turn/* 控制流事件
  it('追加事件不可变，deriveMessages 准确投影模型历史', () => {
    // Arrange：构造一个干净会话并按顺序追加完整单轮生命周期事件
    const s = new Session('s1')
    // turn/start 与 turn/end 属于纯控制流事件，不携带 surfaceOp，因此不会进入模型历史
    s.append('turn/start', { turn: 1 })
    s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] },
    })
    s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    })
    s.append('turn/end', { turn: 1, reason: 'completed' })

    // Act：通过纯函数派生发给模型的消息历史
    const msgs = s.deriveMessages()

    // Assert：只包含 user/assistant 两条消息（长度 2 而非 4），
    // 且原始日志中的事件对象已被 deepFreeze 递归冻结，防止下游意外原地修改
    expect(msgs).toHaveLength(2)
    expect(msgs[0]?.role).toBe('user')
    expect(msgs[1]?.role).toBe('assistant')
    expect(Object.isFrozen(s.events()[0])).toBe(true)
  })

  // 不变式 2：replace 压缩仅改变模型可见 Surface 与 surfaceGeneration，绝不污染人类 transcript
  it('surfaceOp replace 遮蔽模型视图但不破坏原始 transcript', () => {
    // Arrange：准备两轮对话（old-q / old-a / new-q）
    const s = new Session('s2')
    const u1 = s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'old-q' }] },
    })
    const a1 = s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'old-a' }] },
    })
    s.append('user/message', {
      turn: 2,
      step: 1,
      message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: 'new-q' }] },
    })

    // Act：追加一条携带 replace 标记的压缩摘要，遮蔽第 1 轮的 [u1, a1] 区间
    // 注意：replace 仍作为新事件追加在日志尾部，绝不物理删除旧事件
    s.append(
      'user/message',
      {
        turn: 2,
        step: 1,
        message: { role: 'user', id: 'sum', source: 'compaction-summary', content: [{ type: 'text', text: 'summary' }] },
      },
      { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
    )

    // Assert：
    // 1. surfaceGeneration 递增为 1（用于通知上游重建系统提示词）
    // 2. deriveMessages() 只暴露 [summary, new-q]，实现模型上下文瘦身
    // 3. transcript() 只取 op==='append' 的原始消息，完整保留 [old-q, old-a, new-q]
    expect(s.surfaceGeneration).toBe(1)
    expect(s.deriveMessages().map((m) => (m.content[0] as { text: string }).text)).toEqual(['summary', 'new-q'])
    expect(s.transcript().map((m) => (m.content[0] as { text: string }).text)).toEqual(['old-q', 'old-a', 'new-q'])
  })

  // 不变式 3：fork 写入父子血缘与 session/end-seed；重新打开未闭合轮次时自动补齐 turn/end(interrupted) 与 end-seed
  it('支持会话 Fork 与 JSONL 持久化崩溃修复', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-test-s2-'))
    try {
      // Arrange：挂载持久化插件，创建 parent 并模拟在 turn/start 后崩溃（未写入 turn/end）
      const ctx = new MiniContext('test')
      ctx.plugin(createSessionPlugin(tmpDir))
      const sessions = ctx.getService<SessionService>('sessions')
      const store = ctx.getService<JsonlSessionStore>('sessionStore')

      const parent = sessions.create('parent')
      parent.append('turn/start', { turn: 1 })
      parent.append('user/message', {
        turn: 1,
        step: 1,
        message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'crash me' }] },
      })

      // Act 1 & Assert 1：验证 fork 子会话记录父会话 ID 且携带继承界碑
      // session/end-seed 用于区分继承前缀与子会话自己的新事件
      const child = parent.fork('child')
      expect(child.meta.parentSessionId).toBe('parent')
      expect(child.events().some((e) => e.type === 'session/end-seed')).toBe(true)

      // Act 2：模拟进程重启，从磁盘重新 open 未闭合的 parent 会话
      const reopened = store.open('parent')
      const lastTwo = reopened.events().slice(-2)

      // Assert 2：尾部自动纯追加了 interrupted 的 turn/end 与 session/end-seed
      // 保证后续轮次状态机与压缩锁不会因崩溃残留半截状态而错乱
      expect(lastTwo[0]?.type).toBe('turn/end')
      expect((lastTwo[0]?.data as { reason: string }).reason).toBe('interrupted')
      expect(lastTwo[1]?.type).toBe('session/end-seed')

      // 释放插件作用域，解绑磁盘监听器
      ctx.dispose()
    } finally {
      // 无论断言成功与否都清理临时测试目录
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // 不变式 4：纯函数迁移以 session/end-seed 收尾；磁盘迁移保留源 v0 文件并因 flag: 'wx' 拒绝二次覆盖
  it('支持 v0 -> v1 无损迁移且绝不破坏源 v0 文件（排他发布）', () => {
    // Arrange & Act 1：验证内存态纯函数转换在末尾生成界碑
    const { events } = migrateV0RecordsToV1Events([
      { role: 'system', text: 'sys' },
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'yo' },
    ])
    // Assert 1
    expect(events.at(-1)?.type).toBe('session/end-seed')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-mig-'))
    try {
      // Arrange 2：写入旧版 v0 文件
      const src = path.join(tmpDir, 'old.jsonl')
      fs.writeFileSync(src, `${JSON.stringify({ role: 'user', text: 'legacy-msg' })}\n`, 'utf8')

      // Act 2：执行首次迁移
      const report = migrateV0FileToV1(src, 'old')

      // Assert 2：源 v0 档案完好保留，新 v1 文件已发布，且再次执行必抛错（防止静默覆盖）
      expect(fs.existsSync(src)).toBe(true)
      expect(fs.existsSync(report.targetPath)).toBe(true)
      expect(() => migrateV0FileToV1(src, 'old')).toThrow()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // 不变式 5：搜索大小写不敏感且精准返回 onSurface；摘要/Markdown/HTML 均包含核心内容；HTTP /api/sessions 返回有效 JSON
  it('支持跨会话全文检索、摘要统计与本地 Web 回放端点', async () => {
    // Arrange：构造含混合大小写英文关键词的测试会话
    const s1 = new Session('alpha')
    s1.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '深入理解 Event Sourcing' }] },
    })

    // Act & Assert 1：验证检索大小写不敏感、onSurface 精确标记、摘要统计、Markdown 与 HTML 输出
    const hits = searchSessions([s1], 'event sourcing')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.onSurface).toBe(true)
    expect(summarizeSession(s1).eventCount).toBe(1)
    expect(exportSessionTimelineMarkdown(s1)).toContain('Session TimeMachine')

    // 自包含 HTML 必须同时包含应用标题与会话 ID
    const html = renderReplayHtml([s1])
    expect(html).toContain('Session TimeMachine')
    expect(html).toContain('alpha')

    // Act & Assert 2：启动临时随机端口（port=0 避免 CI 端口冲突）的真实 HTTP 服务并请求 /api/sessions
    const server = createReplayServer(() => [s1])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const res = await fetch(`http://127.0.0.1:${port}/api/sessions`)
      // 验证 JSON API 返回 200 且首条会话 ID 与内存一致
      expect(res.status).toBe(200)
      const data = (await res.json()) as Array<{ id: string }>
      expect(data[0]?.id).toBe('alpha')
    } finally {
      // 确保关闭 HTTP 服务句柄，避免测试进程挂起
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
