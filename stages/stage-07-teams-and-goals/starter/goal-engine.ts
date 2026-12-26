/**
 * 阶段 7 动手练习（TDD Starter）：长期目标（Goal）事件溯源与自主续跑引擎（ctx.goals）
 *
 * 目标：实现纯函数 `deriveGoalView()`、带乐观锁 `revision` CAS 的 `GoalService`，
 * 以及监听 `agent/turn-stopping` 自动续跑与 `maxGoalRounds` 刹车的 `createGoalPlugin()`。
 *
 * 注意：`SessionEventMap['goal/change']` 的模块声明合并已在同阶段 `../capstone/goal-engine.ts` 中提供，
 * 本练习文件直接复用该类型扩展即可避免重复声明冲突。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-07-teams-and-goals/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-07-teams-and-goals/capstone/goal-engine.ts
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Session } from '../../stage-02-session-log/capstone/session-engine.ts'

/** 长期目标的 4 个持久生命周期阶段 */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/** 目标的最小稳定引用 */
export interface GoalRef {
  readonly id: string
  readonly revision: number
}

/** 进入 `blocked` 阶段时必填的结构化原因 */
export interface GoalBlockReason {
  readonly code: string
  readonly message: string
}

/** 写入会话事件流的不可变目标配置快照 */
export interface GoalSnapshot extends GoalRef {
  readonly objective: string
  readonly phase: GoalPhase
  readonly blockedReason?: GoalBlockReason
  readonly maxGoalRounds: number
}

/** 通过 `deriveGoalView()` 重放派生出的完整只读运行时视图 */
export interface GoalView extends GoalSnapshot {
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** `goal/change` 事件载荷的判别联合类型 */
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

/**
 * TODO: 纯函数投影——从不可变 Session 事件流顺序重放，派生当前有效的 Goal 视图。
 * 步骤指引：
 * 1. 遍历 `session.events()`，仅处理 `ev.type === 'goal/change'`；
 * 2. 若 `meta.operation === 'clear'`，将 `current` 置为 `undefined`；
 * 3. 否则用 `{ ...meta.goal, roundsStarted, createdAt, updatedAt }` 覆盖 `current`；
 * 4. 返回最终 `current`。
 */
export function deriveGoalView(_session: Session): GoalView | undefined {
  throw new Error('TODO: 请按阶段 7 教程完成实现')
}

/**
 * 长期目标服务（挂载为 `ctx.goals`）。
 *
 * TODO 步骤指引：
 * 1. `current(session)`：直接委托给 `deriveGoalView(session)`；
 * 2. `create(session, input)`：校验 `objective` 非空，`maxGoalRounds` 至少为 1，
 *    写入 `revision: 1, phase: 'active', roundsStarted: 0` 的 `goal/change(create)` 事件；
 * 3. `update(session, input)`：
 *    - 严格校验 `existing.revision === input.expectedRevision`，否则抛 `GOAL_REVISION_CONFLICT`；
 *    - 进入 `blocked` 阶段必须提供 `blockedReason`；
 *    - 写入 `revision + 1` 的 `goal/change(update)` 事件；
 * 4. `advanceRound(session)`：仅在 `active` 且未超过 `maxGoalRounds` 时同时递增 `roundsStarted` 与 `revision`；
 * 5. `clear(session, expectedRevision)`：校验 CAS 后写入 `operation: 'clear'` 墓碑事件。
 */
export class GoalService {
  constructor(ctx: MiniContext) {
    void ctx
  }

  current(_session: Session): GoalView | undefined {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  create(_session: Session, _input: { objective: string; maxGoalRounds?: number }): GoalView {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  update(
    _session: Session,
    _input: {
      expectedRevision: number
      phase?: GoalPhase
      objective?: string
      blockedReason?: GoalBlockReason
    },
  ): GoalView {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  advanceRound(_session: Session): GoalView {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }

  clear(_session: Session, _expectedRevision: number): void {
    throw new Error('TODO: 请按阶段 7 教程完成实现')
  }
}

/**
 * TODO: 返回名为 `'goal-engine'` 的插件定义（`inject: ['agents']`）：
 * 1. 提供 `ctx.goals` 服务；
 * 2. 监听 `agent/turn-stopping`：
 *    - 若 Goal 为 `active` 且 `roundsStarted >= maxGoalRounds`，迁入 `blocked`（`code: 'max-rounds-reached'`）；
 *    - 否则调用 `goals.advanceRound()` 并通过 `agent.inject()` 注入下一轮续跑指令；
 * 3. 若宿主存在 `tools` 服务，注册 `goal_set` / `goal_update` / `goal_status` 工具。
 */
export function createGoalPlugin(): PluginDefinition {
  throw new Error('TODO: 请按阶段 7 教程完成实现')
}
