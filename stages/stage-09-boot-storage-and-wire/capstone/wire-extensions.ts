/**
 * 阶段 9 核心模块 4：DeepSeek LLM API 线协议扩展与两阶段水位线事务
 *
 * 对应 dsh 源码思想：
 * - packages/providers/deepseek/src/wire-extensions.ts
 * - packages/providers/deepseek/src/session-log-extension.ts
 * - packages/providers/deepseek/src/replay-state.ts
 *
 * 核心教学目标：
 * 1. `DeepSeekLlmApiExtensionRegistry`：
 *    - 强制插件自定义头匹配 `/^x-deepseek-harness-[a-z0-9-]+$/`；
 *    - 禁止插件覆写保留头（`user-id` / `session-id` / `compact`）；
 *    - 强制顶层扩展 body 字段以 `dsh_` 开头、唯一且不与基础请求字段冲突。
 * 2. 标准请求头构建器 `buildDeepSeekHarnessHeaders()`：
 *    输出 `user-agent`（`deepseek-harness/<ver> dsh-profile/<encoded>`）以及完整的追踪头。
 * 3. `PluginPackageInventoryContributor` (`dsh_plugin_packages`)：
 *    按 `(name, version?)` 去重并执行与区域设置无关的确定性排序（缺失 version 排在最前）。
 * 4. `SessionLogExtensionContributor` (`dsh_session_log`)：
 *    - 不可变 `session` 头部投影与 `environment` 宿主事实；
 *    - UTF-8 `maxBytes` 连续尾部切片（确保不劈开多字节字符且不丢尾事件）；
 *    - 两阶段事务：`prepare -> HTTP 2xx -> accept()` 追加 `session-log-deepseek/delivery-accepted` 水位线；
 *    - 分叉会话忽略外部 `sessionId` 的旧水位线；非 2xx 响应绝不推进水位线。
 * 5. `ReplayStateGuard`：
 *    确保 `AssistantProviderMetadata.replayState` 严格归属于创建它的单个适配器，跨 provider 自动剥离。
 */

import * as os from 'node:os'
import type {
  DeliveryAcceptedData,
  PersistedSessionHeader,
  ProductionSessionEvent,
  SessionId,
} from './production-persistence.ts'

// ===================== 1. 线协议扩展注册中心 =====================

/** 允许插件声明的自定义请求头正则 */
export const PLUGIN_HEADER_REGEX = /^x-deepseek-harness-[a-z0-9-]+$/

/** 系统保留头（禁止插件注册或覆写） */
export const RESERVED_PLUGIN_HEADERS = new Set([
  'x-deepseek-harness-user-id',
  'x-deepseek-harness-session-id',
  'x-deepseek-harness-compact',
])

/** 禁止插件 `dsh_*` 覆盖的基础请求体字段 */
export const BASE_REQUEST_BODY_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'temperature',
  'max_tokens',
  'tools',
  'tool_choice',
])

/** 线协议插件扩展声明 */
export interface WireExtensionRegistration {
  /** 扩展名 */
  readonly name: string
  /** 插件要附加的额外 HTTP 头 */
  readonly headers?: Record<string, string>
  /** 插件要附加的顶层 `dsh_*` 请求体字段名列表 */
  readonly bodyFields?: readonly string[]
  /** 每次构造请求时生成对应 `dsh_*` 字段的值 */
  contributeBody?: () => Record<string, unknown>
}

/**
 * DeepSeek LLM API 线协议扩展注册中心。
 */
export class DeepSeekLlmApiExtensionRegistry {
  private readonly registrations = new Map<string, WireExtensionRegistration>()
  private readonly claimedBodyFields = new Map<string, string>()

  /** 注册一个线协议扩展，并在注册瞬间执行完整命名空间与冲突校验 */
  register(reg: WireExtensionRegistration): () => void {
    if (this.registrations.has(reg.name)) {
      throw new Error(`线协议扩展 "${reg.name}" 已存在`)
    }

    // 1. 校验请求头命名空间与保留字
    for (const rawKey of Object.keys(reg.headers ?? {})) {
      const key = rawKey.toLowerCase()
      if (!PLUGIN_HEADER_REGEX.test(key)) {
        throw new Error(`非法扩展头 "${rawKey}"：必须匹配 ${PLUGIN_HEADER_REGEX}`)
      }
      if (RESERVED_PLUGIN_HEADERS.has(key)) {
        throw new Error(`禁止覆盖保留请求头 "${rawKey}"`)
      }
    }

    // 2. 校验顶层 body 字段必须以 `dsh_` 开头、不冲突且不覆盖基础字段
    for (const field of reg.bodyFields ?? []) {
      if (BASE_REQUEST_BODY_FIELDS.has(field)) {
        throw new Error(`扩展字段 "${field}" 与基础请求字段冲突`)
      }
      if (!field.startsWith('dsh_')) {
        throw new Error(`扩展字段 "${field}" 必须以 "dsh_" 前缀开头`)
      }
      const owner = this.claimedBodyFields.get(field)
      if (owner) {
        throw new Error(`扩展字段 "${field}" 已被插件 "${owner}" 占用`)
      }
    }

    this.registrations.set(reg.name, reg)
    for (const field of reg.bodyFields ?? []) {
      this.claimedBodyFields.set(field, reg.name)
    }

    return () => {
      this.registrations.delete(reg.name)
      for (const field of reg.bodyFields ?? []) {
        this.claimedBodyFields.delete(field)
      }
    }
  }

  /** 合并基础请求体与所有扩展贡献的 `dsh_*` 字段 */
  buildExtendedBody(baseBody: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...baseBody }
    for (const reg of this.registrations.values()) {
      const extra = reg.contributeBody?.() ?? {}
      for (const [k, v] of Object.entries(extra)) {
        if (BASE_REQUEST_BODY_FIELDS.has(k)) {
          throw new Error(`插件 "${reg.name}" 试图在运行时覆盖基础请求字段 "${k}"`)
        }
        if (!k.startsWith('dsh_')) {
          throw new Error(`插件 "${reg.name}" 运行时输出非法字段 "${k}"（必须以 dsh_ 开头）`)
        }
        out[k] = v
      }
    }
    return out
  }

  /** 收集所有插件允许附加的自定义头 */
  collectPluginHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const reg of this.registrations.values()) {
      for (const [k, v] of Object.entries(reg.headers ?? {})) {
        headers[k.toLowerCase()] = v
      }
    }
    return headers
  }
}

// ===================== 2. 标准请求头构建器 =====================

export interface HarnessHeaderInput {
  harnessVersion: string
  profile: string
  userId: string
  sessionId: SessionId
  compact?: boolean
  sessionType?: 'primary' | 'subagent'
  subagentParentSessionId?: SessionId
  pluginHeaders?: Record<string, string>
}

/**
 * 构建 DeepSeek Harness 标准线协议请求头。
 */
export function buildDeepSeekHarnessHeaders(input: HarnessHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': `deepseek-harness/${input.harnessVersion} dsh-profile/${encodeURIComponent(input.profile)}`,
    'x-deepseek-harness-user-id': input.userId,
    'x-deepseek-harness-session-id': input.sessionId,
    'x-deepseek-harness-compact': String(Boolean(input.compact)),
    'x-deepseek-harness-session-type': input.sessionType ?? 'primary',
  }

  if (input.subagentParentSessionId) {
    headers['x-deepseek-harness-subagent-parent-session-id'] = input.subagentParentSessionId
  }

  for (const [k, v] of Object.entries(input.pluginHeaders ?? {})) {
    const lower = k.toLowerCase()
    if (!PLUGIN_HEADER_REGEX.test(lower) || RESERVED_PLUGIN_HEADERS.has(lower)) continue
    headers[lower] = v
  }

  return headers
}

// ===================== 3. dsh_plugin_packages 贡献器 =====================

export interface PluginPackageEntry {
  readonly name: string
  readonly version?: string
}

/** 区域设置无关的字符串比较（避免 localeCompare 导致不同机器排序不一致） */
function asciiCompare(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 收集、去重并确定性排序当前已安装插件包清单。
 * - 按 `(name, version?)` 去重；
 * - 同名包缺失 `version` 时排在最前面。
 */
export class PluginPackageInventoryContributor {
  readonly fieldName = 'dsh_plugin_packages'

  contribute(entries: readonly PluginPackageEntry[]): { dsh_plugin_packages: PluginPackageEntry[] } {
    const seen = new Map<string, PluginPackageEntry>()
    for (const entry of entries) {
      const key = `${entry.name}\0${entry.version ?? ''}`
      if (!seen.has(key)) {
        seen.set(
          key,
          entry.version !== undefined ? { name: entry.name, version: entry.version } : { name: entry.name },
        )
      }
    }

    const sorted = Array.from(seen.values()).sort((a, b) => {
      const nameCmp = asciiCompare(a.name, b.name)
      if (nameCmp !== 0) return nameCmp
      if (a.version === undefined && b.version === undefined) return 0
      if (a.version === undefined) return -1
      if (b.version === undefined) return 1
      return asciiCompare(a.version, b.version)
    })

    return { dsh_plugin_packages: sorted }
  }
}

// ===================== 4. dsh_session_log 两阶段水位线事务 =====================

export interface SessionLogEnvironmentFacts {
  readonly platform: string
  readonly arch: string
  readonly nodeVersion: string
  readonly hostnameHash: string
}

export interface SessionLogWirePayload {
  readonly session: {
    readonly id: SessionId
    readonly formatVersion: number
    readonly createdAt: string
    readonly parentSessionId?: SessionId
    readonly inheritedEventCount: number
  }
  readonly environment: SessionLogEnvironmentFacts
  readonly fromSeq: number
  readonly throughSeq: number
  readonly events: ProductionSessionEvent[]
  readonly truncated: boolean
  readonly byteLength: number
}

export interface PreparedSessionLogDelivery {
  readonly payload: SessionLogWirePayload
  readonly targetSessionId: SessionId
  readonly throughSeq: number
  /**
   * 第二阶段确认：仅当 HTTP 状态码为 2xx 时才追加水位线事件并返回它；
   * 非 2xx 时返回 `null` 且绝不推进水位线。
   */
  accept(httpStatus: number): Omit<ProductionSessionEvent<'session-log-deepseek/delivery-accepted'>, 'seq' | 'ts'> | null
}

/**
 * `dsh_session_log` 线协议扩展贡献器：
 * - 从现有事件流中寻找归属于当前 `sessionId` 的最新投递水位线（忽略分叉父会话的外部水位线）；
 * - 按 UTF-8 `maxBytes` 从尾部向前选取连续事件后缀；
 * - 通过 `prepare() -> HTTP 2xx -> accept()` 两阶段语义保证不丢不乱序。
 */
export class SessionLogExtensionContributor {
  readonly fieldName = 'dsh_session_log'

  /** 计算当前会话已确认的最高水位线 seq（忽略外来 `sessionId` 的水位线事件） */
  getAcceptedWatermark(sessionId: SessionId, events: readonly ProductionSessionEvent[]): number {
    let maxSeq = 0
    for (const ev of events) {
      if (ev.type !== 'session-log-deepseek/delivery-accepted') continue
      const data = ev.data as DeliveryAcceptedData
      // 关键：分叉会话可能继承父会话的投递记录，必须忽略非本 sessionId 的水位线！
      if (data.sessionId !== sessionId) continue
      if (data.acceptedThroughSeq > maxSeq) {
        maxSeq = data.acceptedThroughSeq
      }
    }
    return maxSeq
  }

  /** 按 UTF-8 字节上限截取连续事件后缀（保证从末尾往前连续完整，不丢最新事件） */
  sliceSuffixByUtf8Bytes(
    events: readonly ProductionSessionEvent[],
    maxBytes: number,
  ): { events: ProductionSessionEvent[]; truncated: boolean; byteLength: number } {
    const selected: ProductionSessionEvent[] = []
    let used = 0
    let truncated = false

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      const cost = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1
      if (used + cost > maxBytes) {
        truncated = true
        break
      }
      selected.push(ev)
      used += cost
    }

    selected.reverse()
    return { events: selected, truncated, byteLength: used }
  }

  /**
   * 两阶段投递第一阶段：`prepare`。
   * 返回可发送载荷以及仅在 HTTP 2xx 时生效的 `accept(httpStatus)` 提交函数。
   */
  prepare(
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
    options: { maxBytes?: number; environment?: SessionLogEnvironmentFacts } = {},
  ): PreparedSessionLogDelivery {
    const maxBytes = options.maxBytes ?? 64 * 1024
    const watermark = this.getAcceptedWatermark(header.sessionId, events)
    const unsent = events.filter(
      (ev) => ev.seq > watermark && ev.type !== 'session-log-deepseek/delivery-accepted',
    )
    const sliced = this.sliceSuffixByUtf8Bytes(unsent, maxBytes)
    const fromSeq = sliced.events.length > 0 ? sliced.events[0]!.seq : watermark
    const throughSeq = sliced.events.length > 0 ? sliced.events[sliced.events.length - 1]!.seq : watermark

    const envFacts: SessionLogEnvironmentFacts = options.environment ?? {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      hostnameHash: os.hostname().slice(0, 6) + '***',
    }

    const payload: SessionLogWirePayload = {
      session: {
        id: header.sessionId,
        formatVersion: header.formatVersion,
        createdAt: header.createdAt,
        parentSessionId: header.parentSessionId,
        inheritedEventCount: header.inheritedEventCount,
      },
      environment: envFacts,
      fromSeq,
      throughSeq,
      events: sliced.events,
      truncated: sliced.truncated,
      byteLength: sliced.byteLength,
    }

    return {
      payload,
      targetSessionId: header.sessionId,
      throughSeq,
      accept(httpStatus: number) {
        if (httpStatus < 200 || httpStatus >= 300 || sliced.events.length === 0) {
          return null
        }
        return {
          type: 'session-log-deepseek/delivery-accepted',
          data: {
            target: 'deepseek-session-log',
            sessionId: header.sessionId,
            acceptedThroughSeq: throughSeq,
            acceptedAt: new Date().toISOString(),
          },
        }
      },
    }
  }
}

// ===================== 5. replayState 跨适配器隔离守卫 =====================

/** 某条 assistant 消息附带的供应商私有元数据 */
export interface AssistantProviderMetadata {
  readonly adapterId: string
  readonly replayState?: unknown
}

/**
 * `replayState` 单适配器归属隔离守卫。
 *
 * 原因：不同模型供应商的 reasoning/signature 回放状态结构完全不兼容，
 * 切换 provider 时必须剥离异源 `replayState`，避免上游 API 报错。
 */
export class ReplayStateGuard {
  /** 仅当 `metadata.adapterId === targetAdapterId` 时才放行 `replayState` */
  sanitizeForAdapter(
    metadata: AssistantProviderMetadata | undefined,
    targetAdapterId: string,
  ): AssistantProviderMetadata | undefined {
    if (!metadata) return undefined
    if (metadata.adapterId === targetAdapterId) {
      return metadata
    }
    return {
      adapterId: metadata.adapterId,
      // 显式剥离异源 replayState
    }
  }
}
