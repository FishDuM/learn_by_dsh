/**
 * 阶段 2 大作业模块：会话仓库摘要扫描与跨会话全文检索索引
 *
 * 对应 dsh 源码：packages/session-query/ 与 packages/session-search/
 *
 * 核心能力：
 * 1. `summarizeSession(session)`：提取轮次数、事件数、压缩次数、估算 Surface Token、父会话血缘等观测指标。
 * 2. `listStoredSessionIds(baseDir)`：扫描目录发现所有规范 `*.v1.jsonl` 会话文件。
 * 3. `searchSessions(sessions, query, options)`：支持大小写不敏感关键词检索与事件类型过滤，
 *    并在每条命中结果上标记 `onSurface: boolean`（该事件当前是否仍对模型可见）。
 * 4. `exportSessionTimelineMarkdown(session)`：一键导出人类可读的时间线 Markdown 档案。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { JsonlSessionStore, Session, SessionEvent, SessionEventType } from './session-engine.ts'

/** 单个会话的核心观测统计摘要 */
export interface SessionSummary {
  readonly id: string
  /** 仅追加原始日志中的事件总数（只增不减） */
  readonly eventCount: number
  /** 当前模型可见 Surface 上的活跃节点数 */
  readonly surfaceCount: number
  /** 人类完整 Transcript 中的原始消息数 */
  readonly transcriptCount: number
  /** 已开始的轮次总数 */
  readonly turnCount: number
  /** 发生过 `compaction/summary` 的次数 */
  readonly compactionCount: number
  /** 按字符数估算的当前 Surface Token 规模（用于判断窗口压力） */
  readonly estimatedSurfaceTokens: number
  /** 若由 `fork()` 生成，记录直接父会话 ID */
  readonly parentSessionId?: string
  /** 分叉/委派深度（根会话为 0） */
  readonly delegationDepth: number
  /** 可选的人类可读会话标签 */
  readonly label?: string
}

/** 跨会话关键词检索的可选过滤参数 */
export interface SearchOptions {
  /** 可选：仅检索指定事件类型（未传则检索全部事件类型） */
  readonly types?: readonly SessionEventType[]
  /** 最多返回命中条数（默认 20，最小钳制为 1） */
  readonly limit?: number
}

/** 单条跨会话搜索命中记录 */
export interface SearchHit {
  readonly sessionId: string
  readonly seq: number
  readonly time: number
  readonly type: SessionEventType
  /** 围绕关键词裁剪后的上下文摘要片段 */
  readonly snippet: string
  /**
   * 关键调试字段：该事件在当前会话是否仍处于模型可见 Surface 上。
   * - `true`: 模型下次请求仍能直接看到它
   * - `false`: 可能是纯日志事件，或是曾经可见但已被压缩 `replace` 遮蔽的历史事件
   */
  readonly onSurface: boolean
}

/** 将事件载荷序列化为可供全文检索的扁平文本 */
function extractEventSearchText(ev: SessionEvent): string {
  return JSON.stringify(ev.data)
}

/**
 * 围绕关键词首次命中位置截取上下文摘要片段。
 *
 * @param text 原始待检索文本
 * @param keyword 关键词（大小写不敏感匹配）
 * @param radius 关键词左右两侧各保留的字符半径（默认 36）
 * @returns 带可选 `…` 省略号前缀/后缀的短摘要
 */
function makeSnippet(text: string, keyword: string, radius = 36): string {
  const idx = text.toLowerCase().indexOf(keyword.toLowerCase())
  // 兜底：理论上有命中不会走到这里，但保持纯函数健壮性
  if (idx === -1) return text.slice(0, radius * 2)
  // 1. 计算不越界的截取区间
  const start = Math.max(0, idx - radius)
  const end = Math.min(text.length, idx + keyword.length + radius)
  // 2. 若左侧或右侧发生截断，补上提示性省略号
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

/**
 * 粗略估算会话当前 Surface 消息集合的 Token 数。
 * 仅遍历 `session.deriveMessages()`（而非完整日志），因此能反映压缩后真实发送给模型的窗口压力。
 * 这里采用轻量的 `Math.ceil(chars / 3)` 经验启发式，无外部 tokenizer 依赖。
 */
export function estimateSessionSurfaceTokens(session: Session): number {
  let chars = 0
  for (const msg of session.deriveMessages()) {
    for (const block of msg.content) {
      if (block.type === 'text' || block.type === 'reasoning') chars += block.text.length
      if (block.type === 'tool-call') chars += block.name.length + block.arguments.length
    }
  }
  return Math.max(0, Math.ceil(chars / 3))
}

/**
 * 提取单个会话的 9 项核心元数据与规模指标摘要。
 */
export function summarizeSession(session: Session): SessionSummary {
  // 统计已完成记录的压缩摘要事件数，直观衡量会话历史长度
  const compactionCount = session.events().filter((e) => e.type === 'compaction/summary').length
  return {
    id: session.id,
    eventCount: session.length,
    surfaceCount: session.surfaceNodes().length,
    transcriptCount: session.transcript().length,
    turnCount: session.currentTurnNumber(),
    compactionCount,
    estimatedSurfaceTokens: estimateSessionSurfaceTokens(session),
    ...(session.meta.parentSessionId ? { parentSessionId: session.meta.parentSessionId } : {}),
    delegationDepth: session.meta.delegationDepth ?? 0,
    ...(session.meta.label ? { label: session.meta.label } : {}),
  }
}

/**
 * 扫描指定目录，列出所有规范 `*.v1.jsonl` 会话文件的 ID（按字典序排序）。
 * 故意忽略旧版 `*.jsonl`（v0）和其他无关文件，避免把未迁移档案混入活跃列表。
 */
export function listStoredSessionIds(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return []
  return fs
    .readdirSync(baseDir)
    .filter((name) => name.endsWith('.v1.jsonl'))
    .map((name) => path.basename(name, '.v1.jsonl'))
    .sort()
}

/**
 * 批量从持久化存储打开目录中的所有规范 v1 会话。
 */
export function loadAllStoredSessions(store: JsonlSessionStore): Session[] {
  return listStoredSessionIds(store.baseDir).map((id) => store.open(id))
}

/**
 * 在一组会话的**完整原始事件日志**中执行大小写不敏感的关键词检索。
 *
 * 为什么遍历 `session.events()` 而不是 `session.deriveMessages()`？
 * 因为用户与调试者经常需要找回“曾经出现但后来被压缩遮蔽”的细节，
 * 同时通过提前计算的 `surfaceSeqs` 集合把每条命中的 `onSurface` 状态精准标注出来。
 *
 * @param sessions 待检索的会话集合
 * @param query 搜索关键词（会去除首尾空白；为空时直接返回 `[]`）
 * @param options 类型过滤与返回条数上限
 * @returns 命中列表
 */
export function searchSessions(
  sessions: readonly Session[],
  query: string,
  options: SearchOptions = {},
): SearchHit[] {
  // 1. 归一化关键词；空查询立即早退避免匹配整库
  const keyword = query.trim()
  if (!keyword) return []
  const lower = keyword.toLowerCase()
  const typeFilter = options.types ? new Set(options.types) : null
  const limit = Math.max(1, options.limit ?? 20)
  const hits: SearchHit[] = []

  // 2. 逐会话扫描：预先用 Set 索引当前 Surface 上的 seq，使 onSurface 判断保持 O(1)
  for (const session of sessions) {
    const surfaceSeqs = new Set(session.surfaceNodes().map((e) => e.seq))
    for (const ev of session.events()) {
      // 按事件类型白名单过滤
      if (typeFilter && !typeFilter.has(ev.type)) continue
      const text = extractEventSearchText(ev)
      if (!text.toLowerCase().includes(lower)) continue

      // 3. 记录命中结果并标注该事件是否仍位于当前模型可见表层
      hits.push({
        sessionId: session.id,
        seq: ev.seq,
        time: ev.time,
        type: ev.type,
        snippet: makeSnippet(text, keyword),
        onSurface: surfaceSeqs.has(ev.seq),
      })
      // 达到返回上限立刻提前结束，避免无谓扫描
      if (hits.length >= limit) return hits
    }
  }

  return hits
}

/**
 * 将单个会话导出为人类可读的 Markdown 时间线表格报告。
 * 包含顶部摘要指标与底部完整 Append-only 事件明细表。
 */
export function exportSessionTimelineMarkdown(session: Session): string {
  // 1. 构建头部统计摘要（若有父会话则额外打印分叉血缘）
  const summary = summarizeSession(session)
  const lines: string[] = [
    `# Session TimeMachine 时间线：\`${summary.id}\``,
    '',
    `- 事件总数：**${summary.eventCount}** | 模型可见 Surface：**${summary.surfaceCount}** | 人类 Transcript：**${summary.transcriptCount}**`,
    `- 轮次数：${summary.turnCount} | 估算 Surface Token：${summary.estimatedSurfaceTokens}`,
    ...(summary.parentSessionId ? [`- 分叉父会话：\`${summary.parentSessionId}\` (depth=${summary.delegationDepth})`] : []),
    '',
    '## 原始事件日志（Append-only Log）',
    '',
    '| seq | 事件类型 | surfaceOp | 摘要 |',
    '| ---: | :--- | :--- | :--- |',
  ]

  // 2. 逐条追加事件行，标注 append / replace(start..end) / log-only 状态
  for (const ev of session.events()) {
    const op = ev.surfaceOp
      ? ev.surfaceOp.op === 'replace'
        ? `replace(${ev.surfaceOp.startSeq}..${ev.surfaceOp.endSeq})`
        : 'append'
      : 'log-only'
    // 必须转义 JSON 字符串里的竖线 `|`，防止破坏 Markdown 表格的列对齐
    const preview = JSON.stringify(ev.data).replace(/\|/g, '\\|').slice(0, 80)
    lines.push(`| ${ev.seq} | \`${ev.type}\` | \`${op}\` | \`${preview}\` |`)
  }
  lines.push('')
  return lines.join('\n')
}
