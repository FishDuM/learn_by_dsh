/**
 * 阶段 10 核心模块 4：`ctx.worktrees`（真实 `git worktree`） + `ctx.planMode`
 *
 * 设计要点：
 * 1. **真实 `git worktree` 池管理（`WorktreeService`）**：
 *    将隔离工作树统一放在 `<repo>/.agents/worktrees/<name>`；
 *    仅在首次创建池父目录 `.agents/worktrees` 时写入包含 `*\n` 的 `.gitignore`，
 *    避免把临时工作树误提交到宿主仓库。
 * 2. **事件折叠的会话工作树投影（`projectSessionWorktree`）**：
 *    通过纯函数折叠 `plugin:worktree/request` 事件序列，随时恢复任意会话当前进入的工作树。
 * 3. **Plan 模式控制器（`PlanModeController`）**：
 *    - `plan/mode` 事件仅作日志记录（log-only），不直接污染对话正文；
 *    - `set()` 返回 `'committed' | 'queued' | 'cancelled' | 'noop'`；
 *    - 若会话正在执行 step 中，模式切换会排队并在下一个被接受的 `agent/pre-step` 时冲刷提交；
 *    - `plan:policy` 系统提示片段固定在 `order: 50`；
 *    - `exit_plan_mode` 校验以 `#` 开头的 Markdown 计划文档，并支持 `approved` / `revise`
 *      （返回 `PLAN_REVISION_REQUESTED`）/ `aborted` 三种结局；
 *    - `/plan [off|message]` 命令解析器。
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

// ---------------------------------------------------------------------------
// WorktreeService (ctx.worktrees)
// ---------------------------------------------------------------------------

/** Worktree 服务强类型错误码。 */
export type WorktreeErrorCode =
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_ALREADY_EXISTS'
  | 'WORKTREE_SESSION_BUSY'
  | 'WORKTREE_INVALID_NAME'
  | 'WORKTREE_GIT_FAILED'
  | 'WORKTREE_NOT_IN_POOL'

/** Worktree 强类型错误。 */
export class WorktreeError extends Error {
  constructor(
    public readonly code: WorktreeErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WorktreeError'
  }
}

/** 工作树条目快照。 */
export interface WorktreeInfo {
  name: string
  path: string
  branch: string
  head: string
}

/** 会话工作树事件（供纯函数折叠投影）。 */
export interface WorktreeRequestEvent {
  type: 'plugin:worktree/request'
  sessionId: string
  action: 'enter' | 'exit'
  name?: string
  worktreePath?: string
  timestamp: number
}

/** 投影后的会话工作树状态。 */
export interface SessionWorktreeProjection {
  sessionId: string
  activeName: string | null
  activePath: string | null
  transitions: number
}

const VALID_WORKTREE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/**
 * 纯函数：折叠 `plugin:worktree/request` 事件序列，得到某会话当前绑定的工作树投影。
 */
export function projectSessionWorktree(
  sessionId: string,
  events: readonly WorktreeRequestEvent[],
): SessionWorktreeProjection {
  let activeName: string | null = null
  let activePath: string | null = null
  let transitions = 0

  for (const ev of events) {
    if (ev.type !== 'plugin:worktree/request' || ev.sessionId !== sessionId) continue
    transitions += 1
    if (ev.action === 'enter' && ev.name) {
      activeName = ev.name
      activePath = ev.worktreePath ?? null
    } else if (ev.action === 'exit') {
      activeName = null
      activePath = null
    }
  }

  return { sessionId, activeName, activePath, transitions }
}

/**
 * 真实 `git worktree` 池管理器（`ctx.worktrees`）。
 */
export class WorktreeService {
  public readonly repoRoot: string
  public readonly poolDir: string
  private readonly sessionBindings = new Map<string, string>()
  private readonly eventLog: WorktreeRequestEvent[] = []

  constructor(repoRoot: string) {
    this.repoRoot = path.resolve(repoRoot)
    this.poolDir = path.join(this.repoRoot, '.agents', 'worktrees')
  }

  /** 返回只读的 `plugin:worktree/request` 事件日志副本。 */
  getEvents(): readonly WorktreeRequestEvent[] {
    return [...this.eventLog]
  }

  /** 创建并登记一个新的隔离工作树 `<repo>/.agents/worktrees/<name>`。 */
  create(name: string, options?: { baseRef?: string; branchName?: string }): WorktreeInfo {
    this.assertValidName(name)
    const targetPath = path.join(this.poolDir, name)
    if (fs.existsSync(targetPath)) {
      throw new WorktreeError('WORKTREE_ALREADY_EXISTS', `工作树已存在: ${name}`)
    }

    // 仅在首次创建池父目录时写入包含 `*\n` 的 `.gitignore`，防止误提交隔离工作树。
    if (!fs.existsSync(this.poolDir)) {
      fs.mkdirSync(this.poolDir, { recursive: true })
      fs.writeFileSync(path.join(this.poolDir, '.gitignore'), '*\n', 'utf8')
    }

    const branch = options?.branchName ?? `wt/${name}`
    const baseRef = options?.baseRef ?? 'HEAD'
    this.git(['worktree', 'add', '-b', branch, targetPath, baseRef])

    const head = this.git(['rev-parse', 'HEAD'], targetPath).trim()
    return { name, path: targetPath, branch, head }
  }

  /** 让指定会话进入一个已存在的工作树；若该会话已占用其他工作树则抛出 `WORKTREE_SESSION_BUSY`。 */
  enter(sessionId: string, name: string): WorktreeInfo {
    this.assertValidName(name)
    const current = this.sessionBindings.get(sessionId)
    if (current && current !== name) {
      throw new WorktreeError(
        'WORKTREE_SESSION_BUSY',
        `会话 ${sessionId} 当前已绑定工作树 ${current}，请先 exit 再进入 ${name}`,
      )
    }

    const info = this.findByName(name)
    if (!info) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `池中不存在工作树: ${name}`)
    }

    this.sessionBindings.set(sessionId, name)
    this.eventLog.push({
      type: 'plugin:worktree/request',
      sessionId,
      action: 'enter',
      name: info.name,
      worktreePath: info.path,
      timestamp: Date.now(),
    })
    return info
  }

  /** 让指定会话退出当前工作树绑定。 */
  exit(sessionId: string): boolean {
    const current = this.sessionBindings.get(sessionId)
    if (!current) return false
    this.sessionBindings.delete(sessionId)
    this.eventLog.push({
      type: 'plugin:worktree/request',
      sessionId,
      action: 'exit',
      name: current,
      timestamp: Date.now(),
    })
    return true
  }

  /** 从历史事件日志恢复指定会话的工作树绑定（重启/回放场景）。 */
  restore(sessionId: string, events: readonly WorktreeRequestEvent[] = this.eventLog): WorktreeInfo | null {
    const projection = projectSessionWorktree(sessionId, events)
    if (!projection.activeName) {
      this.sessionBindings.delete(sessionId)
      return null
    }
    const info = this.findByName(projection.activeName)
    if (!info) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `无法恢复会话 ${sessionId} 的工作树 ${projection.activeName}：目录已不存在`,
      )
    }
    this.sessionBindings.set(sessionId, info.name)
    return info
  }

  /** 列出当前位于 `.agents/worktrees` 池中的所有真实 git worktree。 */
  list(): WorktreeInfo[] {
    const raw = this.git(['worktree', 'list', '--porcelain'])
    const entries: WorktreeInfo[] = []
    // 使用 realpath 归一化 macOS 上 `/var` -> `/private/var` 等符号链接差异
    const normalizedPool = fs.existsSync(this.poolDir)
      ? fs.realpathSync(this.poolDir)
      : path.resolve(this.poolDir)

    let currentPath = ''
    let currentHead = ''
    let currentBranch = ''

    const flush = (): void => {
      if (!currentPath) return
      const resolved = fs.existsSync(currentPath)
        ? fs.realpathSync(currentPath)
        : path.resolve(currentPath)
      const isInPool =
        resolved.startsWith(normalizedPool + path.sep) && path.dirname(resolved) === normalizedPool
      if (isInPool) {
        entries.push({
          name: path.basename(resolved),
          path: resolved,
          branch: currentBranch.replace(/^refs\/heads\//, ''),
          head: currentHead,
        })
      }
      currentPath = ''
      currentHead = ''
      currentBranch = ''
    }

    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        flush()
        continue
      }
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('HEAD ')) {
        currentHead = line.slice('HEAD '.length).trim()
      } else if (line.startsWith('branch ')) {
        currentBranch = line.slice('branch '.length).trim()
      }
    }
    flush()
    return entries
  }

  /** 安全移除指定工作树及其池内目录。 */
  remove(name: string, options?: { force?: boolean }): void {
    this.assertValidName(name)
    const info = this.findByName(name)
    if (!info) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `池中不存在工作树: ${name}`)
    }

    for (const [sid, bound] of this.sessionBindings.entries()) {
      if (bound === name) {
        throw new WorktreeError(
          'WORKTREE_SESSION_BUSY',
          `工作树 ${name} 正被会话 ${sid} 占用，拒绝删除`,
        )
      }
    }

    const args = ['worktree', 'remove']
    if (options?.force) args.push('--force')
    args.push(info.path)
    this.git(args)
  }

  private findByName(name: string): WorktreeInfo | undefined {
    return this.list().find((entry) => entry.name === name)
  }

  private assertValidName(name: string): void {
    if (!VALID_WORKTREE_NAME.test(name)) {
      throw new WorktreeError(
        'WORKTREE_INVALID_NAME',
        `非法工作树名称: ${name}（仅允许字母、数字、.、_、-，且以字母或数字开头）`,
      )
    }
  }

  private git(args: string[], cwd = this.repoRoot): string {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new WorktreeError('WORKTREE_GIT_FAILED', `git ${args.join(' ')} 执行失败: ${msg}`)
    }
  }
}

// ---------------------------------------------------------------------------
// PlanModeController (ctx.planMode)
// ---------------------------------------------------------------------------

/** Plan 模式枚举。 */
export type PlanModeValue = 'off' | 'plan'

/** `PlanModeController.set()` 返回的状态转移结果。 */
export type PlanModeTransitionStatus = 'committed' | 'queued' | 'cancelled' | 'noop'

/** 仅作日志记录（log-only）的 `plan/mode` 事件。 */
export interface PlanModeEvent {
  type: 'plan/mode'
  logOnly: true
  sessionId: string
  previousMode: PlanModeValue
  mode: PlanModeValue
  status: PlanModeTransitionStatus
  timestamp: number
}

/** 注入系统提示词的 `plan:policy` 片段（固定 order: 50）。 */
export interface PlanPolicySection {
  id: 'plan:policy'
  order: 50
  active: boolean
  content: string
}

/** `exit_plan_mode` 审批结果。 */
export type ExitPlanModeOutcome =
  | { status: 'approved'; title: string; planMarkdown: string }
  | { status: 'revise'; code: 'PLAN_REVISION_REQUESTED'; feedback: string }
  | { status: 'aborted'; reason: string }
  | { status: 'invalid'; reason: string }

/** `/plan [off|message]` 命令解析结果。 */
export type ParsedPlanCommand =
  | { kind: 'not_plan' }
  | { kind: 'enter'; message?: string }
  | { kind: 'off' }

interface SessionPlanState {
  currentMode: PlanModeValue
  pendingMode: PlanModeValue | null
  inStep: boolean
}

/**
 * 解析斜杠命令 `/plan [off|message]`。
 */
export function parsePlanCommand(input: string): ParsedPlanCommand {
  const trimmed = input.trim()
  if (!trimmed.startsWith('/plan')) return { kind: 'not_plan' }
  if (trimmed === '/plan') return { kind: 'enter' }
  if (!trimmed.startsWith('/plan ')) return { kind: 'not_plan' }

  const rest = trimmed.slice('/plan '.length).trim()
  if (!rest) return { kind: 'enter' }
  if (rest.toLowerCase() === 'off') return { kind: 'off' }
  return { kind: 'enter', message: rest }
}

/**
 * Plan 模式控制器（`ctx.planMode`）。
 */
export class PlanModeController {
  private readonly states = new Map<string, SessionPlanState>()
  private readonly events: PlanModeEvent[] = []

  /** 获取全部只读 `plan/mode` 日志事件。 */
  getEvents(): readonly PlanModeEvent[] {
    return [...this.events]
  }

  /** 获取指定会话当前已生效的 Plan 模式。 */
  get(sessionId: string): PlanModeValue {
    return this.getOrCreate(sessionId).currentMode
  }

  /** 获取指定会话当前待提交（queued）的模式变更。 */
  getPending(sessionId: string): PlanModeValue | null {
    return this.getOrCreate(sessionId).pendingMode
  }

  /** 标记某会话是否正在执行 Agent Step 中（用于演示 step 内排队与 pre-step 冲刷）。 */
  setInStep(sessionId: string, inStep: boolean): void {
    this.getOrCreate(sessionId).inStep = inStep
  }

  /**
   * 切换会话的 Plan 模式。
   * 返回语义：
   * - `'noop'`：目标模式与当前已生效模式一致且无 pending 变更；
   * - `'cancelled'`：之前存在排队变更，本次请求将其取消（回退到当前已生效模式）；
   * - `'queued'`：当前处于 step 执行中，变更被暂存，等待下一次 `onPreStep` 冲刷；
   * - `'committed'`：立即生效。
   */
  set(
    sessionId: string,
    targetMode: PlanModeValue,
    options?: { deferred?: boolean },
  ): PlanModeTransitionStatus {
    const state = this.getOrCreate(sessionId)
    const shouldQueue = Boolean(options?.deferred || state.inStep)

    if (targetMode === state.currentMode) {
      if (state.pendingMode !== null) {
        state.pendingMode = null
        this.recordEvent(sessionId, state.currentMode, targetMode, 'cancelled')
        return 'cancelled'
      }
      this.recordEvent(sessionId, state.currentMode, targetMode, 'noop')
      return 'noop'
    }

    if (shouldQueue) {
      state.pendingMode = targetMode
      this.recordEvent(sessionId, state.currentMode, targetMode, 'queued')
      return 'queued'
    }

    const previous = state.currentMode
    state.currentMode = targetMode
    state.pendingMode = null
    this.recordEvent(sessionId, previous, targetMode, 'committed')
    return 'committed'
  }

  /**
   * 在下一个被接受的 `agent/pre-step` 钩子上冲刷并提交排队的模式切换。
   */
  onPreStep(sessionId: string): PlanModeTransitionStatus {
    const state = this.getOrCreate(sessionId)
    if (state.pendingMode === null) return 'noop'
    const previous = state.currentMode
    const next = state.pendingMode
    state.currentMode = next
    state.pendingMode = null
    this.recordEvent(sessionId, previous, next, 'committed')
    return 'committed'
  }

  /**
   * 生成固定在 `order: 50` 的 `plan:policy` 系统提示片段。
   */
  buildPolicySection(sessionId: string): PlanPolicySection {
    const active = this.get(sessionId) === 'plan'
    return {
      id: 'plan:policy',
      order: 50,
      active,
      content: active
        ? '当前处于 Plan 模式（只读规划阶段）。禁止直接修改业务代码，请在完成分析后调用 `exit_plan_mode` 提交以 `#` 标题开头的 Markdown 执行计划等待用户审批。'
        : '',
    }
  }

  /**
   * 渐进式 `exit_plan_mode` 工具处理器：
   * 1. 强校验计划正文为非空、以 `# ` 标题开头的 Markdown；
   * 2. 根据用户/审批方决策返回 `approved`（自动切回 `off`）、
   *    `revise`（带 `PLAN_REVISION_REQUESTED` 保持在 `plan`）或 `aborted`。
   */
  exitPlanMode(
    sessionId: string,
    planMarkdown: string,
    decision: { action: 'approve' } | { action: 'revise'; feedback: string } | { action: 'abort'; reason?: string },
  ): ExitPlanModeOutcome {
    const trimmed = planMarkdown.trim()
    const match = /^#\s+(.+)$/m.exec(trimmed)
    if (!trimmed.startsWith('#') || !match?.[1]) {
      return {
        status: 'invalid',
        reason: 'exit_plan_mode 要求提供以 "# 标题" 开头的 Markdown 计划文档',
      }
    }

    if (decision.action === 'approve') {
      const state = this.getOrCreate(sessionId)
      const previous = state.currentMode
      state.currentMode = 'off'
      state.pendingMode = null
      this.recordEvent(sessionId, previous, 'off', 'committed')
      return {
        status: 'approved',
        title: match[1].trim(),
        planMarkdown: trimmed,
      }
    }

    if (decision.action === 'revise') {
      return {
        status: 'revise',
        code: 'PLAN_REVISION_REQUESTED',
        feedback: decision.feedback,
      }
    }

    return {
      status: 'aborted',
      reason: decision.reason ?? '用户取消了计划审批',
    }
  }

  private getOrCreate(sessionId: string): SessionPlanState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = { currentMode: 'off', pendingMode: null, inStep: false }
      this.states.set(sessionId, state)
    }
    return state
  }

  private recordEvent(
    sessionId: string,
    previousMode: PlanModeValue,
    mode: PlanModeValue,
    status: PlanModeTransitionStatus,
  ): void {
    this.events.push({
      type: 'plan/mode',
      logOnly: true,
      sessionId,
      previousMode,
      mode,
      status,
      timestamp: Date.now(),
    })
  }
}
