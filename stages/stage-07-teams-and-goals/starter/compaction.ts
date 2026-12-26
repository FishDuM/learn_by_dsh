/**
 * 阶段 7 动手练习（TDD Starter）：工具配对平衡压缩与 CONTEXT_OVERFLOW 原地恢复（ctx.compaction）
 *
 * 目标：实现工具配对平衡检测 `isToolPairingBalancedAt()`、低成本旧工具结果剪枝
 * `pruneOldToolResults()`、会话级互斥压缩服务 `CompactionService`，以及挂接
 * `agent/pre-step` 与 `agent/request-finish` 双闭环的 `createCompactionPlugin()`。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-07-teams-and-goals/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-07-teams-and-goals/capstone/compaction.ts
 */

import type { PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Session, SessionEvent } from '../../stage-02-session-log/capstone/session-engine.ts'

/** 一次成功压缩执行后的结构化结果摘要 */
export interface CompactionResult {
  readonly compactionId: string
  readonly startSeq: number
  readonly endSeq: number
  readonly shadowedSeqs: number[]
  readonly summaryText: string
  readonly estimatedTokensBefore: number
  readonly estimatedTokensAfter: number
}

/** 压缩插件与 `CompactionService` 的可调参数 */
export interface CompactionOptions {
  /** 预防性自动压缩 Token 阈值 */
  readonly tokenThreshold?: number
  /** 压缩后至少保留尾部多少个 Surface 节点不动 */
  readonly keepRecentNodes?: number
  /** 剪枝阈值：旧 `tool/result` 正文超过该字符数时先低成本截断预览 */
  readonly pruneToolResultChars?: number
  /** 单步 `CONTEXT_OVERFLOW` 原地重试上限（默认 1） */
  readonly maxOverflowRetries?: number
  /** 可选自定义摘要函数；未提供时使用确定性抽取式摘要器 */
  readonly summarizer?: (events: readonly SessionEvent[]) => Promise<string> | string
}

/**
 * TODO: 检查候选切割索引 `cutIndex` 处是否保持 `tool-call` 与 `tool/result` 严格配对平衡。
 * 步骤指引：
 * 1. 维护 `pendingCalls = new Set<string>()`；
 * 2. 遍历 `[0, cutIndex)`：
 *    - 遇到 `assistant/message` 中的 `tool-call` 块 -> `pendingCalls.add(block.id)`；
 *    - 遇到 `tool/result` -> `pendingCalls.delete(msg.toolCallId)`；
 * 3. 返回 `pendingCalls.size === 0`。
 */
export function isToolPairingBalancedAt(_nodes: readonly SessionEvent[], _cutIndex: number): boolean {
  throw new Error('TODO: 请按阶段 7 教程完成实现')
}

/**
 * TODO: 低成本瘦身——剪枝超长的早期 `tool/result` 正文（不调用 LLM）。
 * 步骤指引：
 * 1. 计算 `limitIdx = Math.max(0, surface.length - keepRecentNodes)`，绝不触碰尾部最近节点；
 * 2. 找到长度超过 `maxChars` 的 `tool/result`，保留前半段并追加裁剪提示；
 * 3. 使用 `session.append('tool/result', ..., { op: 'replace', startSeq: ev.seq, endSeq: ev.seq })` 原地替换；
 * 4. 返回实际剪枝节点数量。
 */
export function pruneOldToolResults(
  _session: Session,
  _options: { keepRecentNodes?: number; maxChars?: number } = {},
): number {
  throw new Error('TODO: 请按阶段 7 教程完成实现')
}

/**
 * 上下文压缩服务（挂载为 `ctx.compaction`）。
 *
 * TODO 步骤指引：
 * 1. 维护 `activeLocks: Set<string>` 按 `session.id` 加锁防止重入；
 * 2. `needsCompaction(session)`：用 `estimateMessagesTokens(session.deriveMessages())` 对比 `tokenThreshold`；
 * 3. `compactNow(session, turn?, keepRecentOverride?)`：
 *    - 先调用 `pruneOldToolResults()`；
 *    - 跳过开头 `system/message`，从 `surface.length - keepRecent` 向左寻找满足 `isToolPairingBalancedAt()` 的边界；
 *    - 依次写入事务事件对：`compaction/start` -> `user/message(source: 'compaction-summary', op: replace)` -> `compaction/summary` -> `compaction/end`；
 *    - 异常路径也要写入带 `error` 的 `compaction/end` 并在 `finally` 释放锁。
 */
export class CompactionService {
  constructor(options: CompactionOptions = {}) {
    void options
  }

  needsCompaction(_session: Session): boolean {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  async compactNow(
    _session: Session,
    _turn: number | null = null,
    _keepRecentOverride?: number,
  ): Promise<CompactionResult | null> {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  get maxOverflowRetries(): number {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }
}

/**
 * TODO: 返回名为 `'compaction-advanced'` 的插件定义（`inject: ['agents']`）：
 * 1. 提供 `ctx.compaction` 服务；
 * 2. 挂接 `agent/pre-step`：预防性超阈值时自动 `compactNow()` 并广播 `compaction/completed`；
 * 3. 挂接 `agent/request-finish`：遇到 `CONTEXT_OVERFLOW` 且未超过 `maxOverflowRetries` 时，
 *    调用 `compactNow(agent.session, meta.turn, 1)`，成功后返回 `{ kind: 'retry', reason: ... }`！
 */
export function createCompactionPlugin(_options: CompactionOptions = {}): PluginDefinition {
  throw new Error('TODO: 请按阶段 7 教程完成实现')
}
