/**
 * 进程组隔离、环境变量脱敏与防死锁命令执行器。
 *
 * 关键设计：
 * 1. `scrubParentEnv`: 剥离 `AWS_`、`OPENAI_`、`DEEPSEEK_`、`GITHUB_TOKEN` 等敏感前缀，
 *    仅保留安全基线变量与显式 allowlist。
 * 2. `detached: true` (POSIX): 使子进程成为新进程组组长（pgid === pid），
 *    从而在超时或取消时可通过 `process.kill(-pid, signal)` 一次性回收整棵进程树。
 * 3. 分离的 `stdout` / `stderr` 字节缓冲与 `maxOutputBytes` 上限，避免大输出 OOM 或管道阻塞。
 * 4. 超时与 `AbortSignal` 升级链路：`SIGTERM` -> 宽限期 -> `SIGKILL`。
 */

import { spawn } from 'node:child_process'

const DEFAULT_SECRET_PREFIXES = [
  'AWS_',
  'OPENAI_',
  'DEEPSEEK_',
  'ANTHROPIC_',
  'AZURE_OPENAI_',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'SLACK_TOKEN',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
] as const

const DEFAULT_SAFE_BASELINE_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'NODE_ENV',
] as const

export interface ScrubEnvOptions {
  /** 额外允许透传的变量名白名单（即使命中敏感前缀，显式 allowlist 仍会被保留）。 */
  allowlist?: readonly string[]
  /** 额外需要剔除的敏感变量名前缀。 */
  extraStripPrefixes?: readonly string[]
  /** 若设为 true，则仅保留安全基线 + allowlist；默认 false（在过滤敏感前缀后保留其余非敏感变量）。 */
  strictBaselineOnly?: boolean
  /** 强制覆盖注入到子进程中的环境变量。 */
  overrideEnv?: Readonly<Record<string, string>>
}

/**
 * 清洗父进程环境变量，防止模型或不可信子命令意外读取宿主密钥。
 */
export function scrubParentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: ScrubEnvOptions = {},
): Record<string, string> {
  const allowSet = new Set(options.allowlist ?? [])
  const baselineSet = new Set<string>(DEFAULT_SAFE_BASELINE_KEYS)
  const stripPrefixes = [...DEFAULT_SECRET_PREFIXES, ...(options.extraStripPrefixes ?? [])]
  const strictBaselineOnly = options.strictBaselineOnly ?? false

  const cleaned: Record<string, string> = {}

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue
    }
    if (allowSet.has(key)) {
      cleaned[key] = value
      continue
    }
    if (strictBaselineOnly && !baselineSet.has(key)) {
      continue
    }
    if (stripPrefixes.some((prefix) => key.startsWith(prefix))) {
      continue
    }
    cleaned[key] = value
  }

  if (options.overrideEnv) {
    for (const [key, value] of Object.entries(options.overrideEnv)) {
      cleaned[key] = value
    }
  }

  return cleaned
}

export interface RunProcessGroupOptions {
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  gracePeriodMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}

export interface RunProcessGroupResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
  timedOut: boolean
  aborted: boolean
  truncated: boolean
}

function sendGroupSignal(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) {
    return
  }
  try {
    // POSIX 下负 PID 表示向整个进程组发送信号
    process.kill(-pid, sig)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    // 进程组已退出（ESRCH）可安全忽略
    if (err.code !== 'ESRCH') {
      try {
        process.kill(pid, sig)
      } catch {
        // 忽略竞态退出
      }
    }
  }
}

/**
 * 在独立进程组中执行命令，并支持输出上限截断、超时升级强杀与 AbortSignal 取消。
 */
export function runCommandInProcessGroup(
  command: string,
  args: readonly string[] = [],
  options: RunProcessGroupOptions = {},
): Promise<RunProcessGroupResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const gracePeriodMs = options.gracePeriodMs ?? 500
  const maxOutputBytes = options.maxOutputBytes ?? 10 * 1024 * 1024

  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      timedOut: false,
      aborted: true,
      truncated: false,
    })
  }

  return new Promise<RunProcessGroupResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? scrubParentEnv(),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutLen = 0
    let stderrLen = 0
    let truncated = false
    let timedOut = false
    let aborted = false
    let killing = false
    let settled = false

    let timeoutTimer: NodeJS.Timeout | undefined
    let killEscalationTimer: NodeJS.Timeout | undefined

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      if (killEscalationTimer !== undefined) {
        clearTimeout(killEscalationTimer)
        killEscalationTimer = undefined
      }
    }

    const initiateTermination = (): void => {
      if (killing) {
        return
      }
      killing = true
      sendGroupSignal(child.pid, 'SIGTERM')
      killEscalationTimer = setTimeout(() => {
        sendGroupSignal(child.pid, 'SIGKILL')
      }, gracePeriodMs)
      killEscalationTimer.unref?.()
    }

    const onAbort = (): void => {
      aborted = true
      initiateTermination()
    }

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        initiateTermination()
      }, timeoutMs)
      timeoutTimer.unref?.()
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutLen >= maxOutputBytes) {
        truncated = true
        return
      }
      const remaining = maxOutputBytes - stdoutLen
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining))
        stdoutLen += remaining
        truncated = true
      } else {
        stdoutChunks.push(chunk)
        stdoutLen += chunk.length
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrLen >= maxOutputBytes) {
        truncated = true
        return
      }
      const remaining = maxOutputBytes - stderrLen
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining))
        stderrLen += remaining
        truncated = true
      } else {
        stderrChunks.push(chunk)
        stderrLen += chunk.length
      }
    })

    child.on('error', (err) => {
      if (settled) {
        return
      }
      settled = true
      clearTimers()
      options.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })

    child.on('close', (exitCode, signal) => {
      if (settled) {
        return
      }
      settled = true
      clearTimers()
      options.signal?.removeEventListener('abort', onAbort)
      // 若曾触发超时/取消，补发一次 SIGKILL 确保进程组内没有残留孙子进程
      if (killing) {
        sendGroupSignal(child.pid, 'SIGKILL')
      }
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        timedOut,
        aborted,
        truncated,
      })
    })
  })
}
