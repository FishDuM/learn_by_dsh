/**
 * 阶段 9 核心模块 2：生产级压缩代际会话持久化与 `SessionHandle` 单写锁
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/persistence.ts（代际文件、单写租约、撕裂尾恢复）
 * - packages/core/session/src/migration.ts（v0 -> v1 -> v2 相邻静态迁移链）
 * - packages/core/session/src/records.ts（developer/message、stream 记录、assistant/attempt）
 *
 * 核心不变量：
 * 1. 单写锁（Single-Writer Lease）：同一进程内同一个 `SessionId` 同时只能有一个活跃写句柄。
 * 2. 只读与已关闭守卫：对只读句柄调用 `append()` 抛出 `SessionReadOnlyError`；
 *    对已关闭句柄调用 `read/append/flush` 抛出 `SessionHandleClosedError`。
 * 3. 有界写后缓冲（Write-Behind Batch Window）：按固定窗口合并落盘；
 *    `flush()` 作为强屏障，若底层写入失败会显式抛出错误并保留失败批次供重试。
 * 4. 代际压缩文件（`node:zlib` gzip）：
 *    - v0: `session.jsonl.gz`
 *    - v1: `session.v1.jsonl.gz`
 *    - v2: `session.v2.jsonl.gz`
 * 5. 相邻静态迁移链 `v0 -> v1 -> v2`：
 *    - 只读打开：纯内存迁移，绝不写入磁盘；
 *    - 写入打开：在原文件旁边独占发布 `session.v2.jsonl.gz`，绝不重命名、覆盖或删除旧代际文件。
 * 6. 仅头部 `stat(id)` 与 `list()`：只读取压缩文件首行 header 并生成不透明 `SessionPersistenceRevision`，
 *    不解析正文事件。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import type { ContentBlock, Message } from '../../stage-02-session-log/capstone/session-engine.ts'

// ===================== 1. 品牌类型（Branded Types） =====================

/** 品牌化的会话 ID，防止与普通字符串混用 */
export type SessionId = string & { readonly __brand: 'SessionId' }

/** 品牌化的持久化修订令牌，供缓存/乐观并发比对使用 */
export type SessionPersistenceRevision = string & { readonly __brand: 'SessionPersistenceRevision' }

/** 将普通字符串安全地构造为 `SessionId` */
export function asSessionId(id: string): SessionId {
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`非法 SessionId: "${id}"（仅允许字母、数字、点、下划线与连字符）`)
  }
  return id as SessionId
}

/** 生成新的不透明修订令牌 */
function makeRevision(seed: string): SessionPersistenceRevision {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24) as SessionPersistenceRevision
}

// ===================== 2. 强类型错误体系 =====================

/** 同一会话已被其他写句柄持有时抛出 */
export class SessionAlreadyOwnedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 已被另一个写句柄持有（违反单写租约）`)
    this.name = 'SessionAlreadyOwnedError'
    this.sessionId = sessionId
  }
}

/** 对只读句柄尝试写入时抛出 */
export class SessionReadOnlyError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 以只读模式打开，禁止调用 append()`)
    this.name = 'SessionReadOnlyError'
    this.sessionId = sessionId
  }
}

/** 对已关闭句柄执行读写或 flush 时抛出 */
export class SessionHandleClosedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话句柄 "${sessionId}" 已关闭，无法继续操作`)
    this.name = 'SessionHandleClosedError'
    this.sessionId = sessionId
  }
}

/** 遇到高于当前内核支持上限的代际格式版本时抛出 */
export class SessionFormatUnsupportedError extends Error {
  readonly formatVersion: number
  constructor(formatVersion: number) {
    super(`不支持的会话格式版本: v${formatVersion}（当前内核仅支持 v0/v1/v2）`)
    this.name = 'SessionFormatUnsupportedError'
    this.formatVersion = formatVersion
  }
}

/** 持久化文件头缺失或不可恢复损坏时抛出 */
export class SessionPersistenceCorruptionError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId, detail: string) {
    super(`会话 "${sessionId}" 持久化数据损坏: ${detail}`)
    this.name = 'SessionPersistenceCorruptionError'
    this.sessionId = sessionId
  }
}

// ===================== 3. 生产级事件记录与头部 =====================

/** 会话格式版本号：v0 -> v1 -> v2 */
export type SessionFormatVersion = 0 | 1 | 2

/** 持久化文件首行元数据头 */
export interface PersistedSessionHeader {
  readonly kind: 'session/header'
  readonly sessionId: SessionId
  readonly formatVersion: SessionFormatVersion
  readonly createdAt: string
  readonly parentSessionId?: SessionId
  readonly inheritedEventCount: number
  readonly title?: string
  readonly tags?: readonly string[]
  /** 仅供投影缓存使用的可选摘要元数据 */
  readonly projectionCache?: Record<string, { stateVersion: number; asOfSeq: number; value: unknown }>
}

/** 紧凑定时流式记录：记录模型流式吐字的分片与相对毫秒偏移 */
export interface AssistantStreamRecord {
  readonly offsetMs: number
  readonly kind: 'reasoning' | 'text' | 'tool-call-delta'
  readonly delta: string
}

/** 开发者系统变更事件：记录运行时工具增删 */
export interface DeveloperMessageData {
  readonly change: 'tool-addition' | 'tool-removal'
  readonly toolName: string
  readonly detail?: string
}

/** 生产级 assistant 消息记录，可携带紧凑定时流记录 */
export interface ProductionAssistantMessageData {
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
  readonly stream?: readonly AssistantStreamRecord[]
}

/** 仅日志记录的失败/重试尝试（绝不进入 `deriveMessages()`） */
export interface AssistantAttemptData {
  readonly attemptIndex: number
  readonly provider: string
  readonly model: string
  readonly errorMessage: string
  readonly durationMs: number
}

/** 投递水位线事件数据（供模块 4 两阶段事务使用） */
export interface DeliveryAcceptedData {
  readonly target: 'deepseek-session-log'
  readonly sessionId: SessionId
  readonly acceptedThroughSeq: number
  readonly acceptedAt: string
}

/** 生产级事件类型映射表 */
export interface ProductionEventMap {
  'user/message': { readonly text: string }
  'developer/message': DeveloperMessageData
  'assistant/message': ProductionAssistantMessageData
  'assistant/attempt': AssistantAttemptData
  'session-log-deepseek/delivery-accepted': DeliveryAcceptedData
}

export type ProductionEventType = keyof ProductionEventMap

/** 统一持久化事件封装 */
export interface ProductionSessionEvent<T extends ProductionEventType = ProductionEventType> {
  readonly seq: number
  readonly type: T
  readonly ts: string
  readonly data: ProductionEventMap[T]
}

/** 构造可送入 LLM 的消息投影：显式排除 `assistant/attempt` 与水位线事件 */
export function deriveMessagesFromProductionEvents(events: readonly ProductionSessionEvent[]): Message[] {
  const messages: Message[] = []
  for (const ev of events) {
    if (ev.type === 'user/message') {
      const data = ev.data as ProductionEventMap['user/message']
      messages.push({
        role: 'user',
        id: `u-${ev.seq}`,
        source: 'user',
        content: [{ type: 'text', text: data.text }],
      })
    } else if (ev.type === 'developer/message') {
      const data = ev.data as DeveloperMessageData
      const verb = data.change === 'tool-addition' ? '新增工具' : '移除工具'
      messages.push({
        role: 'user',
        id: `dev-${ev.seq}`,
        source: 'context',
        content: [{ type: 'text', text: `[developer] ${verb}: ${data.toolName}` }],
      })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as ProductionAssistantMessageData
      messages.push({
        role: 'assistant',
        content: data.content,
        provider: data.provider,
        model: data.model,
      })
    }
    // `assistant/attempt` 与 `session-log-deepseek/delivery-accepted` 均为 log-only，跳过！
  }
  return messages
}

// ===================== 4. 代际文件名与静态相邻迁移链 =====================

/** 根据格式版本返回规范的 gzip 文件名 */
export function generationFileName(version: SessionFormatVersion): string {
  if (version === 0) return 'session.jsonl.gz'
  if (version === 1) return 'session.v1.jsonl.gz'
  return 'session.v2.jsonl.gz'
}

/** 将 v0 原始记录迁移到 v1（补齐 `ts` 与标准字段） */
function migrateV0ToV1(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 1,
    inheritedEventCount: header.inheritedEventCount ?? 0,
  }
  const nextEvents = events.map((raw, idx) => ({
    seq: typeof raw['seq'] === 'number' ? raw['seq'] : idx + 1,
    type: raw['type'] === 'msg' ? 'user/message' : (raw['type'] ?? 'user/message'),
    ts: typeof raw['ts'] === 'string' ? raw['ts'] : header.createdAt,
    data:
      raw['type'] === 'msg'
        ? { text: String(raw['text'] ?? '') }
        : (raw['data'] ?? {}),
  }))
  return { header: nextHeader, events: nextEvents }
}

/** 将 v1 记录迁移到 v2（确保 `assistant/message` 可携带紧凑 `stream` 字段与规范头） */
function migrateV1ToV2(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 2,
    tags: header.tags ?? [],
  }
  const nextEvents = events.map((raw) => {
    if (raw['type'] === 'assistant/message') {
      const data = (raw['data'] ?? {}) as Record<string, unknown>
      return {
        ...raw,
        data: {
          ...data,
          stream: Array.isArray(data['stream']) ? data['stream'] : [],
        },
      }
    }
    return raw
  })
  return { header: nextHeader, events: nextEvents }
}

/**
 * 静态相邻迁移链：`v0 -> v1 -> v2`。
 * 每一步只关心相邻版本，杜绝 N×N 的跨版本转换矩阵。
 */
export function migrateSessionToV2(
  header: PersistedSessionHeader,
  rawEvents: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: ProductionSessionEvent[]; migratedFrom: SessionFormatVersion } {
  const migratedFrom = header.formatVersion
  if (migratedFrom > 2 || migratedFrom < 0) {
    throw new SessionFormatUnsupportedError(migratedFrom)
  }
  let curHeader = header
  let curEvents = [...rawEvents]
  if (curHeader.formatVersion === 0) {
    const step = migrateV0ToV1(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  if (curHeader.formatVersion === 1) {
    const step = migrateV1ToV2(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  return {
    header: curHeader,
    events: curEvents as unknown as ProductionSessionEvent[],
    migratedFrom,
  }
}

// ===================== 5. 句柄与统计接口 =====================

export type SessionAccessMode = 'read' | 'write'

/** 仅头部统计信息（不加载正文事件） */
export interface SessionStat {
  readonly id: SessionId
  readonly revision: SessionPersistenceRevision
  readonly header: PersistedSessionHeader
  readonly filePath: string
  readonly generationVersion: SessionFormatVersion
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/** 生产级会话句柄（支持 `await using` 显式释放） */
export interface SessionHandle extends AsyncDisposable {
  readonly id: SessionId
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly access: SessionAccessMode
  read(offset?: number, length?: number): Promise<ProductionSessionEvent[]>
  append(
    events: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
  ): Promise<ProductionSessionEvent[]>
  flush(): Promise<void>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export interface ProductionSessionStoreOptions {
  /** 根目录，每个会话占用一个子目录 `<baseDir>/<sessionId>/` */
  baseDir: string
  /** 有界写后批处理窗口（毫秒），默认 25ms */
  batchWindowMs?: number
  /** 可选钩子：在落盘前注入故障，供测试验证 flush 重试不丢数据 */
  beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
}

/** 安全解压 gzip 文件；若遇到截断/撕裂尾部，尽量保留已解压的有效前缀 */
function decompressWithTornTailRecovery(buffer: Buffer): { text: string; recoveredTornTail: boolean } {
  try {
    return { text: zlib.gunzipSync(buffer).toString('utf8'), recoveredTornTail: false }
  } catch {
    // 教学安全恢复：通过 Z_SYNC_FLUSH 分段解压，尽量抢救完整前缀字节
    try {
      const partial = zlib.gunzipSync(buffer, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      return { text: partial.toString('utf8'), recoveredTornTail: true }
    } catch {
      return { text: '', recoveredTornTail: true }
    }
  }
}

/** 按换行解析 JSONL，丢弃不完整的尾部残片，保留连续有效前缀 */
function parseJsonlSafe(text: string): {
  header: PersistedSessionHeader | null
  events: Record<string, unknown>[]
  droppedTail: boolean
} {
  const lines = text.split('\n')
  let header: PersistedSessionHeader | null = null
  const events: Record<string, unknown>[] = []
  let droppedTail = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (i === 0 && parsed['kind'] === 'session/header') {
        header = parsed as unknown as PersistedSessionHeader
      } else {
        events.push(parsed)
      }
    } catch {
      // 仅保留连续有效前缀：遇到首个损坏行即停止并标记撕裂尾
      droppedTail = true
      break
    }
  }

  return { header, events, droppedTail }
}

/**
 * 生产级压缩代际会话存储引擎。
 */
export class ProductionSessionStore {
  private readonly baseDir: string
  private readonly batchWindowMs: number
  private readonly beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
  /** 进程内单写租约表：key 为 SessionId */
  private readonly activeWriters = new Set<SessionId>()

  constructor(options: ProductionSessionStoreOptions) {
    this.baseDir = path.resolve(options.baseDir)
    this.batchWindowMs = options.batchWindowMs ?? 25
    this.beforeDiskWrite = options.beforeDiskWrite
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /** 会话目录路径 */
  sessionDir(id: SessionId): string {
    return path.join(this.baseDir, id)
  }

  /** 列出目录下现存的所有代际文件（按版本从高到低排序） */
  inspectGenerations(id: SessionId): { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] {
    const dir = this.sessionDir(id)
    if (!fs.existsSync(dir)) return []
    const versions: SessionFormatVersion[] = [2, 1, 0]
    const out: { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] = []
    for (const v of versions) {
      const p = path.join(dir, generationFileName(v))
      if (fs.existsSync(p)) {
        out.push({ version: v, filePath: p, sizeBytes: fs.statSync(p).size })
      }
    }
    return out
  }

  /** 查找最高版本的代际文件 */
  private findLatestGeneration(id: SessionId): { version: SessionFormatVersion; filePath: string } | null {
    const list = this.inspectGenerations(id)
    const first = list[0]
    return first ? { version: first.version, filePath: first.filePath } : null
  }

  /** 写入完整 gzip 代际文件（使用 `.tmp` + 原子写保护新文件） */
  private writeGenerationFile(
    sessionId: SessionId,
    filePath: string,
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
  ): void {
    this.beforeDiskWrite?.(sessionId, filePath)
    const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))]
    const payload = lines.join('\n') + '\n'
    const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, compressed)
    fs.renameSync(tmpPath, filePath)
  }

  /**
   * 仅读取首行头部创建 `stat(id)`，不反序列化正文事件。
   */
  stat(id: SessionId): SessionStat | null {
    const latest = this.findLatestGeneration(id)
    if (!latest) return null
    const st = fs.statSync(latest.filePath)
    const raw = fs.readFileSync(latest.filePath)
    const { text } = decompressWithTornTailRecovery(raw)
    const firstNewline = text.indexOf('\n')
    const headerLine = (firstNewline === -1 ? text : text.slice(0, firstNewline)).trim()
    if (!headerLine) {
      throw new SessionPersistenceCorruptionError(id, '文件缺少首行 header')
    }
    let header: PersistedSessionHeader
    try {
      header = JSON.parse(headerLine) as PersistedSessionHeader
    } catch {
      throw new SessionPersistenceCorruptionError(id, '首行 header 不是合法 JSON')
    }
    if (header.formatVersion > 2 || header.formatVersion < 0) {
      throw new SessionFormatUnsupportedError(header.formatVersion)
    }
    const revision = makeRevision(`${id}:${latest.version}:${st.size}:${st.mtimeMs}`)
    return {
      id,
      revision,
      header,
      filePath: latest.filePath,
      generationVersion: latest.version,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    }
  }

  /** 枚举所有会话的头部统计（不加载正文事件） */
  list(): SessionStat[] {
    if (!fs.existsSync(this.baseDir)) return []
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true })
    const results: SessionStat[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const id = asSessionId(entry.name)
        const st = this.stat(id)
        if (st) results.push(st)
      } catch {
        // 忽略非会话目录或损坏条目，避免单个坏目录阻塞全量列表
      }
    }
    return results.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * 写入一份历史代际文件（主要用于教学示例与迁移测试）。
   */
  seedLegacyGeneration(
    id: SessionId,
    version: SessionFormatVersion,
    header: Omit<PersistedSessionHeader, 'kind' | 'sessionId' | 'formatVersion'>,
    rawEvents: readonly Record<string, unknown>[],
  ): string {
    const fullHeader: PersistedSessionHeader = {
      kind: 'session/header',
      sessionId: id,
      formatVersion: version,
      ...header,
    }
    const filePath = path.join(this.sessionDir(id), generationFileName(version))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const lines = [JSON.stringify(fullHeader), ...rawEvents.map((e) => JSON.stringify(e))]
    const gz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
    fs.writeFileSync(filePath, gz)
    return filePath
  }

  /**
   * 打开一个会话句柄（只读或独占写）。
   *
   * 关键规则：
   * - `access === 'write'` 会抢占进程内单写租约；冲突时立即抛 `SessionAlreadyOwnedError`；
   * - 读取旧代际文件时，只读打开只在内存中执行 `v0 -> v1 -> v2` 迁移，**不写盘**；
   * - 写入打开旧代际文件时，独占发布 `session.v2.jsonl.gz` 在原文件旁边，**绝不修改/删除/重命名旧文件**。
   */
  async open(
    id: SessionId,
    options: {
      access: SessionAccessMode
      createIfMissing?: boolean
      title?: string
      parentSessionId?: SessionId
      inheritedEventCount?: number
      projectionCache?: PersistedSessionHeader['projectionCache']
    },
  ): Promise<SessionHandle> {
    if (options.access === 'write') {
      if (this.activeWriters.has(id)) {
        throw new SessionAlreadyOwnedError(id)
      }
      this.activeWriters.add(id)
    }

    try {
      const latest = this.findLatestGeneration(id)
      let header: PersistedSessionHeader
      let events: ProductionSessionEvent[]
      let migratedFrom: SessionFormatVersion = 2

      if (!latest) {
        if (!options.createIfMissing) {
          throw new SessionPersistenceCorruptionError(id, '会话不存在且未指定 createIfMissing')
        }
        header = {
          kind: 'session/header',
          sessionId: id,
          formatVersion: 2,
          createdAt: new Date().toISOString(),
          parentSessionId: options.parentSessionId,
          inheritedEventCount: options.inheritedEventCount ?? 0,
          title: options.title,
          tags: [],
          projectionCache: options.projectionCache,
        }
        events = []
        if (options.access === 'write') {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          this.writeGenerationFile(id, v2Path, header, events)
        }
      } else {
        const rawBuf = fs.readFileSync(latest.filePath)
        const { text } = decompressWithTornTailRecovery(rawBuf)
        const parsed = parseJsonlSafe(text)
        if (!parsed.header) {
          throw new SessionPersistenceCorruptionError(id, '无法解析会话首行 header')
        }
        if (parsed.header.formatVersion > 2 || parsed.header.formatVersion < 0) {
          throw new SessionFormatUnsupportedError(parsed.header.formatVersion)
        }
        const migrated = migrateSessionToV2(parsed.header, parsed.events)
        header = migrated.header
        events = migrated.events
        migratedFrom = migrated.migratedFrom

        // 写模式遇到旧代际文件：在原文件旁边新建 session.v2.jsonl.gz，绝不动源文件！
        if (options.access === 'write' && migratedFrom < 2) {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          if (!fs.existsSync(v2Path)) {
            this.writeGenerationFile(id, v2Path, header, events)
          }
        }
      }

      const v2Path = path.join(this.sessionDir(id), generationFileName(2))
      let closed = false
      let dirty = false
      let timer: NodeJS.Timeout | null = null
      let lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0
      const pendingBuffer: ProductionSessionEvent[] = []
      const store = this

      const ensureOpen = () => {
        if (closed) throw new SessionHandleClosedError(id)
      }

      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }

      /** 刷新有界批处理缓冲；若失败则保留 `dirty = true` 与 `pendingBuffer` 并显式抛错 */
      const flushImpl = async (): Promise<void> => {
        ensureOpen()
        if (options.access === 'read') return
        clearTimer()
        if (!dirty && pendingBuffer.length === 0) return

        const snapshot = [...events, ...pendingBuffer]
        try {
          store.writeGenerationFile(id, v2Path, header, snapshot)
          events.push(...pendingBuffer)
          pendingBuffer.length = 0
          dirty = false
        } catch (err) {
          // 保留失败批次，等待下次 flush 重试，并响亮抛出错误
          dirty = true
          throw err
        }
      }

      const scheduleFlush = () => {
        if (timer) return
        timer = setTimeout(() => {
          timer = null
          void flushImpl().catch(() => {
            // 后台窗口定时刷盘失败时保留 dirty，等待调用方显式 flush() 捕获
          })
        }, store.batchWindowMs)
      }

      const closeImpl = async (): Promise<void> => {
        if (closed) return
        try {
          if (options.access === 'write' && (dirty || pendingBuffer.length > 0)) {
            await flushImpl()
          }
        } finally {
          clearTimer()
          closed = true
          if (options.access === 'write') {
            store.activeWriters.delete(id)
          }
        }
      }

      return {
        id,
        header,
        inheritedEventCount: header.inheritedEventCount,
        access: options.access,
        async read(offset = 0, length?: number): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          const all = pendingBuffer.length > 0 ? [...events, ...pendingBuffer] : [...events]
          const start = Math.max(0, offset)
          if (length === undefined) return all.slice(start)
          return all.slice(start, start + Math.max(0, length))
        },
        async append(
          incoming: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
        ): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          if (options.access !== 'write') {
            throw new SessionReadOnlyError(id)
          }
          const created: ProductionSessionEvent[] = []
          for (const item of incoming) {
            lastSeq += 1
            const ev: ProductionSessionEvent = {
              seq: lastSeq,
              type: item.type,
              ts: new Date().toISOString(),
              data: item.data,
            }
            pendingBuffer.push(ev)
            created.push(ev)
          }
          if (created.length > 0) {
            dirty = true
            scheduleFlush()
          }
          return created
        },
        flush: flushImpl,
        close: closeImpl,
        [Symbol.asyncDispose]: closeImpl,
      }
    } catch (err) {
      if (options.access === 'write') {
        this.activeWriters.delete(id)
      }
      throw err
    }
  }
}
