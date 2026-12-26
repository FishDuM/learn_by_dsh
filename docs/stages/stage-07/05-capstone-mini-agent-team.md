# 7.5 阶段 7 大作业实战：从零构建 `Mini Agent Team`

> **项目定位**：本阶段的完整工程项目——一套能够自主续跑、安全压缩长上下文，并按 **共享无环 DAG 任务板** 调度只读调研员（`lead/researcher`）、编码员（`lead/coder`）与独立只读审查员（`lead/reviewer`）协作完成真实代码修复的多智能体系统 `Mini Agent Team`。
>
> **参考实现目录**：`stages/stage-07-teams-and-goals/capstone/`
> **一键体验**：`pnpm stage7:capstone`（Goal 续跑 + `writeScopes` 告警 + 三人 DAG 修复演示）｜ `pnpm stage7:cli`（团队交互控制台）

---

## 1. 产品需求规格与系统架构

| 模块 | 文件名 | 核心职责 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 安全压缩层 | `compaction.ts` | `ctx.compaction`：工具配对平衡检查、`pruneOldToolResults()`、`agent/pre-step` 预防触发与 `agent/request-finish` 溢出急救原地重试 | 7.1 |
| 长期目标层 | `goal-engine.ts` | `ctx.goals`：事件溯源 `goal/change`、`revision` CAS、`maxGoalRounds` 护栏与 `agent/turn-stopping` 自动续跑 | 7.2 |
| 子代理管理层 | `subagent.ts` | `ctx.subagents`：父子命名树、`maxDepth` 防套娃、`ToolRestriction` 最小权限、`messageAgent()` 与先子后父清理 | 7.3 |
| 共享 DAG 任务板 | `agent-team.ts` | `ctx.agentTeam`：`TeamTaskSnapshot`、DFS 无环依赖校验、CAS 认领/完成、`writeScopes` 提示性重叠告警与 `TeamProjection` | 7.4 |
| 研发小队总装器 | `team-app.ts` | `createMiniAgentTeam()` 装配 Stage 1～7 核心插件，提供 `runTeamWorkflow()` 三人协作流水线 | 7.5 |
| 交互式控制台 | `cli.ts` | 提供 `/run-team`、`/tasks`、`/goal <目标>`、`/compact` 命令行交互 | 7.5 |
| 全链路演示 | `demo.ts` | 自动演示 Goal 续跑至 `blocked`、`writeScopes` 重叠告警与三人小队把 `calc.ts` 从 `a + b` 修复为 `a * b` | 7.5 |
| 验收测试 | `team-and-goals.test.ts` | 5 组 Vitest 自动化测试覆盖压缩配对、溢出重试、Goal CAS、子代理深度与 DAG 团队端到端修复 | 质量门禁 |

![阶段 7：Subagent 最小权限树 与 Agent Teams 共享 DAG 任务板](/images/stage7-agent-team-dag.svg)

![阶段 7：Compaction 安全切点重试门控 与 Goal 状态/激活分离 CAS](/images/stage7-compaction-region-and-goal-cas.svg)

在将四个子系统装配进同一个工程之前，有三条关键边界约束值得再确认一遍：
1. **压缩重试门控**：溢出恢复只有在剪枝或摘要确实推进了 `surfaceReplacementGeneration` 时才允许在当前打开的步骤内重试；若无可压缩空间，原始请求错误必须照常结束该步骤。
2. **目标激活分离**：持久化的 `GoalPhase` 只记录目标阶段，不代表进程崩溃重启后就自动续跑；进程级 `GoalActivation` 必须留在内存中，且日志回放要严格拒绝 Round 跳号、陈旧 `revision` 与超限轮次。
3. **团队授权与降级边界**：任务变更不会自动唤醒空闲成员，历史名册和邮箱记录不携带权限；投影遇到异常记录时应通过 `TeamProjection.failure` 报告错误并保留最后一次有效状态，避免整个看板不可用。

---

## 2. 分 6 步从零实现复盘

### Step 1：先筑牢双触发压缩引擎（`compaction.ts`）

先实现 `isToolPairingBalancedAt()` 与 `pruneOldToolResults()`，确保任何切割动作都遵守工具配对不变式；再挂上 `agent/pre-step`（压力预防）与 `agent/request-finish`（`CONTEXT_OVERFLOW` 急救原地重试，注意失败码位于 `assembled.finishReason.failure.code`）。如果真实压缩没有改变表面视图（即 `surfaceReplacementGeneration` 未递增），不要返回重试动作，而是让原始失败透出。

### Step 2：用 `declare module` 无损扩展 `Goal` 引擎（`goal-engine.ts`）

不修改阶段 2 已冻结的 `session-engine.ts`，直接通过 TypeScript `declare module` 合并 `'goal/change'` 事件类型；在 `agent/turn-stopping` 中判断 `active` 且未超 `maxGoalRounds` 时自动 `advanceRound()` 并通过 `agent.inject(..., 'context')` 写入续跑指令，超限立即切入 `blocked` 并附带结构化 `blockedReason`。

### Step 3：升级子代理管理器支持显式团队消息（`subagent.ts`）

落实命名路径树（`lead/researcher`）、`maxDepth` 深度校验、`ToolRestriction` 作用域隔离、`finally` + `agent/disposed` 双重清理，以及携带真实发送方名称的 `messageAgent()`。

### Step 4：实现无环共享 DAG 任务板（`agent-team.ts`）

用 `declare module` 添加 `'team/mode'` 与 `'team/task'`，每次 `createTask()` 与 `addDependency()` 都执行 `wouldCreateCycle()` DFS 环检测；所有 `claimTask()` / `completeTask()` / `deleteTask()` 强制校验 `expectedRevision` CAS；由 `deriveTeamProjection()` 纯函数派生 `ready` 与 `writeScopeWarnings`。

### Step 5：编写研发小队总装器（`team-app.ts`）

在 `runTeamWorkflow()` 中串联权限隔离与 DAG 依赖：
1. 创建 `task-1`（调研）-> `task-2`（修复，`blockedBy: [task-1]`，`writeScopes: ['calc.ts']`）-> `task-3`（审查，`blockedBy: [task-2]`）；
2. `lead/researcher`（`allowedTools: ['ws_list', 'ws_read', 'ws_grep']` 只读）认领并完成 `task-1`；
3. `task-2` 解锁为 `ready: true`，`lead/coder`（`allowedTools: ['ws_list', 'ws_read', 'ws_edit']`）修复 `calc.ts` 并完成 `task-2`；
4. `task-3` 解锁为 `ready: true`，`lead/reviewer`（`allowedTools: ['ws_read', 'ws_grep']` 独立只读）读取磁盘文件确认 `return a * b` 并输出审查结论。

### Step 6：运行验收演示、交互控制台与全部单元测试

```bash
# 1. 运行 4 个独立实验
pnpm stage7:ex1
pnpm stage7:ex2
pnpm stage7:ex3
pnpm stage7:ex4

# 2. 运行三人 DAG 研发小队端到端演示
pnpm stage7:capstone

# 3. 运行阶段 7 全部 5 组单元测试
pnpm test stages/stage-07-teams-and-goals

# 4. 启动交互式 Mini Agent Team 管理控制台
pnpm stage7:cli
```

---

### 渐进式手敲三里程碑（V1 最小核心 → V2 核心不变量 → V3 完整实现）

这四个子系统正交性极强，建议按下面三个里程碑循序手敲，每过一关立刻跑测试锁定成果：

| 里程碑 | 本步只做什么 | 完成判定标准 |
| :--- | :--- | :--- |
| **V1 最小核心** | 实现 `isToolPairingBalancedAt()` 与 `pruneOldToolResults()`（`compaction.ts`），以及基于 `goal/change` 的 `deriveGoalView()`（`goal-engine.ts`） | 能识别不安全切割点 `index=3`；创建 Goal 后能从事件日志重放出 `revision=1, phase='active'` |
| **V2 核心不变量** | 补齐 `CONTEXT_OVERFLOW` 溢出恢复重试、`Goal` `revision` CAS 与 `maxGoalRounds` 护栏、`SubagentManager` 深度与 `ToolRestriction` 隔离，以及 `wouldCreateCycle()` DFS 环检测 | 陈旧 `revision=99` 被拒；超限自动进入 `blocked`；只读子代理看不到写工具；循环依赖报 `DAG_CYCLE_DETECTED` |
| **V3 完整实现** | 实现 `agent-team.ts` 的 `writeScopes` 重叠告警与 `TeamProjection`，完成 `createMiniAgentTeam()`、`runTeamWorkflow()` 三人 DAG 修复流水线、`cli.ts` 与 `demo.ts` | 三人小队端到端把 `calc.ts` 从 `a + b` 修复为 `a * b`，3 个任务全部变为 `completed` |

#### `starter/` 红绿测试实操命令

推荐采用测试驱动方式推进——先跑一次 starter 测试看清红灯，再按里程碑补齐实现直至全绿：

```bash
# 运行阶段 7 starter 骨架测试（红 → 绿）
pnpm test:starter stages/stage-07-teams-and-goals/starter

# 完整参考实现验收测试
pnpm test stages/stage-07-teams-and-goals
```

---

## 3. 验收自检清单

- [ ] `pnpm stage7:ex1` 验证配对切割线 `index=3` 为 `false`、`index=4` 为 `true`，压缩后审计日志完整保留且 Surface 收缩
- [ ] `pnpm stage7:ex2` 拦截陈旧 `revision=99` 冲突并在 2 轮自主续跑后进入 `blocked (max-rounds-reached)`
- [ ] `pnpm stage7:ex3` 验证 `lead/researcher` 只能看到 1 个只读工具 `read_doc`，看不到 `drop_db`
- [ ] `pnpm stage7:ex4` 输出 `writeScopeWarnings` 并拦下 `DAG_CYCLE_DETECTED` 循环依赖
- [ ] `pnpm stage7:capstone` 完整跑通 `calc.ts` 从 `a + b` 到 `a * b` 的三人协作修复，3 个任务全部变为 `completed`
- [ ] `pnpm test stages/stage-07-teams-and-goals` 显示 `5 passed (5)`

---

## 4. 常见排雷指南

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| `compaction.ts` 编译报 `Property 'error' does not exist` | `AssembledResponse['finishReason']` 的失败字段名叫 `failure` 而非 `error` | 使用 `assembled.finishReason.failure.code` |
| `claimTask()` 抛出 `TASK_NOT_READY` | 前置依赖任务尚未 `completeTask()` | 先查询 `team.projection(session)` 确认目标任务 `ready === true` |
| `goal_update` 抛出 `GOAL_REVISION_CONFLICT` | 拿了旧快照的 `revision` 去更新已变更的 Goal | 先调用 `goal_status` 或重新读 `goals.current(session)` 获取最新 `revision` |
| `subagents.spawn()` 拒绝派发报超过 `maxDepth` | 当前代理的 `delegationDepth` 已达到上限 | 增大 `maxDepth` 或改为由顶层 `lead` 扁平调度 |

---

## 5. 进阶拓展挑战

1. **拓展 A（自动并发调度器）**：编写 `runReadyTasks(session)` 调度循环，每轮扫描所有 `ready === true` 的任务并按 `writeScopeWarnings` 分组，无重叠的任务直接 `Promise.all` 并行执行；
2. **拓展 B（Goal + Team 联动）**：让 Lead 把用户的长期 Goal 拆解成 3～5 个 DAG 任务并挂在 `agent/turn-stopping` 上，只有任务板全部 `completed` 时才允许标记 Goal 完成；
3. **拓展 C（Git Worktree 并行隔离）**：为写入范围重叠的两个 `coder` 子代理各自创建独立的临时 Worktree 分支，结束后自动生成对比 Diff 交由 `reviewer` 审阅。

---

<!-- BEGIN FULL-SOURCE:stage7-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`Mini Agent Team`** 的全部 **8 个完整源文件**，没有任何省略！

#### 文件 1/8：双触发安全压缩引擎 compaction.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/compaction.ts`

```ts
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
```

#### 文件 2/8：事件溯源 Goal 引擎 goal-engine.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/goal-engine.ts`

```ts
/**
 * 阶段 7 大作业模块 2：同会话长期目标（Goal）事件溯源与自主续跑引擎（ctx.goals）
 *
 * 对应 dsh 源码：
 * - packages/goal/goal/src/types.ts
 * - docs/subsystems/goal.zh.md
 *
 * 核心设计亮点：
 * 1. **事件溯源持久快照**：每次变更写入 `goal/change` 会话事件（完整快照 + `clear` 墓碑），
 *    重启或 Fork 后可 100% 从事件流精确重放还原当前 Goal！
 * 2. **乐观锁 `revision` CAS**：所有修改/完成操作必须携带期望 `revision`，
 *    拒绝陈旧版本号修改，彻底杜绝多处并发覆写！
 * 3. **持久阶段 vs 进程本地激活**：`phase`（`active` / `paused` / `blocked` / `complete`）落盘，
 *    而 `maxGoalRounds` 保护机制防止 Agent 无休止烧钱空转！
 * 4. **与 `agent/turn-stopping` 完美衔接**：当模型没有工具调用准备收工时，若目标仍为 `active`，
 *    自动递增 `roundsStarted` 并 `inject()` 续跑指令；一旦触及上限则优雅转为 `blocked`。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { AgentLoopService, MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'

/**
 * 通过 TypeScript 模块声明合并（module augmentation）横向扩展阶段 2 的 `SessionEventMap`。
 *
 * 设计价值：零改动阶段 2 已经冻结的 `session-engine.ts` 源码，即可让
 * `session.append('goal/change', meta)` 获得完整的编译期类型检查与自动补全。
 */
declare module '../../stage-02-session-log/capstone/session-engine.ts' {
  interface SessionEventMap {
    'goal/change': GoalChangeMeta
  }
}

/**
 * 长期目标的 4 个持久生命周期阶段：
 * - `active`：活跃推进中，`agent/turn-stopping` 时会在轮次预算内自动续跑；
 * - `paused`：被人工或调用方主动暂停，等待显式恢复；
 * - `blocked`：因触及 `maxGoalRounds` 或外部阻碍停机，必须附带结构化 `blockedReason`；
 * - `complete`：目标已达成，终止自动续跑。
 */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/** 目标的最小稳定引用，用于在事件与墓碑（clear）中精确指向某一修订版本 */
export interface GoalRef {
  readonly id: string
  /** 严格单调递增的乐观锁版本号，每次创建/更新/推进轮次均 +1 */
  readonly revision: number
}

/** 进入 `blocked` 阶段时必填的结构化原因，方便 UI 或脚本按 `code` 路由告警 */
export interface GoalBlockReason {
  readonly code: string
  readonly message: string
}

/** 写入会话事件流的不可变目标配置快照 */
export interface GoalSnapshot extends GoalRef {
  readonly objective: string
  readonly phase: GoalPhase
  readonly blockedReason?: GoalBlockReason
  /** 自动续跑轮次刹车上限，防止遇阻后无休止空转烧钱 */
  readonly maxGoalRounds: number
}

/** 通过 `deriveGoalView()` 重放派生出的完整只读运行时视图 */
export interface GoalView extends GoalSnapshot {
  /** 已通过 `agent/turn-stopping` 自动触发的续跑轮次计数 */
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * `goal/change` 事件载荷的判别联合类型（discriminated union）。
 *
 * 两种形态：
 * 1. `create` / `update` / `round-started`：携带完整 `GoalSnapshot` 与轮次时间戳，支持 O(n) 精确重放；
 * 2. `clear`：写入清除墓碑（tombstone）而非删除历史事件，保留目标曾被创建与清除的完整审计痕迹。
 */
export type GoalChangeMeta =
  | {
      readonly kind: 'goal/change'
      readonly version: 1
      readonly operation: 'create' | 'update' | 'round-started'
      readonly goal: GoalSnapshot
      readonly roundsStarted: number
      readonly createdAt: number
      readonly updatedAt: number
    }
  | {
      readonly kind: 'goal/change'
      readonly version: 1
      readonly operation: 'clear'
      readonly cleared: GoalRef
      readonly clearedAt: number
    }

// 进程内 Goal ID 计数器
let goalCounter = 0

/**
 * 纯函数投影：从不可变 Session 事件流顺序重放，派生当前有效的 Goal 视图。
 *
 * 因为不依赖任何插件内存字段，进程重启或 Session `fork()` 后仍能 100% 还原精确状态。
 *
 * @param session 要读取事件流的会话
 * @returns 当前活跃/暂停/阻塞/已完成的 Goal 视图；若从未创建或已被 `clear` 墓碑清除则返回 `undefined`
 */
export function deriveGoalView(session: Session): GoalView | undefined {
  let current: GoalView | undefined
  // 1. 顺序扫描全部会话事件，忽略非 goal/change 事件
  for (const ev of session.events()) {
    if (ev.type !== 'goal/change') continue
    const meta = ev.data as GoalChangeMeta
    // 2. 遇到 clear 墓碑即清空当前视图（后续若再 create 会重新赋值）
    if (meta.operation === 'clear') {
      current = undefined
      continue
    }
    // 3. 以最新完整快照覆盖 current，保证投影逻辑简单且幂等
    current = {
      ...meta.goal,
      roundsStarted: meta.roundsStarted,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    }
  }
  return current
}

/**
 * 长期目标服务（挂载为 `ctx.goals`）。
 *
 * 所有状态变更都只通过追加 `goal/change` 事件完成，并在修改/清除前严格执行 `revision` CAS 校验，
 * 杜绝模型工具调用与人类 UI 操作之间的并发覆写。
 */
export class GoalService {
  private readonly ctx: MiniContext

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /** 读取当前会话的最新 Goal 视图（纯事件重放） */
  current(session: Session): GoalView | undefined {
    return deriveGoalView(session)
  }

  /**
   * 为会话创建新的长期目标，初始 `revision = 1`、`phase = 'active'`、`roundsStarted = 0`。
   *
   * @throws 当 `objective` 去空白后为空时抛出错误
   */
  create(session: Session, input: { objective: string; maxGoalRounds?: number }): GoalView {
    // 1. 校验目标描述非空，并把 maxGoalRounds 钳制为至少 1 轮
    const objective = input.objective.trim()
    if (!objective) throw new Error('Goal objective 不能为空')
    const maxGoalRounds = Math.max(1, input.maxGoalRounds ?? 5)
    goalCounter += 1
    const now = Date.now()
    // 2. 组装初始快照与 create 事件载荷
    const goal: GoalSnapshot = {
      id: `goal_${goalCounter}`,
      revision: 1,
      objective,
      phase: 'active',
      maxGoalRounds,
    }
    const meta: GoalChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal,
      roundsStarted: 0,
      createdAt: now,
      updatedAt: now,
    }
    // 3. 追加持久事件并广播变更通知
    session.append('goal/change', meta)
    const view = deriveGoalView(session)!
    this.ctx.emit('goal/changed', session.id, view)
    return view
  }

  /**
   * 使用乐观锁 `expectedRevision` 更新 Goal 状态或目标描述。
   *
   * 不变式：
   * - `existing.revision` 必须严格等于 `input.expectedRevision`，否则抛 `GOAL_REVISION_CONFLICT`；
   * - 迁入 `blocked` 阶段时必须提供 `blockedReason`，避免静默停机无法排查。
   */
  update(
    session: Session,
    input: {
      expectedRevision: number
      phase?: GoalPhase
      objective?: string
      blockedReason?: GoalBlockReason
    },
  ): GoalView {
    // 1. 从事件流读取当前真相，确保 CAS 比对基于最新已落盘状态
    const existing = deriveGoalView(session)
    if (!existing) throw new Error('当前会话不存在活跃 Goal')
    // 2. 执行 revision CAS 乐观锁校验，拒绝陈旧修订号覆写人类或并发操作
    if (existing.revision !== input.expectedRevision) {
      throw new Error(
        `GOAL_REVISION_CONFLICT: 期望 revision=${input.expectedRevision}，但当前为 revision=${existing.revision}`,
      )
    }
    // 3. 校验 blocked 阶段必须携带结构化原因
    const nextPhase = input.phase ?? existing.phase
    if (nextPhase === 'blocked' && !input.blockedReason) {
      throw new Error('进入 blocked 阶段必须提供 blockedReason')
    }
    // 4. 构造 revision + 1 的新完整快照并追加 update 事件
    const nextGoal: GoalSnapshot = {
      id: existing.id,
      revision: existing.revision + 1,
      objective: input.objective?.trim() || existing.objective,
      phase: nextPhase,
      ...(nextPhase === 'blocked' && input.blockedReason ? { blockedReason: input.blockedReason } : {}),
      maxGoalRounds: existing.maxGoalRounds,
    }
    const now = Date.now()
    const meta: GoalChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'update',
      goal: nextGoal,
      roundsStarted: existing.roundsStarted,
      createdAt: existing.createdAt,
      updatedAt: now,
    }
    session.append('goal/change', meta)
    const view = deriveGoalView(session)!
    this.ctx.emit('goal/changed', session.id, view)
    return view
  }

  /**
   * 推进一轮自主续跑计数（递增 `roundsStarted` 与 `revision`）。
   *
   * 仅当 Goal 处于 `active` 且未触及 `maxGoalRounds` 时允许推进；
   * 写入独立的 `operation: 'round-started'` 审计事件，方便回放时区分“配置修改”与“续跑触发”。
   */
  advanceRound(session: Session): GoalView {
    // 1. 校验目标存在、处于 active 且尚未耗尽 maxGoalRounds 预算
    const existing = deriveGoalView(session)
    if (!existing) throw new Error('当前会话不存在活跃 Goal')
    if (existing.phase !== 'active') throw new Error(`Goal 处于 ${existing.phase} 阶段，无法推进轮次`)
    if (existing.roundsStarted >= existing.maxGoalRounds) {
      throw new Error(`Goal 已达最大轮次上限 maxGoalRounds=${existing.maxGoalRounds}`)
    }
    // 2. 同时递增轮次与 revision，保证后续工具调用必须基于最新 revision
    const nextRounds = existing.roundsStarted + 1
    const now = Date.now()
    const nextGoal: GoalSnapshot = {
      id: existing.id,
      revision: existing.revision + 1,
      objective: existing.objective,
      phase: existing.phase,
      maxGoalRounds: existing.maxGoalRounds,
    }
    // 3. 追加 round-started 事件并通知监听方
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'round-started',
      goal: nextGoal,
      roundsStarted: nextRounds,
      createdAt: existing.createdAt,
      updatedAt: now,
    } satisfies GoalChangeMeta)
    const view = deriveGoalView(session)!
    this.ctx.emit('goal/changed', session.id, view)
    return view
  }

  /**
   * 以墓碑事件（`operation: 'clear'`）清除当前 Goal。
   *
   * 若会话本就无 Goal 则幂等返回；若存在则同样要求通过 `expectedRevision` CAS 校验。
   */
  clear(session: Session, expectedRevision: number): void {
    const existing = deriveGoalView(session)
    if (!existing) return
    if (existing.revision !== expectedRevision) {
      throw new Error(`GOAL_REVISION_CONFLICT: 期望 revision=${expectedRevision}，当前为 ${existing.revision}`)
    }
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: existing.id, revision: existing.revision },
      clearedAt: Date.now(),
    } satisfies GoalChangeMeta)
    this.ctx.emit('goal/changed', session.id, undefined)
  }
}

/**
 * 创建阶段 7 Goal 插件：提供 `ctx.goals` 服务、监听 `agent/turn-stopping` 自动续跑，
 * 并在存在 `tools` 服务时注册 `goal_set` / `goal_update` / `goal_status` 三个模型工具。
 */
export function createGoalPlugin(): PluginDefinition {
  return {
    name: 'goal-engine',
    inject: ['agents'],
    apply(ctx) {
      const goals = new GoalService(ctx)
      ctx.provide('goals', goals)

      // 1. 关键闭环：监听 agent/turn-stopping（串行钩子），在模型准备结束 Turn 时决定是否续跑
      ctx.on('agent/turn-stopping', (agent: MiniAgent) => {
        const current = goals.current(agent.session)
        // 无目标或非 active（paused / blocked / complete）时直接放行正常收工
        if (!current || current.phase !== 'active') return

        // 2. maxGoalRounds 刹车护栏：达到上限后优雅迁入 blocked，绝不无限空转烧钱
        if (current.roundsStarted >= current.maxGoalRounds) {
          goals.update(agent.session, {
            expectedRevision: current.revision,
            phase: 'blocked',
            blockedReason: {
              code: 'max-rounds-reached',
              message: `已达最大自主续跑轮次 (${current.maxGoalRounds})，请人工介入或调整目标。`,
            },
          })
          return
        }

        // 3. 递增轮次并通过 agent.inject() 向收件箱静默注入续跑提示，驱动外层循环继续执行
        const next = goals.advanceRound(agent.session)
        agent.inject(
          `[Goal 自主续跑 第 ${next.roundsStarted}/${next.maxGoalRounds} 轮] 当前长期目标尚未标记完成：${next.objective}。请继续推进，达成后调用 goal_update({ revision: ${next.revision}, phase: "complete" })。`,
          'context',
        )
      })

      // 4. 若宿主挂载了工具注册表，向模型暴露 3 个自管理 Goal 工具
      if (ctx.hasService('tools')) {
        const tools = ctx.getService<ToolRegistry>('tools')
        // 根据工具执行上下文的 scopeId 反查归属 Agent 的会话，避免跨代理串台
        const agentSessionOf = (scopeId: string): Session | undefined => {
          const agentsSvc = ctx.getService<AgentLoopService>('agents')
          return agentsSvc.list().find((a) => a.ctx.scopeId === scopeId)?.session
        }

        tools.register(
          defineTool<{ objective: string; maxGoalRounds?: number }>({
            name: 'goal_set',
            description: '设置当前会话的长期自主目标（active 状态下将在每轮结束时自动续跑）。',
            parameters: {
              objective: { type: 'string', description: '目标描述', required: true },
              maxGoalRounds: { type: 'integer', description: '最大续跑轮次上限（默认 5）' },
            },
            async execute(args, exec) {
              const session = agentSessionOf(exec.scopeId)
              if (!session) throw new Error('无法定位当前 Agent 会话')
              return goals.create(session, args)
            },
          }),
        )

        tools.register(
          defineTool<{ revision: number; phase: GoalPhase; reason?: string }>({
            name: 'goal_update',
            description: '使用 CAS revision 更新当前 Goal 状态（active / paused / blocked / complete）。',
            parameters: {
              revision: { type: 'integer', description: '当前最新 revision', required: true },
              phase: { type: 'string', enum: ['active', 'paused', 'blocked', 'complete'], required: true },
              reason: { type: 'string', description: 'blocked 阶段必填原因' },
            },
            async execute(args, exec) {
              const session = agentSessionOf(exec.scopeId)
              if (!session) throw new Error('无法定位当前 Agent 会话')
              return goals.update(session, {
                expectedRevision: args.revision,
                phase: args.phase,
                ...(args.phase === 'blocked'
                  ? { blockedReason: { code: 'agent-blocked', message: args.reason ?? '未说明原因' } }
                  : {}),
              })
            },
          }),
        )

        tools.register(
          defineTool<Record<string, never>>({
            name: 'goal_status',
            description: '查询当前会话的 Goal 状态与最新 revision。',
            parameters: {},
            isConcurrencySafe: true,
            async execute(_args, exec) {
              const session = agentSessionOf(exec.scopeId)
              if (!session) throw new Error('无法定位当前 Agent 会话')
              return goals.current(session) ?? { active: false }
            },
          }),
        )
      }
    },
  }
}
```

#### 文件 3/8：最小权限子代理管理器 subagent.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/subagent.ts`

```ts
/**
 * 阶段 7 大作业模块 3：子代理管理器升级版（ctx.subagents）
 *
 * 对应 dsh 源码：
 * - packages/subagent/subagent/src/{manager,names,depth}.ts
 * - docs/subsystems/subagent.zh.md
 *
 * 完整支持：
 * 1. 父子命名树（`lead/researcher`、`lead/coder`、`lead/reviewer`）；
 * 2. `maxDepth` 深度限制（杜绝无限套娃）；
 * 3. `ToolRestriction` 最小权限隔离（随子代理作用域自动回收）；
 * 4. 显式点对点消息传递 `messageAgent(from, targetName, text)`；
 * 5. `agent/disposed` 先子后父级联清理。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { AgentHandle, AgentLoopService, MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import type { SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'

/**
 * 派发一个受控子代理所需的完整请求参数。
 */
export interface SubagentSpawnRequest {
  /** 发起委派的父代理，决定命名树前缀与 delegationDepth 基准 */
  readonly parent: MiniAgent
  /** 子代理局部名称（如 `researcher`），最终路径为 `${parentName}/${name}` */
  readonly name: string
  /** 面向日志与 UI 的任务短标题 */
  readonly label: string
  /** 注入到子代理独立 `systemPrompt` 作用域中的角色人设 */
  readonly persona?: string
  /** 发送给子代理的首条执行指令 */
  readonly prompt: string
  /** 工具白名单（通过阶段 4 `tools.restrict` 物理裁剪） */
  readonly allowedTools?: readonly string[]
  /** 工具黑名单（可与 `allowedTools` 组合收敛最小权限） */
  readonly deniedTools?: readonly string[]
  /** 为 `true` 时使用 `parent.session.fork(childId)` 继承父会话历史前缀 */
  readonly inheritParentHistory?: boolean
  /** 允许的最大委派嵌套深度（默认 2） */
  readonly maxDepth?: number
  /** 结果交付方式：`'caller'` 仅返回值；`'parent'` 额外向父代理收件箱 `inject()` 汇报 */
  readonly delivery?: 'caller' | 'parent'
  /** 子代理单轮最大推理/工具步数上限（默认 8） */
  readonly maxStepsPerTurn?: number
}

/** 子代理执行完毕后返回给调用方的结构化摘要 */
export interface SubagentResult {
  readonly childId: string
  /** 完整树形路径名，例如 `lead/researcher` */
  readonly fullName: string
  readonly label: string
  /** 子代理最后一条助手消息拼接后的纯文本结论 */
  readonly finalText: string
  readonly turns: number
}

/** 活跃子代理在管理器内部的追踪记录 */
interface ChildRecord {
  readonly childId: string
  readonly fullName: string
  readonly parentId: string
  readonly depth: number
  readonly handle: AgentHandle
}

/**
 * 子代理生命周期与协作树管理器（挂载为 `ctx.subagents`）。
 *
 * 负责维护父子命名树、深度保护、作用域级 `ToolRestriction` 隔离、
 * 显式归属的点对点消息投递以及父代理销毁时的级联回收。
 */
export class SubagentManager {
  private readonly ctx: MiniContext
  /** 活跃子代理索引：key 为 `childId` */
  private readonly records = new Map<string, ChildRecord>()
  /** 会话 ID 到可读路径名（如 `lead/coder`）的反向映射 */
  private readonly nameBySessionId = new Map<string, string>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx

    // 先子后父级联清理：一旦某个父代理被销毁，立即回收其名下所有存活子代理，
    // 防止父代理已退出而子代理仍在后台继续调用 LLM 产生幽灵成本
    ctx.on('agent/disposed', (disposedAgent: MiniAgent) => {
      // 先拷贝 values 数组，避免遍历过程中删除 Map 键
      for (const rec of [...this.records.values()]) {
        if (rec.parentId === disposedAgent.id) {
          this.records.delete(rec.childId)
          void rec.handle.dispose()
        }
      }
      this.nameBySessionId.delete(disposedAgent.id)
    })
  }

  /** 查询指定代理的可读树路径名；未登记的根代理默认视为 `'lead'` */
  nameOf(agentId: string): string {
    return this.nameBySessionId.get(agentId) ?? 'lead'
  }

  /** 列出指定父代理当前所有仍存活的直接子代理完整路径名 */
  listChildren(parentId: string): string[] {
    return [...this.records.values()].filter((r) => r.parentId === parentId).map((r) => r.fullName)
  }

  /**
   * 向活跃子代理按树形路径名显式投递点对点消息。
   *
   * 安全与调度语义：
   * - 消息体显式标注真实发送方 `senderName`，绝不允许匿名伪造来源；
   * - 复用目标代理的 `inject()` 进入收件箱队列，不粗暴打断正在执行的工具调用。
   *
   * @returns 找到未销毁的目标代理并成功投递返回 `true`，否则返回 `false`
   */
  messageAgent(sender: MiniAgent, targetFullName: string, text: string): boolean {
    const target = [...this.records.values()].find((r) => r.fullName === targetFullName)
    if (!target || target.handle.agent.disposed) return false
    const senderName = this.nameOf(sender.id)
    target.handle.agent.inject(`[来自 ${senderName} 的团队消息]\n${text}`, 'subagent-result')
    this.ctx.emit('subagent/message', { from: senderName, to: targetFullName, text })
    return true
  }

  /**
   * 派生并运行一个子代理直到空闲，最终返回其总结并在 `finally` 中无条件回收资源。
   *
   * 执行步骤：
   * 1. 检查 `childDepth <= maxDepth`，拦截失控的递归套娃委派；
   * 2. 计算树形路径名 `fullName` 与唯一 `childId`，按需 `fork()` 父会话历史；
   * 3. 在 `setup(childCtx)` 中注入角色人设与作用域级 `tools.restrict()` 最小权限规则；
   * 4. 登记活跃记录后发送 `req.prompt` 并等待 `whenIdle()`；
   * 5. 提取最后一条助手文本，按 `delivery` 模式可选回注父代理；
   * 6. 在 `finally` 中删除追踪记录并调用 `handle.dispose()`，连带自动回收权限规则。
   */
  async spawn(req: SubagentSpawnRequest): Promise<SubagentResult> {
    // 1. 深度护栏：严格阻止超出 maxDepth 的无限裂变
    const parentDepth = req.parent.session.meta.delegationDepth ?? 0
    const childDepth = parentDepth + 1
    const maxDepth = req.maxDepth ?? 2

    if (childDepth > maxDepth) {
      throw new Error(`超过最大子代理委派深度限制 (childDepth=${childDepth} > maxDepth=${maxDepth})`)
    }

    // 2. 拼接父子命名树路径并生成带时间戳后缀的唯一会话 ID
    const parentName = this.nameOf(req.parent.id)
    const fullName = `${parentName}/${req.name}`
    const childId = `${req.parent.id}__${req.name}_${Date.now().toString(36)}`

    const agents = this.ctx.getService<AgentLoopService>('agents')
    const tools = this.ctx.getService<ToolRegistry>('tools')
    const systemPrompt = this.ctx.getService<SystemPromptService>('systemPrompt')

    // 若要求继承父上下文则 fork 一份独立副本，绝不让父子共享写入同一个 Session
    const existingSession = req.inheritParentHistory ? req.parent.session.fork(childId) : undefined

    // 3. 创建隔离的子代理作用域，并在 setup 中完成人设注入与工具权限物理裁剪
    const handle = await agents.create({
      sessionId: childId,
      existingSession,
      meta: {
        cwd: req.parent.session.meta.cwd,
        parentSessionId: req.parent.id,
        delegationDepth: childDepth,
        label: req.label,
      },
      options: {
        ...req.parent.options,
        maxStepsPerTurn: req.maxStepsPerTurn ?? 8,
      },
      setup: (childCtx) => {
        if (req.persona) {
          systemPrompt.section({ name: 'persona', order: 100, text: req.persona }, childCtx)
        }
        // 将 ToolRestriction 绑定在 childCtx 上，dispose 时自动撤销，绝不污染父代理或兄弟代理
        if (req.allowedTools || req.deniedTools) {
          tools.restrict(
            childCtx.scopeId,
            { allow: req.allowedTools, deny: req.deniedTools },
            childCtx,
          )
        }
      },
    })

    // 4. 登记活跃子代理映射并广播 spawn 事件（运行期间可供 messageAgent 路由寻址）
    const record: ChildRecord = { childId, fullName, parentId: req.parent.id, depth: childDepth, handle }
    this.records.set(childId, record)
    this.nameBySessionId.set(childId, fullName)
    this.ctx.emit('subagent/spawned', { childId, fullName, label: req.label, depth: childDepth })

    try {
      // 5. 投递首条任务指令并等待子代理完成全部推理与工具调用循环
      handle.agent.followup(req.prompt)
      await handle.agent.whenIdle()

      // 6. 从子代理派生消息中逆序取出最后一条 assistant 文本作为高密度结论
      const messages = handle.agent.session.deriveMessages()
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
      const finalText =
        lastAssistant?.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n') || '(子代理未输出文本)'

      const result: SubagentResult = {
        childId,
        fullName,
        label: req.label,
        finalText,
        turns: handle.agent.session.currentTurnNumber(),
      }

      // 7. 若选择 parent 交付模式且父代理仍存活，把结论静默注入父代理收件箱
      if (req.delivery === 'parent' && !req.parent.disposed) {
        req.parent.inject(`[子代理 ${fullName} 完成任务 "${req.label}"]\n${finalText}`, 'subagent-result')
      }

      this.ctx.emit('subagent/completed', result)
      return result
    } finally {
      // 8. 无论子代理成功还是抛错，都必须清理追踪记录并销毁子作用域，杜绝泄漏
      this.records.delete(childId)
      this.nameBySessionId.delete(childId)
      await handle.dispose()
    }
  }
}

/** 创建阶段 7 子代理管理插件并注册 `ctx.subagents` 服务 */
export function createSubagentPlugin(): PluginDefinition {
  return {
    name: 'subagent-manager',
    inject: ['agents', 'tools', 'systemPrompt'],
    apply(ctx) {
      ctx.provide('subagents', new SubagentManager(ctx))
    },
  }
}
```

#### 文件 4/8：共享无环 DAG 任务板 agent-team.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/agent-team.ts`

```ts
/**
 * 阶段 7 大作业模块 4：Agent Teams 共享无环 DAG 任务板（ctx.agentTeam）
 *
 * 对应 dsh 源码：
 * - packages/team/agent-team/src/types.ts
 * - docs/subsystems/agent-team.zh.md
 *
 * 核心设计亮点：
 * 1. **持久 DAG 任务快照**：每条变更写入 `team/task` 会话事件（完整快照 + `deleted` 墓碑），
 *    带 `revision` CAS 乐观锁防止多人同时认领同一个任务！
 * 2. **DFS 无环依赖校验**：在添加或修改 `blockedBy` 边时，先校验目标是否存在且未删除，再做环检测——绝不允许死锁任务图！
 * 3. **提示性写入范围（`writeScopes`）**：这不是硬锁，而是规范化前缀重叠告警（`writeScopeWarnings`），
 *    帮助 Lead 和人类一眼看出“两个并行编码员可能会同时改动 `src/core/`”！
 * 4. **纯函数投影（`TeamProjection`）**：实时派生 `ready`（依赖全部完成）与 `writeScopeWarnings` 供模型工具与 Web UI 消费。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * 通过 TypeScript 模块声明合并扩展阶段 2 的 `SessionEventMap`，
 * 零侵入引入 `'team/mode'` 与 `'team/task'` 两种持久事件类型。
 */
declare module '../../stage-02-session-log/capstone/session-engine.ts' {
  interface SessionEventMap {
    'team/mode': { enabled: boolean }
    'team/task': TeamTaskSnapshot
  }
}

/**
 * 共享任务板上单个任务的状态枚举。
 *
 * 其中 `'deleted'` 是墓碑（tombstone）状态：删除任务时不移除历史事件，
 * 而是追加一条 `status: 'deleted'` 的新版本快照，投影时过滤掉即可。
 */
export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

/**
 * 落盘到 `'team/task'` 事件流中的不可变任务完整快照。
 *
 * 注意：不含 `ready` 与 `writeScopeWarnings` 等派生字段，避免持久数据因依赖状态变化而过期。
 */
export interface TeamTaskSnapshot {
  /** 任务唯一 ID（如 `task-1`） */
  readonly id: string
  /** 严格递增的 CAS 乐观锁版本号，防止两个成员同时抢单认领同一任务 */
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  /** 当前认领该任务的成员 ID */
  readonly ownerId?: string
  /** 当前认领成员的可读路径名（如 `lead/coder`） */
  readonly ownerName?: string
  /** 前置依赖任务 ID 列表：必须全部 `'completed'` 后本任务才就绪 */
  readonly blockedBy: readonly string[]
  /** 提示性（advisory）写入范围前缀列表，仅用于重叠告警而非分布式硬锁 */
  readonly writeScopes: readonly string[]
}

/** 在纯函数投影时附加了实时派生字段的任务视图 */
export interface TeamTaskView extends TeamTaskSnapshot {
  /** 是否满足认领条件：`status === 'pending'` 且所有 `blockedBy` 任务均已完成 */
  readonly ready: boolean
  /** 与其他未完成任务存在路径前缀重叠时的提示性告警消息列表 */
  readonly writeScopeWarnings: readonly string[]
}

/** 整个共享 DAG 任务板的实时只读投影，供工具与 UI 直接消费 */
export interface TeamProjection {
  readonly enabled: boolean
  readonly tasks: readonly TeamTaskView[]
}

/**
 * 规范化路径前缀：统一使用 `/`、去掉开头 `./` 与末尾多余 `/`，
 * 确保 `./src\\core/` 与 `src/core` 能被正确识别为同一作用域。
 */
function normalizeScopePrefix(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim()
}

/**
 * 判断两个已规范化的路径前缀是否存在包含或相等重叠。
 * 使用 `${b}/` 避免把 `src/api` 与 `src/api-v2` 误判为重叠。
 */
function scopesOverlap(a: string, b: string): boolean {
  if (!a || !b) return false
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * DFS 无环检测：验证为 `taskId` 设置 `proposedBlockedBy` 后整个任务依赖图是否仍为 DAG。
 *
 * 算法思路：从每个候选前置依赖 `depId` 出发，沿着已有 `blockedBy` 边深度优先回溯；
 * 一旦能够走回 `taskId` 自身，即说明新增边会闭合出循环依赖（死锁）。
 *
 * @param tasks 当前任务快照表
 * @param taskId 即将创建或修改依赖的目标任务 ID
 * @param proposedBlockedBy 拟设置的全部前置依赖 ID 列表
 * @returns 会产生环返回 `true`，安全无环返回 `false`
 */
function wouldCreateCycle(tasks: Map<string, TeamTaskSnapshot>, taskId: string, proposedBlockedBy: readonly string[]): boolean {
  // 记录本次 DFS 已访问节点，防止遇到历史异常图时栈溢出
  const visiting = new Set<string>()
  const hasPathToTarget = (current: string): boolean => {
    // 1. 若回溯抵达 taskId 自己，说明存在环路
    if (current === taskId) return true
    if (visiting.has(current)) return false
    visiting.add(current)
    // 2. 忽略不存在或已打 deleted 墓碑的节点
    const node = tasks.get(current)
    if (!node || node.status === 'deleted') return false
    // 3. 递归沿着该节点自身的 blockedBy 边继续溯源
    for (const dep of node.blockedBy) {
      if (hasPathToTarget(dep)) return true
    }
    return false
  }
  return proposedBlockedBy.some((depId) => hasPathToTarget(depId))
}

/**
 * 纯函数投影：从不可变 Session 事件流派生共享任务板状态、就绪标志与写入范围重叠告警。
 *
 * 计算步骤：
 * 1. 顺序重放 `team/mode` 与 `team/task`，以同 ID 最新快照覆盖旧版本；
 * 2. 过滤掉 `status === 'deleted'` 的墓碑任务；
 * 3. 对每个存活任务实时计算 `ready`（待认领且前置依赖全完成）；
 * 4. 对未完成任务两两比较 `writeScopes`，生成提示性的 `writeScopeWarnings`。
 */
export function deriveTeamProjection(session: Session): TeamProjection {
  let enabled = true
  const rawTasks = new Map<string, TeamTaskSnapshot>()

  // 1. 重放事件流，还原每张任务卡片的最新快照
  for (const ev of session.events()) {
    if (ev.type === 'team/mode') {
      enabled = Boolean((ev.data as { enabled?: boolean }).enabled)
    } else if (ev.type === 'team/task') {
      const snap = ev.data as TeamTaskSnapshot
      rawTasks.set(snap.id, snap)
    }
  }

  // 2. 剔除 deleted 墓碑任务，仅向消费方暴露存活任务
  const activeTasks = [...rawTasks.values()].filter((t) => t.status !== 'deleted')
  const views: TeamTaskView[] = activeTasks.map((task) => {
    // 3. 派生 ready：仅当自身 pending 且所有前置依赖都已 completed 时才允许认领
    const ready =
      task.status === 'pending' &&
      task.blockedBy.every((depId) => rawTasks.get(depId)?.status === 'completed')

    // 4. 派生提示性 writeScopeWarnings（仅针对未完成任务，避免已完成历史产生误报）
    const warnings: string[] = []
    if (task.status !== 'completed') {
      for (const other of activeTasks) {
        if (other.id === task.id || other.status === 'completed') continue
        const overlapped = task.writeScopes.filter((s1) => other.writeScopes.some((s2) => scopesOverlap(s1, s2)))
        if (overlapped.length > 0) {
          warnings.push(`与 ${other.id} (${other.ownerName ?? other.status}) 写入范围重叠: [${overlapped.join(', ')}]`)
        }
      }
    }
    return {
      ...task,
      ready,
      writeScopeWarnings: warnings,
    }
  })

  return { enabled, tasks: views }
}

/**
 * Agent Teams 共享 DAG 任务板服务（挂载为 `ctx.agentTeam`）。
 *
 * 所有写操作均基于事件流快照执行 `revision` CAS 校验与 DAG 无环校验，
 * 并通过 `ctx.emit('team/updated', ...)` 广播最新投影。
 */
export class AgentTeamService {
  private readonly ctx: MiniContext
  private taskCounter = 0

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /** 获取当前会话任务板的实时只读投影 */
  projection(session: Session): TeamProjection {
    return deriveTeamProjection(session)
  }

  /** 开启或关闭当前会话的团队协作模式，并追加 `team/mode` 事件 */
  setEnabled(session: Session, enabled: boolean): TeamProjection {
    session.append('team/mode', { enabled })
    const proj = deriveTeamProjection(session)
    this.ctx.emit('team/updated', session.id, proj)
    return proj
  }

  /** 内部辅助：重放事件流得到包含 deleted 墓碑在内的原始任务表 */
  private rawTaskMap(session: Session): Map<string, TeamTaskSnapshot> {
    const map = new Map<string, TeamTaskSnapshot>()
    for (const ev of session.events()) {
      if (ev.type === 'team/task') {
        const snap = ev.data as TeamTaskSnapshot
        map.set(snap.id, snap)
      }
    }
    return map
  }

  /**
   * 在共享任务板上创建新任务（初始 `revision = 1`、`status = 'pending'`）。
   *
   * 校验：
   * - 所有 `blockedBy` 依赖必须真实存在且未被删除；
   * - 经 `wouldCreateCycle()` 确认不会闭合环路；
   * - `writeScopes` 自动去重并规范化前缀。
   */
  createTask(
    session: Session,
    input: {
      subject: string
      description?: string
      blockedBy?: readonly string[]
      writeScopes?: readonly string[]
    },
  ): TeamTaskView {
    const tasks = this.rawTaskMap(session)
    this.taskCounter += 1
    const id = `task-${this.taskCounter}`
    const blockedBy = [...new Set(input.blockedBy ?? [])]
    // 1. 校验每个前置依赖存在且未打 deleted 墓碑
    for (const depId of blockedBy) {
      const dep = tasks.get(depId)
      if (!dep || dep.status === 'deleted') {
        throw new Error(`依赖任务 "${depId}" 不存在或已删除`)
      }
    }
    // 2. DFS 无环校验，杜绝循环依赖死锁
    if (wouldCreateCycle(tasks, id, blockedBy)) {
      throw new Error(`DAG_CYCLE_DETECTED: 任务 ${id} 的依赖会形成循环`)
    }

    // 3. 规范化 writeScopes 并写入初始任务快照事件
    const snap: TeamTaskSnapshot = {
      id,
      revision: 1,
      subject: input.subject.trim(),
      description: input.description?.trim() ?? '',
      status: 'pending',
      blockedBy,
      writeScopes: [...new Set((input.writeScopes ?? []).map(normalizeScopePrefix).filter(Boolean))],
    }
    session.append('team/task', snap)
    const proj = deriveTeamProjection(session)
    this.ctx.emit('team/updated', session.id, proj)
    return proj.tasks.find((t) => t.id === id)!
  }

  /**
   * 为已有任务追加一条前置依赖边（受 `revision` CAS 与 DFS 无环校验双保护）。
   *
   * @throws `TASK_REVISION_CONFLICT` 若版本号过期；`DAG_CYCLE_DETECTED` 若新增边成环
   */
  addDependency(session: Session, taskId: string, expectedRevision: number, depId: string): TeamTaskView {
    const tasks = this.rawTaskMap(session)
    const current = tasks.get(taskId)
    if (!current || current.status === 'deleted') throw new Error(`任务 "${taskId}" 不存在`)
    // 1. CAS 校验，防止并发修改丢失其他成员刚刚更新的依赖或归属
    if (current.revision !== expectedRevision) {
      throw new Error(`TASK_REVISION_CONFLICT: 期望 rev=${expectedRevision}，当前 rev=${current.revision}`)
    }
    const dep = tasks.get(depId)
    if (!dep || dep.status === 'deleted') throw new Error(`依赖任务 "${depId}" 不存在`)

    // 2. 合并新依赖后执行 DFS 环检测，拒绝任何会导致死锁的边
    const nextBlocked = [...new Set([...current.blockedBy, depId])]
    if (wouldCreateCycle(tasks, taskId, nextBlocked)) {
      throw new Error(`DAG_CYCLE_DETECTED: ${taskId} 依赖 ${depId} 会形成循环依赖`)
    }

    // 3. 追加 revision + 1 的快照并广播最新投影
    const nextSnap: TeamTaskSnapshot = { ...current, revision: current.revision + 1, blockedBy: nextBlocked }
    session.append('team/task', nextSnap)
    const proj = deriveTeamProjection(session)
    this.ctx.emit('team/updated', session.id, proj)
    return proj.tasks.find((t) => t.id === taskId)!
  }

  /**
   * 原子认领一个就绪任务（`pending` → `in_progress`），记录负责人 `ownerId` / `ownerName`。
   *
   * 双重护栏：
   * - `revision` CAS 防止两个成员同时抢单；
   * - `view.ready` 校验防止前置依赖未完成时提前抢跑（抛出 `TASK_NOT_READY`）。
   */
  claimTask(session: Session, taskId: string, expectedRevision: number, owner: { id: string; name: string }): TeamTaskView {
    const tasks = this.rawTaskMap(session)
    const current = tasks.get(taskId)
    if (!current || current.status === 'deleted') throw new Error(`任务 "${taskId}" 不存在`)
    // 1. 乐观锁校验
    if (current.revision !== expectedRevision) {
      throw new Error(`TASK_REVISION_CONFLICT: 期望 rev=${expectedRevision}，当前 rev=${current.revision}`)
    }
    // 2. 就绪状态校验：必须所有 blockedBy 均已 completed
    const view = deriveTeamProjection(session).tasks.find((t) => t.id === taskId)
    if (!view?.ready) {
      throw new Error(`TASK_NOT_READY: 任务 ${taskId} 仍有未完成的依赖 [${current.blockedBy.join(', ')}]`)
    }

    // 3. 写入 in_progress 快照并递增 revision
    const nextSnap: TeamTaskSnapshot = {
      ...current,
      revision: current.revision + 1,
      status: 'in_progress',
      ownerId: owner.id,
      ownerName: owner.name,
    }
    session.append('team/task', nextSnap)
    const proj = deriveTeamProjection(session)
    this.ctx.emit('team/updated', session.id, proj)
    return proj.tasks.find((t) => t.id === taskId)!
  }

  /** 将指定任务标记为 `'completed'`，自动解锁所有仅依赖它的下游任务（`ready` 翻为 `true`） */
  completeTask(session: Session, taskId: string, expectedRevision: number): TeamTaskView {
    const tasks = this.rawTaskMap(session)
    const current = tasks.get(taskId)
    if (!current || current.status === 'deleted') throw new Error(`任务 "${taskId}" 不存在`)
    if (current.revision !== expectedRevision) {
      throw new Error(`TASK_REVISION_CONFLICT: 期望 rev=${expectedRevision}，当前 rev=${current.revision}`)
    }
    const nextSnap: TeamTaskSnapshot = { ...current, revision: current.revision + 1, status: 'completed' }
    session.append('team/task', nextSnap)
    const proj = deriveTeamProjection(session)
    this.ctx.emit('team/updated', session.id, proj)
    return proj.tasks.find((t) => t.id === taskId)!
  }

  /**
   * 通过写入 `status: 'deleted'` 墓碑事件逻辑删除任务（受 `revision` CAS 保护）。
   *
   * 若任务已不存在或已打墓碑则幂等返回；历史事件完整保留在 Session 日志中可供回放审计。
   */
  deleteTask(session: Session, taskId: string, expectedRevision: number): void {
    const tasks = this.rawTaskMap(session)
    const current = tasks.get(taskId)
    if (!current || current.status === 'deleted') return
    if (current.revision !== expectedRevision) {
      throw new Error(`TASK_REVISION_CONFLICT: 期望 rev=${expectedRevision}，当前 rev=${current.revision}`)
    }
    session.append('team/task', { ...current, revision: current.revision + 1, status: 'deleted' } satisfies TeamTaskSnapshot)
    this.ctx.emit('team/updated', session.id, deriveTeamProjection(session))
  }
}

/**
 * 创建阶段 7 Agent Teams 插件：提供 `ctx.agentTeam` 服务，
 * 并在同时存在 `tools` 服务与 `defaultSessionProvider` 时注册 `team_task_create` / `team_task_list` 工具。
 */
export function createAgentTeamPlugin(defaultSessionProvider?: () => Session | undefined): PluginDefinition {
  return {
    name: 'agent-team',
    apply(ctx) {
      const team = new AgentTeamService(ctx)
      ctx.provide('agentTeam', team)

      if (ctx.hasService('tools') && defaultSessionProvider) {
        const tools = ctx.getService<ToolRegistry>('tools')
        tools.register(
          defineTool<{ subject: string; description?: string; blockedBy?: string[]; writeScopes?: string[] }>({
            name: 'team_task_create',
            description: '在共享 DAG 任务板上创建新任务（自动校验无环依赖并检测 writeScopes 重叠）。',
            parameters: {
              subject: { type: 'string', required: true },
              description: { type: 'string' },
              blockedBy: { type: 'array' },
              writeScopes: { type: 'array' },
            },
            async execute(args) {
              const session = defaultSessionProvider()
              if (!session) throw new Error('未绑定团队根会话')
              return team.createTask(session, args)
            },
          }),
        )
        tools.register(
          defineTool<Record<string, never>>({
            name: 'team_task_list',
            description: '查看共享 DAG 任务板全部任务、就绪状态与 writeScopes 重叠提示。',
            parameters: {},
            isConcurrencySafe: true,
            async execute() {
              const session = defaultSessionProvider()
              if (!session) throw new Error('未绑定团队根会话')
              return team.projection(session)
            },
          }),
        )
      }
    },
  }
}
```

#### 文件 5/8：Mini Agent Team 总装器 team-app.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/team-app.ts`

```ts
/**
 * 阶段 7 完整独立项目：Mini Agent Team（长时自主 Goal + 多智能体共享 DAG 任务板协作小队）
 */

import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, type Session, type SessionService } from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRequest,
  type LlmRuntime,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createApprovalPolicyPlugin, type ApprovalPromptHandler } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { AgentTeamService, createAgentTeamPlugin } from './agent-team.ts'
import { CompactionService, createCompactionPlugin } from './compaction.ts'
import { createGoalPlugin, GoalService } from './goal-engine.ts'
import { createSubagentPlugin, SubagentManager } from './subagent.ts'

/**
 * `MiniAgentTeamApp` 的构造配置项。
 *
 * 未提供 `apiKey` 时默认切换至内置确定性 Mock 适配器，支持离线零成本跑通全部协作流程；
 * 提供 `apiKey` 后则切换至真实的 OpenAI 兼容端点（如 DeepSeek）。
 */
export interface MiniAgentTeamOptions {
  /** 允许团队读写的工作区根目录（所有文件工具与 Spill 缓存都会限制在该目录下） */
  readonly workspaceRoot: string
  /** 可选会话持久化目录；不传则使用纯内存会话日志 */
  readonly persistDir?: string
  /** 预防性自动压缩 Token 阈值（默认 800） */
  readonly tokenThreshold?: number
  /** 真实模型 API 密钥；存在时自动启用 `OpenAICompatibleAdapter` */
  readonly apiKey?: string
  /** 真实模型 API Base URL */
  readonly baseUrl?: string
  /** 目标模型名称（Mock 默认 `mock-team-v1`，真实默认 `deepseek-chat`） */
  readonly model?: string
  /** 危险工具（如 `ws_edit`）的审批回调；未传时演示环境默认按会话放行 */
  readonly approvalHandler?: ApprovalPromptHandler
}

/**
 * 装配完成的 Mini Agent Team 应用门面，聚合阶段 1~7 全部核心服务。
 */
export interface MiniAgentTeamApp {
  /** 装配阶段 1~7 的根插件上下文，负责所有服务注册与级联销毁 */
  readonly ctx: MiniContext
  /** 当前启用的模型提供方标识（`mock` 或 `deepseek`） */
  readonly provider: string
  /** 当前启用的模型名（Mock 默认 `mock-team-v1`） */
  readonly model: string
  /** 阶段 2 不可变事件日志会话服务 */
  readonly sessions: SessionService
  /** 阶段 4 工具注册与作用域级最小权限裁剪服务 */
  readonly tools: ToolRegistry
  /** 阶段 7 工具配对安全压缩与溢出原地恢复服务 */
  readonly compaction: CompactionService
  /** 阶段 7 事件溯源长期目标服务 */
  readonly goals: GoalService
  /** 阶段 7 子代理命名树与最小权限委派管理器 */
  readonly subagents: SubagentManager
  /** 阶段 7 共享无环 DAG 任务板服务 */
  readonly team: AgentTeamService
  /** 阶段 5 智能体循环与生命周期管理服务 */
  readonly agents: AgentLoopService
  /** 创建团队根代理（Lead），并将其会话绑定为共享 DAG 任务板的真相源 */
  createLead(sessionId?: string): Promise<AgentHandle>
  /** 运行标准三人 DAG 协作工作流：只读调研 → 编码修复 → 独立只读审查 */
  runTeamWorkflow(leadSession: Session, leadHandle: AgentHandle): Promise<{
    research: string
    patch: string
    review: string
    tasks: ReturnType<AgentTeamService['projection']>['tasks']
  }>
  /** 先销毁全部活跃 Agent，再卸载根插件上下文 */
  dispose(): Promise<void>
}

/**
 * 内置确定性多角色 Mock 响应器：根据 system prompt 中的 `ROLE:*` 标记分派剧本。
 *
 * 用于离线演示与端到端测试中真实走完“工具调用 → 文件读写 → 审查验收 → Goal 续跑”全链路，
 * 不产生任何外部网络请求或 Token 费用。
 */
function defaultTeamMockResponder(req: LlmRequest): MockScriptedTurn {
  // 1. 合并系统提示词文本，用 ROLE 标记识别当前调用来自哪一位子代理或 Lead
  const sysText = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content.map((c) => ('text' in c ? c.text : '')).join(''))
    .join('\n')
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  const lastToolText =
    toolResults.length > 0 ? (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? '' : ''

  // 2. 角色 1：只读调研员（仅读取 calc.ts 定位 Bug，无任何写入工具）
  if (sysText.includes('ROLE:RESEARCHER')) {
    if (toolResults.length === 0) {
      return {
        reasoning: '先列出目录并查看目标代码。',
        toolCalls: [{ id: 'r1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    return {
      text: `调研完成：发现 calc.ts 中 multiply(a, b) 错误写成了 a + b，请编码员修改为 a * b。`,
      chunkDelayMs: 2,
    }
  }

  // 3. 角色 2：编码员（先读取确认现场，再调用 ws_edit 精准替换）
  if (sysText.includes('ROLE:CODER')) {
    if (toolResults.length === 0) {
      return {
        toolCalls: [{ id: 'c1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    if (toolResults.length === 1 && lastToolText.includes('a + b')) {
      return {
        toolCalls: [
          {
            id: 'c2',
            name: 'ws_edit',
            arguments: { path: 'calc.ts', findText: 'return a + b', replaceText: 'return a * b' },
          },
        ],
        chunkDelayMs: 2,
      }
    }
    return {
      text: '编码完成：已将 calc.ts 中的 return a + b 修复为 return a * b。',
      chunkDelayMs: 2,
    }
  }

  // 4. 角色 3：只读审查员（完全独立的新会话，只看磁盘最终源码给出验收结论）
  if (sysText.includes('ROLE:REVIEWER')) {
    if (toolResults.length === 0) {
      return {
        toolCalls: [{ id: 'v1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    const passed = lastToolText.includes('return a * b')
    return {
      text: passed
        ? '审查通过 ✅：calc.ts 已正确返回 a * b，无回归问题。'
        : '审查未通过 ❌：calc.ts 仍未修复。',
      chunkDelayMs: 2,
    }
  }

  // 5. 角色 0：Lead 主代理（演示接收 Goal 自主续跑注入消息时的响应）
  const userText = req.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content.map((c) => ('text' in c ? c.text : '')).join(''))
    .join('\n')
  if (userText.includes('Goal 自主续跑')) {
    return {
      text: '收到续跑指令，已确认目标完成。',
      chunkDelayMs: 2,
    }
  }
  return {
    text: 'Mini Agent Team Lead 已就绪，可随时调度 DAG 研发小队！',
    chunkDelayMs: 2,
  }
}

/**
 * 装配并启动完整的 Mini Agent Team 应用实例。
 *
 * 按依赖层级依次挂载阶段 1~7 的插件：
 * - 阶段 2：Session 事件日志
 * - 阶段 3：LLM 运行时与瞬态网络重试
 * - 阶段 4：工具注册表、Spill 溢出落盘、工作区文件工具与审批策略
 * - 阶段 5：动态系统提示词与 AgentLoop
 * - 阶段 7：高级压缩、Goal 引擎、Subagent 管理器与 Agent Teams 共享 DAG 任务板
 */
export function createMiniAgentTeam(options: MiniAgentTeamOptions): MiniAgentTeamApp {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const ctx = new MiniContext('root')
  // 保存最近创建的 Lead 根会话引用，供 team_task_* 工具作为共享任务板绑定目标
  let rootSessionRef: Session | undefined

  // 1. 依次注册基础层、工具层、循环层与阶段 7 多智能体协作插件
  //    注意注册顺序：后续插件通过 inject 声明依赖前序服务
  ctx.plugin(createSessionPlugin(options.persistDir))
  ctx.plugin(createLlmRuntimePlugin())
  // 瞬态网络重试只负责 429/5xx 等临时抖动；CONTEXT_OVERFLOW 交由阶段 7 compaction 在步骤内恢复
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  // 大型工具输出自动落盘至 .mini-dsh-spills，防止单次文件读取瞬间撑爆窗口
  ctx.plugin(createSpillPolicyPlugin({ spillDir: path.join(workspaceRoot, '.mini-dsh-spills'), maxInlineChars: 2000 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  // 对高危写操作（ws_edit）挂接审批门禁；演示默认按会话放行，生产可替换为人类确认弹窗
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  // 预防性压缩阈值与尾部保留节点数，保障长时会话不会静默膨胀
  ctx.plugin(createCompactionPlugin({ tokenThreshold: options.tokenThreshold ?? 800, keepRecentNodes: 2 }))
  // 注册 Goal 事件溯源状态机、turn-stopping 续跑钩子及 goal_* 模型工具
  ctx.plugin(createGoalPlugin())
  // 注册子代理命名树、深度护栏与作用域级联清理管理器
  ctx.plugin(createSubagentPlugin())
  // 将共享 DAG 任务板工具绑定至当前 Lead 根会话引用
  ctx.plugin(createAgentTeamPlugin(() => rootSessionRef))

  // 2. 配置根级系统提示词模板，子代理可通过自身作用域追加专属 persona 段落
  const sp = ctx.getService<SystemPromptService>('systemPrompt')
  sp.section({ name: 'base', order: 100, text: '你是 Mini Agent Team 研发小队的主控 Lead。' })
  sp.context({ name: 'env', order: 100, text: '工作区: {{cwd}}' })

  // 3. 根据是否提供 apiKey 注册真实 OpenAI 兼容适配器或离线 Mock 适配器
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-team-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(defaultTeamMockResponder, 'mock'))
  }

  const agents = ctx.getService<AgentLoopService>('agents')
  const team = ctx.getService<AgentTeamService>('agentTeam')
  const subagents = ctx.getService<SubagentManager>('subagents')

  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    compaction: ctx.getService<CompactionService>('compaction'),
    goals: ctx.getService<GoalService>('goals'),
    subagents,
    team,
    agents,
    async createLead(sessionId = 'team-lead') {
      const handle = await agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'team-lead' },
        options: { provider, model, maxStepsPerTurn: 10 },
      })
      rootSessionRef = handle.agent.session
      return handle
    },
    async runTeamWorkflow(leadSession, leadHandle) {
      // 1. 在共享 DAG 任务板创建 3 个线性依赖任务（task-1 → task-2 → task-3）
      //    仅编码任务声明 writeScopes: ['calc.ts']，调研与审查均为只读任务
      const t1 = team.createTask(leadSession, {
        subject: '只读调研 calc.ts 定位 Bug',
        blockedBy: [],
        writeScopes: [],
      })
      const t2 = team.createTask(leadSession, {
        subject: '修复 calc.ts 中的 multiply 函数',
        blockedBy: [t1.id],
        writeScopes: ['calc.ts'],
      })
      const t3 = team.createTask(leadSession, {
        subject: '独立只读代码审查 calc.ts',
        blockedBy: [t2.id],
        writeScopes: [],
      })

      // 2. 派发只读调研员认领并完成 task-1（allowedTools 物理屏蔽 ws_edit）
      const c1 = team.claimTask(leadSession, t1.id, t1.revision, { id: 'researcher', name: 'lead/researcher' })
      const r1 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'researcher',
        label: t1.subject,
        persona: 'ROLE:RESEARCHER 你是只读调研子代理，绝不可修改任何文件。',
        prompt: '请检查 calc.ts 中的 Bug 并汇报。',
        allowedTools: ['ws_list', 'ws_read', 'ws_grep'],
      })
      team.completeTask(leadSession, t1.id, c1.revision)

      // 3. task-1 完成后 task-2 自动变为 ready=true；读取最新 revision 后派发编码员修复
      const t2Now = team.projection(leadSession).tasks.find((t) => t.id === t2.id)!
      const c2 = team.claimTask(leadSession, t2.id, t2Now.revision, { id: 'coder', name: 'lead/coder' })
      const r2 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'coder',
        label: t2.subject,
        persona: 'ROLE:CODER 你是编码员，请先读取再精准修复。',
        prompt: `调研结论：${r1.finalText}。请修复 calc.ts。`,
        allowedTools: ['ws_list', 'ws_read', 'ws_edit'],
      })
      team.completeTask(leadSession, t2.id, c2.revision)

      // 4. task-2 完成后 task-3 自动变为 ready=true；派发独立只读审查员验收磁盘代码
      const t3Now = team.projection(leadSession).tasks.find((t) => t.id === t3.id)!
      const c3 = team.claimTask(leadSession, t3.id, t3Now.revision, { id: 'reviewer', name: 'lead/reviewer' })
      const r3 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'reviewer',
        label: t3.subject,
        persona: 'ROLE:REVIEWER 你是独立只读审查员。',
        prompt: '请读取 calc.ts 验证 multiply(a, b) 是否正确。',
        allowedTools: ['ws_read', 'ws_grep'],
      })
      team.completeTask(leadSession, t3.id, c3.revision)

      // 5. 返回三阶段文字汇报与任务板最终投影
      return {
        research: r1.finalText,
        patch: r2.finalText,
        review: r3.finalText,
        tasks: team.projection(leadSession).tasks,
      }
    },
    async dispose() {
      // 先销毁全部 Agent（触发子代理与权限规则回收），再释放根插件上下文
      await agents.disposeAll()
      ctx.dispose()
    },
  }
}
```

#### 文件 6/8：交互式团队控制台 cli.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/cli.ts`

```ts
/**
 * 阶段 7 完整独立项目：Mini Agent Team 交互式管理控制台
 *
 * 运行方式：pnpm stage7:cli
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 交互式 CLI 入口函数：在临时沙箱目录中初始化含 Bug 的 `calc.ts`，
 * 启动 Mini Agent Team 控制台并循环接收斜杠命令或普通对话消息。
 */
async function main(): Promise<void> {
  // 1. 创建隔离的临时沙箱并写入待修复样本文件（multiply 错误返回了 a + b）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-team-cli-'))
  fs.writeFileSync(path.join(sandbox, 'calc.ts'), 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')

  // 2. 初始化 readline 交互句柄与 MiniAgentTeam 应用（存在 DEEPSEEK_API_KEY 时自动切真模型）
  const rl = readline.createInterface({ input, output })
  const app = createMiniAgentTeam({
    workspaceRoot: sandbox,
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  })
  // 创建根代理并绑定团队共享 DAG 任务板的默认会话
  const lead = await app.createLead('cli-lead')

  // 打印当前使用的模型提供方与支持的交互斜杠命令
  console.log('======================================================')
  console.log(`🤝 Mini Agent Team (${app.provider}/${app.model})`)
  console.log('命令: /run-team  /tasks  /goal <目标>  /compact  /quit')
  console.log('======================================================\n')

  try {
    // 3. 主交互循环：分发内建管理命令或直接把用户输入交给 Lead 代理执行
    while (true) {
      const line = (await rl.question('\x1b[32mteam > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 一键运行“调研员 → 编码员 → 审查员”三人 DAG 协作工作流
      if (line === '/run-team') {
        const res = await app.runTeamWorkflow(lead.agent.session, lead)
        console.log('调研员:', res.research)
        console.log('编码员:', res.patch)
        console.log('审查员:', res.review)
        continue
      }
      // 打印当前共享 DAG 任务板的纯函数派生投影（含 ready 与 writeScopeWarnings）
      if (line === '/tasks') {
        console.log(JSON.stringify(app.team.projection(lead.agent.session), null, 2))
        continue
      }
      // 在当前 Lead 会话创建长期 Goal（默认 maxGoalRounds=2 防止演示无限续跑）
      if (line.startsWith('/goal ')) {
        const obj = line.slice(6).trim()
        const g = app.goals.create(lead.agent.session, { objective: obj, maxGoalRounds: 2 })
        console.log('已创建 Goal:', g)
        continue
      }
      // 手动触发一次两段式工具配对安全压缩
      if (line === '/compact') {
        const cmp = await app.compaction.compactNow(lead.agent.session)
        console.log('压缩结果:', cmp ?? '当前无需压缩')
        continue
      }

      // 普通文本消息：投递给 Lead 并等待当前 Turn 及其潜在 Goal 续跑完全空闲
      lead.agent.followup(line)
      await lead.agent.whenIdle()
      const msg = lead.agent.session.deriveMessages().at(-1)
      console.log((msg?.content.find((b) => b.type === 'text') as { text?: string })?.text ?? '')
    }
  } finally {
    // 4. 退出前务必关闭输入流、销毁所有代理作用域并清理临时沙箱目录
    rl.close()
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

// 仅作为脚本直接执行时才启动交互循环，避免被其他模块 import 时产生副作用
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 7/8：全链路自主协作演示 demo.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/demo.ts`

```ts
/**
 * 阶段 7 完整独立项目演示：
 * 1. Goal 事件溯源 + agent/turn-stopping 自主续跑（触及上限自动转 blocked）
 * 2. 共享 DAG 任务板 writeScopes 重叠提示
 * 3. 三人研发小队（只读调研 -> 编码修复 -> 只读审查）完成真实沙箱 Bug 修复！
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 一键串联演示阶段 7 三大核心能力的主函数：
 * Goal 续跑刹车、提示性 `writeScopes` 重叠告警、以及三人 DAG 研发小队真实修复文件。
 */
async function main(): Promise<void> {
  // 1. 准备隔离临时沙箱，写入故意写错运算符的 calc.ts（a + b 应为 a * b）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-team-demo-'))
  const calcPath = path.join(sandbox, 'calc.ts')
  fs.writeFileSync(calcPath, 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')

  const app = createMiniAgentTeam({ workspaceRoot: sandbox })
  try {
    const lead = await app.createLead('demo-lead')

    // 2. 实验 A：验证 Goal 自主续跑在 maxGoalRounds=2 时被刹车并优雅转为 blocked
    console.log('=== 1. Goal 自主续跑（maxGoalRounds = 2） ===')
    app.goals.create(lead.agent.session, { objective: '持续验证并汇报 calc.ts 状态', maxGoalRounds: 2 })
    lead.agent.followup('开始执行目标检查')
    await lead.agent.whenIdle()
    // 预期：roundsStarted 为 2、phase 为 'blocked'、blockedReason.code 为 'max-rounds-reached'
    console.log('最终 Goal 状态:', app.goals.current(lead.agent.session))

    // 3. 实验 B：验证提示性 writeScopes 的目录前缀重叠告警（不会阻止创建，仅输出警告）
    console.log('\n=== 2. 写入范围重叠提示（advisory writeScopes） ===')
    const p1 = app.team.createTask(lead.agent.session, { subject: '重构 core 模块 A', writeScopes: ['src/core'] })
    const p2 = app.team.createTask(lead.agent.session, { subject: '优化 core 子文件 B', writeScopes: ['src/core/parser.ts'] })
    // 预期：p2.writeScopeWarnings 高亮提示与 p1 存在前缀重叠 ['src/core/parser.ts']
    console.log('p2 重叠告警:', p2.writeScopeWarnings)
    // 以 deleted 墓碑清除演示任务，避免影响后续正式工作流的任务板输出
    app.team.deleteTask(lead.agent.session, p1.id, p1.revision)
    app.team.deleteTask(lead.agent.session, p2.id, p2.revision)

    // 4. 实验 C：启动三人 DAG 研发小队，按依赖顺序完成真实沙箱文件修复与独立审查
    console.log('\n=== 3. 启动三人 DAG 研发小队修复 calc.ts ===')
    console.log('修复前:', fs.readFileSync(calcPath, 'utf8').trim())
    const wf = await app.runTeamWorkflow(lead.agent.session, lead)
    console.log('调研员 (只读):', wf.research)
    console.log('编码员 (读写):', wf.patch)
    console.log('审查员 (只读):', wf.review)
    // 预期：calc.ts 已改为 return a * b，且三条任务均为 completed
    console.log('修复后:', fs.readFileSync(calcPath, 'utf8').trim())
    console.log('任务板最终状态:', wf.tasks.map((t) => `${t.id}:${t.status}(${t.ownerName})`))
  } finally {
    // 5. 无论演示是否成功，都释放代理上下文并删除临时目录
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
```

#### 文件 8/8：完整 Vitest 验收测试 team-and-goals.test.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/team-and-goals.test.ts`

```ts
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { AgentTeamService } from './agent-team.ts'
import { CompactionService, createCompactionPlugin, isToolPairingBalancedAt } from './compaction.ts'
import { createGoalPlugin, GoalService } from './goal-engine.ts'
import { createSubagentPlugin, SubagentManager } from './subagent.ts'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 阶段 7 大作业综合集成测试套件。
 *
 * 逐一验证四大核心工程不变式：
 * 1. 工具配对平衡检查 + `CONTEXT_OVERFLOW` 开放步骤内原地压缩重试（不重复写 user/message）；
 * 2. Goal 乐观锁 `revision` CAS 冲突拦截 + `maxGoalRounds` 刹车迁入 `blocked`；
 * 3. Subagent 委派深度 `maxDepth` 拦截（配合 ToolRestriction 机制）；
 * 4. Agent Teams DAG 循环依赖检测、`TASK_NOT_READY` 禁抢跑与 `writeScopes` 前缀重叠告警；
 * 5. Mini Agent Team 端到端协作：调研员 → 编码员 → 审查员真实修复沙箱文件。
 */
describe('Stage 7 Capstone: Compaction, Goal, Subagents & Agent Teams', () => {
  it('工具配对平衡检查拒绝切断 tool-call/result，且 CONTEXT_OVERFLOW 可在开放步骤内自动压缩重试', async () => {
    // Arrange：构造包含 system + user + assistant(tool-call) + 超长 tool/result + assistant 的会话
    // 目的：确保同时验证“配对平衡检测拒绝拆散工具调用”与“溢出时先剪枝/摘要再原地重试”
    const s = new Session('pair-test')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
    s.append('user/message', { turn: 1, step: 1, message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] } })
    s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] } })
    // 800 字符的超长工具返回，用于触发旧工具结果剪枝与区间摘要压缩
    s.append('tool/result', { turn: 1, step: 1, message: { role: 'tool-result', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(800) }] } })
    s.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })

    // Assert：index=3 会把 tool-call 与 tool/result 拦腰斩断（false），index=4 成对完整（true）
    const nodes = s.surfaceNodes()
    expect(isToolPairingBalancedAt(nodes, 3)).toBe(false)
    expect(isToolPairingBalancedAt(nodes, 4)).toBe(true)

    // Arrange：调高预防性阈值（99999）确保首次请求真正撞上 CONTEXT_OVERFLOW，仅测试急救路径
    // keepRecentNodes=1 与 maxOverflowRetries=1 对应生产默认的“单步最多急救重试 1 次”策略
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createCompactionPlugin({ tokenThreshold: 99999, keepRecentNodes: 1, maxOverflowRetries: 1 }))

    // 第 1 次模型请求模拟服务商返回 CONTEXT_OVERFLOW，第 2 次原地重试请求模拟恢复成功
    let calls = 0
    ctx.getService<LlmRuntime>('llm').registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) return { failWith: { code: 'CONTEXT_OVERFLOW', message: 'too long', retryable: false } }
        return { text: 'recovered-after-compact' }
      }),
    )

    // Act：发起一轮新对话并等待自动压缩重试收敛
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      existingSession: s,
      options: { provider: 'mock', model: 'm1' },
    })
    handle.agent.followup('继续总结')
    await handle.agent.whenIdle()

    // Assert：
    // 1. 共调用 LLM 2 次（首次溢出 + 压缩后原地重试）；
    // 2. 会话事件流中已写入 compaction/summary；
    // 3. source='user' 的用户消息仍为 2 条（原始 'hi' + '继续总结'），证明重试未重复写入用户输入
    expect(calls).toBe(2)
    expect(s.events().some((e) => e.type === 'compaction/summary')).toBe(true)
    expect(
      s.events().filter((e) => e.type === 'user/message' && (e.data as { message: { source: string } }).message.source === 'user'),
    ).toHaveLength(2)
    await handle.dispose()
    ctx.dispose()
  })

  it('Goal 严格校验 revision CAS，并在 turn-stopping 续跑达上限后优雅进入 blocked', async () => {
    // Arrange：装配 Goal 插件并创建 maxGoalRounds=2 的活跃目标
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createGoalPlugin())

    ctx.getService<LlmRuntime>('llm').registerAdapter(new MockLlmAdapter(() => ({ text: 'working' })))
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      options: { provider: 'mock', model: 'm1' },
    })
    const goals = ctx.getService<GoalService>('goals')
    const g = goals.create(handle.agent.session, { objective: '修绿全部测试', maxGoalRounds: 2 })

    // Assert（CAS 不变式）：使用陈旧 revision=99 更新必须被拒绝且不递增原版本号
    expect(() => goals.update(handle.agent.session, { expectedRevision: 99, phase: 'paused' })).toThrow('GOAL_REVISION_CONFLICT')
    expect(g.revision).toBe(1)

    // Act：模型持续只输出文本而不调用 goal_update(complete)，触发 turn-stopping 自动续跑
    handle.agent.followup('开始')
    await handle.agent.whenIdle()

    // Assert（刹车不变式）：跑满 2 轮后自动转为 blocked 并记录 max-rounds-reached 原因
    const endGoal = goals.current(handle.agent.session)
    expect(endGoal?.roundsStarted).toBe(2)
    expect(endGoal?.phase).toBe('blocked')
    expect(endGoal?.blockedReason?.code).toBe('max-rounds-reached')

    await handle.dispose()
    ctx.dispose()
  })

  it('Subagent 拦截超过 maxDepth 的嵌套派发并遵循 ToolRestriction', async () => {
    // Arrange：构造一个当前 delegationDepth 已等于 maxDepth=2 的父代理
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    ctx.plugin(createSubagentPlugin())

    ctx.getService<LlmRuntime>('llm').registerAdapter(new MockLlmAdapter(() => ({ text: 'sub-ok' })))
    const handle = await ctx.getService<AgentLoopService>('agents').create({
      meta: { delegationDepth: 2 },
      options: { provider: 'mock', model: 'm1' },
    })
    const subagents = ctx.getService<SubagentManager>('subagents')

    // Act & Assert：继续向下派生 childDepth=3 必须被 maxDepth=2 拦截
    await expect(
      subagents.spawn({ parent: handle.agent, name: 'too-deep', label: '深度超限', prompt: 'hi', maxDepth: 2 }),
    ).rejects.toThrow('maxDepth')

    await handle.dispose()
    ctx.dispose()
  })

  it('AgentTeam DAG 拒绝循环依赖并正确生成 writeScopes 重叠警告', () => {
    // Arrange：创建两条存在依赖关系且路径前缀重叠的任务（src/core 包含 src/core/engine.ts）
    const ctx = new MiniContext('root')
    const team = new AgentTeamService(ctx)
    const s = new Session('dag-test')

    const a = team.createTask(s, { subject: 'A', writeScopes: ['src/core'] })
    const b = team.createTask(s, { subject: 'B', blockedBy: [a.id], writeScopes: ['src/core/engine.ts'] })

    // Assert：b 尚未就绪、产生 1 条重叠警告，反向依赖必抛成环错误，未就绪认领必抛 TASK_NOT_READY
    expect(b.ready).toBe(false)
    expect(b.writeScopeWarnings).toHaveLength(1)
    expect(() => team.addDependency(s, a.id, a.revision, b.id)).toThrow('DAG_CYCLE_DETECTED')
    expect(() => team.claimTask(s, b.id, b.revision, { id: 'coder', name: 'lead/coder' })).toThrow('TASK_NOT_READY')

    // Act：认领并完成前置任务 a
    const claimedA = team.claimTask(s, a.id, a.revision, { id: 'r', name: 'lead/r' })
    team.completeTask(s, a.id, claimedA.revision)

    // Assert：a 完成后投影中的 b.ready 自动翻转为 true，并顺带校验 CompactionService 默认重试上限
    const bAfter = team.projection(s).tasks.find((t) => t.id === b.id)!
    expect(bAfter.ready).toBe(true)

    const cmp = new CompactionService()
    expect(cmp.maxOverflowRetries).toBe(1)
    ctx.dispose()
  })

  it('Mini Agent Team 端到端协作：调研员 -> 编码员 -> 审查员完成真实文件修复', async () => {
    // Arrange：建立隔离沙箱与带 Bug 的 calc.ts
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'team-e2e-'))
    const calcPath = path.join(sandbox, 'calc.ts')
    fs.writeFileSync(calcPath, 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')
    const app = createMiniAgentTeam({ workspaceRoot: sandbox })
    try {
      // Act：创建 Lead 并执行三人 DAG 协作工作流
      const lead = await app.createLead('e2e-lead')
      const res = await app.runTeamWorkflow(lead.agent.session, lead)

      // Assert：审查结论通过、全部任务 completed、磁盘源码已真实修复为 return a * b
      expect(res.review).toContain('审查通过')
      expect(res.tasks.every((t) => t.status === 'completed')).toBe(true)
      expect(fs.readFileSync(calcPath, 'utf8')).toContain('return a * b')
    } finally {
      await app.dispose()
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
```

<!-- END FULL-SOURCE:stage7-capstone-all -->

---

## 下一站：把内核总装成 CLI 与 Web 共用的完整应用

至此，单兵引擎、安全工具管线、生态扩展、上下文压缩和多智能体协作的核心拼图已经全部齐备。接下来我们将进入“应用层总装”（阶段 8），把这些能力接成实时 Web Studio 与评测台；之后还有生产内核加固（阶段 9）、本地 OS 运行时（阶段 10）、全协议多端平台（阶段 11）与终极总装（阶段 12）：怎么让终端 CLI、浏览器界面和自动化评测脚本共用同一套宿主内核，而不会各自复制粘贴出分叉的 Bug？让我们进入 [阶段 8：Studio 总装、实时流与评测](/stages/stage-08/01-profile-bundle-and-host-assembly)，亲手把这台引擎装进 `Mini-DSH Studio` 里跑起来。
