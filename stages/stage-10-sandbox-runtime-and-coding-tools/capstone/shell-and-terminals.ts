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
