import { Box, Text, useApp, useInput } from 'ink'
import React, { useState } from 'react'

export interface TuiMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string
  readonly streaming?: boolean
}

export interface TuiPendingApproval {
  readonly id: string
  readonly toolName: string
  readonly summary: string
  readonly diff: string
}

export type TuiApprovalDecision = 'approved' | 'denied' | 'pending'

export interface TuiState {
  readonly profile: string
  readonly model: string
  readonly status: string
  readonly messages: readonly TuiMessage[]
  readonly pendingApproval: TuiPendingApproval | null
  readonly approvalDecision: TuiApprovalDecision
}

export type TuiAction =
  | { readonly type: 'APPROVE' }
  | { readonly type: 'DENY' }
  | { readonly type: 'SET_STATUS'; readonly status: string }
  | { readonly type: 'APPEND_MESSAGE'; readonly message: TuiMessage }

export interface FormattedDiffLine {
  readonly kind: 'header' | 'add' | 'remove' | 'context'
  readonly text: string
}

/**
 * Pure unified-diff line classifier for terminal rendering and unit testing.
 */
export function formatDiffLines(diff: string): readonly FormattedDiffLine[] {
  if (diff.length === 0) return []
  return diff.split('\n').map((line) => {
    if (line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++')) {
      return { kind: 'header', text: line }
    }
    if (line.startsWith('+')) {
      return { kind: 'add', text: line }
    }
    if (line.startsWith('-')) {
      return { kind: 'remove', text: line }
    }
    return { kind: 'context', text: line }
  })
}

export function createInitialTuiState(overrides?: Partial<TuiState>): TuiState {
  return {
    profile: overrides?.profile ?? 'cli',
    model: overrides?.model ?? 'deepseek-reasoner',
    status: overrides?.status ?? 'ready',
    messages: overrides?.messages ?? [],
    pendingApproval: overrides?.pendingApproval ?? null,
    approvalDecision: overrides?.approvalDecision ?? 'pending',
  }
}

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case 'APPROVE': {
      if (state.pendingApproval === null) return state
      return {
        ...state,
        approvalDecision: 'approved',
        status: `approved:${state.pendingApproval.toolName}`,
      }
    }
    case 'DENY': {
      if (state.pendingApproval === null) return state
      return {
        ...state,
        approvalDecision: 'denied',
        status: `denied:${state.pendingApproval.toolName}`,
      }
    }
    case 'SET_STATUS': {
      return {
        ...state,
        status: action.status,
      }
    }
    case 'APPEND_MESSAGE': {
      return {
        ...state,
        messages: [...state.messages, action.message],
      }
    }
  }
}

export function formatTuiSummary(state: TuiState): string {
  const streamingCount = state.messages.filter((m) => m.streaming === true).length
  const approvalPart =
    state.pendingApproval === null
      ? 'approval=none'
      : `approval=${state.approvalDecision}(${state.pendingApproval.toolName})`
  return `[dsh:${state.profile}] model=${state.model} status=${state.status} messages=${state.messages.length} streaming=${streamingCount} ${approvalPart}`
}

export interface ChatTuiAppProps {
  readonly initialState?: Partial<TuiState>
  readonly onApprove?: (approvalId: string) => void
  readonly onDeny?: (approvalId: string) => void
  readonly onQuit?: () => void
  readonly interactive?: boolean
}

function roleColor(role: TuiMessage['role']): string {
  switch (role) {
    case 'user':
      return 'cyan'
    case 'assistant':
      return 'green'
    case 'system':
      return 'yellow'
  }
}

function diffLineColor(kind: FormattedDiffLine['kind']): string | undefined {
  switch (kind) {
    case 'header':
      return 'cyan'
    case 'add':
      return 'green'
    case 'remove':
      return 'red'
    case 'context':
      return undefined
  }
}

export function ChatTuiApp({
  initialState,
  onApprove,
  onDeny,
  onQuit,
  interactive = true,
}: ChatTuiAppProps): React.ReactElement {
  const [state, setState] = useState<TuiState>(() => createInitialTuiState(initialState))
  const { exit } = useApp()

  useInput(
    (input, key) => {
      if (input === 'q' || (key.ctrl && input === 'c')) {
        onQuit?.()
        exit()
        return
      }
      if (state.pendingApproval !== null && state.approvalDecision === 'pending') {
        if (input === 'y' || input === 'Y') {
          const id = state.pendingApproval.id
          setState((prev) => tuiReducer(prev, { type: 'APPROVE' }))
          onApprove?.(id)
        } else if (input === 'n' || input === 'N') {
          const id = state.pendingApproval.id
          setState((prev) => tuiReducer(prev, { type: 'DENY' }))
          onDeny?.(id)
        }
      }
    },
    { isActive: interactive },
  )

  const diffLines = state.pendingApproval ? formatDiffLines(state.pendingApproval.diff) : []

  return (
    <Box flexDirection="column" paddingX={1} paddingY={0}>
      <Box borderStyle="round" borderColor="cyan" paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">
          dsh TUI ({state.profile})
        </Text>
        <Text dimColor>{state.model}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {state.messages.length === 0 ? (
          <Text dimColor>No messages yet.</Text>
        ) : (
          state.messages.map((msg) => (
            <Box key={msg.id} flexDirection="column" marginBottom={1}>
              <Box>
                <Text bold color={roleColor(msg.role)}>
                  {msg.role.toUpperCase()}
                </Text>
                {msg.streaming ? <Text color="yellow"> [streaming...]</Text> : null}
              </Box>
              <Text>{msg.content}</Text>
            </Box>
          ))
        )}
      </Box>

      {state.pendingApproval !== null ? (
        <Box flexDirection="column" borderStyle="single" borderColor="yellow" paddingX={1} marginTop={1}>
          <Text bold color="yellow">
            Approval required: {state.pendingApproval.toolName} — {state.pendingApproval.summary}
          </Text>
          {diffLines.length > 0 ? (
            <Box flexDirection="column" marginTop={1}>
              {diffLines.map((line, index) => (
                <Text key={index} color={diffLineColor(line.kind)} dimColor={line.kind === 'context'}>
                  {line.text}
                </Text>
              ))}
            </Box>
          ) : null}
          <Box marginTop={1}>
            {state.approvalDecision === 'pending' ? (
              <Text bold>
                [<Text color="green">y</Text>] Approve  [<Text color="red">n</Text>] Deny  [<Text dimColor>q</Text>] Quit
              </Text>
            ) : (
              <Text color={state.approvalDecision === 'approved' ? 'green' : 'red'}>
                Decision: {state.approvalDecision}
              </Text>
            )}
          </Box>
        </Box>
      ) : null}

      <Box marginTop={1} justifyContent="space-between">
        <Text dimColor>{formatTuiSummary(state)}</Text>
        <Text dimColor>q: quit</Text>
      </Box>
    </Box>
  )
}
