/**
 * 阶段 2 练习骨架：事件溯源会话引擎 (Event-Sourced Session Log)
 *
 * 使用方法：
 * 1. 运行 `pnpm test:starter stages/stage-02-session-log/starter/starter.test.ts` 看到红灯；
 * 2. 按各函数/类的中文 TODO 步骤逐个实现 append-only 日志、Surface 投影、fork 与 JSONL 崩溃修复；
 * 3. 卡住时可对照参考实现 `../capstone/session-engine.ts`。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

// ===================== 1. 内容块与消息词汇 =====================

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  readonly arguments: string
}

export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock

export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface SystemMessage {
  readonly role: 'system'
  readonly content: readonly ContentBlock[]
}

export interface UserMessage {
  readonly role: 'user'
  readonly id: string
  readonly source: 'user' | 'context' | 'steer' | 'compaction-summary' | 'subagent-result'
  readonly content: readonly ContentBlock[]
}

export interface AssistantMessage {
  readonly role: 'assistant'
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
}

export interface ToolResultMessage {
  readonly role: 'tool-result'
  readonly toolCallId: string
  readonly toolName: string
  readonly content: readonly ContentBlock[]
  readonly isError?: boolean
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage

// ===================== 2. 会话事件词汇 =====================

export type TurnEndReason = 'completed' | 'cancelled' | 'error' | 'interrupted'

export interface SessionEventMap {
  'turn/start': { turn: number }
  'turn/end': { turn: number; reason: TurnEndReason; detail?: string }
  'step/start': { turn: number; step: number }
  'step/end': { turn: number; step: number }
  'system/message': { turn: number; step: number; message: SystemMessage }
  'user/message': { turn: number; step: number; message: UserMessage }
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage
    interrupted?: true
  }
  'assistant/attempt': {
    turn: number
    step: number
    status: 'failed' | 'retried' | 'cancelled'
    error?: string
  }
  'tool/call': {
    turn: number
    step: number
    callId: string
    name: string
    arguments: string
  }
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { code: string; reason?: string }
  }
  'compaction/start': { turn: number | null; compactionId: string }
  'compaction/summary': {
    compactionId: string
    shadowedRange: { startSeq: number; endSeq: number }
    shadowedSeqs: number[]
    estimatedTokensBefore: number
    estimatedTokensAfter: number
  }
  'compaction/end': { turn: number | null; compactionId: string; error?: string }
  'session/end-seed': { inherited?: true; parentSessionId?: string }
}

export type SessionEventType = keyof SessionEventMap

export type SurfaceOp =
  | { readonly op: 'append' }
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

export interface SessionEvent<T extends SessionEventType = SessionEventType> {
  readonly seq: number
  readonly time: number
  readonly type: T
  readonly data: SessionEventMap[T]
  readonly surfaceOp?: SurfaceOp
}

/**
 * 判断某事件类型是否允许参与 Surface（模型可见消息视图）。
 *
 * TODO：白名单为 `system/message`、`user/message`、`assistant/message`、`tool/result`。
 */
export function isSurfaceEligible(type: SessionEventType): boolean {
  void type
  throw new Error('TODO: 请按阶段 2 教程完成实现')
}

// ===================== 3. 核心 Session 类 =====================

export interface SessionMeta {
  readonly cwd?: string
  readonly parentSessionId?: string
  readonly delegationDepth?: number
  readonly label?: string
}

export type SessionEventListener = (event: SessionEvent) => void

/**
 * 事件溯源会话核心类。
 *
 * 核心不变式：
 * - `log[i].seq === i` 始终成立；
 * - 写入前做 JSON 无损克隆与递归 `Object.freeze` 深冻结；
 * - `replace` 按当前 Surface 节点数组的**位置索引**判断区间（而非数值大小）。
 */
export class Session {
  readonly id: string
  readonly meta: SessionMeta

  /**
   * TODO 实现步骤：
   * 1. 保存 `id` 并浅冻结 `meta`；
   * 2. 遍历 `seedEvents`：校验 `ev.seq === log.length`，深冻结后推入 `log`；
   * 3. 若种子事件包含 `surfaceOp.op === 'replace'`，同步累加 `_surfaceGeneration`。
   */
  constructor(id: string, meta: SessionMeta = {}, seedEvents: readonly SessionEvent[] = []) {
    this.id = id
    this.meta = Object.freeze({ ...meta })
    void seedEvents
  }

  /** 当前日志总事件数（只增不减）。 */
  get length(): number {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /** Surface 发生 `replace` 压缩替换的累计代数。 */
  get surfaceGeneration(): number {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /** 订阅实时会话事件，返回取消订阅函数。 */
  subscribe(listener: SessionEventListener): () => void {
    void listener
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /** 返回完整仅追加日志的浅拷贝快照。 */
  events(): readonly SessionEvent[] {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /**
   * 追加一条持久事件到日志尾部。
   *
   * TODO 实现步骤：
   * 1. 消息类事件省略 `surfaceOp` 时默认赋予 `{ op: 'append' }`；
   * 2. 禁止非消息类事件携带 `surfaceOp`（抛错）；
   * 3. 若为 `replace`，校验 `startSeq` / `endSeq` 均在当前 `surfaceNodes()` 中且 `startIdx <= endIdx`，再递增 `surfaceGeneration`；
   * 4. 构造 `{ seq: log.length, time: Date.now(), type, data, ...(resolvedSurfaceOp ? { surfaceOp } : {}) }`，
   *    执行 `JSON.parse(JSON.stringify(...))` + 递归 `Object.freeze`；
   * 5. 先推入 `log`，再遍历订阅者快照广播。
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    surfaceOp?: SurfaceOp,
  ): SessionEvent<T> {
    void type
    void data
    void surfaceOp
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /** 按日志顺序重放 `surfaceOp`，返回当前模型可见的 Surface 事件节点列表。 */
  surfaceNodes(): SessionEvent[] {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /**
   * 纯函数派生 LLM 消息历史（基于 `surfaceNodes()`，过滤空内容的 `system`/`assistant` 消息）。
   */
  deriveMessages(): Message[] {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /**
   * 人类可读完整对话记录（只保留原始 `log` 中 `surfaceOp.op === 'append'` 的消息，忽略 `replace` 摘要）。
   */
  transcript(): Message[] {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /** 扫描 `turn/start` 返回当前最新轮次号（尚无轮次时返回 0）。 */
  currentTurnNumber(): number {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  /**
   * 在指定 `seq` 边界分叉出独立子 Session，并追加 `session/end-seed { inherited: true, parentSessionId }` 界碑。
   * TODO：更新 `parentSessionId` 与 `delegationDepth = (this.meta.delegationDepth ?? 0) + 1`。
   */
  fork(childId: string, upToSeq?: number): Session {
    void childId
    void upToSeq
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }
}

// ===================== 4. JSONL 持久化与崩溃修复 =====================

/**
 * 基于 JSONL 的本地磁盘会话存储（`<safeId>.v1.jsonl`）。
 *
 * TODO 实现步骤：
 * 1. `constructor(baseDir)`：保存路径并 `fs.mkdirSync(baseDir, { recursive: true })`；
 * 2. `filePath(sessionId)`：用正则清洗非法字符，返回 `${safeId}.v1.jsonl`；
 * 3. `attach(session)`：文件不存在时写入 `_header` 行与已有事件；订阅后续事件逐行 `appendFileSync`；
 * 4. `open(sessionId)`：读取解析 `_header` 与事件行重建 `Session`，若存在未闭合的 `turn/start`，
 *    通过**纯追加**补写 `turn/end (reason: 'interrupted')` 与 `session/end-seed`。
 */
export class JsonlSessionStore {
  readonly baseDir: string

  constructor(baseDir: string) {
    this.baseDir = baseDir
  }

  filePath(sessionId: string): string {
    void sessionId
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  attach(session: Session): () => void {
    void session
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  open(sessionId: string): Session {
    void sessionId
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }
}

// ===================== 5. 挂载为 Stage 1 插件（SessionService） =====================

export class SessionService {
  constructor(ctx: MiniContext, store?: JsonlSessionStore) {
    void ctx
    void store
  }

  create(id: string, meta?: SessionMeta): Session {
    void id
    void meta
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  register(session: Session): void {
    void session
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  get(id: string): Session | undefined {
    void id
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }

  list(): Session[] {
    throw new Error('TODO: 请按阶段 2 教程完成实现')
  }
}

export function createSessionPlugin(persistDir?: string): PluginDefinition {
  void persistDir
  throw new Error('TODO: 请按阶段 2 教程完成实现')
}
