/**
 * 只追加、不可变会话日志（Session）与 Surface Replace 双视图。
 *
 * 设计要点：
 * - 每条事件拥有严格连续的 `seq`（0, 1, 2, ...），并经过深度冻结（deepFreeze）防止就地篡改；
 * - 审计/界面视图 `toTranscriptView()` 保留全部原始记录与替换标记；
 * - 模型视图 `toModelMessages()` 应用 `surface_replace` 覆盖或删除语义，生成精确的 LLM 上下文。
 */

import { randomUUID } from 'node:crypto'

export interface ToolCallRecord {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

interface BaseEvent {
  readonly schemaVersion: 2
  readonly id: string
  readonly seq: number
  readonly timestamp: number
  readonly surfaceId?: string
}

export interface UserMessageEvent extends BaseEvent {
  readonly kind: 'user_message'
  readonly content: string
}

export interface AssistantMessageEvent extends BaseEvent {
  readonly kind: 'assistant_message'
  readonly content: string
  readonly toolCalls?: readonly ToolCallRecord[]
}

export interface SystemMessageEvent extends BaseEvent {
  readonly kind: 'system_message'
  readonly content: string
}

export interface ToolResultEvent extends BaseEvent {
  readonly kind: 'tool_result'
  readonly toolCallId: string
  readonly name: string
  readonly content: string
  readonly isError?: boolean
}

export interface SurfaceReplacementPayload {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly name?: string
}

export interface SurfaceReplaceEvent extends BaseEvent {
  readonly kind: 'surface_replace'
  readonly targetSeq?: number
  readonly targetSurfaceId?: string
  readonly reason: string
  /** 为 `null` 时表示在模型视图中彻底移除目标消息；为对象时表示原地替换内容。 */
  readonly replacement: SurfaceReplacementPayload | null
}

export interface MetadataEvent extends BaseEvent {
  readonly kind: 'metadata'
  readonly key: string
  readonly value: unknown
}

export type SessionEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | SystemMessageEvent
  | ToolResultEvent
  | SurfaceReplaceEvent
  | MetadataEvent

export type SessionEventInput =
  | Omit<UserMessageEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  | Omit<AssistantMessageEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  | Omit<SystemMessageEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  | Omit<ToolResultEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  | Omit<SurfaceReplaceEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  | Omit<MetadataEvent, 'schemaVersion' | 'seq' | 'id' | 'timestamp'> & { id?: string; timestamp?: number }

export interface ModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly name?: string
  readonly toolCalls?: readonly ToolCallRecord[]
  readonly sourceSeq: number
}

/**
 * 递归深度冻结对象与数组，确保任何已写入会话的事件都无法在内存中被修改。
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value)
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key]
    if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child)
    }
  }
  return value
}

/**
 * 只追加、不可变会话日志。
 */
export class Session {
  readonly id: string
  readonly schemaVersion = 2 as const
  private readonly log: SessionEvent[]

  constructor(id: string = randomUUID(), initialEvents: readonly SessionEvent[] = []) {
    this.id = id
    this.log = []

    for (const event of initialEvents) {
      if (event.seq !== this.log.length) {
        throw new Error(
          `会话事件序列不连续：期望 seq=${this.log.length}，实际收到 seq=${event.seq}`,
        )
      }
      this.log.push(deepFreeze(structuredClone(event)))
    }
  }

  static fromEvents(id: string, events: readonly SessionEvent[]): Session {
    return new Session(id, events)
  }

  get length(): number {
    return this.log.length
  }

  get lastSeq(): number {
    return this.log.length - 1
  }

  /** 返回当前全部事件的只读冻结快照。 */
  get events(): readonly SessionEvent[] {
    return Object.freeze([...this.log])
  }

  /** 按序号读取单条事件。 */
  getEvent(seq: number): SessionEvent | undefined {
    return this.log[seq]
  }

  /**
   * 追加一条新事件，自动分配连续的 `seq` 并执行深度冻结。
   * 返回冻结后的事件对象。
   */
  append(input: SessionEventInput): SessionEvent {
    const seq = this.log.length
    const base = {
      schemaVersion: 2 as const,
      id: input.id ?? randomUUID(),
      seq,
      timestamp: input.timestamp ?? Date.now(),
    }

    const cloned = structuredClone(input) as Record<string, unknown>
    const event = deepFreeze({
      ...cloned,
      ...base,
    } as SessionEvent)

    this.log.push(event)
    return event
  }

  /**
   * 审计/界面视图：保留所有原始事件与 `surface_replace` 替换记录。
   */
  toTranscriptView(): readonly SessionEvent[] {
    return Object.freeze([...this.log])
  }

  /**
   * 模型请求视图：按顺序应用所有 `surface_replace` 操作，跳过 `metadata` 事件，
   * 输出可直接发送给 LLM 的消息数组。
   */
  toModelMessages(): readonly ModelMessage[] {
    // 先收集针对 seq 和 surfaceId 的最后一次有效替换
    const replaceBySeq = new Map<number, SurfaceReplacementPayload | null>()
    const replaceBySurface = new Map<string, SurfaceReplacementPayload | null>()

    for (const event of this.log) {
      if (event.kind === 'surface_replace') {
        if (event.targetSeq !== undefined) {
          replaceBySeq.set(event.targetSeq, event.replacement)
        }
        if (event.targetSurfaceId !== undefined) {
          replaceBySurface.set(event.targetSurfaceId, event.replacement)
        }
      }
    }

    const messages: ModelMessage[] = []
    for (const event of this.log) {
      if (event.kind === 'metadata' || event.kind === 'surface_replace') {
        continue
      }

      const hasSeqOverride = replaceBySeq.has(event.seq)
      const hasSurfaceOverride =
        event.surfaceId !== undefined && replaceBySurface.has(event.surfaceId)

      if (hasSeqOverride || hasSurfaceOverride) {
        const replacement = hasSeqOverride
          ? replaceBySeq.get(event.seq)
          : replaceBySurface.get(event.surfaceId as string)
        if (replacement === null || replacement === undefined) {
          // 目标消息被隐藏/裁剪，不进入模型视图
          continue
        }
        messages.push({
          role: replacement.role,
          content: replacement.content,
          ...(replacement.toolCallId !== undefined ? { toolCallId: replacement.toolCallId } : {}),
          ...(replacement.name !== undefined ? { name: replacement.name } : {}),
          sourceSeq: event.seq,
        })
        continue
      }

      switch (event.kind) {
        case 'system_message':
          messages.push({ role: 'system', content: event.content, sourceSeq: event.seq })
          break
        case 'user_message':
          messages.push({ role: 'user', content: event.content, sourceSeq: event.seq })
          break
        case 'assistant_message':
          messages.push({
            role: 'assistant',
            content: event.content,
            ...(event.toolCalls !== undefined ? { toolCalls: event.toolCalls } : {}),
            sourceSeq: event.seq,
          })
          break
        case 'tool_result':
          messages.push({
            role: 'tool',
            content: event.content,
            toolCallId: event.toolCallId,
            name: event.name,
            sourceSeq: event.seq,
          })
          break
      }
    }

    return Object.freeze(messages)
  }
}
