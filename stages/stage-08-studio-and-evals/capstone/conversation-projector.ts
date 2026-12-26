/**
 * 阶段 8 大作业模块 1：纯函数 Conversation 投影器（持久事件 + 瞬态 live-chunk 合并）
 *
 * 对应 dsh 源码：
 * - docs/subsystems/conversation.zh.md
 * - docs/subsystems/web-client.zh.md
 *
 * 核心设计亮点：
 * - 区分“持久事实（SessionEvent）”与“瞬态流帧（LiveChunkFrame）”：
 *   1. 断线重连后只需拉取 `afterSeq` 之后的持久事件即可 100% 还原历史节点；
 *   2. 正在流式输出的 Assistant 文本与思考链通过 `liveDraft` 低延迟叠加渲染，绝不污染持久事件库！
 * - 把底层事件流组装为适合 Web UI 直接渲染的卡片节点：
 *   `user` / `assistant`（含可折叠 `thinking`）/ `tool`（`pending` | `completed` | `error`）/ `compaction`
 * - 全模块保持纯函数（零 I/O、零可变全局状态）：相同输入必然产生完全一致的快照，便于回放与单测。
 */

import type { SessionEvent, SessionEventMap, ToolCallBlock } from '../../stage-02-session-log/capstone/session-engine.ts'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { deriveTeamProjection, type TeamProjection } from '../../stage-07-teams-and-goals/capstone/agent-team.ts'
import { deriveGoalView, type GoalView } from '../../stage-07-teams-and-goals/capstone/goal-engine.ts'
import type { Session } from '../../stage-02-session-log/capstone/session-engine.ts'

/**
 * 瞬态流式输出草稿（LiveStreamDraft）。
 *
 * 为什么单独建模而不直接写进 Session？
 * - 模型生成一段 2000 字回复会产生上千个增量分块；若每个 token 都落盘，日志会急剧膨胀。
 * - 草稿仅绑定当前的 (turn, step) 坐标，用来在 Web UI 实时展示“正在打字/思考中”。
 * - 一旦本步生成结束并写入持久 `assistant/message`，宿主会立刻删除该草稿，避免同一段内容渲染两次。
 */
export interface LiveStreamDraft {
  /** 当前流式生成所属的轮次编号 */
  readonly turn: number
  /** 当前流式生成所属的步骤编号（与 turn 共同构成草稿的唯一归属坐标） */
  readonly step: number
  /** 已累积的思考链（reasoning-delta）文本 */
  readonly reasoning: string
  /** 已累积的正式回复（text-delta）文本 */
  readonly text: string
}

/**
 * 面向前端 UI 渲染的对话卡片判别联合类型（discriminated union）。
 *
 * 通过字面量字段 `kind` 区分 4 种卡片变体，TypeScript 在 `if (node.kind === '...')` 分支内
 * 会自动完成类型收窄，杜绝前端误访问不存在的字段。
 */
export type ConversationNode =
  | {
      /** 用户或上下文注入的消息卡片 */
      readonly kind: 'user'
      /** 对应底层持久事件的单调递增序号，可用于渲染 key 或排序 */
      readonly seq: number
      /** 消息来源标识（如 `'user'` 表示真人输入，其他值可用于区分系统注入） */
      readonly source: string
      /** 拼接并去除首尾空白后的纯文本内容 */
      readonly text: string
    }
  | {
      /** 助手回复卡片（可能来自持久事件，也可能来自尚未落盘的 liveDraft） */
      readonly kind: 'assistant'
      /** 持久事件自带 seq；若为瞬态草稿，则取 `lastSeq + 1` 作为临时展示序号 */
      readonly seq: number
      /** 可折叠展示的思考链内容 */
      readonly reasoning: string
      /** 助手正文内容 */
      readonly text: string
      /** 是否在输出中途被取消或中断（用于前端渲染“已中断”徽章） */
      readonly interrupted: boolean
      /** 仅在瞬态流式草稿节点上为 `true`，提示前端显示“生成中”状态 */
      readonly live?: true
    }
  | {
      /** 工具调用卡片：把成对的 `tool/call` 与 `tool/result` 原地折叠为同一张双态卡片 */
      readonly kind: 'tool'
      /** 首次发起调用（`tool/call`）或孤立结果（`tool/result`）时的事件序号 */
      readonly seq: number
      /** 工具调用唯一标识，用于跨异步并发结果精确配对 */
      readonly callId: string
      /** 工具名称（如 `ws_read`、`ws_edit`） */
      readonly name: string
      /** 序列化后的 JSON 参数文本 */
      readonly arguments: string
      /** 卡片状态机：发起时为 `pending`，收到结果后原地切换为 `completed` 或 `error` */
      readonly status: 'pending' | 'completed' | 'error'
      /** 工具执行后的文本输出（仅在收到 `tool/result` 后填充） */
      readonly output?: string
      /** 失败时的结构化错误码（如安全拦截 `GUARD_DENIED`） */
      readonly errorCode?: string
    }
  | {
      /** 上下文压缩摘要时间线分隔条 */
      readonly kind: 'compaction'
      /** 压缩摘要事件序号 */
      readonly seq: number
      /** 本次压缩操作的唯一 ID */
      readonly compactionId: string
      /** 压缩前的估算 Token 数 */
      readonly tokensBefore: number
      /** 压缩后的估算 Token 数（用于前端展示节省比例） */
      readonly tokensAfter: number
    }

/**
 * 挂起中的人工审批请求视图（PendingApprovalView）。
 *
 * 仅暴露可安全序列化的只读展示字段，绝不包含 Promise `resolve` 回调等内存对象，
 * 因此可以直接通过 HTTP JSON 或 SSE 推给浏览器渲染“允许本次 / 拒绝”卡片。
 */
export interface PendingApprovalView {
  /** 审批请求唯一 ID，前端回传 `POST /api/approvals/:approvalId` 时使用 */
  readonly approvalId: string
  /** 发起审批的会话 ID */
  readonly sessionId: string
  /** 触发风险审批的工具名（如 `ws_edit`） */
  readonly toolName: string
  /** 序列化后的调用参数，供人类审阅具体改动内容 */
  readonly argumentsText: string
  /** 审批策略给出的触发原因说明 */
  readonly reason: string
}

/**
 * 某个会话在某一时刻的完整只读 UI 快照。
 *
 * 不变式：`lastSeq` 始终指向已纳入投影的最后一条持久事件序号（空会话为 `-1`），
 * 不包含瞬态 `liveDraft` 的临时序号，从而保证断线重连游标 `afterSeq` 的严格一致性。
 */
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
 * 将单个瞬态流式分块折叠进正在生成的 `LiveStreamDraft`（纯函数，返回新对象）。
 *
 * @param draft 上一帧草稿（首次调用或已清理时为 `undefined`）
 * @param turn 当前分块所属轮次
 * @param step 当前分块所属步骤
 * @param chunk 模型网关产出的流式分块
 * @returns 更新后的不可变 `LiveStreamDraft`
 */
export function applyLiveChunk(draft: LiveStreamDraft | undefined, turn: number, step: number, chunk: StreamChunk): LiveStreamDraft {
  // 1. 仅当 (turn, step) 完全匹配时才继续累加；一旦进入新步骤就重置草稿，避免跨步串字。
  const base: LiveStreamDraft =
    draft && draft.turn === turn && draft.step === step ? draft : { turn, step, reasoning: '', text: '' }
  // 2. 分别累加思考链增量与正文增量，返回浅拷贝新对象保持不可变语义。
  if (chunk.type === 'reasoning-delta') {
    return { ...base, reasoning: base.reasoning + chunk.text }
  }
  if (chunk.type === 'text-delta') {
    return { ...base, text: base.text + chunk.text }
  }
  // 3. 其他控制/工具调用类分块暂不写入文本草稿，原样返回基准草稿。
  return base
}

/**
 * 纯函数投影：把底层持久事件流与可选瞬态草稿转换为前端可直接渲染的 `ConversationSnapshot`。
 *
 * 核心不变式：
 * - 不修改入参 `input.events` 数组及其中任何事件对象；
 * - 并发工具调用可能乱序返回结果，通过 `toolIndexByCallId` 保证每个 `callId` 折叠进同一张卡片；
 * - 仅当 `liveDraft` 含有非空思考或正文时才在末尾追加 `live: true` 节点，避免闪现空白气泡。
 */
export function projectConversation(input: {
  sessionId: string
  events: readonly SessionEvent[]
  liveDraft?: LiveStreamDraft
  status?: 'idle' | 'running'
  goal?: GoalView
  team?: TeamProjection
  pendingApprovals?: readonly PendingApprovalView[]
}): ConversationSnapshot {
  const nodes: ConversationNode[] = []
  // 记录每个 tool/call 在 nodes 数组中的下标，便于后续乱序到达的 tool/result 原地升级状态。
  const toolIndexByCallId = new Map<string, number>()

  // 1. 顺序遍历全部持久事件，忽略内部控制帧（如 turn/start、step/start），仅投影对人类有意义的节点。
  for (const ev of input.events) {
    if (ev.type === 'user/message') {
      const msg = (ev.data as SessionEventMap['user/message']).message
      const text = msg.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n').trim()
      // 过滤空文本消息，避免界面渲染出空聊天气泡。
      if (text) {
        nodes.push({ kind: 'user', seq: ev.seq, source: msg.source, text })
      }
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as SessionEventMap['assistant/message']
      // 分别提取思考块与正文块，方便前端用原生 <details> 折叠思考链。
      const reasoning = data.message.content
        .filter((c) => c.type === 'reasoning')
        .map((c) => (c as { text: string }).text)
        .join('')
      const text = data.message.content
        .filter((c) => c.type === 'text')
        .map((c) => (c as { text: string }).text)
        .join('')
      // 纯工具调用的助手消息可能既无思考也无正文，此时不额外生成空白助手卡片。
      if (reasoning || text) {
        nodes.push({
          kind: 'assistant',
          seq: ev.seq,
          reasoning,
          text,
          interrupted: Boolean(data.interrupted),
        })
      }
    } else if (ev.type === 'tool/call') {
      const data = ev.data as SessionEventMap['tool/call']
      // 2. 先以 pending 状态插入卡片，并把 callId -> 下标 登记到 Map，等待结果到达时原地折叠。
      const idx = nodes.length
      nodes.push({
        kind: 'tool',
        seq: ev.seq,
        callId: data.callId,
        name: data.name,
        arguments: data.arguments,
        status: 'pending',
      })
      toolIndexByCallId.set(data.callId, idx)
    } else if (ev.type === 'tool/result') {
      const data = ev.data as SessionEventMap['tool/result']
      const output = data.message.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
      const idx = toolIndexByCallId.get(data.message.toolCallId)
      const status = data.message.isError ? 'error' : 'completed'
      if (idx !== undefined && nodes[idx]?.kind === 'tool') {
        // 3. 命中已有 pending 卡片：保留原 seq、参数等元数据，原地替换对象升级为 completed/error。
        const existing = nodes[idx] as Extract<ConversationNode, { kind: 'tool' }>
        nodes[idx] = {
          ...existing,
          status,
          output,
          ...(data.error?.code ? { errorCode: data.error.code } : {}),
        }
      } else {
        // 4. 兜底分支：若历史被截断或压缩导致缺少前置 tool/call，仍独立展示结果避免信息丢失。
        nodes.push({
          kind: 'tool',
          seq: ev.seq,
          callId: data.message.toolCallId,
          name: data.message.toolName,
          arguments: '{}',
          status,
          output,
          ...(data.error?.code ? { errorCode: data.error.code } : {}),
        })
      }
    } else if (ev.type === 'compaction/summary') {
      const data = ev.data as SessionEventMap['compaction/summary']
      nodes.push({
        kind: 'compaction',
        seq: ev.seq,
        compactionId: data.compactionId,
        tokensBefore: data.estimatedTokensBefore,
        tokensAfter: data.estimatedTokensAfter,
      })
    }
  }

  // 5. 若存在非空的瞬态流式草稿，将其作为末尾 `live: true` 节点叠加渲染；不会修改 lastSeq。
  if (input.liveDraft && (input.liveDraft.reasoning || input.liveDraft.text)) {
    nodes.push({
      kind: 'assistant',
      seq: (input.events.at(-1)?.seq ?? -1) + 1,
      reasoning: input.liveDraft.reasoning,
      text: input.liveDraft.text,
      interrupted: false,
      live: true,
    })
  }

  // 忽略工具参数中的冗余导入检查
  void (undefined as ToolCallBlock | undefined)

  // 6. 汇总权威快照；未传入的扩展投影字段提供安全默认值，保证前端渲染无需判空崩溃。
  return {
    sessionId: input.sessionId,
    lastSeq: input.events.at(-1)?.seq ?? -1,
    status: input.status ?? 'idle',
    nodes,
    ...(input.goal ? { goal: input.goal } : {}),
    team: input.team ?? { enabled: true, tasks: [] },
    pendingApprovals: input.pendingApprovals ?? [],
  }
}

/**
 * 便捷包装函数：直接从 `Session` 实例派生 Goal、Team 与对话卡片快照。
 *
 * @param session 持久会话对象
 * @param extras 运行时瞬态附加状态（实时草稿、运行状态、挂起审批列表）
 */
export function projectFromSession(
  session: Session,
  extras?: {
    liveDraft?: LiveStreamDraft
    status?: 'idle' | 'running'
    pendingApprovals?: readonly PendingApprovalView[]
  },
): ConversationSnapshot {
  return projectConversation({
    sessionId: session.id,
    events: session.events(),
    liveDraft: extras?.liveDraft,
    status: extras?.status,
    goal: deriveGoalView(session),
    team: deriveTeamProjection(session),
    pendingApprovals: extras?.pendingApprovals,
  })
}
