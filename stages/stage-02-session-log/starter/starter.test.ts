import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { JsonlSessionStore, Session, isSurfaceEligible } from './session-engine.ts'

describe('Stage 2 Starter：事件溯源会话引擎', () => {
  it('append 应保证 seq 连续、深冻结且拒绝非消息事件携带 surfaceOp', () => {
    expect(isSurfaceEligible('user/message')).toBe(true)
    expect(isSurfaceEligible('turn/start')).toBe(false)

    const session = new Session('s1')
    const ev = session.append('user/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'user',
        id: 'u1',
        source: 'user',
        content: [{ type: 'text', text: '你好' }],
      },
    })

    expect(ev.seq).toBe(0)
    expect(Object.isFrozen(ev)).toBe(true)
    expect(Object.isFrozen(ev.data.message.content)).toBe(true)
    expect(() =>
      session.append('turn/start', { turn: 1 }, { op: 'append' }),
    ).toThrow()
  })

  it('surface replace 应遮蔽模型视图但完整保留 transcript', () => {
    const session = new Session('s2')
    const e0 = session.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '旧问题' }] },
    })
    const e1 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] },
    })
    session.append(
      'user/message',
      {
        turn: 2,
        step: 1,
        message: {
          role: 'user',
          id: 'sum1',
          source: 'compaction-summary',
          content: [{ type: 'text', text: '历史摘要' }],
        },
      },
      { op: 'replace', startSeq: e0.seq, endSeq: e1.seq },
    )

    expect(session.surfaceGeneration).toBe(1)
    expect(session.deriveMessages()).toHaveLength(1)
    expect(session.deriveMessages()[0]?.content[0]).toEqual({ type: 'text', text: '历史摘要' })
    expect(session.transcript()).toHaveLength(2)
  })

  it('fork 应继承前缀、递增 delegationDepth 并追加 inherited 界碑', () => {
    const parent = new Session('parent', { cwd: '/repo', delegationDepth: 0 })
    parent.append('turn/start', { turn: 1 })
    parent.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '父任务' }] },
    })

    const child = parent.fork('child')
    expect(child.meta.parentSessionId).toBe('parent')
    expect(child.meta.delegationDepth).toBe(1)
    expect(child.events().at(-1)?.type).toBe('session/end-seed')
    expect(child.currentTurnNumber()).toBe(1)
  })

  it('JsonlSessionStore 应在恢复时自动修复未闭合的 turn/start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s2-starter-'))
    try {
      const store = new JsonlSessionStore(dir)
      const session = new Session('crash-test')
      const detach = store.attach(session)
      session.append('turn/start', { turn: 1 })
      detach()

      const recovered = store.open('crash-test')
      const events = recovered.events()
      expect(
        events.some(
          (e) => e.type === 'turn/end' && (e.data as { reason?: string }).reason === 'interrupted',
        ),
      ).toBe(true)
      expect(events.at(-1)?.type).toBe('session/end-seed')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
