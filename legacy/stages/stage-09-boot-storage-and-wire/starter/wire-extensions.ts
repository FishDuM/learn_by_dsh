/**
 * 阶段 9 Starter 骨架 4：DeepSeek 线协议扩展与两阶段水位线事务
 * 请按教程要求补全每个标有 TODO 的函数与方法实现。
 */

import type { PersistedSessionHeader, ProductionSessionEvent, SessionId } from './production-persistence.ts'

export interface WireExtensionRegistration {
  readonly name: string
  readonly headers?: Record<string, string>
  readonly bodyFields?: readonly string[]
  contributeBody?: () => Record<string, unknown>
}

export interface PluginPackageEntry {
  readonly name: string
  readonly version?: string
}

export class DeepSeekLlmApiExtensionRegistry {
  register(_reg: WireExtensionRegistration): () => void {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }

  buildExtendedBody(_baseBody: Record<string, unknown>): Record<string, unknown> {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}

export function buildDeepSeekHarnessHeaders(_input: {
  harnessVersion: string
  profile: string
  userId: string
  sessionId: SessionId
  compact?: boolean
  sessionType?: 'primary' | 'subagent'
  subagentParentSessionId?: SessionId
}): Record<string, string> {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export class PluginPackageInventoryContributor {
  contribute(_entries: readonly PluginPackageEntry[]): { dsh_plugin_packages: PluginPackageEntry[] } {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}

export class SessionLogExtensionContributor {
  prepare(
    _header: PersistedSessionHeader,
    _events: readonly ProductionSessionEvent[],
    _options?: { maxBytes?: number },
  ): {
    accept(httpStatus: number): Omit<ProductionSessionEvent, 'seq' | 'ts'> | null
  } {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}

export class ReplayStateGuard {
  sanitizeForAdapter(
    _metadata: { adapterId: string; replayState?: unknown } | undefined,
    _targetAdapterId: string,
  ): { adapterId: string; replayState?: unknown } | undefined {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}
