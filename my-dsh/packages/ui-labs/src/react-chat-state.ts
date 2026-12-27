/**
 * React 流式对话状态机（F03）。
 *
 * 设计要点：
 * 1. 纯函数与不可变更新：每次 reduce 都返回新对象与新数组，绝不原地修改旧消息，
 *    确保 React 的浅比较（Object.is）能够准确感知状态变化并触发最小重渲染。
 * 2. 回合隔离：通过 activeTurnId 绑定当前正在流式输出的消息回合，避免迟到的分片
 *    或过期错误事件污染新一轮对话。
 */

export type ChatRole = 'user' | 'assistant' | 'system'

export type ChatMessageStatus = 'complete' | 'streaming' | 'aborted' | 'error'

export interface ChatMessage {
  readonly id: string
  readonly role: ChatRole
  readonly content: string
  readonly status: ChatMessageStatus
  readonly turnId?: string
  readonly createdAt: number
}

export interface ChatState {
  readonly messages: readonly ChatMessage[]
  readonly isStreaming: boolean
  readonly activeTurnId: string | null
  readonly error: string | null
}

export type ChatAction =
  | {
      readonly type: 'SEND_USER'
      readonly id: string
      readonly content: string
      readonly createdAt?: number
    }
  | {
      readonly type: 'START_ASSISTANT'
      readonly id: string
      readonly turnId: string
      readonly createdAt?: number
    }
  | {
      readonly type: 'APPEND_DELTA'
      readonly turnId: string
      readonly delta: string
    }
  | {
      readonly type: 'FINISH_ASSISTANT'
      readonly turnId: string
    }
  | {
      readonly type: 'SET_ERROR'
      readonly message: string
      readonly turnId?: string
    }
  | {
      readonly type: 'ABORT'
      readonly turnId?: string
    }
  | {
      readonly type: 'CLEAR'
    }

/**
 * 初始空会话状态。使用冻结对象提示调用方保持只读约定。
 */
export const initialChatState: ChatState = Object.freeze({
  messages: Object.freeze([]),
  isStreaming: false,
  activeTurnId: null,
  error: null,
})

function updateMessageByTurn(
  messages: readonly ChatMessage[],
  turnId: string,
  updater: (msg: ChatMessage) => ChatMessage,
): readonly ChatMessage[] {
  let changed = false
  const next = messages.map((msg) => {
    if (msg.role === 'assistant' && msg.turnId === turnId) {
      changed = true
      return updater(msg)
    }
    return msg
  })
  return changed ? next : messages
}

/**
 * 对话状态纯函数 reducer。
 *
 * 所有分支均保持无副作用与引用不可变；当传入过期的 turnId 时直接返回原 state 引用，
 * 便于上层 UI 跳过无意义的渲染。
 */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'SEND_USER': {
      const userMessage: ChatMessage = {
        id: action.id,
        role: 'user',
        content: action.content,
        status: 'complete',
        createdAt: action.createdAt ?? Date.now(),
      }
      return {
        ...state,
        messages: [...state.messages, userMessage],
        error: null,
      }
    }

    case 'START_ASSISTANT': {
      const assistantMessage: ChatMessage = {
        id: action.id,
        role: 'assistant',
        content: '',
        status: 'streaming',
        turnId: action.turnId,
        createdAt: action.createdAt ?? Date.now(),
      }
      return {
        messages: [...state.messages, assistantMessage],
        isStreaming: true,
        activeTurnId: action.turnId,
        error: null,
      }
    }

    case 'APPEND_DELTA': {
      if (!state.isStreaming || state.activeTurnId !== action.turnId) {
        return state
      }
      if (action.delta.length === 0) {
        return state
      }
      const nextMessages = updateMessageByTurn(state.messages, action.turnId, (msg) => ({
        ...msg,
        content: msg.content + action.delta,
      }))
      if (nextMessages === state.messages) {
        return state
      }
      return {
        ...state,
        messages: nextMessages,
      }
    }

    case 'FINISH_ASSISTANT': {
      if (state.activeTurnId !== action.turnId) {
        return state
      }
      const nextMessages = updateMessageByTurn(state.messages, action.turnId, (msg) => ({
        ...msg,
        status: 'complete',
      }))
      return {
        ...state,
        messages: nextMessages,
        isStreaming: false,
        activeTurnId: null,
      }
    }

    case 'SET_ERROR': {
      if (action.turnId !== undefined && state.activeTurnId !== action.turnId) {
        return state
      }
      const targetTurnId = action.turnId ?? state.activeTurnId
      const nextMessages =
        targetTurnId !== null
          ? updateMessageByTurn(state.messages, targetTurnId, (msg) => ({
              ...msg,
              status: 'error',
            }))
          : state.messages
      return {
        ...state,
        messages: nextMessages,
        isStreaming: false,
        activeTurnId: null,
        error: action.message,
      }
    }

    case 'ABORT': {
      if (!state.isStreaming || state.activeTurnId === null) {
        return state
      }
      if (action.turnId !== undefined && state.activeTurnId !== action.turnId) {
        return state
      }
      const nextMessages = updateMessageByTurn(state.messages, state.activeTurnId, (msg) => ({
        ...msg,
        status: 'aborted',
      }))
      return {
        ...state,
        messages: nextMessages,
        isStreaming: false,
        activeTurnId: null,
      }
    }

    case 'CLEAR': {
      return {
        messages: [],
        isStreaming: false,
        activeTurnId: null,
        error: null,
      }
    }
  }
}
