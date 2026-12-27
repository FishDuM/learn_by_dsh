import {
  ALLOWED_IPC_CHANNELS,
  UnauthorizedIpcChannelError,
  createTypedPreloadBridge,
  type IpcChannel,
  type IpcChannelMap,
  type IpcTransport,
  type TypedPreloadBridge,
} from '../../../packages/ui-labs/src/index.ts'

export {
  ALLOWED_IPC_CHANNELS,
  UnauthorizedIpcChannelError,
  type IpcChannel,
  type IpcChannelMap,
  type IpcTransport,
  type TypedPreloadBridge,
}

export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void
}

export interface DesktopPreloadApi {
  readonly allowedChannels: readonly IpcChannel[]
  readonly invoke: TypedPreloadBridge['invoke']
  readonly invokeUnsafe: TypedPreloadBridge['invokeUnsafe']
}

export function createDesktopPreloadBridge(transport: IpcTransport): DesktopPreloadApi {
  const bridge = createTypedPreloadBridge(transport)
  return Object.freeze({
    allowedChannels: bridge.allowedChannels,
    invoke: bridge.invoke,
    invokeUnsafe: bridge.invokeUnsafe,
  })
}

export function exposeDesktopApi(
  contextBridge: ContextBridgeLike,
  transport: IpcTransport,
  apiKey = 'dshDesktop',
): DesktopPreloadApi {
  const api = createDesktopPreloadBridge(transport)
  contextBridge.exposeInMainWorld(apiKey, api)
  return api
}
