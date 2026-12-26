# 10.2 Shell 执行器、持久化交互终端与后台作业：把超时、归属权和长任务管起来

> **本讲目标**：在 `ctx.subprocess` 之上构建 Agent 最常用的三类执行能力——`ctx.shell`（结构化结果与融合截止时间 `createFusedDeadline`）、持久化 `ctx.terminals`（精确 Agent 所有权隔离、独占 `startSend` 与四类等待结局）以及 `ctx.jobs`（统一后台任务表与增量偏移量读取）。
>
> **配套实验**：`pnpm stage10:ex2`

---

## 1. 三种执行形态，千万别塞进同一个 `runCommand`

初写编程 Agent 时，大家往往只提供一个万能工具：`bash(command)`。它在跑 `ls`、`pnpm test` 这类短命令时非常顺手，可一旦进入真实软件工程场景，就会立刻撞上三堵墙：

1. **短命令边界竞态**：用户按下了取消按钮（`AbortSignal`），恰好就在同一毫秒超时定时器（`timeoutMs`）也到期了。如果两边各自改写 `let timedOut = true` 和 `let aborted = true`，最终结果就会出现 `timedOut: true, aborted: true` 这种自相矛盾的状态，上层重试策略根本不知道这次失败该归类为“用户主动取消”还是“命令跑超时”。
2. **有状态交互会话**：某些 REPL、调试器或需要多轮输入确认的命令行工具没法拆成一次性的 `sh -c`。更麻烦的是，在多 Agent 协作场景下，如果子代理 B 拿到了主代理 A 的终端 ID，随意往里面敲命令或发 `SIGKILL`，整个工作区的状态都会被搅乱。
3. **长跑后台进程**：开发服务器、构建监听、耗时基准测试可能要跑几分钟甚至常驻。如果让前台 `bash` 一直阻塞等待退出，不仅模型上下文被彻底卡死，连“先启动服务、再跑探测请求、最后干净关停”这么基础的工作流都做不了。

因此，阶段 10 把执行能力明确拆成职责正交的三层服务：`LocalShellExecutor`（`ctx.shell`）、`TerminalSessionService`（`ctx.terminals`）和 `JobService`（`ctx.jobs`）。三者共用同一个 `LocalSubprocessService` 底座，各自守住属于自己的状态不变量。

![阶段 10：LocalShellExecutor 融合截止时间、持久化终端归属隔离与 JobService 生命周期](/images/stage10-shell-terminal-jobs-lifecycle.svg)

---

## 2. `ctx.shell`：融合截止时间与结构化结果

打开 `stages/stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts`，先看 `LocalShellExecutor` 的请求标准化入口 `resolve(request)`。它把零散的调用参数整理成一个可审计的 `ShellExecSpec` 对象：自动探测可用 Shell（优先 `/bin/bash`，其次 `/bin/sh`，再回退 `process.env.SHELL`）、固定 `args: ['-c', request.command]`、补齐默认超时 `30_000` 毫秒，并附带 `ShellSandboxInfo` 摘要（`confined`、`backend`、`mode`、`denied`）。

### 用 `createFusedDeadline` 保证 `timedOut` 与 `aborted` 严格互斥

处理“超时 + 外部取消”最稳妥的做法，不是写两段独立的清理回调，而是让它们**竞争同一个首因槽位 `cause`**：

```ts
let cause: 'none' | 'timeout' | 'abort' = 'none'
const trigger = (nextCause: 'timeout' | 'abort'): void => {
  if (cause !== 'none') return
  cause = nextCause
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  onTrigger(nextCause)
}
```

这段逻辑虽短，却消除了三类常见竞态：

- **启动前已取消**：如果进入 `run()` 时 `request.signal?.aborted` 已经为 `true`，直接返回 `aborted: true, timedOut: false`，连子进程都不必拉起；
- **运行中先到先赢**：无论 `setTimeout` 还是 `abort` 事件先触发，第一个调用 `trigger()` 的原因会锁死 `cause`，并顺手清掉定时器；另一个后来者看到 `cause !== 'none'` 直接空转返回；
- **正常退出不漏句柄**：`finally` 块必然执行 `deadline.dispose()`，移除 `abort` 监听器并清理定时器；而且创建定时器时调用了 `timer.unref?.()`，避免遗忘的定时器拖住 Node.js 进程退出。

### 独立输出字段，拒绝把 `stderr` 混进 `stdout`

`ShellRunResult` 刻意把 `exitCode`、`signal`、`stdout`、`stderr`、`stdoutLossy`、`stderrLossy`、`timedOut`、`aborted`、`durationMs` 与 `sandbox` 拆成独立字段，而不是像某些脚本包装器那样把 `2>&1` 拼成一坨字符串返回。这样一来，上游既能把纯净的 JSON `stdout` 直接交给解析器，也能单独把 `stderr` 送进 `classifySandboxRunResult()` 做沙箱拒绝与运行器故障分类，还能一眼看出哪条流发生过内存窗口裁剪（`stdoutLossy` / `stderrLossy`）。

此外，`LocalShellExecutor` 同时暴露前台 `run()` 和后台 `start()` 两个入口。`start()` 返回 `ShellBackgroundHandle`，内部持有 `SubprocessHandle`，提供非消费式的 `readStdout(fromByte)` / `readStderr(fromByte)`、`stop(signal)` 以及 `waitForExit()`——这正好成为下面 `JobService` 的直接构件。

---

## 3. `ctx.terminals`：精确 Agent 所有权隔离与独占发送

持久化交互终端是 Agent 运行时里最容易失控的资源。一个终端会话一旦创建，就会一直占着一个真实子进程和它的标准输入输出管道。`TerminalSessionService` 在设计上强行绑定了三条不变量：

### 铁律一：精确 Agent 所有权授权（`OWNER_MISMATCH`）

每次调用 `create({ ownerAgentId, ... })`，终端 ID 会被铸造成强语义品牌类型 `TerminalSessionId`，并把 `ownerAgentId` 记录在 `TerminalSessionEntry` 里。之后任何一次 `startSend`、`read`、`signal` 或 `kill`，第一行代码都必须经过 `getAuthorized(id, ownerAgentId)`：

- 如果会话不存在，抛出 `TerminalError('NOT_FOUND', ...)`；
- 如果调用方的 `ownerAgentId` 与记录的所有者不完全相等，立刻抛出 `TerminalError('OWNER_MISMATCH', ...)`。

哪怕子代理是从父代理派生出来的，也不会因为“父子关系”就默认共享终端句柄。终端是有状态的交互通道，隔离边界越锋利，并发协作越不容易互相踩脚。

### 铁律二：单通道独占发送与四类明确等待结局

如果两个请求同时往同一个交互式 Shell 写 stdin，它们的输出字节会在 stdout 上交错成一团乱码。因此 `TerminalSessionEntry` 维护了 `sending` 锁：当上一次 `startSend()` 还没返回时，新的调用会立即抛出 `TerminalError('SESSION_BUSY', ...)`，而不是悄悄排队把上下文顺序搅乱。

更重要的是，`startSend()` 必须回答一个经典难题：“往交互式终端敲了一行命令后，我怎么知道它什么时候算跑完？”由于普通管道没有天然的“本条命令结束”帧头，代码采用了四种清晰的终止条件，并把实际命中的原因通过 `waitReason: TerminalWaitReason` 如实返回：

| `waitReason` | 触发条件 | 常见场景 |
| :--- | :--- | :--- |
| `'stdin_read'` | 新输出末尾匹配交互式提示符正则（默认 `/(?:[$#>:]\s*)$/`） | Shell 或 REPL 打印出 `$ `、`> `、`? `、`: ` 等待下一轮输入 |
| `'inferred_idle'` | 已收到新输出且静默时长达到 `idleMs`（默认 `120ms`） | 普通命令输出完毕但没有显式提示符 |
| `'timeout'` | 总等待时间达到 `timeoutMs`（默认 `5_000ms`） | 命令仍在持续输出或卡在阻塞等待 |
| `'session_exit'` | 子进程已经退出 | 输入了 `exit` 或进程崩溃退出 |

把 `waitReason` 暴露给调用方非常有价值：看到 `'stdin_read'` 可以放心继续发下一条交互输入；看到 `'inferred_idle'` 知道可能需要多等一下或再 `read()` 补拉后续输出；看到 `'timeout'` 则应该主动检查进程状态或发送 `SIGINT`。

### 铁律三：分页滚动缓冲与所有者级自动清理

终端的滚动输出通过 `read(id, ownerAgentId, fromByte, limitBytes)` 进行分页非消费式读取，默认 `maxScrollbackBytes` 为 `128 * 1024` 字节。返回的 `TerminalReadPage` 同时包含 `nextByte`、`totalBytes`、`windowStart`、`lossy` 和 `hasMore`，让调用方既能稳定拉流，也不会在某次超长编译输出后把内存撑爆。

为了防止某个子代理异常退出后留下孤儿 Shell 进程，`TerminalSessionService` 还提供了 `disposeOwner(ownerAgentId)`。当宿主销毁某个 Agent 时，只需调用一行 `terminals.disposeOwner(agentId)`，就会遍历注册表向该 Agent 名下的全部终端发送 `SIGKILL` 并清理条目，返回实际回收的数量。

---

## 4. `ctx.jobs`：统一后台作业表与生命周期管理

对于不需要逐轮交互、只需要“丢到后台跑着，回头来看日志或停掉”的任务，直接用 `JobService` 比开一个交互终端更轻、也更安全。

`JobService` 组合了 `LocalShellExecutor`，内部只维护一张 `Map<JobId, JobEntry>`，并暴露干净的四方法接口：

- `start(request)`：生成一个强类型品牌 ID（形如 `job-xxxxxxxx`），调用 `this.shell.start(request)` 拉起后台命令，记录 `status: 'running'`，并挂载异步 `waitForExit()` 回调在进程自然退出时把状态推进到 `'exited'`；
- `read(jobId, stdoutFromByte = 0, stderrFromByte = 0)`：返回 `{ snapshot, stdout, stderr }`，其中 `stdout` 与 `stderr` 都是来自 `SubprocessOutputReader` 的非消费式切片，支持前端轮询、Agent 检查以及多观察者并行读取；
- `list(filter?)`：按可选的 `status`（`'running' | 'exited' | 'stopped'`）过滤并列出所有作业快照；
- `stop(jobId, signal = 'SIGTERM')`：向子进程发送信号，将状态更新为 `'stopped'` 并记录 `endedAt`。

注意一个小细节：在 `waitForExit().then(...)` 回调里，只有当 `entry.status === 'running'` 时才会把状态覆盖成 `'exited'`。这样如果用户先调用了 `stop(jobId)`（把状态置为 `'stopped'`），随后子进程响应 `SIGTERM` 退出，状态不会被错误地改回 `'exited'`，从而完整保留了“是谁结束了这个任务”的语义。

### 三种执行器怎么选？

| 场景 | 推荐服务 | 关键原因 |
| :--- | :--- | :--- |
| 单次构建、测试、Git 查询、短脚本 | `ctx.shell.run()` | 结构化 stdout/stderr 分离 + 融合截止时间互斥首因 |
| 多轮 REPL、交互式 CLI、需保持 `cwd`/环境变量 | `ctx.terminals` | 持久化进程 + Agent 独占所有权 + `waitReason` 反馈 |
| Dev Server、监听编译、长耗时基准任务 | `ctx.jobs` | 强类型 `JobId` 生命周期 + 非消费式增量日志读取 |

---

## 动手实验与思考题

运行本讲配套实验，完整走一遍 Shell 正常/超时/取消互斥判定、持久化终端归属权拦截与 `startSend` 读取，以及后台作业的启动、增量读取与终止：

```bash
pnpm stage10:ex2
```

你也可以直接通过 CLI 体验一次结构化 Shell 执行：

```bash
pnpm stage10:cli shell "echo 'hello from stage10 shell'"
```

**自测思考题：**
1. 如果在 `createFusedDeadline` 里去掉 `if (cause !== 'none') return` 这一行守卫，在 `timeoutMs` 刚巧撞上 `AbortController.abort()` 的瞬间会发生什么？
2. 为什么 `TerminalSessionService` 宁愿在并发调用 `startSend()` 时直接抛出 `SESSION_BUSY`，也不在内部偷偷用一个队列帮两个调用方串行化？
3. 如果某后台作业先被 `stop(jobId)` 停止，之后进程以 `signal: 'SIGTERM'` 退出，为什么 `waitForExit()` 回调里必须检查 `if (entry.status === 'running')`？

<!-- BEGIN FULL-SOURCE:stage10-ex2-shell -->

### 完整可运行源码（Shell 融合截止时间、持久终端与后台任务）

#### 示例 10-2：Shell、PTY 归属与 JobService 演示

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/examples/02-shell-terminal-and-jobs.ts`

```ts
/**
 * 示例 02：Shell 融合截止时间（timedOut vs aborted 互斥）、持久化终端隔离与后台作业
 * 运行方式：`pnpm stage10:ex2`
 */

import {
  JobService,
  LocalShellExecutor,
  TerminalSessionService,
} from '../capstone/shell-and-terminals.ts'

async function main(): Promise<void> {
  const shell = new LocalShellExecutor()

  // 1. 正常命令与超时命令
  const ok = await shell.run({ command: 'echo "stdout ok"; echo "stderr ok" >&2' })
  console.log('1. shell ok:', { exitCode: ok.exitCode, stdout: ok.stdout.trim(), stderr: ok.stderr.trim() })

  const timed = await shell.run({ command: 'sleep 2', timeoutMs: 80 })
  console.log('2. shell timeout:', { timedOut: timed.timedOut, aborted: timed.aborted })

  // 2. 持久化交互终端（绑定精确 ownerAgentId）
  const terminals = new TerminalSessionService()
  const tid = terminals.create({ ownerAgentId: 'agent-1' })
  try {
    const res = await terminals.startSend(tid, 'agent-1', 'echo "inside terminal"\n', {
      idleMs: 100,
      timeoutMs: 2_000,
    })
    console.log('3. terminal send:', { waitReason: res.waitReason, output: res.output.trim() })
  } finally {
    terminals.disposeOwner('agent-1')
  }

  // 3. 后台作业表
  const jobs = new JobService(shell)
  const jid = jobs.start({ command: 'echo "job start"; sleep 0.2; echo "job done"' })
  await new Promise((r) => setTimeout(r, 120))
  console.log('4. job list:', jobs.list())
  console.log('5. job stdout:', jobs.read(jid, 0).stdout.text.trim())
  jobs.stop(jid)
}

void main()
```

#### 配套核心模块：shell-and-terminals.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts`

```ts
/**
 * 阶段 10 核心模块 2：`ctx.shell` + 持久化 `ctx.terminals` + `ctx.jobs`
 *
 * 设计要点：
 * 1. **融合截止时间（Fused Deadline）与互斥首因**：
 *    `timeoutMs` 与外部 `AbortSignal` 竞争同一个 `firstCause` 槽位；
 *    `timedOut` 与 `aborted` 严格互斥（绝不同时为 `true`），彻底消除边界竞态。
 * 2. **独立输出字段**：
 *    `ShellRunResult` 将 `exitCode`、`signal`、`stdout`、`stderr`、`sandbox`
 *    各自独立建模，避免把 stderr 拼进 stdout 后丢失结构化诊断能力。
 * 3. **持久化交互终端所有权隔离（`TerminalSessionService`）**：
 *    每个终端绑定创建时的 `ownerAgentId`，其他 Agent 访问必须抛出 `OWNER_MISMATCH`。
 *    单次 `startSend()` 独占输入通道，并返回明确的 `TerminalWaitReason`。
 * 4. **统一后台任务表（`JobService`）**：
 *    用品牌类型 `JobId` 封装后台命令生命周期，提供 `start` / `read` / `list` / `stop`。
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import {
  LocalSubprocessService,
  type EnvPatch,
  type SubprocessHandle,
  type SubprocessOutputReader,
  type OutputReadChunk,
} from './subprocess-and-sandbox.ts'

/** 品牌类型：持久化终端会话 ID。 */
export type TerminalSessionId = string & { readonly __brand: 'TerminalSessionId' }

/** 品牌类型：后台任务 ID。 */
export type JobId = string & { readonly __brand: 'JobId' }

/** 创建强语义 `TerminalSessionId`。 */
export function asTerminalSessionId(raw: string): TerminalSessionId {
  return raw as TerminalSessionId
}

/** 创建强语义 `JobId`。 */
export function asJobId(raw: string): JobId {
  return raw as JobId
}

// ---------------------------------------------------------------------------
// LocalShellExecutor (ctx.shell)
// ---------------------------------------------------------------------------

/** Shell 执行请求。 */
export interface ShellExecRequest {
  /** 要执行的 Shell 命令字符串。 */
  command: string
  /** 工作目录（默认 `process.cwd()`）。 */
  cwd?: string
  /** 显式环境变量覆盖。 */
  env?: EnvPatch
  /** 托管 DSH 环境变量。 */
  dshEnv?: EnvPatch
  /** 指定 Shell 可执行文件路径，默认自动探测 `/bin/sh` 或 `/bin/bash`。 */
  shellPath?: string
  /** 超时毫秒数。 */
  timeoutMs?: number
  /** 外部取消信号。 */
  signal?: AbortSignal
  /** 内存输出窗口最大字节数。 */
  maxOutputWindowBytes?: number
  /** 可选 sandbox 信息标注（与 `ctx.sandbox` 协作时填入）。 */
  sandbox?: Partial<ShellSandboxInfo>
}

/** Shell 执行关联的沙箱摘要信息。 */
export interface ShellSandboxInfo {
  confined: boolean
  backend: 'seatbelt' | 'bwrap' | 'bypass' | 'none'
  mode: string
  denied: boolean
}

/** `LocalShellExecutor.resolve()` 生成的标准化执行规格。 */
export interface ShellExecSpec {
  shellPath: string
  args: string[]
  command: string
  cwd: string
  env?: EnvPatch
  dshEnv?: EnvPatch
  timeoutMs: number
  sandbox: ShellSandboxInfo
}

/** 前台 Shell 执行结果。 */
export interface ShellRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  stdoutLossy: boolean
  stderrLossy: boolean
  timedOut: boolean
  aborted: boolean
  durationMs: number
  sandbox: ShellSandboxInfo
}

/** 后台 Shell 执行句柄。 */
export interface ShellBackgroundHandle {
  readonly spec: ShellExecSpec
  readonly subprocess: SubprocessHandle
  readonly startedAt: number
  readStdout(fromByte?: number): OutputReadChunk
  readStderr(fromByte?: number): OutputReadChunk
  stop(signal?: NodeJS.Signals): boolean
  waitForExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
}

/**
 * 融合 `timeoutMs` 与外部 `AbortSignal` 的首因裁决控制器。
 * 保证 `timedOut` 与 `aborted` 在任何竞态下都严格互斥。
 */
function createFusedDeadline(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  onTrigger: (cause: 'timeout' | 'abort') => void,
): {
  getCause: () => 'none' | 'timeout' | 'abort'
  dispose: () => void
} {
  let cause: 'none' | 'timeout' | 'abort' = 'none'
  let timer: ReturnType<typeof setTimeout> | undefined

  const trigger = (nextCause: 'timeout' | 'abort'): void => {
    if (cause !== 'none') return
    cause = nextCause
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    onTrigger(nextCause)
  }

  const onAbort = (): void => trigger('abort')

  // 若外部 signal 在启动前已处于 aborted 状态，立即锁定 abort 为唯一首因。
  if (externalSignal?.aborted) {
    trigger('abort')
  } else {
    if (externalSignal) {
      externalSignal.addEventListener('abort', onAbort, { once: true })
    }
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => trigger('timeout'), timeoutMs)
      timer.unref?.()
    }
  }

  return {
    getCause: () => cause,
    dispose: () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      externalSignal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * 本地 Shell 执行器（`ctx.shell`）。
 */
export class LocalShellExecutor {
  private readonly subprocess: LocalSubprocessService
  private readonly defaultTimeoutMs: number

  constructor(subprocess = new LocalSubprocessService(), options?: { defaultTimeoutMs?: number }) {
    this.subprocess = subprocess
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 30_000
  }

  /** 将用户请求标准化为可审计、可执行的 `ShellExecSpec`。 */
  resolve(request: ShellExecRequest): ShellExecSpec {
    const shellPath = request.shellPath ?? pickDefaultShell()
    const cwd = request.cwd ?? process.cwd()
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs

    return {
      shellPath,
      args: ['-c', request.command],
      command: request.command,
      cwd,
      env: request.env,
      dshEnv: request.dshEnv,
      timeoutMs,
      sandbox: {
        confined: request.sandbox?.confined ?? false,
        backend: request.sandbox?.backend ?? 'none',
        mode: request.sandbox?.mode ?? 'default',
        denied: request.sandbox?.denied ?? false,
      },
    }
  }

  /** 前台执行 Shell 命令，等待退出并返回结构化结果（`timedOut` 与 `aborted` 严格互斥）。 */
  async run(request: ShellExecRequest): Promise<ShellRunResult> {
    const spec = this.resolve(request)
    const startedAt = Date.now()

    // 若启动前已经被 abort，直接返回 aborted=true, timedOut=false，避免无谓拉起子进程。
    if (request.signal?.aborted) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutLossy: false,
        stderrLossy: false,
        timedOut: false,
        aborted: true,
        durationMs: Date.now() - startedAt,
        sandbox: spec.sandbox,
      }
    }

    const handle = this.subprocess.spawn({
      command: spec.shellPath,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
      dshEnv: spec.dshEnv,
      maxOutputWindowBytes: request.maxOutputWindowBytes,
    })

    const deadline = createFusedDeadline(spec.timeoutMs, request.signal, () => {
      handle.terminate('SIGTERM')
    })

    try {
      const exit = await handle.waitForExit()
      const cause = deadline.getCause()
      const stdoutChunk = handle.stdout.readFrom(0)
      const stderrChunk = handle.stderr.readFrom(0)

      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        stdout: stdoutChunk.text,
        stderr: stderrChunk.text,
        stdoutLossy: stdoutChunk.lossy,
        stderrLossy: stderrChunk.lossy,
        timedOut: cause === 'timeout',
        aborted: cause === 'abort',
        durationMs: Date.now() - startedAt,
        sandbox: spec.sandbox,
      }
    } finally {
      deadline.dispose()
    }
  }

  /** 后台启动 Shell 命令并立即返回句柄，支持增量偏移量读取与随时停止。 */
  start(request: ShellExecRequest): ShellBackgroundHandle {
    const spec = this.resolve(request)
    const startedAt = Date.now()
    const subprocess = this.subprocess.spawn({
      command: spec.shellPath,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
      dshEnv: spec.dshEnv,
      maxOutputWindowBytes: request.maxOutputWindowBytes,
    })

    return {
      spec,
      subprocess,
      startedAt,
      readStdout: (fromByte = 0) => subprocess.stdout.readFrom(fromByte),
      readStderr: (fromByte = 0) => subprocess.stderr.readFrom(fromByte),
      stop: (signal = 'SIGTERM') => subprocess.terminate(signal),
      waitForExit: async () => {
        const res = await subprocess.waitForExit()
        return { exitCode: res.exitCode, signal: res.signal }
      },
    }
  }
}

function pickDefaultShell(): string {
  if (fs.existsSync('/bin/bash')) return '/bin/bash'
  if (fs.existsSync('/bin/sh')) return '/bin/sh'
  return process.env.SHELL ?? '/bin/sh'
}

// ---------------------------------------------------------------------------
// TerminalSessionService (ctx.terminals)
// ---------------------------------------------------------------------------

/** 终端 `startSend()` 结束等待的原因。 */
export type TerminalWaitReason = 'stdin_read' | 'inferred_idle' | 'timeout' | 'session_exit'

/** 终端服务强类型错误。 */
export class TerminalError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'OWNER_MISMATCH' | 'SESSION_BUSY' | 'SESSION_EXITED',
    message: string,
  ) {
    super(message)
    this.name = 'TerminalError'
  }
}

/** `TerminalSessionService.create()` 选项。 */
export interface CreateTerminalOptions {
  /** 拥有该终端会话的精确 Agent ID。 */
  ownerAgentId: string
  /** 可选自定义终端 ID。 */
  id?: string
  /** 启动的命令（默认交互式 `/bin/sh`）。 */
  command?: string
  args?: string[]
  cwd?: string
  env?: EnvPatch
  /** 有界滚动缓冲区大小（字符/字节估算，默认 128 KiB）。 */
  maxScrollbackBytes?: number
}

/** `startSend()` 返回结果。 */
export interface TerminalSendResult {
  terminalId: TerminalSessionId
  waitReason: TerminalWaitReason
  output: string
  fromByte: number
  nextByte: number
  lossy: boolean
  exited: boolean
  exitCode: number | null
}

/** 终端滚动缓冲区读出结果。 */
export interface TerminalReadPage {
  terminalId: TerminalSessionId
  text: string
  fromByte: number
  nextByte: number
  totalBytes: number
  windowStart: number
  lossy: boolean
  hasMore: boolean
  exited: boolean
}

interface TerminalSessionEntry {
  id: TerminalSessionId
  ownerAgentId: string
  handle: SubprocessHandle
  stdout: SubprocessOutputReader
  stderr: SubprocessOutputReader
  sending: boolean
  exited: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

/**
 * 持久化交互终端会话服务（`ctx.terminals`）。
 *
 * 强制安全不变量：
 * - 精确 Agent 所有权授权：任何 `startSend` / `read` / `signal` / `kill`
 *   都必须校验 `ownerAgentId === session.ownerAgentId`。
 * - 独占发送：同一个终端同一时刻只允许一个 `startSend()` 处于活跃状态。
 * - 自动清理：当 owner Agent 销毁时调用 `disposeOwner(ownerAgentId)` 终止全部关联终端。
 */
export class TerminalSessionService {
  private readonly subprocess: LocalSubprocessService
  private readonly sessions = new Map<TerminalSessionId, TerminalSessionEntry>()

  constructor(subprocess = new LocalSubprocessService()) {
    this.subprocess = subprocess
  }

  /** 创建并启动一个新的持久化终端会话。 */
  create(options: CreateTerminalOptions): TerminalSessionId {
    const id = asTerminalSessionId(options.id ?? `term-${randomUUID().slice(0, 8)}`)
    const shell = options.command ?? pickDefaultShell()
    const handle = this.subprocess.spawn({
      command: shell,
      args: options.args ?? [],
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
      keepStdinOpen: true,
      maxOutputWindowBytes: options.maxScrollbackBytes ?? 128 * 1024,
    })

    const entry: TerminalSessionEntry = {
      id,
      ownerAgentId: options.ownerAgentId,
      handle,
      stdout: handle.stdout,
      stderr: handle.stderr,
      sending: false,
      exited: false,
      exitCode: null,
      signal: null,
    }

    this.sessions.set(id, entry)
    void handle.waitForExit().then((res) => {
      entry.exited = true
      entry.exitCode = res.exitCode
      entry.signal = res.signal
    })

    return id
  }

  private getAuthorized(id: TerminalSessionId, ownerAgentId: string): TerminalSessionEntry {
    const entry = this.sessions.get(id)
    if (!entry) {
      throw new TerminalError('NOT_FOUND', `终端会话不存在: ${id}`)
    }
    if (entry.ownerAgentId !== ownerAgentId) {
      throw new TerminalError(
        'OWNER_MISMATCH',
        `拒绝访问终端 ${id}: 请求方 ${ownerAgentId} 不是所有者 ${entry.ownerAgentId}`,
      )
    }
    return entry
  }

  /**
   * 独占发送输入到终端，并在满足以下任一条件时结束等待：
   * - `'stdin_read'`：检测到输出末尾包含交互式提示符（如 `$ ` / `> ` / `? ` / `: `）。
   * - `'inferred_idle'`：输出静默超过 `idleMs`。
   * - `'timeout'`：总等待时间超过 `timeoutMs`。
   * - `'session_exit'`：子进程已退出。
   */
  async startSend(
    id: TerminalSessionId,
    ownerAgentId: string,
    input: string,
    options?: {
      idleMs?: number
      timeoutMs?: number
      promptPattern?: RegExp
    },
  ): Promise<TerminalSendResult> {
    const entry = this.getAuthorized(id, ownerAgentId)
    if (entry.exited) {
      throw new TerminalError('SESSION_EXITED', `终端会话已退出: ${id}`)
    }
    if (entry.sending) {
      throw new TerminalError('SESSION_BUSY', `终端会话正在处理上一个 startSend 请求: ${id}`)
    }

    entry.sending = true
    const fromByte = entry.stdout.totalBytes
    const idleMs = options?.idleMs ?? 120
    const timeoutMs = options?.timeoutMs ?? 5_000
    const promptPattern = options?.promptPattern ?? /(?:[$#>:]\s*)$/

    try {
      const ok = entry.handle.writeStdin(input)
      if (!ok && entry.exited) {
        return {
          terminalId: id,
          waitReason: 'session_exit',
          output: '',
          fromByte,
          nextByte: entry.stdout.totalBytes,
          lossy: false,
          exited: true,
          exitCode: entry.exitCode,
        }
      }

      const startedAt = Date.now()
      let lastSeenBytes = fromByte
      let lastChangeAt = startedAt
      let waitReason: TerminalWaitReason = 'timeout'

      while (true) {
        await sleep(15)
        const now = Date.now()
        const chunk = entry.stdout.readFrom(fromByte)

        if (entry.exited) {
          waitReason = 'session_exit'
          break
        }
        if (chunk.totalBytes !== lastSeenBytes) {
          lastSeenBytes = chunk.totalBytes
          lastChangeAt = now
          if (promptPattern.test(chunk.text)) {
            waitReason = 'stdin_read'
            break
          }
        } else if (now - lastChangeAt >= idleMs && chunk.totalBytes > fromByte) {
          waitReason = 'inferred_idle'
          break
        }

        if (now - startedAt >= timeoutMs) {
          waitReason = 'timeout'
          break
        }
      }

      const finalChunk = entry.stdout.readFrom(fromByte)
      return {
        terminalId: id,
        waitReason,
        output: finalChunk.text,
        fromByte,
        nextByte: finalChunk.nextByte,
        lossy: finalChunk.lossy,
        exited: entry.exited,
        exitCode: entry.exitCode,
      }
    } finally {
      entry.sending = false
    }
  }

  /** 分页读取终端的有界滚动缓冲区。 */
  read(id: TerminalSessionId, ownerAgentId: string, fromByte = 0, limitBytes = 4096): TerminalReadPage {
    const entry = this.getAuthorized(id, ownerAgentId)
    const chunk = entry.stdout.readFrom(fromByte)
    const limited = chunk.data.subarray(0, Math.max(0, limitBytes))
    const effectiveStart = Math.max(fromByte, chunk.windowStart)
    const nextByte = effectiveStart + limited.length

    return {
      terminalId: id,
      text: limited.toString('utf8'),
      fromByte: Math.max(0, fromByte),
      nextByte,
      totalBytes: chunk.totalBytes,
      windowStart: chunk.windowStart,
      lossy: chunk.lossy,
      hasMore: nextByte < chunk.totalBytes,
      exited: entry.exited,
    }
  }

  /** 向终端进程发送 POSIX 信号。 */
  signal(id: TerminalSessionId, ownerAgentId: string, sig: NodeJS.Signals): boolean {
    const entry = this.getAuthorized(id, ownerAgentId)
    return entry.handle.terminate(sig)
  }

  /** 强杀终端会话并从注册表中移除。 */
  kill(id: TerminalSessionId, ownerAgentId: string): boolean {
    const entry = this.getAuthorized(id, ownerAgentId)
    const killed = entry.handle.terminate('SIGKILL')
    entry.exited = true
    this.sessions.delete(id)
    return killed
  }

  /** 自动清理指定 Agent 名下的全部终端会话。 */
  disposeOwner(ownerAgentId: string): number {
    let count = 0
    for (const [id, entry] of [...this.sessions.entries()]) {
      if (entry.ownerAgentId === ownerAgentId) {
        entry.handle.terminate('SIGKILL')
        entry.exited = true
        this.sessions.delete(id)
        count += 1
      }
    }
    return count
  }

  /** 列出指定 owner 的活跃终端 ID。 */
  listByOwner(ownerAgentId: string): TerminalSessionId[] {
    const out: TerminalSessionId[] = []
    for (const entry of this.sessions.values()) {
      if (entry.ownerAgentId === ownerAgentId) out.push(entry.id)
    }
    return out
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

// ---------------------------------------------------------------------------
// JobService (ctx.jobs)
// ---------------------------------------------------------------------------

/** 后台任务快照。 */
export interface JobSnapshot {
  id: JobId
  command: string
  status: 'running' | 'exited' | 'stopped'
  exitCode: number | null
  signal: NodeJS.Signals | null
  startedAt: number
  endedAt?: number
}

/** `JobService.read()` 输出结果。 */
export interface JobReadResult {
  snapshot: JobSnapshot
  stdout: OutputReadChunk
  stderr: OutputReadChunk
}

interface JobEntry {
  id: JobId
  handle: ShellBackgroundHandle
  status: 'running' | 'exited' | 'stopped'
  exitCode: number | null
  signal: NodeJS.Signals | null
  endedAt?: number
}

/**
 * 后台作业管理服务（`ctx.jobs`）。
 */
export class JobService {
  private readonly shell: LocalShellExecutor
  private readonly jobs = new Map<JobId, JobEntry>()

  constructor(shell = new LocalShellExecutor()) {
    this.shell = shell
  }

  /** 启动一个新的后台作业并返回强类型 `JobId`。 */
  start(request: ShellExecRequest): JobId {
    const id = asJobId(`job-${randomUUID().slice(0, 8)}`)
    const handle = this.shell.start(request)
    const entry: JobEntry = {
      id,
      handle,
      status: 'running',
      exitCode: null,
      signal: null,
    }
    this.jobs.set(id, entry)

    void handle.waitForExit().then((res) => {
      entry.exitCode = res.exitCode
      entry.signal = res.signal
      entry.endedAt = Date.now()
      if (entry.status === 'running') {
        entry.status = 'exited'
      }
    })

    return id
  }

  /** 从指定字节偏移量非消费式读取作业的 stdout/stderr 与状态快照。 */
  read(jobId: JobId, stdoutFromByte = 0, stderrFromByte = 0): JobReadResult {
    const entry = this.jobs.get(jobId)
    if (!entry) {
      throw new Error(`后台作业不存在: ${jobId}`)
    }
    return {
      snapshot: this.toSnapshot(entry),
      stdout: entry.handle.readStdout(stdoutFromByte),
      stderr: entry.handle.readStderr(stderrFromByte),
    }
  }

  /** 列出全部或指定状态的后台作业快照。 */
  list(filter?: { status?: JobSnapshot['status'] }): JobSnapshot[] {
    const out: JobSnapshot[] = []
    for (const entry of this.jobs.values()) {
      if (filter?.status && entry.status !== filter.status) continue
      out.push(this.toSnapshot(entry))
    }
    return out
  }

  /** 请求停止指定后台作业。 */
  stop(jobId: JobId, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    const entry = this.jobs.get(jobId)
    if (!entry) {
      throw new Error(`后台作业不存在: ${jobId}`)
    }
    const stopped = entry.handle.stop(signal)
    if (stopped || entry.status === 'running') {
      entry.status = 'stopped'
      entry.endedAt = Date.now()
    }
    return stopped
  }

  private toSnapshot(entry: JobEntry): JobSnapshot {
    return {
      id: entry.id,
      command: entry.handle.spec.command,
      status: entry.status,
      exitCode: entry.exitCode,
      signal: entry.signal,
      startedAt: entry.handle.startedAt,
      endedAt: entry.endedAt,
    }
  }
}
```

<!-- END FULL-SOURCE:stage10-ex2-shell -->

---

## 前沿拓展

在真实桌面端或云端开发环境中，这一层还可以继续往两个方向演进：

- **真伪终端（PTY）与 OSC 提示符标记**：本讲的 `TerminalSessionService` 用标准管道演示了所有权隔离、独占发送和等待语义；生产级交互终端通常会接入 `node-pty` 分配真实 PTY，以支持全屏 TUI、ANSI 颜色与 `TIOCSWINSZ` 窗口缩放，并结合 Shell 集成协议（如 OSC 133 `CommandFinished` 序列）把基于正则猜测的 `'inferred_idle'` 升级成精确的命令边界通知。
- **跨会话进程组清理与 cgroup 回收**：当用户运行 `pnpm dev` 这类会派生多层孙进程的命令时，只向直接子进程发 `SIGTERM` 有时会留下孤儿端口占用进程。Linux/macOS 生产运行时通常会配合 `detached: true` 创建独立进程组（发送负 PID `-pid` 信号），或在 Linux 上借助 systemd scope / cgroup v2 实现整棵进程树的原子回收。
