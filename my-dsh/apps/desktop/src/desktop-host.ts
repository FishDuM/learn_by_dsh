import os from 'node:os'
import path from 'node:path'
import {
  DesktopHostLifecycle,
  InvalidLifecycleTransitionError,
  type HostLifecycleState,
  type LifecycleTransitionEvent,
} from '../../../packages/ui-labs/src/index.ts'

export {
  InvalidLifecycleTransitionError,
  type HostLifecycleState,
  type LifecycleTransitionEvent,
}

export type HostIpcMessage =
  | {
      readonly type: 'boot-inject'
      readonly profilePath: string
      readonly listenHost: '127.0.0.1'
      readonly listenPort: 0
    }
  | {
      readonly type: 'ready'
      readonly host: '127.0.0.1'
      readonly port: number
      readonly pid: number
    }
  | {
      readonly type: 'fatal'
      readonly reason: string
    }
  | {
      readonly type: 'shutdown'
    }

export interface HostChildHandle {
  readonly pid: number
  send(message: HostIpcMessage): void
  onMessage(listener: (message: HostIpcMessage) => void): void
  close(): Promise<void>
}

export type HostProcessSpawner = (profilePath: string) => HostChildHandle

export interface DesktopHostCoordinatorOptions {
  readonly spawn: HostProcessSpawner
  readonly profilePath?: string
  readonly maxRestarts?: number
}

/**
 * Resolves an isolated per-desktop profile directory so desktop state never
 * collides with CLI or Web profiles.
 */
export function resolveDesktopProfilePath(
  baseDir: string = os.homedir(),
  profileName = 'desktop-default',
): string {
  const sanitized = profileName.replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(baseDir, '.my-dsh', 'profiles', sanitized)
}

/**
 * Coordinates the child host process lifecycle:
 * boot-inject -> ready (listen(0)) -> fatal/restart -> graceful shutdown.
 */
export class DesktopHostCoordinator {
  readonly profilePath: string
  private readonly spawn: HostProcessSpawner
  private readonly maxRestarts: number

  private lifecycle = new DesktopHostLifecycle()
  private child: HostChildHandle | null = null
  private listeningPort: number | null = null
  private restartCount = 0
  private readonly transitionLog: LifecycleTransitionEvent[] = []

  constructor(options: DesktopHostCoordinatorOptions) {
    this.spawn = options.spawn
    this.profilePath = options.profilePath ?? resolveDesktopProfilePath()
    this.maxRestarts = options.maxRestarts ?? 2
  }

  getState(): HostLifecycleState {
    return this.lifecycle.getState()
  }

  getPort(): number | null {
    return this.listeningPort
  }

  getRestartCount(): number {
    return this.restartCount
  }

  getHistory(): readonly LifecycleTransitionEvent[] {
    return [...this.transitionLog]
  }

  private recordLifecycle(instance: DesktopHostLifecycle): void {
    instance.onTransition((event) => {
      this.transitionLog.push(event)
    })
  }

  async start(): Promise<{ readonly host: '127.0.0.1'; readonly port: number }> {
    this.recordLifecycle(this.lifecycle)
    this.lifecycle.boot()

    const handle = this.spawn(this.profilePath)
    this.child = handle

    return new Promise<{ readonly host: '127.0.0.1'; readonly port: number }>((resolve, reject) => {
      let settled = false

      handle.onMessage((message) => {
        if (message.type === 'ready') {
          this.listeningPort = message.port
          if (this.lifecycle.getState() === 'booting') {
            this.lifecycle.markReady()
          }
          if (!settled) {
            settled = true
            resolve({ host: message.host, port: message.port })
          }
        } else if (message.type === 'fatal') {
          this.listeningPort = null
          const state = this.lifecycle.getState()
          if (state === 'booting' || state === 'ready' || state === 'shutting_down') {
            this.lifecycle.fail(message.reason)
          }
          if (!settled) {
            settled = true
            reject(new Error(message.reason))
          }
        }
      })

      handle.send({
        type: 'boot-inject',
        profilePath: this.profilePath,
        listenHost: '127.0.0.1',
        listenPort: 0,
      })
    })
  }

  async restart(): Promise<{ readonly host: '127.0.0.1'; readonly port: number }> {
    if (this.restartCount >= this.maxRestarts) {
      throw new Error(`Desktop host exceeded maxRestarts (${this.maxRestarts})`)
    }
    this.restartCount += 1

    if (this.child !== null) {
      await this.child.close()
      this.child = null
    }
    this.listeningPort = null
    this.lifecycle = new DesktopHostLifecycle()
    return this.start()
  }

  async shutdown(): Promise<void> {
    const state = this.lifecycle.getState()
    if (state === 'idle' || state === 'stopped') {
      return
    }
    if (state === 'ready') {
      this.lifecycle.beginShutdown()
    }
    if (this.child !== null) {
      this.child.send({ type: 'shutdown' })
      await this.child.close()
      this.child = null
    }
    this.listeningPort = null
    if (this.lifecycle.getState() === 'shutting_down') {
      this.lifecycle.markStopped()
    }
  }
}
