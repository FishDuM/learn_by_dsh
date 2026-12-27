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
