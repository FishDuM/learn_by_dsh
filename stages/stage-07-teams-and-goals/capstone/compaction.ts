/**
 * 阶段 7 大作业模块 1：工具配对平衡压缩与 CONTEXT_OVERFLOW 原地恢复引擎（ctx.compaction）
 *
 * 对应 dsh 源码：
 * - packages/compaction/compaction/src/types.ts
 * - packages/compaction/compaction-basic/src/{region,index}.ts
 * - docs/subsystems/compaction.zh.md
 *
 * 相比基础版本，本模块补齐了生产级长时会话必需的 4 大工程机制：
 * 1. **工具配对平衡切割**：`isToolPairingBalancedAt()` 确保绝不拦腰斩断 `tool-call` 与 `tool/result`；
 * 2. **旧工具结果剪枝（`pruneOldToolResults`）**：低成本先用 `surfaceOp: replace` 缩减过长的历史工具输出；
 * 3. **双触发机制**：
 *    - 预防性触发：`agent/pre-step` 估算 Token 超阈值提前压缩；
 *    - 急救性触发：`agent/request-finish` 捕获 `CONTEXT_OVERFLOW` 后立刻压缩并返回 `{ kind: 'retry' }` 在同一开放步骤原地重算历史重试！
 * 4. **事务锁事件对**：`compaction/start` → `user/message(replace)` → `compaction/summary` → `compaction/end`。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type {
  Session,
  SessionEvent,
  SessionEventMap,
  ToolCallBlock,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import { estimateMessagesTokens, type AssembledResponse } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'

/**
 * 一次成功压缩（compaction）执行后产出的结构化结果摘要。
 *
 * 用于事件通知（`compaction/completed`、`compaction/overflow-recovered`）
 * 以及 CLI / UI 展示本次压缩究竟遮蔽了哪些历史节点、节省了多少估算 Token。
 */
export interface CompactionResult {
  /** 本次压缩事务的唯一标识，串联 start / summary / end 三个事件 */
  readonly compactionId: string
  /** 被遮蔽（shadowed）区间的起始事件序号（含） */
  readonly startSeq: number
  /** 被遮蔽区间的结束事件序号（含） */
  readonly endSeq: number
  /** 被本次摘要替代的所有原始 Surface 节点 seq 列表（原事件仍永久保留在日志里） */
  readonly shadowedSeqs: number[]
  /** 写入 `user/message(source: 'compaction-summary')` 的摘要文本 */
  readonly summaryText: string
  /** 压缩前整个会话派生消息的估算 Token 数 */
  readonly estimatedTokensBefore: number
  /** 压缩后整个会话派生消息的估算 Token 数 */
  readonly estimatedTokensAfter: number
}

/**
 * 压缩插件与 `CompactionService` 的可调参数。
 *
 * 所有阈值都是可选的，未传时回退到适合教学与本地演示的保守默认值。
 */
export interface CompactionOptions {
  /** 预防性自动压缩 Token 阈值：超过后在 `agent/pre-step` 提前触发压缩 */
  readonly tokenThreshold?: number
  /** 压缩后至少保留尾部多少个 Surface 节点不动，保护模型当前正在推理的上下文 */
  readonly keepRecentNodes?: number
  /** 剪枝阈值：旧 `tool/result` 正文超过该字符数时，先低成本截断预览而不调 LLM */
  readonly pruneToolResultChars?: number
  /** 单步 `CONTEXT_OVERFLOW` 原地重试上限（默认 1，防止单条超窗消息导致死循环） */
  readonly maxOverflowRetries?: number
  /** 可选自定义摘要函数；未提供时使用零成本的确定性抽取式摘要器 */
  readonly summarizer?: (events: readonly SessionEvent[]) => Promise<string> | string
}

/**
 * 检查候选切割索引 `cutIndex` 处是否保持 `tool-call` 与 `tool/result` 严格配对平衡。
 *
 * 为什么必须检查：大模型 API 要求每个 `tool/result` 前面必须存在同 ID 的 `assistant(tool-call)`，
 * 且每个 `assistant(tool-call)` 后面必须紧跟对应的 `tool/result`。一旦切割线把这对消息拦腰斩断，
 * 服务商就会直接返回 400 Bad Request。
 *
 * @param nodes 当前 Surface 节点数组（按时间顺序排列）
 * @param cutIndex 候选切割边界（开区间上界：检查 `[0, cutIndex)` 子区间）
 * @returns 若 `pendingCalls` 清空返回 `true`，表示在该索引处切割不会留下孤儿工具调用
 */
export function isToolPairingBalancedAt(nodes: readonly SessionEvent[], cutIndex: number): boolean {
  // 1. 维护“已发出但尚未收到结果”的 toolCallId 集合
  const pendingCalls = new Set<string>()
  // 2. 顺序扫描切割点之前的所有 Surface 节点，跟踪未闭合的工具调用
  for (let i = 0; i < cutIndex; i++) {
    const ev = nodes[i]!
    if (ev.type === 'assistant/message') {
      const msg = (ev.data as SessionEventMap['assistant/message']).message
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          pendingCalls.add((block as ToolCallBlock).id)
        }
      }
    } else if (ev.type === 'tool/result') {
      const msg = (ev.data as SessionEventMap['tool/result']).message
      // 收到对应结果即视为配对闭合，从待匹配集合移除
      pendingCalls.delete(msg.toolCallId)
    }
  }
  // 3. 只有集合为空，才说明切割线左侧不存在悬空的 tool-call
  return pendingCalls.size === 0
}

/**
 * 第一段低成本瘦身：剪枝超长的早期 `tool/result` 正文，不调用任何 LLM。
 *
 * 不变式：
 * - 绝不触碰尾部最近 `keepRecentNodes` 个节点，以免抹掉模型下一步推理所需的原始证据；
 * - 通过 `surfaceOp: { op: 'replace', startSeq: ev.seq, endSeq: ev.seq }` 原地替换视图节点，
 *   原始超长日志仍永久留在追加日志中供审计与回放；
 * - 完整保留 `toolCallId`、`toolName`、`turn`、`step` 与 `error`，工具配对不变式 100% 不受损。
 *
 * @param session 目标会话对象
 * @param options 保留节点数与字符阈值配置
 * @returns 实际被剪枝的旧 `tool/result` 节点数量
 */
export function pruneOldToolResults(
  session: Session,
  options: { keepRecentNodes?: number; maxChars?: number } = {},
): number {
  const keepRecentNodes = options.keepRecentNodes ?? 2
  const maxChars = options.maxChars ?? 600
  const surface = session.surfaceNodes()
  // 1. 计算可剪枝上界，保证尾部 `keepRecentNodes` 个节点完全不受影响
  const limitIdx = Math.max(0, surface.length - keepRecentNodes)
  let pruned = 0

  for (let i = 0; i < limitIdx; i++) {
    const ev = surface[i]!
    // 2. 只针对工具返回值进行瘦身，不改动用户输入与助手推理正文
    if (ev.type !== 'tool/result') continue
    const data = ev.data as SessionEventMap['tool/result']
    const fullText = data.message.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    if (fullText.length <= maxChars) continue

    // 3. 保留前半段 `maxChars / 2` 字符作为关键上下文预览，并显式标注裁剪字符数
    const shortened = `${fullText.slice(0, Math.floor(maxChars / 2))}\n...[已由 Compaction 剪枝 ${fullText.length - Math.floor(maxChars / 2)} 字符]...\n`
    // 4. 追加 replace 视图操作，仅替换该单节点的可见内容，不破坏不可变日志
    session.append(
      'tool/result',
      {
        turn: data.turn,
        step: data.step,
        message: {
          ...data.message,
          content: [{ type: 'text', text: shortened }],
        },
        ...(data.error ? { error: data.error } : {}),
      },
      { op: 'replace', startSeq: ev.seq, endSeq: ev.seq },
    )
    pruned += 1
  }
  return pruned
}

/**
 * 默认的零成本抽取式摘要器：当用户未注入 LLM 摘要函数时提供确定性兜底。
 *
 * 提取用户指令、助手结论、工具调用名与工具返回摘要片段，最多保留 12 条要点；
 * 跳过 `source === 'context'` 的内部注入消息，避免重复堆叠系统提示噪音。
 */
function defaultExtractiveSummarizer(events: readonly SessionEvent[]): string {
  const highlights: string[] = []
  for (const ev of events) {
    if (ev.type === 'user/message') {
      const msg = (ev.data as SessionEventMap['user/message']).message
      const text = msg.content.map((c) => ('text' in c ? c.text : '')).join(' ').trim()
      if (text && msg.source !== 'context') {
        highlights.push(`- 用户(${msg.source}): ${text.slice(0, 80)}`)
      }
    } else if (ev.type === 'assistant/message') {
      const msg = (ev.data as SessionEventMap['assistant/message']).message
      const text = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => (c as { text: string }).text)
        .join(' ')
        .trim()
      const calls = msg.content.filter((c) => c.type === 'tool-call').map((c) => (c as ToolCallBlock).name)
      if (text) highlights.push(`- 助手: ${text.slice(0, 80)}`)
      if (calls.length > 0) highlights.push(`- 调用工具: ${calls.join(', ')}`)
    } else if (ev.type === 'tool/result') {
      const msg = (ev.data as SessionEventMap['tool/result']).message
      const text = msg.content.map((c) => ('text' in c ? c.text : '')).join(' ').trim()
      highlights.push(`- 工具[${msg.toolName}]结果: ${text.slice(0, 60)}`)
    }
  }
  return `[历史上下文压缩摘要]\n以下是早期对话与工具执行的关键事实浓缩：\n${highlights.slice(0, 12).join('\n')}`
}

// 进程内单调递增计数器，配合时间戳生成易于排查的唯一 compactionId
let compactionCounter = 0

/**
 * 上下文压缩服务（挂载为 `ctx.compaction`）。
 *
 * 负责维护会话级并发互斥锁（`activeLocks`），按“先剪枝、再找配对安全边界、
 * 最后写入事务锁事件对替换摘要”的严格顺序执行无损压缩。
 */
export class CompactionService {
  private readonly options: {
    tokenThreshold: number
    keepRecentNodes: number
    pruneToolResultChars: number
    maxOverflowRetries: number
    summarizer?: (events: readonly SessionEvent[]) => Promise<string> | string
  }
  /** 按 `session.id` 加锁，防止同一个会话同时触发两次重叠压缩导致区间冲突 */
  private readonly activeLocks = new Set<string>()

  constructor(options: CompactionOptions = {}) {
    this.options = {
      tokenThreshold: options.tokenThreshold ?? 400,
      keepRecentNodes: options.keepRecentNodes ?? 2,
      pruneToolResultChars: options.pruneToolResultChars ?? 600,
      maxOverflowRetries: options.maxOverflowRetries ?? 1,
      summarizer: options.summarizer,
    }
  }

  /** 判断当前会话派生后的消息是否已达到预防性压缩阈值 */
  needsCompaction(session: Session): boolean {
    return estimateMessagesTokens(session.deriveMessages()) >= this.options.tokenThreshold
  }

  /**
   * 立即对指定会话执行一次两段式配对安全压缩。
   *
   * 执行步骤：
   * 1. 若会话已在压缩中（命中 `activeLocks`），直接返回 `null` 避免重入；
   * 2. 先调用 `pruneOldToolResults()` 做零成本旧工具结果剪枝；
   * 3. 跳过开头的 `system/message`，并从尾部预留区向前寻找最大的工具配对平衡边界；
   * 4. 以 `compaction/start` → `user/message(replace)` → `compaction/summary` → `compaction/end`
   *    事务事件对提交摘要，失败时也务必写入带 `error` 的 `compaction/end` 并在 `finally` 释放锁。
   *
   * @param session 待压缩会话
   * @param turn 当前轮次号（用于审计记录，可为空）
   * @param keepRecentOverride 急救场景（如 `CONTEXT_OVERFLOW`）下临时覆盖保留节点数
   * @returns 压缩结果对象；若无安全可压缩区间或正处于压缩锁内则返回 `null`
   */
  async compactNow(session: Session, turn: number | null = null, keepRecentOverride?: number): Promise<CompactionResult | null> {
    // 1. 会话级互斥检查，防止并发请求重复开启压缩事务
    if (this.activeLocks.has(session.id)) return null

    // 2. 第一段：低成本剪枝超长的早期工具输出，尽量先在不调摘要器的前提下释放空间
    pruneOldToolResults(session, {
      keepRecentNodes: keepRecentOverride ?? this.options.keepRecentNodes,
      maxChars: this.options.pruneToolResultChars,
    })

    // 3. 重新读取 Surface 视图，跳过开头的 system/message（系统人设与安全规则永不压进摘要）
    const surface = session.surfaceNodes()
    const firstCompactableIdx = surface.findIndex((e) => e.type !== 'system/message')
    if (firstCompactableIdx === -1) return null

    // 4. 从理想切割点向左回退，直到找到最大且保持 tool-call / tool/result 成对平衡的边界
    const keepRecent = keepRecentOverride ?? this.options.keepRecentNodes
    let cutIdx = surface.length - keepRecent
    while (cutIdx > firstCompactableIdx + 1 && !isToolPairingBalancedAt(surface, cutIdx)) {
      cutIdx -= 1
    }
    // 若至少都无法凑出 2 个可压缩节点，宁可放弃压缩也不做危险切割
    if (cutIdx <= firstCompactableIdx + 1) return null

    // 5. 提取将被遮蔽的目标切片，并记录压缩前估算 Token 数
    const targetSlice = surface.slice(firstCompactableIdx, cutIdx)
    const startSeq = targetSlice[0]!.seq
    const endSeq = targetSlice.at(-1)!.seq
    const shadowedSeqs = targetSlice.map((e) => e.seq)
    const tokensBefore = estimateMessagesTokens(session.deriveMessages())

    compactionCounter += 1
    const compactionId = `cmp_${Date.now()}_${compactionCounter}`

    // 6. 开启事务锁并写入 compaction/start，标记不可中断压缩区间开始
    this.activeLocks.add(session.id)
    session.append('compaction/start', { turn, compactionId })

    try {
      // 7. 生成压缩摘要文本（支持异步自定义 LLM 摘要器）
      const summaryText = this.options.summarizer
        ? await this.options.summarizer(targetSlice)
        : defaultExtractiveSummarizer(targetSlice)

      // 8. 写入带 surfaceOp: replace 的摘要节点，无损遮蔽 [startSeq, endSeq] 旧视图
      session.append(
        'user/message',
        {
          turn: turn ?? session.currentTurnNumber(),
          step: 0,
          message: {
            role: 'user',
            id: `summary_${compactionId}`,
            source: 'compaction-summary',
            content: [{ type: 'text', text: summaryText }],
          },
        },
        { op: 'replace', startSeq, endSeq },
      )

      // 9. 记录压缩前后 Token 对比与被遮蔽序号清单，供审计与 UI 展示
      const tokensAfter = estimateMessagesTokens(session.deriveMessages())
      session.append('compaction/summary', {
        compactionId,
        shadowedRange: { startSeq, endSeq },
        shadowedSeqs,
        estimatedTokensBefore: tokensBefore,
        estimatedTokensAfter: tokensAfter,
      })
      // 10. 正常结束事务，配对闭合 compaction/start
      session.append('compaction/end', { turn, compactionId })

      return {
        compactionId,
        startSeq,
        endSeq,
        shadowedSeqs,
        summaryText,
        estimatedTokensBefore: tokensBefore,
        estimatedTokensAfter: tokensAfter,
      }
    } catch (err) {
      // 异常路径同样写入带 error 的 compaction/end，确保日志里的事务对始终成对闭合
      session.append('compaction/end', {
        turn,
        compactionId,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    } finally {
      // 无论成功或抛错，都必须释放会话级压缩锁
      this.activeLocks.delete(session.id)
    }
  }

  /** 对外只读暴露单步 `CONTEXT_OVERFLOW` 最大重试次数 */
  get maxOverflowRetries(): number {
    return this.options.maxOverflowRetries
  }
}

/**
 * 创建阶段 7 高级压缩插件，挂接“预防性 pre-step 压缩 + 急救性 request-finish 原地重试”双闭环。
 *
 * 为什么 `CONTEXT_OVERFLOW` 恢复必须挂在 `agent/request-finish` 而不是底层 `llm-retry`：
 * 因为底层 HTTP 重试只会原封不动重发那份已经超窗的请求，永远不可能成功；
 * 只有在 AgentLoop 的开放步骤里压缩会话、重新派生消息并原地 `{ kind: 'retry' }`，
 * 才能在不重复写入 `user/message` 的前提下真正让请求变短并通过模型校验。
 */
export function createCompactionPlugin(options: CompactionOptions = {}): PluginDefinition {
  return {
    name: 'compaction-advanced',
    inject: ['agents'],
    apply(ctx: MiniContext) {
      const svc = new CompactionService(options)
      ctx.provide('compaction', svc)

      // 1. 按 `agentId:turn:step` 粒度记录每个开放步骤已消耗的溢出急救次数，防止死循环
      const overflowRetryCount = new Map<string, number>()

      // 2. 预防性压力触发（agent/pre-step）：发送请求前估算 Token 超阈值即提前压缩
      ctx.on(
        'agent/pre-step',
        async (agent: MiniAgent, _messages: unknown, meta: { turn: number }, next: () => unknown) => {
          if (svc.needsCompaction(agent.session)) {
            const res = await svc.compactNow(agent.session, meta.turn)
            if (res) ctx.emit('compaction/completed', agent, res)
          }
          return next()
        },
      )

      // 3. 急救性溢出恢复（agent/request-finish）：捕获真实 CONTEXT_OVERFLOW 后原地压缩重试
      ctx.on(
        'agent/request-finish',
        async (
          agent: MiniAgent,
          assembled: AssembledResponse,
          meta: { turn: number; step: number },
          next: () => unknown,
        ) => {
          // 仅处理明确标记为 CONTEXT_OVERFLOW 的失败，其余错误继续沿洋葱链向下传递
          const isOverflow =
            assembled.finishReason.kind === 'error' &&
            assembled.finishReason.failure.code === 'CONTEXT_OVERFLOW'
          if (!isOverflow) return next()

          // 检查当前 turn:step 是否已经用尽 maxOverflowRetries 配额
          const key = `${agent.id}:${meta.turn}:${meta.step}`
          const used = overflowRetryCount.get(key) ?? 0
          if (used >= svc.maxOverflowRetries) return next()

          // 溢出急救比日常预防更激进：只强制保留尾部最近 1 个节点，腾出最大安全压缩区间
          const compacted = await svc.compactNow(agent.session, meta.turn, 1)
          if (!compacted) return next()

          overflowRetryCount.set(key, used + 1)
          ctx.emit('compaction/overflow-recovered', agent, compacted)
          // 返回 retry 指令：AgentLoop 会在同一个开放步骤内重新 deriveMessages() 再发请求
          return { kind: 'retry' as const, reason: `CONTEXT_OVERFLOW 自动压缩恢复 (${compacted.compactionId})` }
        },
      )
    },
  }
}
