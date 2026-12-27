/**
 * 会话持久化层：
 * - 单写者租约 `SessionHandle`（实现 `AsyncDisposable` / `await using`）；
 * - 基于 `node:zlib` 的真实 Gzip 压缩世代文件（`session.vN.jsonl.gz`）；
 * - 崩溃撕裂尾行（torn-tail）自动检测与截断恢复；
 * - 静态相邻版本迁移链（`v0 → v1 → v2`）。
 */

import { randomBytes, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { Session, type SessionEvent, type SessionEventInput } from './session.ts'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export class SessionLeaseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionLeaseError'
  }
}

/** v0 遗留记录格式。 */
export interface SessionEventV0 {
  readonly type: 'msg'
  readonly role: 'system' | 'user' | 'assistant'
  readonly text: string
  readonly ts: number
}

/** v1 中间记录格式。 */
export interface SessionEventV1 {
  readonly schemaVersion: 1
  readonly seq: number
  readonly kind: 'system_message' | 'user_message' | 'assistant_message' | 'tool_result' | 'surface_replace' | 'metadata'
  readonly content?: string
  readonly timestamp: number
  readonly [key: string]: unknown
}

export type AnyVersionEvent = SessionEventV0 | SessionEventV1 | SessionEvent

/** 检测单条原始记录的版本号。 */
export function detectEventVersion(raw: Record<string, unknown>): 0 | 1 | 2 {
  if (raw['schemaVersion'] === 2) return 2
  if (raw['schemaVersion'] === 1) return 1
  if (raw['type'] === 'msg') return 0
  throw new Error(`无法识别的会话记录版本: ${JSON.stringify(raw)}`)
}

/**
 * 静态相邻迁移链：严禁跳步迁移（`v0 → v1 → v2` 逐步执行）。
 */
export function migrateV0ToV1(record: SessionEventV0, seq: number): SessionEventV1 {
  const kindMap: Record<SessionEventV0['role'], SessionEventV1['kind']> = {
    system: 'system_message',
    user: 'user_message',
    assistant: 'assistant_message',
  }
  return {
    schemaVersion: 1,
    seq,
    kind: kindMap[record.role],
    content: record.text,
    timestamp: record.ts,
  }
}

export function migrateV1ToV2(record: SessionEventV1): SessionEvent {
  return {
    ...record,
    schemaVersion: 2,
    id: typeof record['id'] === 'string' ? record['id'] : `mig-v1-${record.seq}`,
  } as SessionEvent
}

export function migrateSessionRecord(
  raw: Record<string, unknown>,
  expectedSeq: number,
  targetVersion: 2 = 2,
): SessionEvent {
  let version = detectEventVersion(raw)
  let current: unknown = raw

  while (version < targetVersion) {
    if (version === 0) {
      current = migrateV0ToV1(current as SessionEventV0, expectedSeq)
      version = 1
    } else if (version === 1) {
      current = migrateV1ToV2(current as SessionEventV1)
      version = 2
    }
  }

  return current as SessionEvent
}

async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(targetPath)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data

  let handle: fs.promises.FileHandle | undefined
  let renamed = false
  try {
    handle = await fs.promises.open(tmpPath, 'wx', 0o644)
    await handle.writeFile(buf)
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.promises.rename(tmpPath, targetPath)
    renamed = true
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    if (!renamed) await fs.promises.unlink(tmpPath).catch(() => {})
  }
}

interface ParsedJournalResult {
  events: SessionEvent[]
  droppedTailBytes: number
}

async function readAndRecoverJournal(
  journalPath: string,
  startSeq: number,
): Promise<ParsedJournalResult> {
  let raw: Buffer
  try {
    raw = await fs.promises.readFile(journalPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], droppedTailBytes: 0 }
    }
    throw err
  }

  if (raw.length === 0) {
    return { events: [], droppedTailBytes: 0 }
  }

  const events: SessionEvent[] = []
  let validEndOffset = 0
  let cursor = 0

  while (cursor < raw.length) {
    const nl = raw.indexOf(0x0a, cursor)
    const lineEnd = nl === -1 ? raw.length : nl + 1
    const slice = nl === -1 ? raw.subarray(cursor) : raw.subarray(cursor, nl)
    const text = slice.toString('utf8').trim()

    if (text === '') {
      validEndOffset = lineEnd
      cursor = lineEnd
      continue
    }

    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const migrated = migrateSessionRecord(parsed, startSeq + events.length, 2)
      events.push(migrated)
      validEndOffset = lineEnd
      cursor = lineEnd
    } catch {
      // 检测到半截或损坏的尾部记录，停止并截断
      break
    }
  }

  const droppedTailBytes = raw.length - validEndOffset
  if (droppedTailBytes > 0) {
    const handle = await fs.promises.open(journalPath, 'r+')
    try {
      await handle.truncate(validEndOffset)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  return { events, droppedTailBytes }
}

interface LockFilePayload {
  token: string
  pid: number
  acquiredAt: number
}

const GENERATION_PATTERN = /^session\.v(\d+)\.jsonl\.gz$/

async function findLatestGeneration(dir: string): Promise<{ generation: number; filePath: string } | undefined> {
  let entries: string[]
  try {
    entries = await fs.promises.readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }

  let bestGen = -1
  let bestFile: string | undefined
  for (const name of entries) {
    const match = GENERATION_PATTERN.exec(name)
    if (match === null) continue
    const gen = Number(match[1])
    if (Number.isInteger(gen) && gen > bestGen) {
      bestGen = gen
      bestFile = path.join(dir, name)
    }
  }

  if (bestFile === undefined) return undefined
  return { generation: bestGen, filePath: bestFile }
}

export interface OpenSessionOptions {
  readonly sessionId?: string
  readonly directory: string
}

/**
 * 持有单写者租约的会话句柄。支持 `await using handle = await SessionHandle.open(...)`。
 */
export class SessionHandle implements AsyncDisposable {
  readonly directory: string
  readonly session: Session
  readonly droppedTailBytes: number
  private readonly lockPath: string
  private readonly journalPath: string
  private readonly leaseToken: string
  private generation: number
  private closed = false

  private constructor(params: {
    directory: string
    lockPath: string
    journalPath: string
    leaseToken: string
    session: Session
    generation: number
    droppedTailBytes: number
  }) {
    this.directory = params.directory
    this.lockPath = params.lockPath
    this.journalPath = params.journalPath
    this.leaseToken = params.leaseToken
    this.session = params.session
    this.generation = params.generation
    this.droppedTailBytes = params.droppedTailBytes
  }

  get currentGeneration(): number {
    return this.generation
  }

  get isClosed(): boolean {
    return this.closed
  }

  /**
   * 获取目录级排他写锁并打开会话（自动加载最新 Gzip 世代、重放日志并恢复撕裂尾行）。
   */
  static async open(options: OpenSessionOptions): Promise<SessionHandle> {
    const absDir = path.resolve(options.directory)
    await fs.promises.mkdir(absDir, { recursive: true })

    const lockPath = path.join(absDir, 'session.lock')
    const leaseToken = randomUUID()
    const payload: LockFilePayload = {
      token: leaseToken,
      pid: process.pid,
      acquiredAt: Date.now(),
    }

    try {
      const lockHandle = await fs.promises.open(lockPath, 'wx', 0o600)
      try {
        await lockHandle.writeFile(JSON.stringify(payload), 'utf8')
        await lockHandle.sync()
      } finally {
        await lockHandle.close()
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new SessionLeaseError(`会话目录 "${absDir}" 已被其他写者锁定`)
      }
      throw err
    }

    try {
      const journalPath = path.join(absDir, 'session.journal.jsonl')
      const latestGen = await findLatestGeneration(absDir)
      const allEvents: SessionEvent[] = []
      let generation = 0

      if (latestGen !== undefined) {
        generation = latestGen.generation
        const compressed = await fs.promises.readFile(latestGen.filePath)
        const decompressed = await gunzipAsync(compressed)
        const lines = decompressed.toString('utf8').split(/\r?\n/)
        for (const line of lines) {
          const trimmed = line.trim()
          if (trimmed === '') continue
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          allEvents.push(migrateSessionRecord(parsed, allEvents.length, 2))
        }
      }

      const recovered = await readAndRecoverJournal(journalPath, allEvents.length)
      allEvents.push(...recovered.events)

      const session = Session.fromEvents(options.sessionId ?? path.basename(absDir), allEvents)
      return new SessionHandle({
        directory: absDir,
        lockPath,
        journalPath,
        leaseToken,
        session,
        generation,
        droppedTailBytes: recovered.droppedTailBytes,
      })
    } catch (err) {
      await fs.promises.unlink(lockPath).catch(() => {})
      throw err
    }
  }

  /** 追加事件至内存会话并同步刷入追加日志。 */
  async append(input: SessionEventInput): Promise<SessionEvent> {
    this.assertOpen()
    const event = this.session.append(input)
    await fs.promises.appendFile(this.journalPath, `${JSON.stringify(event)}\n`, 'utf8')
    return event
  }

  /**
   * 将当前全量事件压缩为新的 `session.vN.jsonl.gz` 世代并清空活跃日志。
   */
  async compact(): Promise<{ generation: number; filePath: string; bytes: number }> {
    this.assertOpen()
    const nextGen = this.generation + 1
    const filePath = path.join(this.directory, `session.v${nextGen}.jsonl.gz`)
    const jsonl = this.session.events.map((ev) => JSON.stringify(ev)).join('\n')
    const rawBuf = Buffer.from(jsonl.length > 0 ? `${jsonl}\n` : '', 'utf8')
    const compressed = await gzipAsync(rawBuf)
    const gzBuf = Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed)

    await writeFileAtomic(filePath, gzBuf)
    await writeFileAtomic(this.journalPath, Buffer.alloc(0))
    this.generation = nextGen

    return { generation: nextGen, filePath, bytes: gzBuf.length }
  }

  /** 释放单写者租约。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      const content = await fs.promises.readFile(this.lockPath, 'utf8')
      const parsed = JSON.parse(content) as Partial<LockFilePayload>
      if (parsed.token === this.leaseToken) {
        await fs.promises.unlink(this.lockPath)
      }
    } catch {
      // 锁文件已不存在时忽略
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SessionLeaseError('SessionHandle 已关闭，无法继续写入')
    }
  }
}
