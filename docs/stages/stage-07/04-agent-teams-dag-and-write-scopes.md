# 7.4 Agent Teams：无环共享 DAG 任务板、CAS 认领与提示性写入范围

> **本讲目标**：从“父子临时委派”再跃迁一步，掌握 2026 最前沿的多智能体协作范式——**Agent Teams 共享无环 DAG 任务板**！这一讲我们将严格对照 `deepseek-harness` 官方 `docs/subsystems/agent-team.zh.md`，亲手实现 **`TeamTaskSnapshot` 不可变事件快照、DFS 循环依赖检测、`revision` CAS 抢单防护、`writeScopes` 提示性前缀重叠告警与 `TeamProjection` 实时视图派生**。
>
> **配套实验**：`pnpm stage7:ex4`

---

## 1. 痛点引入：当 3 个 Agent 一起改一个仓库，最容易乱成哪锅粥？

有了子代理之后，团队很快就会尝试让多个角色并行干活：调研员、编码员 A、编码员 B、测试审查员。如果只靠“互相发自然语言消息”来协调，不出 5 分钟就会爆发四大混乱：

1. **任务顺序乱套**：编码员还没改完 `calc.ts`，审查员就冲上去审完了，报告“一切正常”；
2. **隐形死锁**：任务 A 等任务 B 完成，任务 B 又被误标成等任务 A，整支团队永久卡死；
3. **重复认领**：两个空闲成员在同一秒同时接下了同一个任务，各改了一版相互覆盖；
4. **文件踩踏**：两个并行任务一个改 `src/api/` 目录、一个改 `src/api/routes.ts`，彼此毫不知情地产生冲突！

**Agent Teams** 的核心思想是：用一张**共享的、事件溯源的、可机器校验的无环有向图（DAG）任务板**作为全团队唯一真相源！

---

## 2. 第一性原理：4 种任务状态与 `ready` 就绪派生

在 `stages/stage-07-teams-and-goals/capstone/agent-team.ts` 中，每个任务都以完整快照形式写入 `'team/task'` 会话事件（再次通过 `declare module` 无损扩展 Stage 2 `SessionEventMap`！）：

```ts
// 落盘到 'team/task' 事件流的不可变任务快照（不含派生字段 ready / writeScopeWarnings）
export interface TeamTaskSnapshot {
  readonly id: string            // task-1, task-2 ...
  readonly revision: number      // 每次变更严格 +1（CAS 乐观锁）
  readonly subject: string
  readonly description: string
  // 'deleted' 为逻辑删除墓碑，投影时会过滤掉但原事件永久留存供审计
  readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  readonly ownerId?: string
  readonly ownerName?: string    // 如 lead/coder
  readonly blockedBy: readonly string[]
  // 提示性（advisory）写入范围前缀：仅做重叠告警，不做分布式硬锁
  readonly writeScopes: readonly string[]
}
```

注意：**`ready` 和 `writeScopeWarnings` 都不是落盘字段，而是 `deriveTeamProjection()` 在读取时纯函数实时派生的视图字段！**

一个任务何时才算真正 `ready = true`？必须同时满足两个条件：
1. 它自己的状态是 `'pending'`；
2. 它的 `blockedBy` 列表中的**每一个前置依赖**都已达到 `'completed'`！

如果调用方强行 `claimTask()` 一个 `ready === false` 的任务，引擎当场拒绝并抛出 **`TASK_NOT_READY`**——从机制上杜绝审查员抢跑！

---

## 3. DFS 无环依赖检测（`wouldCreateCycle`）：彻底消灭任务死锁

在创建任务或调用 `addDependency(taskId, rev, depId)` 时，我们必须先用深度优先搜索（DFS）验证：从 `depId` 出发顺着 `blockedBy` 边一路追下去，**能不能走回 `taskId` 自己？**

```ts
// DFS 环检测：沿 proposedBlockedBy 回溯，若能走回 taskId 自身则说明新增边会形成死锁环路
function wouldCreateCycle(
  tasks: Map<string, TeamTaskSnapshot>,
  taskId: string,
  proposedBlockedBy: readonly string[],
): boolean {
  const visiting = new Set<string>()
  const hasPathToTarget = (current: string): boolean => {
    // 1. 回溯命中 taskId 自己，确认成环
    if (current === taskId) return true
    if (visiting.has(current)) return false
    visiting.add(current)
    // 2. 跳过不存在或已打 deleted 墓碑的节点
    const node = tasks.get(current)
    if (!node || node.status === 'deleted') return false
    // 3. 递归检查该前置节点自身的所有上游依赖
    for (const dep of node.blockedBy) {
      if (hasPathToTarget(dep)) return true
    }
    return false
  }
  return proposedBlockedBy.some((depId) => hasPathToTarget(depId))
}
```

只要发现能走回自己，立刻抛出 **`DAG_CYCLE_DETECTED`** 拒绝写入，保证共享任务图在任意时刻都是合法的 DAG（有向无环图）！

---

## 4. 为什么 `writeScopes` 是“提示性告警”而不是“分布式硬锁”？

这是 `deepseek-harness` 非常深刻且务实的一个架构取舍（见 `docs/subsystems/agent-team.zh.md`）！

很多初学者第一反应是：“发现两个任务都想改 `src/api`，那我直接加个互斥锁不让第二个任务执行吧？”

但真实软件工程中，**硬锁往往比冲突本身更糟糕**：
- 一个任务声明了 `src/api`，其实它可能只是往 `src/api/health.ts` 加一行监控，跟 `src/api/routes.ts` 根本不冲突；
- 如果一个持锁子代理异常卡死，硬锁还会导致整支研发小队彻底停摆！

因此我们严格对齐 `dsh`：**`writeScopes` 是规范化前缀的提示性（advisory）冲突提示！**
- 先做路径规范化（`./src\\api/` → `src/api`）；
- 判断两个未完成任务的范围是否存在包含/相等重叠（`a === b || a.startsWith(b + '/') || b.startsWith(a + '/')`）；
- 一旦重叠，就在 `TeamTaskView.writeScopeWarnings` 中高亮告警，交由 Lead 代理或人类决定是**串行安排依赖（`blockedBy`）**，还是**分派到两个独立 Git Worktree**！

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`agent-team.ts`） |
| :--- | :--- | :--- |
| 删除任务时直接从 Map `delete(id)` | 已完成任务的依赖引用断裂，回放历史无法解释任务去向 | 写入 `status: 'deleted'` 墓碑记录，投影视图自动过滤 |
| 允许任务变更静默唤醒空闲成员 | 每次改个标题都会意外触发 LLM 计费轮次 | 严格对齐 `dsh`：任务变更只更新状态板，需要执行必须显式发消息 |
| `claimTask()` 不检查 `expectedRevision` | 两个成员并发认领同一个任务，后写覆盖先写 | 强制携带 `expectedRevision`，冲突报 `TASK_REVISION_CONFLICT` |
| 不做路径规范化直接字符串比较 `writeScopes` | `./src/api/` 和 `src/api` 被误判为互不重叠 | 统一经 `normalizeScopePrefix()` 处理斜杠与尾分隔符 |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/docs/subsystems/agent-team.zh.md`：
- 官方同样采用 `TeamTaskSnapshot` 全量事件快照 + `revision` CAS + `deleted` 墓碑 + `writeScopes` 提示性警告；
- 官方还通过 `team/mode` 事件支持根 Session 一键开关 Team 模式，并通过 `SessionProjectionMap.agentTeam` 把 `TeamProjection` 实时推送给 Web Studio 前端任务看板！

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage7:ex4`，观察三个关键输出：
1. 初始投影中 `task-1` 的 `ready` 为 `true`，`task-2` 因 `blockedBy: ['task-1']` 为 `false`，且两者均触发 `writeScopeWarnings`（因为 `src/api` 与 `src/api/routes.ts` 存在前缀重叠！）；
2. 尝试给 `task-1` 添加依赖 `task-2` 时，被 DFS 环检测精确拦下：`DAG_CYCLE_DETECTED`；
3. `task-1` 完成之后，`task-2` 的 `ready` 自动翻转为 `true`，并且重叠告警自动消失！

**自测思考题：**
1. 如果 `task-1` 已经 `completed` 了，为什么 `task-2` 的 `writeScopeWarnings` 会自动清空？
2. 为什么我们在 `deriveTeamProjection()` 里规定 `task-1` 如果被标记为 `deleted`，则 `createTask()` 与 `addDependency()` 都不允许再引用它作为前置依赖？
3. 在真实团队协作中，如果你发现两个并行编码任务都有 `writeScopes: ['src/core']` 重叠警告，除了把它们改成串行依赖外，还有哪一种现代 Git 工具能实现零冲突真并行？

---

<!-- BEGIN FULL-SOURCE:stage7-ex4-team -->

### 完整可运行源码（Agent Teams 无环 DAG 任务板）

#### 示例 7-4：DAG 环检测与 writeScopes 重叠提示

完整文件：`stages/stage-07-teams-and-goals/examples/04-agent-team-dag-and-write-scopes.ts`

```ts
/**
 * 示例 7-4：Agent Teams 共享无环 DAG 任务板与 writeScopes 重叠提示
 *
 * 运行：pnpm stage7:ex4
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { AgentTeamService } from '../capstone/agent-team.ts'

/**
 * 实验主流程：演示共享 DAG 任务板的三项核心机制：
 * 1. 前置依赖未完成时 `ready === false` 且提示性 `writeScopes` 重叠告警；
 * 2. DFS 环检测拦截 `t1 -> t2 -> t1` 循环依赖死锁；
 * 3. `t1` 完成后，投影中的 `t2.ready` 自动翻转为 `true` 解锁认领。
 */
async function main(): Promise<void> {
  // 1. 初始化纯内存 AgentTeamService 与演示会话
  const ctx = new MiniContext('root')
  const team = new AgentTeamService(ctx)
  const session = new Session('team-dag-ex4')

  // 2. 创建存在依赖（t2 依赖 t1）且目录前缀重叠（src/api 包含 src/api/routes.ts）的两个任务
  const t1 = team.createTask(session, { subject: '调研 API 契约', writeScopes: ['src/api'] })
  const t2 = team.createTask(session, { subject: '重构 API 路由', blockedBy: [t1.id], writeScopes: ['src/api/routes.ts'] })

  // 预期：t1.ready=true，t2.ready=false，且双方 writeScopeWarnings 互报重叠告警
  console.log('1. 初始投影（t2 ready=false 且触发前缀重叠提示）:')
  console.log(JSON.stringify(team.projection(session), null, 2))

  // 3. 尝试添加反向依赖 t1 blockedBy t2，验证 DFS 检测到环路并抛出 DAG_CYCLE_DETECTED
  try {
    team.addDependency(session, t1.id, t1.revision, t2.id)
  } catch (err) {
    console.log('\n2. 成功拦截循环依赖:', err instanceof Error ? err.message : String(err))
  }

  // 4. 认领并完成前置任务 t1（使用最新 revision 满足 CAS 校验）
  const c1 = team.claimTask(session, t1.id, t1.revision, { id: 'r', name: 'lead/researcher' })
  team.completeTask(session, t1.id, c1.revision)

  // 5. 重新计算纯函数投影：t2.ready 自动变为 true，且 t1 已完成故不再产生重叠告警
  console.log('\n3. t1 完成后 t2 自动解锁 ready=true:')
  console.log(team.projection(session).tasks.find((t) => t.id === t2.id))
  ctx.dispose()
}

main()
```

#### 配套核心模块：agent-team.ts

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

<!-- END FULL-SOURCE:stage7-ex4-team -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（Git Worktree 自动隔离）**：在 `claimTask()` 时如果检测到 `writeScopeWarnings.length > 0`，自动为该子代理执行 `git worktree add` 分配独立工作目录，任务完成后再发起合并审查！
2. **拓展 B（拓扑排序与关键路径分析）**：为 `AgentTeamService` 新增 `topologicalOrder()` 与 `criticalPath()` 方法，帮 Lead 预估整张 DAG 任务板的最短完工轮次；
3. **拓展 C（可视化 Mermaid DAG 导出）**：给 `TeamProjection` 增加 `toMermaid()` 方法，一键导出带状态颜色的 `flowchart LR` 任务依赖图，直接嵌入 PR 描述或 Web 看板！
