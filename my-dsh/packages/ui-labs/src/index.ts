export {
  chatReducer,
  initialChatState,
  type ChatAction,
  type ChatMessage,
  type ChatMessageStatus,
  type ChatRole,
  type ChatState,
} from './react-chat-state.ts'

export {
  TerminalSessionBridge,
  createTerminalGrid,
  parseAnsiSegments,
  stripAnsi,
  type AnsiSegment,
  type CursorPosition,
  type ResizeEvent,
  type TerminalGrid,
  type TerminalSessionBridgeOptions,
  type TerminalSize,
} from './tui-and-pty.ts'

export {
  ALLOWED_IPC_CHANNELS,
  DesktopHostLifecycle,
  InvalidLifecycleTransitionError,
  UnauthorizedIpcChannelError,
  createTypedPreloadBridge,
  type HostLifecycleState,
  type IpcChannel,
  type IpcChannelMap,
  type IpcTransport,
  type LifecycleTransitionEvent,
  type TypedPreloadBridge,
} from './electron-ipc.ts'

export {
  findFirstUserFrame,
  parseGitObjectHeader,
  parseStackTraceFrames,
  readRealGitObject,
  type GitObjectType,
  type ParsedGitObject,
  type StackFrame,
} from './git-debug-tdd.ts'
