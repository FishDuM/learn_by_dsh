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
