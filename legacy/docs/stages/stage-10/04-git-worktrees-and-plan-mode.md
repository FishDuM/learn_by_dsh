# 10.4 Git Worktree 工作池与渐进式 Plan Mode：给并行任务物理隔离，给复杂改动先立计划

> **本讲目标**：实现两项面向真实代码库协作的高杠杆机制——**`ctx.worktrees`**（基于真实 `git worktree` 的 `<repo>/.agents/worktrees/<name>` 隔离池、防误提交 `.gitignore` 与事件折叠恢复）以及 **`ctx.planMode`**（log-only `plan/mode` 事件、Step 内排队与 `agent/pre-step` 冲刷、`order: 50` 系统提示策略与 `exit_plan_mode` 审批状态机）。
>
> **配套实验**：`pnpm stage10:ex4`

---

## 1. 两个让团队抓狂的协作现场

当编程 Agent 从“偶尔帮我改个单文件函数”演进成“同时推进多个特性、还能做大重构”的队友时，有两个问题会反复出现：

第一个问题是**多会话共享同一工作目录导致互相覆盖**。会话 A 正在改 `auth.ts` 准备跑测试，会话 B 同时切了个分支或顺手 `git checkout` 了另一个提交——转眼间 A 的测试报错原因变成了“文件被 B 换掉了”。如果每次并发都重新 `git clone` 一份完整仓库，磁盘空间和网络耗时又让人难以接受。`git worktree` 正是为这种场景设计的原生机制：共享同一个 `.git` 对象库，却为每个任务分配完全独立的检出目录和分支。

第二个问题是**复杂任务一上来就闷头改代码**。你只是想让 Agent 先理清改动范围和回滚方案，它却三下五除二改了十几个文件、删了两个旧接口，最后发现方向理解偏了。我们需要一个**严格的状态机**把“只读规划”和“动手实施”隔离开：用户敲下 `/plan` 进入规划态后，系统提示词里明确注入只读约束，任何在 Step 执行途中的模式切换都不会半路抽走当前步骤的规则，直到 Agent 拿出一份像样的 Markdown 计划并经过用户审批，才平滑切回执行态。

![阶段 10：Git Worktree 隔离池事件折叠与 Plan Mode 排队冲刷状态机](/images/stage10-git-worktree-and-plan-mode.svg)

---

## 2. `ctx.worktrees`：真实 `git worktree` 池与事件折叠投影

打开 `stages/stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts`，`WorktreeService` 的目录布局非常克制：所有隔离工作树都统一收口在：

```text
<repoRoot>/.agents/worktrees/<name>
```

### 防误提交保护与名称白名单

在 `create(name, options)` 里有两个很容易被忽略但极其关键的细节：

1. **名称白名单校验**：`VALID_WORKTREE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`。任何包含 `/`、`..`、空格或控制字符的名字都会被 `assertValidName()` 当场拒绝，抛出 `WorktreeError('WORKTREE_INVALID_NAME', ...)`，从源头杜绝路径穿越逃出工作池。
2. **仅首次创建池目录时写 `.gitignore`**：当 `.agents/worktrees` 还不存在时，代码会创建目录并写入内容为 `*\n` 的 `.gitignore`。这样即便宿主仓库没有提前配置忽略规则，隔离工作树里成千上万个临时文件也不会在 `git status` 里刷屏或被用户一把 `git add .` 误提交进主分支。

真正的创建和移除都直接调用 `execFileSync('git', args, ...)`（使用参数数组而非拼接 Shell 字符串，彻底避免命令注入）：创建时执行 `git worktree add -b <branch> <targetPath> <baseRef>`（默认分支名 `wt/<name>`，默认基准 `HEAD`）；列举时解析 `git worktree list --porcelain`，并只返回位于 `.agents/worktrees` 直接子目录下的条目，避免把用户自己手动建在仓库外面的工作树也误管起来。

### 会话互斥占用与纯函数事件折叠

为了防止同一个会话同时绑定两棵工作树、或者把某会话正在使用的工作树从脚底下删掉，`WorktreeService` 用 `sessionBindings` 维护了两条硬约束：

- `enter(sessionId, name)`：如果该会话已经绑定了另一个工作树，抛出 `WORKTREE_SESSION_BUSY`，要求先 `exit` 再 `enter`；如果目标工作树不存在于池中，抛出 `WORKTREE_NOT_FOUND`。
- `remove(name, options)`：只要遍历 `sessionBindings` 发现仍有任意会话占用 `name`，就拒绝删除并抛出 `WORKTREE_SESSION_BUSY`——即便调用方传了 `{ force: true }` 也一样。

更值得学习的是它的状态持久化思路。每次 `enter` 和 `exit` 都会向事件日志追加一条 `plugin:worktree/request` 事件；当进程重启或需要从历史日志恢复上下文时，只需把事件序列喂给纯函数 `projectSessionWorktree(sessionId, events)`：

- 它只关心 `type === 'plugin:worktree/request'` 且 `sessionId` 匹配的事件；
- 按顺序折叠 `enter`（写入 `activeName` / `activePath`）与 `exit`（清零为 `null`），同时统计 `transitions` 次数；
- `restore(sessionId, events)` 拿到投影结果后，会再去 `list()` 校验该目录是否真实存在于磁盘，避免把一个已经被外部删掉的幽灵路径重新绑回会话。

这套“命令修改状态 + 追加事件 + 纯函数折叠恢复”的做法，与阶段 2 的事件溯源设计一脉相承。

---

## 3. `ctx.planMode`：不在 Step 半路抽地毯的渐进式状态机

`PlanModeController` 管理着每个会话在 `'off'`（正常执行）与 `'plan'`（只读规划）之间的切换。如果只是存一个裸布尔值，在真实的 Agent 循环里很快就会遇到一个棘手问题：模型刚执行到第 3 个 Step，工具返回途中用户突然敲了 `/plan off` 或 `/plan`，如果立即原地改写系统提示词和权限策略，同一个 Step 的前半段和后半段就会跑在两套矛盾的规则里。

### 四种转移结局：`committed` / `queued` / `cancelled` / `noop`

`set(sessionId, targetMode, options)` 根据会话当前是否处于 Step 执行中（`state.inStep`）或显式传了 `deferred: true`，返回四种极其清晰的转移语义：

| 返回值 | 发生时机 | 状态变化 |
| :--- | :--- | :--- |
| `'noop'` | 目标模式等于当前 `currentMode`，且没有排队中的 `pendingMode` | 无变化，仅记录日志事件 |
| `'committed'` | 目标模式不同于当前模式，且不在 Step 中（非延迟） | 立即更新 `currentMode` 并清空 `pendingMode` |
| `'queued'` | 目标模式不同于当前模式，但正处于 Step 中或 `deferred: true` | 暂存到 `pendingMode`，`currentMode` 保持不变 |
| `'cancelled'` | 之前有排队的 `pendingMode`，但本次又切回了当前 `currentMode` | 清空 `pendingMode`，相当于反悔撤销了刚才的排队切换 |

紧接着，当当前 Step 结束、下一轮被接受的 `agent/pre-step` 钩子触发时，调用 `onPreStep(sessionId)` 就会把 `pendingMode` 原子冲刷进 `currentMode`，并返回 `'committed'`（若队列为空则返回 `'noop'`）。这意味着**规则切换永远只在 Step 边界发生**，绝不会撕裂正在执行的单步推理。

所有转移还会写入 `plan/mode` 事件，并显式打上 `logOnly: true` 标记——它们只用于审计、回放与 UI 状态栏同步，绝不直接混入给模型看的对话正文，以免污染 KV Cache 或让模型误以为用户又发了一条消息。

### 固定 `order: 50` 的策略提示、`exit_plan_mode` 与 `/plan` 命令解析

- **稳定提示位置**：`buildPolicySection(sessionId)` 返回的片段固定为 `{ id: 'plan:policy', order: 50, active, content }`。当 `active` 为 `true` 时，注入清晰的只读规划约束并引导模型调用 `exit_plan_mode`；为 `false` 时返回空内容。把 `order` 锁死在 `50`，配合阶段 5 的 `SystemPrompt` 分段装配，可以确保规划策略始终落在稳定的优先级槽位里。
- **结构化退出审批**：`exitPlanMode(sessionId, planMarkdown, decision)` 是离开规划态的正规入口。它先强校验计划正文必须以 `#` 开头并包含非空的一级标题（否则返回 `{ status: 'invalid', reason: ... }`），再按审批方决策给出三种结局：
  - `approve`：自动调用 `this.set(sessionId, 'off')` 切回执行态，返回 `{ status: 'approved', title, planMarkdown }`；
  - `revise`：保持在 `'plan'` 态不退出，返回 `{ status: 'revise', code: 'PLAN_REVISION_REQUESTED', feedback }`，把修改意见精准反馈给模型继续打磨计划；
  - `abort`：返回 `{ status: 'aborted', reason }`，结束本次审批。
- **极简命令入口**：`parsePlanCommand(input)` 把用户输入的斜杠命令干净地解析为三类判别联合：`'/plan'` 或 `'/plan <message>'` → `{ kind: 'enter', message? }`，`'/plan off'`（忽略大小写）→ `{ kind: 'off' }`，其余普通对话 → `{ kind: 'not_plan' }`。注意它特意区分了 `'/plan'` 与 `'/planner'`（检查 `startsWith('/plan ')`），不会误吞前缀相似的普通词。

---

## 动手实验与思考题

运行本讲配套实验，在隔离临时 Git 仓库里完整体验真实 `git worktree` 的创建、`.gitignore` 写入、会话占用拦截、事件投影恢复与清理，以及 `PlanModeController` 的四种转移与 `exit_plan_mode` 审批流：

```bash
pnpm stage10:ex4
```

也可以用 CLI 快速测试 `/plan` 斜杠命令解析：

```bash
pnpm stage10:cli plan "/plan 设计缓存失效策略"
pnpm stage10:cli plan "/plan off"
```

**自测思考题：**
1. 为什么 `WorktreeService.create()` 宁愿只在第一次创建 `.agents/worktrees` 时写入 `*\n` 的 `.gitignore`，也不去直接修改宿主仓库根目录的 `.gitignore`？
2. 假设某会话正处于 `plan` 态且 `inStep === true`，用户先发了一次 `/plan off`（返回 `'queued'`），在 `onPreStep` 触发之前又发了一次 `/plan`（切回 `'plan'`）。此时 `set()` 应该返回什么？`getPending()` 的值是多少？
3. 在 `exitPlanMode()` 里，为什么 `decision.action === 'revise'` 要返回强类型错误码 `'PLAN_REVISION_REQUESTED'` 并保持会话停留在 `'plan'` 态？

<!-- BEGIN FULL-SOURCE:stage10-ex4-worktree -->

### 完整可运行源码（Git Worktree 工作池与 Plan Mode 控制器）

#### 示例 10-4：真实 git worktree 与渐进式 Plan Mode

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/examples/04-git-worktree-and-plan-mode.ts`

```ts
/**
 * 示例 04：真实 `git worktree` 池管理与 `PlanModeController` 审批流
 * 运行方式：`pnpm stage10:ex4`
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  PlanModeController,
  WorktreeService,
  parsePlanCommand,
  projectSessionWorktree,
} from '../capstone/worktrees-and-plan.ts'

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ex4-git-'))
try {
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const app = true\n', 'utf8')
  execFileSync('git', ['add', 'app.ts'], { cwd: repo, stdio: 'ignore' })
  execFileSync(
    'git',
    ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
    { cwd: repo, stdio: 'ignore' },
  )

  const worktrees = new WorktreeService(repo)
  const wt = worktrees.create('feat-plan')
  worktrees.enter('session-demo', wt.name)
  console.log('1. worktree created:', wt)
  console.log('2. projection:', projectSessionWorktree('session-demo', worktrees.getEvents()))

  worktrees.exit('session-demo')
  worktrees.remove(wt.name, { force: true })

  const plan = new PlanModeController()
  console.log('3. parse /plan:', parsePlanCommand('/plan 先设计缓存结构'))
  plan.setInStep('session-demo', true)
  console.log('4. queued transition:', plan.set('session-demo', 'plan'))
  console.log('5. flushed at pre-step:', plan.onPreStep('session-demo'))
  console.log('6. policy section:', plan.buildPolicySection('session-demo'))
  console.log(
    '7. revise outcome:',
    plan.exitPlanMode('session-demo', '# 缓存设计\n\n- 使用 LRU', {
      action: 'revise',
      feedback: '请补充过期策略',
    }),
  )
  console.log(
    '8. approve outcome:',
    plan.exitPlanMode('session-demo', '# 缓存设计\n\n- LRU + TTL 60s', { action: 'approve' }),
  )
} finally {
  fs.rmSync(repo, { recursive: true, force: true })
}
```

#### 配套核心模块：worktrees-and-plan.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage10-ex4-worktree -->

---

## 前沿拓展

在多代理并行开发工作流里，这两项机制还可以进一步组合成更强大的工程模式：

- **Worktree 与子代理自动绑定**：把阶段 7 的 `Subagent` 或 `Agent Team` 任务板与 `ctx.worktrees` 接通后，每个负责不同模块的子代理在启动时自动创建并 `enter` 自己专属的 `wt/<taskId>` 工作树，任务完成后再把分支 diff 汇总到主会话做评审与合并，从物理层面根除并发编辑冲突；
- **Plan Mode + 只读沙箱双保险**：仅靠 `plan:policy` 系统提示词属于“软约束”，真正严苛的团队会在 `plan` 态同步把 `ctx.sandboxPolicy` 锁定为 `read-only`——只有当 `exit_plan_mode` 返回 `'approved'` 时，才一起切回 `'off'` 与 `workspace-write`。这样即便模型偶尔忘了提示词要求，OS 沙箱也会把意外写入挡在门外。
