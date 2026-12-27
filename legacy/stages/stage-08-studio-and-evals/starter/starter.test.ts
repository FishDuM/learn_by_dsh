/**
 * 阶段 8 练习验收测试（TDD Starter）：
 * 请先完成 `./conversation-projector.ts` 中的全部 TODO，再运行：
 *   pnpm test:starter -- stages/stage-08-studio-and-evals/starter/starter.test.ts
 */

import { describe, expect, it } from 'vitest'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { applyLiveChunk, projectConversation, projectFromSession } from './conversation-projector.ts'

describe('Stage 8 Starter: ConversationProjector TDD 练习', () => {
  it('applyLiveChunk 按 (turn, step) 不可变累加并在跨步时自动重置', () => {
    const d1 = applyLiveChunk(undefined, 1, 1, { type: 'reasoning-delta', index: 0, text: '思考A' })
    const d2 = applyLiveChunk(d1, 1, 1, { type: 'text-delta', index: 1, text: '正文B' })

    expect(d1.text).toBe('')
    expect(d2).toEqual({ turn: 1, step: 1, reasoning: '思考A', text: '正文B' })

    const d3 = applyLiveChunk(d2, 1, 2, { type: 'text-delta', index: 0, text: '新步骤' })
    expect(d3).toEqual({ turn: 1, step: 2, reasoning: '', text: '新步骤' })
  })

  it('将成对 tool/call 与 tool/result 原地折叠为单张 completed 卡片', () => {
    const s = new Session('proj-fold')
    s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hello' }] },
    })
    s.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'ws_read', arguments: '{"path":"a.ts"}' })
    s.append('tool/result', {
      turn: 1,
      step: 1,
      message: { role: 'tool-result', toolCallId: 'c1', toolName: 'ws_read', content: [{ type: 'text', text: 'ok' }] },
    })

    const snap = projectConversation({ sessionId: s.id, events: s.events() })
    expect(snap.nodes).toHaveLength(2)
    expect(snap.nodes[1]?.kind).toBe('tool')
    if (snap.nodes[1]?.kind === 'tool') {
      expect(snap.nodes[1].status).toBe('completed')
      expect(snap.nodes[1].output).toBe('ok')
    }
  })

  it('liveDraft 附加为 live: true 临时节点且不污染持久 lastSeq', () => {
    const s = new Session('proj-live')
    s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] },
    })
    const persistedLastSeq = s.events().at(-1)!.seq
    const draft = applyLiveChunk(undefined, 1, 1, { type: 'text-delta', index: 0, text: '正在输出...' })

    const snap = projectConversation({ sessionId: s.id, events: s.events(), liveDraft: draft, status: 'running' })
    expect(snap.lastSeq).toBe(persistedLastSeq)
    expect(snap.status).toBe('running')

    const lastNode = snap.nodes.at(-1)
    expect(lastNode?.kind).toBe('assistant')
    if (lastNode?.kind === 'assistant') {
      expect(lastNode.live).toBe(true)
      expect(lastNode.seq).toBe(persistedLastSeq + 1)
      expect(lastNode.text).toBe('正在输出...')
    }
  })

  it('正确投影 tool 错误码、compaction/summary 分隔条以及 interrupted 标记', () => {
    const s = new Session('proj-meta')
    s.append('assistant/message', {
      turn: 1,
      step: 1,
      interrupted: true,
      message: { role: 'assistant', content: [{ type: 'text', text: '一半输出' }] },
    })
    s.append('tool/call', { turn: 1, step: 2, callId: 'c_err', name: 'ws_read', arguments: '{"path":".env"}' })
    s.append('tool/result', {
      turn: 1,
      step: 2,
      error: { code: 'GUARD_DENIED', reason: '敏感文件' },
      message: {
        role: 'tool-result',
        toolCallId: 'c_err',
        toolName: 'ws_read',
        isError: true,
        content: [{ type: 'text', text: 'denied' }],
      },
    })
    s.append('compaction/summary', {
      compactionId: 'cmp_1',
      shadowedRange: { startSeq: 1, endSeq: 3 },
      shadowedSeqs: [1, 2, 3],
      estimatedTokensBefore: 500,
      estimatedTokensAfter: 120,
    })

    const snap = projectFromSession(s)
    expect(snap.nodes).toHaveLength(3)
    expect(snap.nodes[0]).toMatchObject({ kind: 'assistant', interrupted: true, text: '一半输出' })
    expect(snap.nodes[1]).toMatchObject({ kind: 'tool', status: 'error', errorCode: 'GUARD_DENIED' })
    expect(snap.nodes[2]).toMatchObject({ kind: 'compaction', compactionId: 'cmp_1', tokensBefore: 500, tokensAfter: 120 })
  })
})
