import {
  chatReducer,
  initialChatState,
  type ChatState,
} from '../../../packages/ui-labs/src/react-chat-state.ts'

export { chatReducer, initialChatState, type ChatState }

export type StudioView = 'chat' | 'trajectory'

export type SlotArea = 'header' | 'sidebar' | 'footer'

export interface SlotContribution {
  readonly id: string
  readonly area: SlotArea
  readonly title: string
  readonly summary: string
  readonly order: number
}

export interface TrajectoryEvent {
  readonly id: string
  readonly kind: 'turn:start' | 'tool:call' | 'turn:complete' | 'turn:abort'
  readonly label: string
  readonly detail: string
  readonly timestamp: number
}

export interface StudioState {
  readonly activeView: StudioView
  readonly sidebarOpen: boolean
  readonly draftPrompt: string
  readonly chat: ChatState
  readonly trajectory: readonly TrajectoryEvent[]
  readonly unreadTrajectoryCount: number
  readonly slots: readonly SlotContribution[]
}

export const defaultSlots: readonly SlotContribution[] = [
  {
    id: 'slot-session-status',
    area: 'sidebar',
    title: 'ui-slots:session',
    summary: 'Warm Editorial workbench isolated from trajectory state.',
    order: 10,
  },
  {
    id: 'slot-review-plugin',
    area: 'sidebar',
    title: 'ui-slots:review',
    summary: 'Unified diff approval bridge ready for tool-call interception.',
    order: 20,
  },
  {
    id: 'slot-footer-telemetry',
    area: 'footer',
    title: 'ui-slots:telemetry',
    summary: 'profile=web • views=ui-chat,ui-trajectory',
    order: 10,
  },
]

export function getSlotsByArea(
  slots: readonly SlotContribution[],
  area: SlotArea,
): readonly SlotContribution[] {
  return [...slots].filter((slot) => slot.area === area).sort((a, b) => a.order - b.order)
}

export function createInitialStudioState(): StudioState {
  return {
    activeView: 'chat',
    sidebarOpen: true,
    draftPrompt: '',
    chat: initialChatState,
    trajectory: [],
    unreadTrajectoryCount: 0,
    slots: defaultSlots,
  }
}

export function switchStudioView(state: StudioState, nextView: StudioView): StudioState {
  if (state.activeView === nextView) {
    return state
  }
  return {
    ...state,
    activeView: nextView,
    unreadTrajectoryCount: nextView === 'trajectory' ? 0 : state.unreadTrajectoryCount,
  }
}

export function appendTrajectoryEvent(state: StudioState, event: TrajectoryEvent): StudioState {
  const shouldIncrementUnread = state.activeView !== 'trajectory'
  return {
    ...state,
    trajectory: [...state.trajectory, event],
    unreadTrajectoryCount: shouldIncrementUnread
      ? state.unreadTrajectoryCount + 1
      : state.unreadTrajectoryCount,
  }
}

export function canSendPrompt(draftPrompt: string, isStreaming: boolean): boolean {
  return !isStreaming && draftPrompt.trim().length > 0
}

export function createTurnIds(sequence: number): {
  readonly userId: string
  readonly assistantId: string
  readonly turnId: string
} {
  return {
    userId: `user-${sequence}`,
    assistantId: `assistant-${sequence}`,
    turnId: `turn-${sequence}`,
  }
}
