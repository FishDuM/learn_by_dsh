# 7.2 同会话长期目标（Goal）：事件溯源状态机、`revision` CAS 与自主续跑

> **本讲目标**：让 Agent 从“问一句答一句的被动工具人”进化为“盯住大目标持续推进、遇阻自动刹车求救的自主工作者”！这一讲我们将对照 `deepseek-harness` 官方 `docs/subsystems/goal.zh.md`，亲手构建 **事件溯源 `GoalSnapshot` 状态机、TypeScript `declare module` 零入侵扩展、`revision` CAS 乐观锁与 `agent/turn-stopping` 串行续跑闭环**。
>
> **配套实验**：`pnpm stage7:ex2`

---

## 1. 痛点引入：为什么大模型总喜欢“干到一半就提前宣布收工”？

做过真实编程 Agent 的同学一定深有体会：你让它“把这 5 个文件迁移到严格 TypeScript 并确保所有单测通过”。结果它修完第 1 个文件，兴高采烈地输出：“太好了，我已经完成了第一阶段的迁移，如果你需要我可以继续处理剩下 4 个！”——然后 Turn 就结束了！

为什么会这样？因为**大模型的默认对齐倾向是尽快给人类一个礼貌的回复**，而不是像人类工程师那样“测试没全绿绝不下班”。

如果我们在业务代码里硬写一个粗糙的 `while (true)` 死循环反复催它继续，又会立刻撞上三个新灾难：
1. **死循环烧钱包**：遇上环境缺失或权限不足，模型无限重试 200 轮；
2. **重启丢失进度**：进程一崩溃，不知道目标是什么、已经跑了几轮、有没有被人类手动暂停；
3. **并发覆写冲突**：用户在前端点了 `paused`，同一毫秒模型调用 `goal_update` 把自己又改回 `active`！

DeepSeek Harness (`dsh`) 给出的优雅解法是：**事件溯源 `Goal` 状态机 + `revision` CAS + `agent/turn-stopping` 续跑检查点！**

---

## 2. 第一性原理：4 种持久阶段与 `GoalChangeMeta` 不可变事件

`goal-engine.ts` 的状态模型极其克制清晰——只有 **4 个持久阶段（`GoalPhase`）**：

| 阶段 | 含义 | `turn-stopping` 时是否自动续跑？ | 典型进入时机 |
| :--- | :--- | :---: | :--- |
| **`active`** | 正在积极推进中 | ✅ 是（若 `roundsStarted < maxGoalRounds`） | 创建目标、恢复暂停 |
| **`paused`** | 人类主动按下了暂停 | ❌ 否 | 用户希望先审阅当前进度 |
| **`blocked`** | 因问题停止（必带 `blockedReason`） | ❌ 否 | 达到 `maxGoalRounds` 上限、缺乏外部密钥或人工决策 |
| **`complete`** | 目标已达成，圆满收工 | ❌ 否 | 模型验证所有条件满足后显式提交完成 |

**关键工程约束**：每一次进入 `blocked` 阶段，都**必须**携带结构化的 `blockedReason: { code, message }`（例如 `{ code: 'max-rounds-reached', message: '...' }`），让上层 UI、监控告警或自动化脚本可以直接按 `code` 路由处理！

同时，我们使用 **TypeScript `declare module` 声明合并** 给阶段 2 的 `SessionEventMap` 无痛加上 `'goal/change'` 事件类型：

```ts
// 模块声明合并：零改动阶段 2 源码，为 SessionEventMap 严格挂载 'goal/change' 事件类型
declare module '../../stage-02-session-log/capstone/session-engine.ts' {
  interface SessionEventMap {
    'goal/change': GoalChangeMeta
  }
}
```

**这一招非常值得收藏！** 我们一行代码都没有改动阶段 2 已经冻结验收通过的 `session-engine.ts`，却获得了 100% 严格类型检查的 `session.append('goal/change', meta)`！这正是 `deepseek-harness` 插件体系能横向扩展几十个子系统的秘密武器。

---

## 3. 乐观锁 `revision` CAS：彻底消灭状态踩踏

每次 `goal/change` 变更（包括 `create`、`update`、`round-started`），`revision` 严格递增 `1`。任何调用方想修改或清除 Goal，都**必须**传入它眼中的 `expectedRevision`：

```ts
// 乐观锁 CAS 校验：拒绝用过期 revision 覆写人类或并发工具刚刚提交的新状态
if (existing.revision !== input.expectedRevision) {
  throw new Error(
    `GOAL_REVISION_CONFLICT: 期望 revision=${input.expectedRevision}，但当前为 revision=${existing.revision}`,
  )
}
```

想象一下刚才那个并发灾难：
- 模型刚读到 `goal_status` 得到 `revision = 2`；
- 几乎同一时刻，人类在 Web Studio 点了“暂停”，状态变成 `phase: 'paused', revision: 3`；
- 10ms 后模型的 `goal_update({ revision: 2, phase: 'complete' })` 到达，**当场被 `GOAL_REVISION_CONFLICT` 精准拦截！** 人类意愿得到 100% 尊重。

---

## 4. 串行闭环：`agent/turn-stopping` 如何驱动长时自主续跑？

把阶段 5 的 `agent/turn-stopping` 和阶段 7 的 `GoalService` 接在一起，只需要短短 18 行代码：

```ts
// 监听串行收尾钩子：决定是放行结束 Turn、刹车进入 blocked，还是静默注入续跑指令
ctx.on('agent/turn-stopping', (agent: MiniAgent) => {
  const current = goals.current(agent.session)
  // 1. 无目标或非 active 阶段直接正常收工
  if (!current || current.phase !== 'active') return

  // 2. 达到 maxGoalRounds 刹车上限：切入 blocked 并附上结构化原因，防止烧光配额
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

  // 3. 递增轮次并通过 agent.inject() 写入收件箱，驱动外层循环自然续跑下一步
  const next = goals.advanceRound(agent.session)
  agent.inject(
    `[Goal 自主续跑 第 ${next.roundsStarted}/${next.maxGoalRounds} 轮] 当前长期目标尚未标记完成：${next.objective}。请继续推进，达成后调用 goal_update({ revision: ${next.revision}, phase: "complete" })。`,
    'context',
  )
})
```

**留意这里两个极其巧妙的细节：**
1. **复用 `agent.inject()` 静默注入**：因为 `turn-stopping` 处于当前 Turn 循环收尾检查点，刚往 `inbox.nextStep` 塞入消息，外层驱动器就会自然而然再迈出下一步——零额外线程、零额外状态变量！
2. **永远带上限刹车（`maxGoalRounds`）**：一旦续跑满 `maxGoalRounds` 轮仍未达成 `complete`，状态自动切入 `blocked` 并记录原因，绝不出现半夜无人值守把 API 额度烧光的情况！

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`goal-engine.ts`） |
| :--- | :--- | :--- |
| 把 `currentGoal` 存在插件内存变量 `let goal` 里 | 进程重启或 Session Fork 后目标彻底人间蒸发 | 全部写入 `goal/change` 持久事件，用 `deriveGoalView()` 重放派生 |
| 不带 `expectedRevision` 直接覆盖更新 Goal | 并发操作相互踩踏，模型能悄悄覆写人类的 `paused` 指令 | 严格执行 `revision` CAS 校验 |
| `active` 目标无轮次上限 | 模型遇上死胡同无限循环续跑烧穿预算 | 强制配置 `maxGoalRounds`，超限自动转 `blocked` |
| 用普通 `clear` 删除数组里的旧记录 | 失去审计历史，无法查明“刚才那个目标为什么没了” | 写入 `operation: 'clear'` 墓碑事件，保留完整痕迹 |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/docs/subsystems/goal.zh.md`：
- 官方将 **持久阶段（`GoalPhase`）** 与 **进程本地激活资格（`GoalActivation`）** 明确分离——这样即使会话日志里写着 `phase: 'active'`，重启进程后也不会不经确认就自行偷跑后台任务，而是等待激活决策放行；
- 官方还为每轮续跑用户消息标注连续的 Round 编号与精确 `GoalRef`，回放时会严格拒绝跳号、陈旧修订号与超出上限的脏日志。

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage7:ex2`，对照输出确认 3 个关键里程碑：
1. 创建 Goal 时 `revision` 为 `1`、`roundsStarted` 为 `0`、`phase` 为 `'active'`；
2. 故意传入陈旧 `expectedRevision: 99` 时，精确抛出 `GOAL_REVISION_CONFLICT`；
3. 经过 2 轮自动续跑后，`revision` 推进到 `4`，`roundsStarted` 达到 `2`，`phase` 自动转为 `'blocked'` 且 `code === 'max-rounds-reached'`！

**自测思考题：**
1. 为什么在 `create` → 第 1 次续跑 → 第 2 次续跑 → 触及上限转 `blocked` 之后，`revision` 恰好等于 `4`？
2. 如果用户在 `Goal` 处于 `active` 期间手动调用了 `agent.cancel()`，你的系统应该怎样处理 `Goal` 的状态才最符合人类直觉？
3. 对比 `goal_set` / `goal_update` 工具与阶段 5 的 `agent/turn-stopping` 钩子，如果一个模型从不调用 `goal_update(phase: "complete")`，最终会发生什么？

---

<!-- BEGIN FULL-SOURCE:stage7-ex2-goal -->

### 完整可运行源码（事件溯源 Goal 引擎与 CAS 自主续跑）

#### 示例 7-2：Goal CAS 乐观锁与 turn-stopping 续跑

完整文件：`stages/stage-07-teams-and-goals/examples/02-goal-cas-and-turn-stopping.ts`

```ts
/**
 * 示例 7-2：Goal 事件溯源、CAS revision 冲突检测与 turn-stopping 自主续跑
 *
 * 运行：pnpm stage7:ex2
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { createGoalPlugin, GoalService } from '../capstone/goal-engine.ts'

/**
 * 实验主流程：依次验证 Goal 创建后的事件溯源快照、过期 revision 的 CAS 冲突拦截，
 * 以及模型未主动声明完成时，`agent/turn-stopping` 续跑满 `maxGoalRounds` 后自动刹车进入 `blocked`。
 */
async function main(): Promise<void> {
  // 1. 装配最小运行栈（Session + LLM + Tool + SystemPrompt + AgentLoop + Goal）
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  ctx.plugin(createGoalPlugin())

  // 2. 注册故意“只汇报不调用 goal_update(complete)”的 Mock 模型，用来观察自主续跑刹车
  let turnCount = 0
  ctx.getService<LlmRuntime>('llm').registerAdapter(
    new MockLlmAdapter(() => {
      turnCount += 1
      return { text: `执行第 ${turnCount} 轮推进...` }
    }),
  )

  const handle = await ctx.getService<AgentLoopService>('agents').create({ options: { provider: 'mock', model: 'm1' } })
  const goals = ctx.getService<GoalService>('goals')
  // 3. 创建活跃 Goal（初始 revision=1、roundsStarted=0、上限 maxGoalRounds=2）
  const created = goals.create(handle.agent.session, { objective: '把所有模块迁移到 strict TS', maxGoalRounds: 2 })
  console.log('1. 创建 Goal:', created)

  // 4. 模拟并发冲突：故意携带陈旧 revision=99 更新状态，验证引擎抛出 GOAL_REVISION_CONFLICT
  try {
    goals.update(handle.agent.session, { expectedRevision: 99, phase: 'paused' })
  } catch (err) {
    console.log('2. 拦截陈旧 revision CAS 冲突:', err instanceof Error ? err.message : String(err))
  }

  // 5. 启动对话并等待空闲：预期自动续跑 2 轮后，phase 转为 blocked 且 reason.code='max-rounds-reached'
  handle.agent.followup('开始迁移')
  await handle.agent.whenIdle()
  console.log('3. 自主续跑达上限后自动进入 blocked:', goals.current(handle.agent.session))

  // 6. 释放代理与插件上下文
  await handle.dispose()
  ctx.dispose()
}

main()
```

#### 配套核心模块：goal-engine.ts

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

<!-- END FULL-SOURCE:stage7-ex2-goal -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（`GoalActivation` 进程重启安全门）**：参考官方设计，在 `GoalService` 中加入内存级 `activatedSessions: Set<string>`，只有用户显式点击“恢复续跑”时才允许 `turn-stopping` 继续推进；
2. **拓展 B（验证脚本自动门禁）**：在 `agent/turn-stopping` 里加一道确定性验证（例如自动运行 `pnpm test`），只有退出码为 `0` 才允许模型把 Goal 标为 `complete`！
3. **拓展 C（Cron / Webhook 主动触发）**：结合外部定时调度器，每天早上 9 点自动唤醒一个带有 `active` Goal 的只读巡检 Agent，生成依赖安全报告！
