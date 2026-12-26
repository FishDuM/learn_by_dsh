/**
 * 阶段 8 动手练习（TDD Starter）：纯函数 Conversation 投影器
 *
 * 目标：实现零 I/O、零全局可变状态的纯函数投影层，把底层持久 `SessionEvent` 与瞬态
 * `LiveStreamDraft` 合并为前端可直接渲染的 `ConversationSnapshot`。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-08-studio-and-evals/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-08-studio-and-evals/capstone/conversation-projector.ts
 */

import type { Session, SessionEvent } from '../../stage-02-session-log/capstone/session-engine.ts'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { TeamProjection } from '../../stage-07-teams-and-goals/capstone/agent-team.ts'
import type { GoalView } from '../../stage-07-teams-and-goals/capstone/goal-engine.ts'

/** 瞬态流式输出草稿（仅绑定当前 turn/step，不落盘） */
export interface LiveStreamDraft {
  readonly turn: number
  readonly step: number
  readonly reasoning: string
  readonly text: string
}

/** 面向前端 UI 渲染的对话卡片判别联合类型 */
export type ConversationNode =
  | {
      readonly kind: 'user'
      readonly seq: number
      readonly source: string
      readonly text: string
    }
  | {
      readonly kind: 'assistant'
      readonly seq: number
      readonly reasoning: string
      readonly text: string
      readonly interrupted: boolean
      readonly live?: true
    }
  | {
      readonly kind: 'tool'
      readonly seq: number
      readonly callId: string
      readonly name: string
      readonly arguments: string
      readonly status: 'pending' | 'completed' | 'error'
      readonly output?: string
      readonly errorCode?: string
    }
  | {
      readonly kind: 'compaction'
      readonly seq: number
      readonly compactionId: string
      readonly tokensBefore: number
      readonly tokensAfter: number
    }

/** 挂起中的人工审批请求视图（纯数据，不含 resolve 回调） */
export interface PendingApprovalView {
  readonly approvalId: string
  readonly sessionId: string
  readonly toolName: string
  readonly argumentsText: string
  readonly reason: string
}

/** 某会话在某时刻的完整只读 UI 快照 */
export interface ConversationSnapshot {
  readonly sessionId: string
  readonly lastSeq: number
  readonly status: 'idle' | 'running'
  readonly nodes: readonly ConversationNode[]
  readonly goal?: GoalView
  readonly team: TeamProjection
  readonly pendingApprovals: readonly PendingApprovalView[]
}

/**
 * TODO: 纯函数——将单个瞬态流式分块折叠进正在生成的 `LiveStreamDraft`（返回新对象，不修改入参）。
 * 步骤指引：
 * 1. 仅当 `draft && draft.turn === turn && draft.step === step` 时沿用旧草稿，否则重置为空草稿；
 * 2. `chunk.type === 'reasoning-delta'` 累加到 `reasoning`；
 * 3. `chunk.type === 'text-delta'` 累加到 `text`；
 * 4. 其他分块类型原样返回基准草稿。
 */
export function applyLiveChunk(
  _draft: LiveStreamDraft | undefined,
  _turn: number,
  _step: number,
  _chunk: StreamChunk,
): LiveStreamDraft {
  throw new Error('TODO: 请按阶段 8 教程完成实现')
}

/**
 * TODO: 纯函数投影——把底层持久事件流与可选瞬态草稿转换为 `ConversationSnapshot`。
 * 步骤指引：
 * 1. `user/message`：拼接 text 块，过滤空文本后生成 `{ kind: 'user', seq, source, text }`；
 * 2. `assistant/message`：分别提取 `reasoning` 与 `text`，二者均为空时不生成空白气泡；
 * 3. `tool/call`：以 `status: 'pending'` 插入并记录 `toolIndexByCallId.set(callId, idx)`；
 * 4. `tool/result`：命中已有 `pending` 卡片时原地升级为 `'completed' | 'error'` 并填入 `output`/`errorCode`；
 *    若缺少前置 `tool/call` 则兜底独立插入卡片；
 * 5. `compaction/summary`：生成 `{ kind: 'compaction', seq, compactionId, tokensBefore, tokensAfter }`；
 * 6. 若存在非空 `liveDraft`，附加 `live: true` 临时节点（`seq = lastSeq + 1`），但**不要修改** `snapshot.lastSeq`！
 */
export function projectConversation(_input: {
  sessionId: string
  events: readonly SessionEvent[]
  liveDraft?: LiveStreamDraft
  status?: 'idle' | 'running'
  goal?: GoalView
  team?: TeamProjection
  pendingApprovals?: readonly PendingApprovalView[]
}): ConversationSnapshot {
  throw new Error('TODO: 请按阶段 8 教程完成实现')
}

/**
 * TODO: 便捷包装函数——直接从 `Session` 实例派生 `GoalView`、`TeamProjection` 与 `ConversationSnapshot`。
 */
export function projectFromSession(
  _session: Session,
  _extras?: {
    liveDraft?: LiveStreamDraft
    status?: 'idle' | 'running'
    pendingApprovals?: readonly PendingApprovalView[]
  },
): ConversationSnapshot {
  throw new Error('TODO: 请按阶段 8 教程完成实现')
}
