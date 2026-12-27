import { describe, expect, it } from 'vitest'
import {
  appendTrajectoryEvent,
  canSendPrompt,
  chatReducer,
  createInitialStudioState,
  createTurnIds,
  getSlotsByArea,
  switchStudioView,
} from './studio-state.ts'

describe('@my-dsh/web dual-view state & ui-slots', () => {
  it('keeps ui-chat and ui-trajectory isolated with unread badge semantics', () => {
    let state = createInitialStudioState()
    expect(state.activeView).toBe('chat')
    expect(state.unreadTrajectoryCount).toBe(0)

    state = appendTrajectoryEvent(state, {
      id: 't1',
      kind: 'turn:start',
      label: 'Turn #1 started',
      detail: 'hello',
      timestamp: 1000,
    })
    expect(state.trajectory).toHaveLength(1)
    expect(state.chat.messages).toHaveLength(0)
    expect(state.unreadTrajectoryCount).toBe(1)

    state = switchStudioView(state, 'trajectory')
    expect(state.activeView).toBe('trajectory')
    expect(state.unreadTrajectoryCount).toBe(0)

    state = appendTrajectoryEvent(state, {
      id: 't2',
      kind: 'turn:complete',
      label: 'Turn #1 completed',
      detail: 'done',
      timestamp: 2000,
    })
    expect(state.unreadTrajectoryCount).toBe(0)
    expect(state.trajectory).toHaveLength(2)
  })

  it('filters and orders ui-slots by area', () => {
    const state = createInitialStudioState()
    const sidebarSlots = getSlotsByArea(state.slots, 'sidebar')
    expect(sidebarSlots.map((s) => s.id)).toEqual([
      'slot-session-status',
      'slot-review-plugin',
    ])
    const footerSlots = getSlotsByArea(state.slots, 'footer')
    expect(footerSlots).toHaveLength(1)
  })

  it('enforces composer send eligibility and streaming abort transitions via chatReducer', () => {
    expect(canSendPrompt('', false)).toBe(false)
    expect(canSendPrompt('   ', false)).toBe(false)
    expect(canSendPrompt('hello', true)).toBe(false)
    expect(canSendPrompt('hello', false)).toBe(true)

    const ids = createTurnIds(1)
    let chat = createInitialStudioState().chat
    chat = chatReducer(chat, { type: 'SEND_USER', id: ids.userId, content: 'hi', createdAt: 1 })
    chat = chatReducer(chat, { type: 'START_ASSISTANT', id: ids.assistantId, turnId: ids.turnId, createdAt: 2 })
    chat = chatReducer(chat, { type: 'APPEND_DELTA', turnId: ids.turnId, delta: 'Hel' })
    expect(chat.isStreaming).toBe(true)
    expect(chat.messages[1]?.content).toBe('Hel')

    chat = chatReducer(chat, { type: 'ABORT', turnId: ids.turnId })
    expect(chat.isStreaming).toBe(false)
    expect(chat.messages[1]?.status).toBe('aborted')
  })
})
