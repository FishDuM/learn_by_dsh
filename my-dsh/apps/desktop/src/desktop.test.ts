import { describe, expect, it } from 'vitest'
import {
  DesktopHostCoordinator,
  resolveDesktopProfilePath,
  type HostChildHandle,
  type HostIpcMessage,
} from './desktop-host.ts'
import {
  DESKTOP_SECURITY_FLAGS,
  createMainProcessBlueprint,
  isAllowedNavigationOrigin,
} from './main.ts'
import {
  ALLOWED_IPC_CHANNELS,
  UnauthorizedIpcChannelError,
  exposeDesktopApi,
} from './preload.ts'

function createFakeChild(port: number, failOnBoot = false): {
  readonly handle: HostChildHandle
  readonly sent: HostIpcMessage[]
  emit: (msg: HostIpcMessage) => void
  readonly closed: () => boolean
} {
  const sent: HostIpcMessage[] = []
  let listener: ((msg: HostIpcMessage) => void) | null = null
  let isClosed = false

  const handle: HostChildHandle = {
    pid: 4242,
    send(message) {
      sent.push(message)
      if (message.type === 'boot-inject' && listener !== null) {
        queueMicrotask(() => {
          if (failOnBoot) {
            listener?.({ type: 'fatal', reason: 'boot crash' })
          } else {
            listener?.({ type: 'ready', host: '127.0.0.1', port, pid: 4242 })
          }
        })
      }
    },
    onMessage(fn) {
      listener = fn
    },
    async close() {
      isClosed = true
    },
  }

  return {
    handle,
    sent,
    emit: (msg) => listener?.(msg),
    closed: () => isClosed,
  }
}

describe('@my-dsh/desktop security & origin guard', () => {
  it('enforces sandbox, contextIsolation, and nodeIntegration=false', () => {
    expect(DESKTOP_SECURITY_FLAGS).toEqual({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    })

    const blueprint = createMainProcessBlueprint({ preloadPath: '/abs/preload.js' })
    expect(blueprint.windowOptions.webPreferences.sandbox).toBe(true)
    expect(blueprint.windowOptions.webPreferences.contextIsolation).toBe(true)
    expect(blueprint.windowOptions.webPreferences.nodeIntegration).toBe(false)
    expect(blueprint.windowOptions.webPreferences.preload).toBe('/abs/preload.js')
  })

  it('guards navigation origins against untrusted URLs and dangerous schemes', () => {
    expect(isAllowedNavigationOrigin('http://127.0.0.1:45123/studio')).toBe(true)
    expect(isAllowedNavigationOrigin('http://localhost:5173/')).toBe(true)
    expect(isAllowedNavigationOrigin('app://dsh-desktop/index.html')).toBe(true)
    expect(isAllowedNavigationOrigin('https://evil.example.com/')).toBe(false)
    expect(isAllowedNavigationOrigin('javascript:alert(1)')).toBe(false)
    expect(isAllowedNavigationOrigin('data:text/html,<h1>x</h1>')).toBe(false)
    expect(isAllowedNavigationOrigin('file:///etc/passwd')).toBe(false)
    expect(isAllowedNavigationOrigin('not-a-url')).toBe(false)
  })
})

describe('@my-dsh/desktop whitelisted preload bridge', () => {
  it('exposes typed API via contextBridge and blocks unauthorized channels', async () => {
    const exposed = new Map<string, unknown>()
    const calls: string[] = []

    const api = exposeDesktopApi(
      {
        exposeInMainWorld(key, value) {
          exposed.set(key, value)
        },
      },
      {
        async invoke(channel, payload) {
          calls.push(channel)
          return { key: String((payload as { key: string }).key), value: 'ok' }
        },
      },
    )

    expect(exposed.get('dshDesktop')).toBe(api)
    expect(api.allowedChannels).toEqual(ALLOWED_IPC_CHANNELS)

    const result = await api.invoke('config:get', { key: 'model.name' })
    expect(result).toEqual({ key: 'model.name', value: 'ok' })
    expect(calls).toEqual(['config:get'])

    await expect(api.invokeUnsafe('fs:read', { path: '/etc/passwd' })).rejects.toBeInstanceOf(
      UnauthorizedIpcChannelError,
    )
    await expect(api.invokeUnsafe('toString', {})).rejects.toBeInstanceOf(
      UnauthorizedIpcChannelError,
    )
  })
})

describe('@my-dsh/desktop DesktopHostCoordinator lifecycle', () => {
  it('runs boot-inject -> ready (listen(0)) -> graceful shutdown', async () => {
    const profilePath = resolveDesktopProfilePath('/tmp/home', 'desktop work/1')
    expect(profilePath).toBe('/tmp/home/.my-dsh/profiles/desktop_work_1')

    const child = createFakeChild(54321)
    const coordinator = new DesktopHostCoordinator({
      profilePath,
      spawn: () => child.handle,
    })

    expect(coordinator.getState()).toBe('idle')
    const endpoint = await coordinator.start()
    expect(endpoint).toEqual({ host: '127.0.0.1', port: 54321 })
    expect(coordinator.getState()).toBe('ready')
    expect(coordinator.getPort()).toBe(54321)
    expect(child.sent[0]).toEqual({
      type: 'boot-inject',
      profilePath,
      listenHost: '127.0.0.1',
      listenPort: 0,
    })

    await coordinator.shutdown()
    expect(coordinator.getState()).toBe('stopped')
    expect(coordinator.getPort()).toBeNull()
    expect(child.closed()).toBe(true)
    expect(child.sent[1]).toEqual({ type: 'shutdown' })
  })

  it('transitions to fatal and supports bounded restart', async () => {
    let attempt = 0
    const children: ReturnType<typeof createFakeChild>[] = []

    const coordinator = new DesktopHostCoordinator({
      maxRestarts: 1,
      spawn: () => {
        attempt += 1
        const c = createFakeChild(60000 + attempt)
        children.push(c)
        return c.handle
      },
    })

    await coordinator.start()
    children[0]?.emit({ type: 'fatal', reason: 'unexpected exit' })
    expect(coordinator.getState()).toBe('fatal')
    expect(coordinator.getPort()).toBeNull()

    const restarted = await coordinator.restart()
    expect(restarted).toEqual({ host: '127.0.0.1', port: 60002 })
    expect(coordinator.getState()).toBe('ready')
    expect(coordinator.getRestartCount()).toBe(1)

    await expect(coordinator.restart()).rejects.toThrow(/exceeded maxRestarts/)
    await coordinator.shutdown()
    expect(coordinator.getState()).toBe('stopped')
  })
})
