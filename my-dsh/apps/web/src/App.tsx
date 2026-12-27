import React, { useEffect, useRef, useState } from 'react'
import {
  appendTrajectoryEvent,
  canSendPrompt,
  chatReducer,
  createInitialStudioState,
  createTurnIds,
  getSlotsByArea,
  switchStudioView,
  type SlotContribution,
  type StudioState,
} from './studio-state.ts'

function SlotPanelRenderer({
  slots,
  area,
}: {
  readonly slots: readonly SlotContribution[]
  readonly area: 'header' | 'sidebar' | 'footer'
}): React.ReactElement | null {
  const areaSlots = getSlotsByArea(slots, area)
  if (areaSlots.length === 0) return null

  if (area === 'footer') {
    return (
      <>
        {areaSlots.map((slot) => (
          <span key={slot.id}>{slot.summary}</span>
        ))}
      </>
    )
  }

  return (
    <>
      {areaSlots.map((slot) => (
        <article key={slot.id} className="slot-card" data-slot-id={slot.id}>
          <h3 className="slot-title">{slot.title}</h3>
          <p className="slot-body">{slot.summary}</p>
        </article>
      ))}
    </>
  )
}

export function App(): React.ReactElement {
  const [studio, setStudio] = useState<StudioState>(() => createInitialStudioState())
  const sequenceRef = useRef(1)
  const abortControllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
    }
  }, [])

  const handleStop = (): void => {
    const controller = abortControllerRef.current
    if (controller !== null) {
      controller.abort()
      abortControllerRef.current = null
    }
  }

  const handleSend = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canSendPrompt(studio.draftPrompt, studio.chat.isStreaming)) {
      return
    }

    const promptText = studio.draftPrompt.trim()
    const seq = sequenceRef.current++
    const { userId, assistantId, turnId } = createTurnIds(seq)
    const now = Date.now()

    const controller = new AbortController()
    abortControllerRef.current = controller

    setStudio((prev) => {
      const afterUser = chatReducer(prev.chat, {
        type: 'SEND_USER',
        id: userId,
        content: promptText,
        createdAt: now,
      })
      const afterStart = chatReducer(afterUser, {
        type: 'START_ASSISTANT',
        id: assistantId,
        turnId,
        createdAt: now,
      })
      return appendTrajectoryEvent(
        {
          ...prev,
          draftPrompt: '',
          chat: afterStart,
        },
        {
          id: `traj-start-${seq}`,
          kind: 'turn:start',
          label: `Turn #${seq} started`,
          detail: promptText,
          timestamp: now,
        },
      )
    })

    const chunks = [
      'Acknowledged: ',
      `"${promptText}". `,
      'Streaming via isolated ui-chat reducer ',
      'while ui-trajectory records lifecycle events.',
    ]

    let idx = 0
    const timer = window.setInterval(() => {
      if (controller.signal.aborted) {
        window.clearInterval(timer)
        return
      }
      const chunk = chunks[idx++]
      if (chunk !== undefined) {
        setStudio((prev) => ({
          ...prev,
          chat: chatReducer(prev.chat, {
            type: 'APPEND_DELTA',
            turnId,
            delta: chunk,
          }),
        }))
        return
      }

      window.clearInterval(timer)
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
      setStudio((prev) =>
        appendTrajectoryEvent(
          {
            ...prev,
            chat: chatReducer(prev.chat, {
              type: 'FINISH_ASSISTANT',
              turnId,
            }),
          },
          {
            id: `traj-done-${seq}`,
            kind: 'turn:complete',
            label: `Turn #${seq} completed`,
            detail: `${chunks.length} streamed chunks`,
            timestamp: Date.now(),
          },
        ),
      )
    }, 120)

    controller.signal.addEventListener(
      'abort',
      () => {
        window.clearInterval(timer)
        setStudio((prev) =>
          appendTrajectoryEvent(
            {
              ...prev,
              chat: chatReducer(prev.chat, {
                type: 'ABORT',
                turnId,
              }),
            },
            {
              id: `traj-abort-${seq}`,
              kind: 'turn:abort',
              label: `Turn #${seq} aborted`,
              detail: 'Stopped by user via AbortController',
              timestamp: Date.now(),
            },
          ),
        )
      },
      { once: true },
    )
  }

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <div className="brand-group">
          <h1 className="brand-title">dsh Studio</h1>
          <span className="brand-tag">warm-editorial</span>
        </div>

        <nav className="view-tabs" aria-label="Workspace views">
          <button
            type="button"
            className={`tab-button ${studio.activeView === 'chat' ? 'active' : ''}`}
            onClick={() => setStudio((prev) => switchStudioView(prev, 'chat'))}
          >
            ui-chat
          </button>
          <button
            type="button"
            className={`tab-button ${studio.activeView === 'trajectory' ? 'active' : ''}`}
            onClick={() => setStudio((prev) => switchStudioView(prev, 'trajectory'))}
          >
            ui-trajectory
            {studio.unreadTrajectoryCount > 0 ? (
              <span className="unread-badge" aria-label={`${studio.unreadTrajectoryCount} unread trajectory events`}>
                {studio.unreadTrajectoryCount}
              </span>
            ) : null}
          </button>
        </nav>

        <button
          type="button"
          className="sidebar-toggle"
          onClick={() => setStudio((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen }))}
        >
          {studio.sidebarOpen ? 'Hide Sidebar' : 'Show Sidebar'}
        </button>
      </header>

      <div className={`studio-body ${studio.sidebarOpen ? '' : 'sidebar-closed'}`}>
        <main className="main-pane">
          {studio.activeView === 'chat' ? (
            <section className="view-panel" aria-label="Chat view">
              {studio.chat.messages.length === 0 ? (
                <article className="message-card role-assistant">
                  <div className="message-meta">
                    <span>system</span>
                    <span className="status-pill">ready</span>
                  </div>
                  <p className="message-content">
                    Send a prompt below to stream a response in ui-chat. Switch to ui-trajectory to inspect lifecycle events.
                  </p>
                </article>
              ) : (
                studio.chat.messages.map((msg) => (
                  <article
                    key={msg.id}
                    className={`message-card role-${msg.role} status-${msg.status}`}
                  >
                    <div className="message-meta">
                      <span>{msg.role}</span>
                      <span className={`status-pill ${msg.status}`}>{msg.status}</span>
                    </div>
                    <p className="message-content">{msg.content || '…'}</p>
                  </article>
                ))
              )}
            </section>
          ) : (
            <section className="view-panel" aria-label="Trajectory view">
              {studio.trajectory.length === 0 ? (
                <article className="trajectory-item">
                  <div className="trajectory-head">
                    <span className="trajectory-kind">idle</span>
                    <span className="trajectory-time">0 events</span>
                  </div>
                  <p className="slot-body">No trajectory events recorded yet.</p>
                </article>
              ) : (
                studio.trajectory.map((item) => (
                  <article key={item.id} className="trajectory-item">
                    <div className="trajectory-head">
                      <span className="trajectory-kind">{item.kind}</span>
                      <span className="trajectory-time">
                        {new Date(item.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <strong>{item.label}</strong>
                    <span className="slot-body">{item.detail}</span>
                  </article>
                ))
              )}
            </section>
          )}

          <form className="composer-form" onSubmit={handleSend}>
            <textarea
              className="composer-input"
              placeholder="Write a prompt for dsh..."
              value={studio.draftPrompt}
              onChange={(e) => {
                const value = e.target.value
                setStudio((prev) => ({ ...prev, draftPrompt: value }))
              }}
            />
            <div className="composer-actions">
              <span className="composer-hint">
                {studio.chat.isStreaming
                  ? `Streaming turn ${studio.chat.activeTurnId ?? ''}…`
                  : `${studio.chat.messages.length} messages • ${studio.trajectory.length} trajectory events`}
              </span>
              <div className="composer-buttons">
                {studio.chat.isStreaming ? (
                  <button type="button" className="btn-stop" onClick={handleStop}>
                    Stop
                  </button>
                ) : null}
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!canSendPrompt(studio.draftPrompt, studio.chat.isStreaming)}
                >
                  Send
                </button>
              </div>
            </div>
          </form>
        </main>

        {studio.sidebarOpen ? (
          <aside className="studio-sidebar" aria-label="Plugin slots sidebar">
            <h2 className="sidebar-heading">Plugin Slots</h2>
            <SlotPanelRenderer slots={studio.slots} area="sidebar" />
          </aside>
        ) : null}
      </div>

      <footer className="studio-footer">
        <SlotPanelRenderer slots={studio.slots} area="footer" />
        <span>status={studio.chat.isStreaming ? 'streaming' : 'idle'}</span>
      </footer>
    </div>
  )
}
