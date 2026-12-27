import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface WorktreeInfo {
  readonly id: string
  readonly branch: string
  readonly path: string
  readonly createdAt: number
}

/**
 * 真实 Git Worktree 池：
 * 使用 `fs.realpathSync` 归一化路径，规避 macOS `/var` -> `/private/var` 符号链接导致的路径失配。
 */
export class GitWorktreePool {
  private readonly repoRoot: string
  private readonly poolDir: string
  private readonly active = new Map<string, WorktreeInfo>()

  constructor(options: { readonly repoRoot: string; readonly poolDir: string }) {
    this.repoRoot = fs.realpathSync(path.resolve(options.repoRoot))
    fs.mkdirSync(options.poolDir, { recursive: true })
    this.poolDir = fs.realpathSync(path.resolve(options.poolDir))
  }

  private git(args: readonly string[]): string {
    return execFileSync('git', args, {
      cwd: this.repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }

  public acquire(id: string, baseRef = 'HEAD'): WorktreeInfo {
    const existing = this.active.get(id)
    if (existing) return existing

    const branch = `wt/${id}`
    const wtPath = path.join(this.poolDir, id)
    this.git(['worktree', 'add', '-B', branch, wtPath, baseRef])

    const realWtPath = fs.realpathSync(wtPath)
    const info: WorktreeInfo = {
      id,
      branch,
      path: realWtPath,
      createdAt: Date.now(),
    }
    this.active.set(id, info)
    return info
  }

  public release(id: string, options?: { readonly force?: boolean; readonly deleteBranch?: boolean }): boolean {
    const info = this.active.get(id)
    if (!info) return false

    const args = ['worktree', 'remove']
    if (options?.force) args.push('--force')
    args.push(info.path)
    this.git(args)

    if (options?.deleteBranch) {
      this.git(['branch', '-D', info.branch])
    }
    this.active.delete(id)
    return true
  }

  public listActive(): readonly WorktreeInfo[] {
    return [...this.active.values()]
  }

  public listGitWorktrees(): readonly string[] {
    const raw = this.git(['worktree', 'list', '--porcelain'])
    const paths: string[] = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('worktree ')) {
        const p = line.slice('worktree '.length).trim()
        paths.push(fs.existsSync(p) ? fs.realpathSync(p) : p)
      }
    }
    return paths
  }
}

export interface ExecHostRequest {
  readonly command: readonly string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly timeoutMs?: number
}

export interface ExecHostResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * 远程/本地执行宿主机 Seam 接口：上层运行时面向该契约编程，可在本地与 SSH 宿主机间平滑切换。
 */
export interface ExecHost {
  readonly kind: 'local' | 'ssh'
  exec(request: ExecHostRequest): Promise<ExecHostResult>
}

export interface SshExecHostOptions {
  readonly host: string
  readonly user?: string
  readonly port?: number
  readonly identityFile?: string
  readonly transport?: (binary: string, argv: readonly string[], timeoutMs?: number) => Promise<ExecHostResult>
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export class SshExecHost implements ExecHost {
  public readonly kind = 'ssh' as const
  private readonly options: SshExecHostOptions

  constructor(options: SshExecHostOptions) {
    this.options = options
  }

  public buildArgv(request: ExecHostRequest): readonly string[] {
    const args: string[] = ['-o', 'BatchMode=yes']
    if (this.options.port !== undefined) {
      args.push('-p', String(this.options.port))
    }
    if (this.options.identityFile) {
      args.push('-i', this.options.identityFile)
    }
    const target = this.options.user ? `${this.options.user}@${this.options.host}` : this.options.host
    args.push(target)

    const remoteCmd = request.cwd
      ? `cd ${shellQuote(request.cwd)} && ${request.command.map(shellQuote).join(' ')}`
      : request.command.map(shellQuote).join(' ')
    args.push(remoteCmd)
    return args
  }

  public async exec(request: ExecHostRequest): Promise<ExecHostResult> {
    if (!this.options.transport) {
      throw new Error('SshExecHost 未注入 transport 适配器')
    }
    return this.options.transport('ssh', this.buildArgv(request), request.timeoutMs)
  }
}

export interface CompactionMessage {
  readonly id: string
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallIds?: readonly string[]
  readonly toolCallId?: string
}

export interface CompactionResult {
  readonly summary: string
  readonly keptMessages: readonly CompactionMessage[]
  readonly droppedCount: number
}

/**
 * 成对平衡的上下文压缩引擎：
 * 裁剪旧消息时保证 tool_call 与 tool_result 始终成对保留或成对移除，
 * 避免产生孤立的 tool_call 或孤立的 tool_result 导致模型接口报错。
 */
export class CompactionEngine {
  public compact(
    messages: readonly CompactionMessage[],
    keepRecentCount: number,
  ): CompactionResult {
    if (messages.length <= keepRecentCount) {
      return {
        summary: '',
        keptMessages: [...messages],
        droppedCount: 0,
      }
    }

    let splitIdx = Math.max(0, messages.length - keepRecentCount)

    // 收集被保留窗口内出现的所有 toolCallId
    const keptCallIds = new Set<string>()
    const keptResultIds = new Set<string>()

    const scanWindow = (start: number): void => {
      keptCallIds.clear()
      keptResultIds.clear()
      for (let i = start; i < messages.length; i += 1) {
        const m = messages[i]!
        if (m.role === 'assistant' && m.toolCallIds) {
          for (const cid of m.toolCallIds) keptCallIds.add(cid)
        }
        if (m.role === 'tool' && m.toolCallId) {
          keptResultIds.add(m.toolCallId)
        }
      }
    }

    // 若保留窗口里存在孤立的 tool_result，则向左扩展切分点直到对应的 assistant tool_call 也被纳入
    scanWindow(splitIdx)
    while (splitIdx > 0) {
      const missingCall = [...keptResultIds].some((id) => !keptCallIds.has(id))
      if (!missingCall) break
      splitIdx -= 1
      scanWindow(splitIdx)
    }

    const dropped = messages.slice(0, splitIdx)
    const rawKept = messages.slice(splitIdx)

    // 若保留窗口末尾有未闭合的 tool_call（没有对应 result），仅移除其悬空引用以维持平衡
    const validCallIds = new Set<string>()
    for (const m of rawKept) {
      if (m.role === 'tool' && m.toolCallId) validCallIds.add(m.toolCallId)
    }

    const keptMessages: CompactionMessage[] = []
    for (const m of rawKept) {
      if (m.role === 'assistant' && m.toolCallIds && m.toolCallIds.length > 0) {
        const balanced = m.toolCallIds.filter((id) => validCallIds.has(id))
        keptMessages.push({
          ...m,
          toolCallIds: balanced.length > 0 ? balanced : undefined,
        })
        continue
      }
      if (m.role === 'tool' && m.toolCallId && !keptCallIds.has(m.toolCallId)) {
        continue
      }
      keptMessages.push(m)
    }

    const summary = dropped
      .map((m) => `[${m.role}] ${m.content.slice(0, 80)}`)
      .join('\n')

    return {
      summary,
      keptMessages,
      droppedCount: dropped.length,
    }
  }
}

export interface GoalRecord {
  readonly id: string
  readonly title: string
  readonly status: 'active' | 'paused' | 'completed'
  readonly revision: number
  readonly updatedAt: number
}

export class RevisionConflictError extends Error {
  public readonly expectedRevision: number
  public readonly actualRevision: number

  constructor(goalId: string, expectedRevision: number, actualRevision: number) {
    super(`Goal "${goalId}" 修订冲突：期望 rev=${expectedRevision}，当前 rev=${actualRevision}`)
    this.name = 'RevisionConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

/**
 * 基于乐观锁 CAS 修订号的目标管理服务。
 */
export class GoalService {
  private readonly goals = new Map<string, GoalRecord>()

  public create(id: string, title: string): GoalRecord {
    if (this.goals.has(id)) {
      throw new Error(`Goal "${id}" 已存在`)
    }
    const rec: GoalRecord = {
      id,
      title,
      status: 'active',
      revision: 1,
      updatedAt: Date.now(),
    }
    this.goals.set(id, rec)
    return rec
  }

  public get(id: string): GoalRecord | undefined {
    return this.goals.get(id)
  }

  public update(
    id: string,
    expectedRevision: number,
    patch: { readonly title?: string; readonly status?: GoalRecord['status'] },
  ): GoalRecord {
    const current = this.goals.get(id)
    if (!current) {
      throw new Error(`Goal "${id}" 不存在`)
    }
    if (current.revision !== expectedRevision) {
      throw new RevisionConflictError(id, expectedRevision, current.revision)
    }
    const next: GoalRecord = {
      ...current,
      title: patch.title ?? current.title,
      status: patch.status ?? current.status,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    }
    this.goals.set(id, next)
    return next
  }
}

export interface SubagentNode {
  readonly id: string
  readonly parentId: string | null
  readonly role: string
  readonly depth: number
  readonly permissions: readonly string[]
  status: 'running' | 'completed' | 'failed'
}

/**
 * 最小权限子代理树管理器：
 * 子代理只能继承父代理权限的子集，且深度受 `maxDepth` 限制。
 */
export class SubagentManager {
  private readonly nodes = new Map<string, SubagentNode>()
  private readonly maxDepth: number

  constructor(maxDepth = 3) {
    this.maxDepth = maxDepth
  }

  public registerRoot(id: string, role: string, permissions: readonly string[]): SubagentNode {
    const node: SubagentNode = {
      id,
      parentId: null,
      role,
      depth: 0,
      permissions: [...new Set(permissions)],
      status: 'running',
    }
    this.nodes.set(id, node)
    return node
  }

  public spawnChild(
    parentId: string,
    childId: string,
    role: string,
    requestedPermissions: readonly string[],
  ): SubagentNode {
    const parent = this.nodes.get(parentId)
    if (!parent) {
      throw new Error(`父代理 "${parentId}" 不存在`)
    }
    if (parent.depth + 1 > this.maxDepth) {
      throw new Error(`子代理深度超过上限 ${this.maxDepth}`)
    }

    const parentSet = new Set(parent.permissions)
    for (const perm of requestedPermissions) {
      if (!parentSet.has(perm)) {
        throw new Error(`最小权限拒绝：子代理 "${childId}" 请求了父代理未拥有的权限 "${perm}"`)
      }
    }

    const node: SubagentNode = {
      id: childId,
      parentId,
      role,
      depth: parent.depth + 1,
      permissions: [...new Set(requestedPermissions)],
      status: 'running',
    }
    this.nodes.set(childId, node)
    return node
  }

  public get(id: string): SubagentNode | undefined {
    return this.nodes.get(id)
  }

  public childrenOf(parentId: string): readonly SubagentNode[] {
    return [...this.nodes.values()].filter((n) => n.parentId === parentId)
  }
}

export type TeamTaskStatus = 'pending' | 'claimed' | 'completed' | 'failed'

export interface TeamTask {
  readonly id: string
  readonly title: string
  readonly dependencies: readonly string[]
  status: TeamTaskStatus
  assignee?: string
}

/**
 * 基于无环有向图（DAG）的多代理协作任务板：
 * 添加任务或依赖时执行环检测，确保依赖关系始终可拓扑排序。
 */
export class AgentTeamService {
  private readonly tasks = new Map<string, TeamTask>()

  private hasCycleFrom(nodeId: string, visiting: Set<string>, visited: Set<string>): boolean {
    if (visiting.has(nodeId)) return true
    if (visited.has(nodeId)) return false

    visiting.add(nodeId)
    const task = this.tasks.get(nodeId)
    if (task) {
      for (const dep of task.dependencies) {
        if (this.hasCycleFrom(dep, visiting, visited)) return true
      }
    }
    visiting.delete(nodeId)
    visited.add(nodeId)
    return false
  }

  private assertAcyclic(): void {
    const visited = new Set<string>()
    for (const id of this.tasks.keys()) {
      if (this.hasCycleFrom(id, new Set<string>(), visited)) {
        throw new Error(`DAG 环检测失败：任务 "${id}" 存在循环依赖`)
      }
    }
  }

  public addTask(id: string, title: string, dependencies: readonly string[] = []): TeamTask {
    if (this.tasks.has(id)) {
      throw new Error(`任务 "${id}" 已存在`)
    }
    if (dependencies.includes(id)) {
      throw new Error(`任务 "${id}" 不能依赖自身`)
    }
    const task: TeamTask = {
      id,
      title,
      dependencies: [...new Set(dependencies)],
      status: 'pending',
    }
    this.tasks.set(id, task)
    try {
      this.assertAcyclic()
    } catch (err) {
      this.tasks.delete(id)
      throw err
    }
    return task
  }

  public addDependency(taskId: string, dependsOnId: string): void {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`任务 "${taskId}" 不存在`)
    if (!this.tasks.has(dependsOnId)) throw new Error(`依赖任务 "${dependsOnId}" 不存在`)
    if (taskId === dependsOnId) throw new Error(`任务 "${taskId}" 不能依赖自身`)

    const prev = task.dependencies
    const updated = [...new Set([...prev, dependsOnId])]
    this.tasks.set(taskId, { ...task, dependencies: updated })
    try {
      this.assertAcyclic()
    } catch (err) {
      this.tasks.set(taskId, { ...task, dependencies: prev })
      throw err
    }
  }

  public listReady(): readonly TeamTask[] {
    const ready: TeamTask[] = []
    for (const task of this.tasks.values()) {
      if (task.status !== 'pending') continue
      const depsDone = task.dependencies.every((depId) => this.tasks.get(depId)?.status === 'completed')
      if (depsDone) ready.push(task)
    }
    return ready
  }

  public claim(taskId: string, assignee: string): TeamTask {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`任务 "${taskId}" 不存在`)
    if (!this.listReady().some((t) => t.id === taskId)) {
      throw new Error(`任务 "${taskId}" 尚未就绪或已被认领`)
    }
    task.status = 'claimed'
    task.assignee = assignee
    return task
  }

  public complete(taskId: string): TeamTask {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`任务 "${taskId}" 不存在`)
    task.status = 'completed'
    return task
  }

  public get(taskId: string): TeamTask | undefined {
    return this.tasks.get(taskId)
  }
}
