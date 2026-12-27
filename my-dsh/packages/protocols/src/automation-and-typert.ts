import { createHmac, timingSafeEqual } from 'node:crypto'

export interface ParsedCron {
  readonly minutes: Set<number>
  readonly hours: Set<number>
  readonly dom: Set<number>
  readonly months: Set<number>
  readonly dow: Set<number>
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): {
  readonly values: Set<number>
  readonly restricted: boolean
} {
  const trimmed = field.trim()
  const restricted = trimmed !== '*'
  const values = new Set<number>()

  for (const part of trimmed.split(',')) {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`非法 Cron 步长: "${part}"`)
    }

    let start = min
    let end = max
    const range = rangePart ?? '*'
    if (range !== '*') {
      if (range.includes('-')) {
        const [a, b] = range.split('-').map(Number)
        if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b) || a > b) {
          throw new Error(`非法 Cron 范围: "${part}"`)
        }
        start = a
        end = b
      } else {
        const single = Number(range)
        if (!Number.isInteger(single)) {
          throw new Error(`非法 Cron 数值: "${part}"`)
        }
        start = single
        end = single
      }
    }

    for (let v = start; v <= end; v += step) {
      const normalized = normalizeSevenToZero && v === 7 ? 0 : v
      if (normalized < min || normalized > (normalizeSevenToZero ? 6 : max)) {
        throw new Error(`Cron 字段越界: ${v} 不在 [${min}, ${max}] 内`)
      }
      values.add(normalized)
    }
  }

  return { values, restricted }
}

/**
 * 零依赖 5 字段 Vixie Cron 调度服务（分 时 日 月 周）。
 * 严格实现 Vixie Cron 的 `dom` / `dow` OR 语义：当两者同时为非 `*` 时，满足任一即触发。
 */
export class ScheduleService {
  public parse(expression: string): ParsedCron {
    const parts = expression.trim().split(/\s+/)
    if (parts.length !== 5) {
      throw new Error(`Cron 表达式必须包含 5 个字段，当前为 ${parts.length} 个`)
    }
    const minute = parseCronField(parts[0]!, 0, 59)
    const hour = parseCronField(parts[1]!, 0, 23)
    const dom = parseCronField(parts[2]!, 1, 31)
    const month = parseCronField(parts[3]!, 1, 12)
    const dow = parseCronField(parts[4]!, 0, 7, true)

    return {
      minutes: minute.values,
      hours: hour.values,
      dom: dom.values,
      months: month.values,
      dow: dow.values,
      domRestricted: dom.restricted,
      dowRestricted: dow.restricted,
    }
  }

  public matches(expression: string, date: Date): boolean {
    const cron = this.parse(expression)
    if (!cron.minutes.has(date.getMinutes())) return false
    if (!cron.hours.has(date.getHours())) return false
    if (!cron.months.has(date.getMonth() + 1)) return false

    const domMatch = cron.dom.has(date.getDate())
    const dowMatch = cron.dow.has(date.getDay())

    // Vixie Cron 语义：dom 和 dow 都受限时取 OR；否则取 AND
    if (cron.domRestricted && cron.dowRestricted) {
      return domMatch || dowMatch
    }
    return domMatch && dowMatch
  }

  public nextRun(expression: string, fromDate: Date): Date {
    const cursor = new Date(fromDate.getTime())
    cursor.setSeconds(0, 0)
    cursor.setMinutes(cursor.getMinutes() + 1)

    const limitMinutes = 366 * 24 * 60 * 4
    for (let i = 0; i < limitMinutes; i += 1) {
      if (this.matches(expression, cursor)) {
        return cursor
      }
      cursor.setMinutes(cursor.getMinutes() + 1)
    }
    throw new Error(`未在合理搜索窗口内找到匹配时间: "${expression}"`)
  }
}

/**
 * 常量时间校验 GitHub Webhook HMAC-SHA256 签名（`sha256=<hex>`）。
 */
export function verifyGitHubSignature(
  payload: string | Buffer,
  secret: string,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false
  }
  const providedHex = signatureHeader.slice('sha256='.length)
  const expectedHex = createHmac('sha256', secret).update(payload).digest('hex')

  const provided = Buffer.from(providedHex, 'utf8')
  const expected = Buffer.from(expectedHex, 'utf8')
  if (provided.byteLength !== expected.byteLength) {
    return false
  }
  return timingSafeEqual(provided, expected)
}

export type WebhookHandler = (event: {
  readonly eventName: string
  readonly deliveryId: string
  readonly payload: unknown
}) => Promise<unknown> | unknown

export class WebhookRuntime {
  private readonly secret: string
  private readonly handlers = new Map<string, WebhookHandler>()
  private readonly seenDeliveries = new Set<string>()

  constructor(secret: string) {
    this.secret = secret
  }

  public on(eventName: string, handler: WebhookHandler): void {
    this.handlers.set(eventName, handler)
  }

  public async handle(input: {
    readonly rawBody: string | Buffer
    readonly signatureHeader: string | undefined
    readonly eventName: string
    readonly deliveryId: string
  }): Promise<{ readonly status: number; readonly accepted: boolean; readonly reason?: string; readonly result?: unknown }> {
    if (!verifyGitHubSignature(input.rawBody, this.secret, input.signatureHeader)) {
      return { status: 401, accepted: false, reason: 'INVALID_SIGNATURE' }
    }
    if (this.seenDeliveries.has(input.deliveryId)) {
      return { status: 200, accepted: false, reason: 'DUPLICATE_DELIVERY' }
    }
    this.seenDeliveries.add(input.deliveryId)

    const payload = JSON.parse(
      typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8'),
    ) as unknown
    const handler = this.handlers.get(input.eventName)
    const result = handler
      ? await handler({ eventName: input.eventName, deliveryId: input.deliveryId, payload })
      : undefined
    return { status: 200, accepted: true, result }
  }
}

export interface TypertWireDeclaration {
  readonly typeId: string
  readonly moduleId: string
  readonly version: number
  readonly fields: readonly string[]
  status: 'active' | 'unloaded'
}

/**
 * Typert 线协议注册表：
 * 模块卸载后仍保留其 wire declaration（标记为 `unloaded`），保证历史帧与在途消息仍可解析审计。
 */
export class TypertRegistry {
  private readonly declarations = new Map<string, TypertWireDeclaration>()

  public register(decl: Omit<TypertWireDeclaration, 'status'>): TypertWireDeclaration {
    const entry: TypertWireDeclaration = {
      ...decl,
      fields: [...decl.fields],
      status: 'active',
    }
    this.declarations.set(decl.typeId, entry)
    return entry
  }

  public unloadModule(moduleId: string): number {
    let count = 0
    for (const decl of this.declarations.values()) {
      if (decl.moduleId === moduleId && decl.status === 'active') {
        decl.status = 'unloaded'
        count += 1
      }
    }
    return count
  }

  public getDeclaration(typeId: string): TypertWireDeclaration | undefined {
    return this.declarations.get(typeId)
  }

  public listAll(): readonly TypertWireDeclaration[] {
    return [...this.declarations.values()]
  }
}

export interface GatewayConnection {
  readonly connectionId: string
  readonly generation: number
  ready: boolean
}

export interface GatewayFrameResult {
  readonly accepted: boolean
  readonly reason?: 'STALE_GENERATION' | 'NOT_READY' | 'UNKNOWN_CONNECTION'
}

/**
 * Typert 网关：维护单调递增的连接代际（generation）与显式 `ready` 握手屏障。
 */
export class TypertGateway {
  private seq = 0
  private readonly connections = new Map<string, GatewayConnection>()

  public openConnection(connectionId: string): GatewayConnection {
    this.seq += 1
    const conn: GatewayConnection = {
      connectionId,
      generation: this.seq,
      ready: false,
    }
    this.connections.set(connectionId, conn)
    return conn
  }

  public sendReady(connectionId: string, generation: number): GatewayFrameResult {
    const conn = this.connections.get(connectionId)
    if (!conn) return { accepted: false, reason: 'UNKNOWN_CONNECTION' }
    if (conn.generation !== generation) return { accepted: false, reason: 'STALE_GENERATION' }
    conn.ready = true
    return { accepted: true }
  }

  public acceptFrame(connectionId: string, generation: number): GatewayFrameResult {
    const conn = this.connections.get(connectionId)
    if (!conn) return { accepted: false, reason: 'UNKNOWN_CONNECTION' }
    if (conn.generation !== generation) return { accepted: false, reason: 'STALE_GENERATION' }
    if (!conn.ready) return { accepted: false, reason: 'NOT_READY' }
    return { accepted: true }
  }
}

export interface SessionRefEntry {
  readonly sessionId: string
  refCount: number
  inflight: number
}

/**
 * 会话引用计数与淘汰管理器：
 * 严格遵循 `refCount === 0 && inflight === 0` 淘汰铁律，避免在途操作期间释放会话资源。
 */
export class SessionReferenceManager {
  private readonly entries = new Map<string, SessionRefEntry>()

  private ensure(sessionId: string): SessionRefEntry {
    let entry = this.entries.get(sessionId)
    if (!entry) {
      entry = { sessionId, refCount: 0, inflight: 0 }
      this.entries.set(sessionId, entry)
    }
    return entry
  }

  public retain(sessionId: string): SessionRefEntry {
    const e = this.ensure(sessionId)
    e.refCount += 1
    return { ...e }
  }

  public release(sessionId: string): SessionRefEntry | undefined {
    const e = this.entries.get(sessionId)
    if (!e) return undefined
    e.refCount = Math.max(0, e.refCount - 1)
    return { ...e }
  }

  public beginInflight(sessionId: string): SessionRefEntry {
    const e = this.ensure(sessionId)
    e.inflight += 1
    return { ...e }
  }

  public endInflight(sessionId: string): SessionRefEntry | undefined {
    const e = this.entries.get(sessionId)
    if (!e) return undefined
    e.inflight = Math.max(0, e.inflight - 1)
    return { ...e }
  }

  public tryEvict(sessionId: string): boolean {
    const e = this.entries.get(sessionId)
    if (!e) return false
    if (e.refCount === 0 && e.inflight === 0) {
      this.entries.delete(sessionId)
      return true
    }
    return false
  }

  public get(sessionId: string): SessionRefEntry | undefined {
    const e = this.entries.get(sessionId)
    return e ? { ...e } : undefined
  }
}

/**
 * 会话已读游标存储：按 `(sessionId, clientId)` 单调推进已读水位线并计算未读条数。
 */
export class SessionReadStateStore {
  private readonly cursors = new Map<string, number>()

  private key(sessionId: string, clientId: string): string {
    return `${sessionId}::${clientId}`
  }

  public markRead(sessionId: string, clientId: string, seq: number): number {
    const k = this.key(sessionId, clientId)
    const prev = this.cursors.get(k) ?? 0
    const next = Math.max(prev, seq)
    this.cursors.set(k, next)
    return next
  }

  public getCursor(sessionId: string, clientId: string): number {
    return this.cursors.get(this.key(sessionId, clientId)) ?? 0
  }

  public unreadCount(sessionId: string, clientId: string, latestSeq: number): number {
    return Math.max(0, latestSeq - this.getCursor(sessionId, clientId))
  }
}

export type SlotCardinality = 'single' | 'multiple'

export interface SlotRegistration<T = unknown> {
  readonly id: string
  readonly value: T
}

/**
 * 插槽注册表：显式强制 `single` 与 `multiple` 基数语义。
 */
export class SlotRegistry {
  private readonly slots = new Map<
    string,
    { cardinality: SlotCardinality; items: SlotRegistration[] }
  >()

  public defineSlot(name: string, cardinality: SlotCardinality): void {
    if (!this.slots.has(name)) {
      this.slots.set(name, { cardinality, items: [] })
    }
  }

  public register<T>(slotName: string, entry: SlotRegistration<T>): void {
    const slot = this.slots.get(slotName)
    if (!slot) {
      throw new Error(`未定义插槽 "${slotName}"`)
    }
    if (slot.cardinality === 'single' && slot.items.length >= 1) {
      throw new Error(`插槽 "${slotName}" 基数为 single，禁止重复注册`)
    }
    slot.items.push(entry)
  }

  public getItems<T = unknown>(slotName: string): readonly SlotRegistration<T>[] {
    const slot = this.slots.get(slotName)
    if (!slot) return []
    return slot.items as readonly SlotRegistration<T>[]
  }
}
