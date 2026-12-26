# 8.3 纯函数对话节点投影与暗黑 Web Studio 交互界面

> **本讲目标**：看懂现代化 AI Agent 前端的“渲染引擎核心”！这一讲我们将从第一性原理拆解 **为什么前端 UI 绝不能直接拼装原始 `SessionEvent[]`，而要引入纯函数投影器 `ConversationProjector`（合并持久事件与实时草稿、把成对的 `tool/call` + `tool/result` 折叠为双态卡片）**，并亲手用零前端构建依赖的原生 HTML/JS 搭建响应迅速的 **`Mini-DSH Studio`** 暗黑界面！
>
> **配套实验**：`pnpm stage8:ex3`

---

## 1. 痛点引入：原始事件流 ≠ 人类能看懂的对话界面

底层 `Session` 为了追求无损审计和严格回放，存储的是高度细粒度的原子事件：
- `turn/start`、`step/start`、`system/message`、`user/message`
- `tool/call`（发起）
- `tool/result`（完成，可能隔着 5 条其他并发工具事件才回来！）
- `assistant/message`（含 `reasoning` 思考块 + `text` 正文块）
- `compaction/start`、`compaction/summary`、`compaction/end`
- `goal/change`、`team/task`

如果把这些裸事件直接铺在聊天界面上，用户会瞬间头晕眼花：一条工具调用被劈成两张卡片、中间夹杂着冰冷的系统控制帧、思考过程和正式回答糊成一团！

**`ConversationProjector`（`conversation-projector.ts`）存在的全部意义，就是把“审计真相”纯函数投影为“人类友好的视觉卡片树”！**

---

## 2. 第一性原理：4 类 `ConversationNode` 与 `toolIndexByCallId` 折叠术

我们把最终呈现在屏幕上的全部内容收敛为 4 种极其干净的判别联合卡片类型：

| 卡片类型 (`kind`) | 数据来源 | 关键 UI 交互状态 |
| :--- | :--- | :--- |
| **`user`** | `user/message` | 右侧气泡，保留 `source` 区分人类输入 vs 上下文注入 |
| **`assistant`** | `assistant/message` 或瞬态 `liveDraft` | `<details>` 可折叠思考链 (`reasoning`) + 正文流 + `interrupted` / `live` 徽章 |
| **`tool`** | `tool/call` 与 `tool/result` **原地合并** | `pending` → `completed` / `error` 双态切换，附带 `output` 与 `errorCode` |
| **`compaction`** | `compaction/summary` | 紧凑时间线分隔条，展示压缩前后 Token 对比（如 `850 → 210`） |

### 关键技巧：`toolIndexByCallId` 原地升级工具状态

还记得阶段 4 并发安全池吗？模型一次发出 `read A`、`read B`，可能 `B` 比 `A` 先完成！用 `toolIndexByCallId: Map<string, number>` 记录每条 `tool/call` 卡片在 `nodes[]` 里的下标：
- 收到 `tool/call` → 推入 `{ kind: 'tool', status: 'pending' }` 并记录 `callId -> idx`；
- 无论何时收到对应的 `tool/result` → 直接把 `nodes[idx]` 原地升级为 `{ ...existing, status: 'completed' | 'error', output }`！

**这就是为什么你在顶级 AI IDE 里能看到“正在转圈读取 `a.ts` → 瞬间变为绿色勾选并展开结果”的丝滑体验！**

---

## 3. 零依赖、零 XSS 漏洞的暗黑 Web Studio 前端

为了保证你拉下仓库不用装 React/Vite/Tailwind 也能一秒跑起来，`studio-server.ts` 内置了一整页清爽的原生暗黑主题 `STUDIO_HTML`。

> [!IMPORTANT]
> **必须牢牢守住的前端安全底线：永远用 `textContent` 渲染模型与工具输出！**
> 大模型回复的内容和读取到的本地文件里，完全可能包含 `<script>alert(1)</script>` 或恶意 HTML 标签。我们在 `render(snap)` 中**全部使用 `div.textContent = ...` 而非拼装 `innerHTML`**，从根源杜绝 XSS 跨站脚本攻击！

同时再留意前端渲染里的 3 个贴心工程细节：
1. **原生 `<details>` 零 JS 实现思考链折叠**：点击即可展开/收起 `reasoning`，不阻塞主线程渲染；
2. **动态审批弹窗卡片**：从 `snap.pendingApprovals` 渲染醒目的琥珀色卡片与「允许本次 / 拒绝」按钮，点击后调用 `POST /api/approvals/:id`，后端瞬间恢复挂起的 `tool-pipeline` 继续执行！
3. **一键 `Fork 分支` 按钮**：调用 `POST /api/sessions/:id/fork`，直接复用阶段 2 的 `session.fork()`，在侧边栏立刻多出一条带着完整前缀记忆的新会话分支！

---

## 4. 顺带看一眼：如何把 `Goal` 与 `Agent Teams` 也接进同一份快照？

打开 `ConversationSnapshot`，你会发现我们早已预留好了：
- `goal?: GoalView`（由 `deriveGoalView(session)` 纯函数派生）
- `team: TeamProjection`（由 `deriveTeamProjection(session)` 纯函数派生）
- `pendingApprovals: readonly PendingApprovalView[]`

也就是说，**只要一份 `/api/sessions/:id/snapshot` 或 SSE `baseline`，前端就同时拿到了聊天流、思考链、工具状态、审批弹窗、长期目标进度条与 DAG 团队任务看板的全部权威数据！**

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`conversation-projector.ts`） |
| :--- | :--- | :--- |
| 用 `innerHTML` 直接插入模型回答和文件内容 | 遭遇 XSS 漏洞，恶意文件可直接盗取浏览器 Cookie/Token | 严格使用 `textContent` 安全渲染文本 |
| 把 `tool/call` 和 `tool/result` 画成两条互不关联的消息 | 并行调 5 个工具时界面瞬间被 10 个碎片淹没 | 用 `toolIndexByCallId` 折叠成一张双态卡片 |
| 投影函数内部修改传入的 `events` 数组或依赖全局可变变量 | 状态难以预测，回放与单元测试结果飘忽不定 | 保持 100% 纯函数：相同输入永远得出相同 `ConversationSnapshot` |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/docs/subsystems/conversation.zh.md` 与 `docs/subsystems/web-client.zh.md`：
- 官方更进一步，支持对同一批持久事件注册**多个相互独立的视图构建器**（如面向人类聊天的 `ui-chat` 和面向开发者调试的 `ui-trajectory`），互不污染对方的数据模型；
- 并且采用 `useSyncExternalStore` 绑定无框架依赖的 Client observable，让 UI 渲染层彻底与传输层和 Cordis 内核解耦！

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage8:ex3`，查看输出的完整 JSON 快照：
1. `ws_read` 的 `tool/call`（`seq=1`）和 `tool/result`（`seq=2`）被精准折叠成**同一张** `status: 'completed'` 卡片；
2. 底部叠加了一张带 `live: true` 标记的 `assistant` 草稿节点，同时包含 `reasoning` 与 `text`！

**自测思考题：**
1. 为什么在 `projectConversation()` 中，当 `liveDraft` 的 `reasoning` 和 `text` 都为空字符串时，我们选择不追加那张 `live: true` 的空卡片？
2. 在 `studio-server.ts` 的前端脚本中，收到 `approval-changed` 帧后为什么不需要全量重新请求 `/api/sessions/:id/snapshot`？
3. 如果想给 `Mini-DSH Studio` 增加一个“事件时间轴调试视图”（类似 `dsh` 的 `ui-trajectory`），应该改动 `Session` 还是新增一个纯函数投影器？

---

<!-- BEGIN FULL-SOURCE:stage8-ex3-proj -->

### 完整可运行源码（ConversationProjector 与 Web Studio 服务端）

#### 示例 8-3：持久事件与 live-chunk 合并投影

完整文件：`stages/stage-08-studio-and-evals/examples/03-conversation-node-projection.ts`

```ts
/**
 * 示例 8-3：ConversationProjector 把底层事件与实时草稿组装成前端卡片节点
 *
 * 运行：pnpm stage8:ex3
 *
 * 实验目标与预期输出：
 * - 验证纯函数投影器零 I/O 就能把底层事件流转换为 UI 卡片 JSON 快照；
 * - 输出中可看到：
 *   1. `tool/call`（seq=1）与 `tool/result`（seq=2）被原地折叠为同一张 `status: "completed"` 的 tool 卡片；
 *   2. 末尾叠加了一张带 `live: true` 标记的 assistant 草稿节点，同时携带 `reasoning` 与 `text`；
 *   3. `lastSeq` 仍保持为最后一条持久事件序号 `2`，不受瞬态草稿影响。
 */

import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { applyLiveChunk, projectConversation } from '../capstone/conversation-projector.ts'

// 1. 构造一条包含 user/message、tool/call 与 tool/result 的持久事件日志（seq 分别为 0、1、2）。
const s = new Session('proj-ex3')
s.append('user/message', {
  turn: 1,
  step: 1,
  message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '检查 index.ts' }] },
})
s.append('tool/call', { turn: 1, step: 1, callId: 't1', name: 'ws_read', arguments: '{"path":"index.ts"}' })
s.append('tool/result', {
  turn: 1,
  step: 1,
  message: { role: 'tool-result', toolCallId: 't1', toolName: 'ws_read', content: [{ type: 'text', text: 'export const ok = true' }] },
})

// 2. 模拟下一步 (turn=1, step=2) 正在流式产出的思考链与正文分块，折叠进瞬态草稿。
let draft = applyLiveChunk(undefined, 1, 2, { type: 'reasoning-delta', index: 0, text: '代码很简洁，直接回复。' })
draft = applyLiveChunk(draft, 1, 2, { type: 'text-delta', index: 1, text: 'index.ts 状态正常！' })

// 3. 调用纯函数投影器生成完整 ConversationSnapshot 并格式化打印，便于直观检查节点结构。
const snapshot = projectConversation({ sessionId: s.id, events: s.events(), liveDraft: draft, status: 'running' })
console.log(JSON.stringify(snapshot, null, 2))
```

#### 配套核心模块：conversation-projector.ts

完整文件：`stages/stage-08-studio-and-evals/capstone/conversation-projector.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage8-ex3-proj -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（Markdown + 语法高亮 + Unified Diff 视图）**：把 `ws_edit` 返回的 `+`/`-` Diff 文本解析成红绿对比行卡片，提升代码审阅体验；
2. **拓展 B（Goal & Team DAG 右侧 HUD 面板）**：在 `STUDIO_HTML` 右侧增加 280px 侧栏，直接消费已存在的 `snap.goal` 与 `snap.team.tasks` 渲染实时进度条与任务依赖徽章！
3. **拓展 C（React / Vue Slot 插件化升级）**：参照 `dsh` 的 `ui-slots` 模式，把聊天区、侧边栏和右侧 HUD 拆成可动态挂载的 UI 扩展插槽！
