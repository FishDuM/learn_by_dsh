/**
 * 会话投影注册表（SessionProjectionRegistry）与跨会话倒排关键字索引（SessionSearchIndex）。
 */

import type { SessionEvent } from './session.ts'

export interface ProjectionErrorRecord {
  readonly seq: number
  readonly error: unknown
}

export interface SessionProjection<TState> {
  readonly name: string
  readonly initialState: TState
  /** 同步折叠函数：返回与输入相同引用（`Object.is`）时跳过更新通知。 */
  fold(state: TState, event: SessionEvent): TState
  onChange?(next: TState, prev: TState, seq: number): void
  onError?(error: unknown, seq: number): void
}

interface RegisteredProjection {
  readonly def: SessionProjection<unknown>
  state: unknown
  lastGoodSeq: number
  lastError: ProjectionErrorRecord | undefined
  changeCount: number
}

/**
 * 同步投影注册表：
 * - 通过 `Object.is` 判定状态是否真正变化，无变化则跳过通知；
 * - 单个投影抛错时仅将该投影锁定在出错前的 `lastGoodSeq`，记录错误并继续执行其余投影。
 */
export class SessionProjectionRegistry {
  private readonly projections = new Map<string, RegisteredProjection>()

  register<TState>(projection: SessionProjection<TState>): this {
    if (this.projections.has(projection.name)) {
      throw new Error(`投影 "${projection.name}" 已注册`)
    }
    this.projections.set(projection.name, {
      def: projection as SessionProjection<unknown>,
      state: projection.initialState,
      lastGoodSeq: -1,
      lastError: undefined,
      changeCount: 0,
    })
    return this
  }

  /** 将单条事件同步应用到全部已注册投影。 */
  apply(event: SessionEvent): void {
    for (const entry of this.projections.values()) {
      try {
        const next = entry.def.fold(entry.state, event)
        if (!Object.is(entry.state, next)) {
          const prev = entry.state
          entry.state = next
          entry.changeCount++
          entry.def.onChange?.(next, prev, event.seq)
        }
        entry.lastGoodSeq = event.seq
      } catch (error) {
        entry.lastError = { seq: event.seq, error }
        entry.def.onError?.(error, event.seq)
      }
    }
  }

  /** 从头重建所有投影状态。 */
  rebuild(events: readonly SessionEvent[]): void {
    for (const entry of this.projections.values()) {
      entry.state = entry.def.initialState
      entry.lastGoodSeq = -1
      entry.lastError = undefined
      entry.changeCount = 0
    }
    for (const event of events) {
      this.apply(event)
    }
  }

  getState<TState>(name: string): TState {
    const entry = this.projections.get(name)
    if (entry === undefined) throw new Error(`未找到投影: "${name}"`)
    return entry.state as TState
  }

  getCursor(name: string): number {
    const entry = this.projections.get(name)
    if (entry === undefined) throw new Error(`未找到投影: "${name}"`)
    return entry.lastGoodSeq
  }

  getChangeCount(name: string): number {
    const entry = this.projections.get(name)
    if (entry === undefined) throw new Error(`未找到投影: "${name}"`)
    return entry.changeCount
  }

  getError(name: string): ProjectionErrorRecord | undefined {
    const entry = this.projections.get(name)
    if (entry === undefined) throw new Error(`未找到投影: "${name}"`)
    return entry.lastError
  }
}

// ---------------------------------------------------------------------------
// 跨会话倒排关键字索引
// ---------------------------------------------------------------------------

export interface SearchHit {
  readonly sessionId: string
  readonly seq: number
  readonly score: number
  readonly snippet: string
  readonly matchedTerms: readonly string[]
}

export interface SearchOptions {
  readonly limit?: number
  readonly sessionId?: string
}

interface IndexedDoc {
  readonly sessionId: string
  readonly seq: number
  readonly text: string
}

const CJK_RUN_PATTERN = /[\u4e00-\u9fff]+/g
const ASCII_WORD_PATTERN = /[a-z0-9_]+/g

/**
 * 中英文混合分词器：英文/数字按词提取小写词元，连续中文按双字切片（bigram）及整段单字降级。
 */
export function tokenizeText(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []

  const words = lower.match(ASCII_WORD_PATTERN)
  if (words !== null) {
    for (const w of words) {
      tokens.push(w)
    }
  }

  const cjkRuns = lower.match(CJK_RUN_PATTERN)
  if (cjkRuns !== null) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run)
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.push(run.slice(i, i + 2))
        }
      }
    }
  }

  return tokens
}

function extractEventSearchText(event: SessionEvent): string {
  switch (event.kind) {
    case 'user_message':
    case 'assistant_message':
    case 'system_message':
    case 'tool_result':
      return event.content
    case 'surface_replace':
      return event.replacement !== null ? event.replacement.content : ''
    case 'metadata':
      return ''
  }
}

/**
 * 跨会话内存倒排索引。
 */
export class SessionSearchIndex {
  private readonly inverted = new Map<string, Set<string>>()
  private readonly docs = new Map<string, IndexedDoc>()
  private readonly sessionDocKeys = new Map<string, Set<string>>()

  /** 索引或更新整个会话的事件列表。 */
  indexSession(sessionId: string, events: readonly SessionEvent[]): void {
    this.removeSession(sessionId)
    const keys = new Set<string>()

    for (const event of events) {
      const text = extractEventSearchText(event)
      if (text.trim() === '') continue
      const docKey = `${sessionId}::${event.seq}`
      keys.add(docKey)
      this.docs.set(docKey, { sessionId, seq: event.seq, text })

      const terms = new Set(tokenizeText(text))
      for (const term of terms) {
        let posting = this.inverted.get(term)
        if (posting === undefined) {
          posting = new Set()
          this.inverted.set(term, posting)
        }
        posting.add(docKey)
      }
    }

    if (keys.size > 0) {
      this.sessionDocKeys.set(sessionId, keys)
    }
  }

  /** 移除指定会话的所有索引记录。 */
  removeSession(sessionId: string): void {
    const keys = this.sessionDocKeys.get(sessionId)
    if (keys === undefined) return

    for (const docKey of keys) {
      const doc = this.docs.get(docKey)
      if (doc !== undefined) {
        for (const term of new Set(tokenizeText(doc.text))) {
          const posting = this.inverted.get(term)
          if (posting !== undefined) {
            posting.delete(docKey)
            if (posting.size === 0) {
              this.inverted.delete(term)
            }
          }
        }
        this.docs.delete(docKey)
      }
    }
    this.sessionDocKeys.delete(sessionId)
  }

  /** 执行关键字检索并按匹配词项数量排序返回。 */
  search(query: string, options?: SearchOptions): SearchHit[] {
    const terms = Array.from(new Set(tokenizeText(query)))
    if (terms.length === 0) return []

    const scores = new Map<string, { score: number; matched: Set<string> }>()
    for (const term of terms) {
      const posting = this.inverted.get(term)
      if (posting === undefined) continue
      for (const docKey of posting) {
        const doc = this.docs.get(docKey)
        if (doc === undefined) continue
        if (options?.sessionId !== undefined && doc.sessionId !== options.sessionId) {
          continue
        }
        let entry = scores.get(docKey)
        if (entry === undefined) {
          entry = { score: 0, matched: new Set() }
          scores.set(docKey, entry)
        }
        entry.score += 1
        entry.matched.add(term)
      }
    }

    const hits: SearchHit[] = []
    for (const [docKey, info] of scores.entries()) {
      const doc = this.docs.get(docKey)
      if (doc === undefined) continue
      const snippet = doc.text.length > 120 ? `${doc.text.slice(0, 120)}...` : doc.text
      hits.push({
        sessionId: doc.sessionId,
        seq: doc.seq,
        score: info.score / terms.length,
        snippet,
        matchedTerms: Array.from(info.matched),
      })
    }

    hits.sort((a, b) => b.score - a.score || a.sessionId.localeCompare(b.sessionId) || a.seq - b.seq)
    const limit = options?.limit ?? 20
    return hits.slice(0, limit)
  }
}
