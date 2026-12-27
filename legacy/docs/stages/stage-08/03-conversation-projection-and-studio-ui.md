# 8.3 纯函数对话投影、防御式读路径与暗黑 Web Studio

> **本讲目标**：用纯函数投影器 `ConversationProjector` 把底层审计事件折叠为界面卡片，并对照 `deepseek-harness` 的 `conversation-and-session.zh.md` 掌握三条防止前端状态腐烂的硬规则：单一投影读路径、冷读作为最后手段、以及 `SessionReference` 统一回收判据。
>
> **配套实验**：`pnpm stage8:ex3`

---

## 1. 两个前端状态腐烂的典型场景

写 AI 对话界面时，最容易在中期遇到两类排查起来非常费劲的 bug：

1. **双源漂移**：一个 React 组件在 `useEffect` 里偷偷调 `fetchSessionPlan(sessionId)` 拉取计划状态，另一个组件通过 `useProjection('plan')` 接收推送更新。重连那一瞬间，界面上两个地方显示出互相矛盾的值，而且版本检查根本说明不了当前 Session 持有的到底是哪一份。
2. **列表静默全量冷读**：侧边栏渲染会话列表时，代码写成“先查缓存，缓存未命中就直接打开完整 Session 日志”。上线后只要有几个上千步的长会话缓存过期，整个列表首屏就会被全量日志读取拖住。

更底层的还有视图模型污染问题：如果把原始 `SessionEvent[]` 直接铺到聊天区，一条并发工具调用会被拆成相隔五行的两张碎片卡片，思考过程、控制帧和正文混作一团。

![阶段 8：前端防御式投影架构（单一读路径 · 兜底冷读 · 统一引用计数淘汰）](/images/stage8-projection-and-refcount.svg)

---

## 2. 单一读路径：只经 `ctx.sessionProjections` 推送与读取

第一条硬规则是：**Session 派生数据一律经 Projection 计算与读取，不允许在推送之外再开第二条拉取路径。**

- **State 计算**：所属服务注册 `ProjectionDefinition`，通过同步 `init` / `apply` 折叠生成 host State，并从 `stateVersion: 1` 开始演进版本。
- **Projection 计算**：同一定义的 `wire.view` 把 State 映射成客户端可见的 Projection 值。
- **前端消费**：组件只调用 `useProjection(key)` 读取已发布值，绝不在 `useEffect` 里自行拉取 Session 数据或折叠原始事件数组。

下面这组对比直观展示了合规与违规的区别：

```tsx
// 合规：渲染位置只读取已发布的投影值
function PlanChip({ useProjection }: PlanChipProps) {
  const plan = useProjection('plan')
  return plan === undefined ? null : <Chip label={plan.label} />
}

// 违规：在 Projection 之外又开了一条平行拉取路径
function BadPlanChip({ sessionId }: { sessionId: string }) {
  const [plan, setPlan] = useState<Plan>()
  useEffect(() => {
    void fetchSessionPlan(sessionId).then(setPlan)
  }, [sessionId])
  return plan === undefined ? null : <Chip label={plan.label} />
}
```

在大型工程中，甚至可以用静态门禁 `verify-no-new-deprecated-api-uses` 拦截新增的废弃历史读取 API（如 `ReadonlySessionData.eventAt`、`snapshotEvents` 等），逼着新增派生计算必须走 `ProjectionDefinition`。

---

## 3. 冷读是最后手段：缓存缺失必须产出显式 `'unknown'` 状态

第二条硬规则直接针对列表页和摘要卡片：**先查 `ctx.sessionProjections.getProjectionsFromCache(header, keys)`，未命中时把 `'unknown'` 作为显式结果返回给调用方，绝不在 `else` 分支里静默打开完整日志。**

```ts
type ListingView =
  | { kind: 'cached'; snapshot: ProjectionSnapshot }
  | { kind: 'unknown' }

function readListing(header: SessionHeader, keys: readonly ProjectionKey[]): ListingView {
  const cached = ctx.sessionProjections.getProjectionsFromCache(header, keys)
  return cached === undefined ? { kind: 'unknown' } : { kind: 'cached', snapshot: cached }
}
```

这里有一个很务实的取舍：**不要留“小会话可以全量冷读”的例外。** 原因很简单——一旦留下例外口子，缓存判断就会退化成常规慢路径，每个缓存未命中都在前台付一次全量读取代价。只有在调用方显式请求打开完整日志时，才允许走单独命名的冷读操作。

---

## 4. 统一引用计数：`refCount == 0 && inflight == 0`

第三条硬规则管的是客户端内存里的 Session 生命周期：**不要用模块级 `sessionCache` 或全局 `currentSessionId` 隐式持有 Session，也不要按业务状态枚举“哪些会话允许回收”。**

枚举业务状态（比如“非运行中、无待审批、未置顶、非子代理……”）是一份必然失修的清单——每新增一个业务功能，都会有人忘记更新它，结果不是内存泄漏，就是误回收仍在使用的会话。

`dsh` 只认一条统一判据：

```text
可安全回收  ⟺  refCount == 0 && inflight == 0
```

- 视图通过 `sessions.retain(id, { source, facets })` 拿回显式的 `SessionReference`，在 teardown（`[Symbol.dispose]()`）时调用 `reference.release()`；
- 只要仍有活跃订阅引用（`refCount > 0`）或仍有在途异步请求（`inflight > 0`），会话就必须驻留内存，防止在途响应回写悬空对象。

---

## 5. `ConversationProjector`：4 类卡片与 `toolIndexByCallId` 原地折叠

回到本阶段的可运行代码 `stages/stage-08-studio-and-evals/capstone/conversation-projector.ts`。它是一个零 I/O、零可变全局状态的纯函数投影器，把底层审计事件收敛成 4 种判别联合卡片：

| 卡片类型 (`kind`) | 数据来源 | 关键 UI 状态 |
| :--- | :--- | :--- |
| `user` | `user/message` | 右侧气泡，保留 `source` 区分人类输入与上下文注入 |
| `assistant` | `assistant/message` 或瞬态 `liveDraft` | 原生 `<details>` 折叠思考链 (`reasoning`) + 正文 + `interrupted` / `live` 徽章 |
| `tool` | `tool/call` 与 `tool/result` 原地合并 | `pending` → `completed` / `error` 双态切换，附带 `output` 与 `errorCode` |
| `compaction` | `compaction/summary` | 时间线分隔条，展示压缩前后 Token 对比（如 `850 → 210`） |

并发工具调用可能乱序返回结果——比如先发起 `read A`、`read B`，结果 `B` 先回来。投影器用 `toolIndexByCallId: Map<string, number>` 记录每个 `callId` 在 `nodes[]` 里的下标：

- 收到 `tool/call` 时先推入 `{ kind: 'tool', status: 'pending' }` 并登记 `callId -> idx`；
- 无论何时收到对应的 `tool/result`，都直接把 `nodes[idx]` 原地升级为 `{ ...existing, status, output }`。

### 独立视图构建器：`ui-chat` 与 `ui-trajectory`

同一批持久事件还可以同时喂给多个相互独立的视图构建器：面向人类阅读聊天的 `ui-chat`，以及面向开发者排查调用链的 `ui-trajectory`（详见[阶段 11.4：`ui-slots`、桌面 IPC 与 TypeScript SDK](/stages/stage-11/04-ui-slots-desktop-ipc-and-sdk)）。**两者各自注册自己的 Definition 与 builder，可以解释同一批 event family，但绝不互相导入或共享彼此的最终 display model。** 这样调试视图想新增一个原始耗时字段时，不会把聊天视图的渲染模型拖下水。

同时，`ConversationSnapshot` 里还预留了 `goal?: GoalView`、`team: TeamProjection` 与 `pendingApprovals`。如果再接入前一讲提到的 `SessionReadState`（`completedTurn`、`readTurn`、`manualUnread`），侧边栏就能同时展示运行态、待审批徽章与未读提醒，而完全不污染模型历史。

---

## 6. 零依赖暗黑 Web Studio 与 XSS 底线

为了让读者拉下仓库不用装前端构建工具也能立刻跑起来，`studio-server.ts` 内置了零依赖的原生暗黑页面 `STUDIO_HTML`。

> [!IMPORTANT]
> 模型回复和读取到的本地文件里随时可能出现 `<script>` 或恶意 HTML。`render(snap)` 对所有模型与工具输出一律使用 `div.textContent = ...`，禁止拼装 `innerHTML`。

同时，页面里还守住了 3 个实用细节：原生 `<details>` 折叠思考链（零 JS 开销）、由 `snap.pendingApprovals` 驱动的琥珀色审批卡片、以及直接复用 `session.fork()` 的一键 `Fork 分支` 按钮。

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage8:ex3`，观察打印出的 JSON 快照：
1. `ws_read` 的 `tool/call`（`seq=1`）和 `tool/result`（`seq=2`）被合并为同一张 `status: 'completed'` 卡片；
2. 末尾叠加了一张 `live: true` 的 `assistant` 草稿节点，`lastSeq` 仍保持为最后一条持久事件序号 `2`。

**自测思考题：**
1. 为什么在 `projectConversation()` 中，当 `liveDraft` 的 `reasoning` 和 `text` 都为空字符串时，不追加 `live: true` 的空节点？
2. 缓存未命中时如果放行“小于 200 条事件的会话直接冷读完整日志”，在真实生产环境里会出现什么退化？
3. 如果想给 `Mini-DSH Studio` 增加一个调试用的事件时间轴视图（类似 `dsh` 的 `ui-trajectory`），应该改 `ConversationNode` 还是新建一个独立的纯函数投影器？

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

## 8. 前沿拓展实验室

1. **Markdown 与 Unified Diff 视图**：把 `ws_edit` 返回的 `+` / `-` 差异解析为红绿对比卡片，提升代码改动审阅效率。
2. **Goal 与 Team DAG 侧栏 HUD**：直接消费 `snap.goal` 与 `snap.team.tasks`，配合 `SessionReadState` 未读徽章，把长期目标进度与多代理依赖放在同一个只读面板里。
3. **Slots 插件化 UI 组合**：在[阶段 11.4](/stages/stage-11/04-ui-slots-desktop-ipc-and-sdk) 中，把聊天区、轨迹调试区、侧边栏和审批弹窗拆成可独立注册的 `ui-slots` 扩展，并只由 `ui-renderer` 用 `useSyncExternalStore` 绑定裸 observable。
