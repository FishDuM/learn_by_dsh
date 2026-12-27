import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface SandboxPolicy {
  readonly workspaceRoot: string
  readonly readOnlyRoots?: readonly string[]
  readonly writableRoots?: readonly string[]
  readonly allowNetwork?: boolean
  readonly envAllowlist?: readonly string[]
}

export interface BuiltSandboxCommand {
  readonly platform: 'darwin' | 'linux'
  readonly binary: string
  readonly argv: readonly string[]
  readonly profile?: string
}

/**
 * 构建 macOS Seatbelt SBPL 策略文本。
 * 默认拒绝网络与未授权路径写入，仅放行工作区与显式声明的只读/可写目录。
 */
export function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const realRoot = safeRealpath(policy.workspaceRoot)
  const writable = [realRoot, ...(policy.writableRoots ?? []).map(safeRealpath)]
  const readOnly = (policy.readOnlyRoots ?? ['/usr', '/bin', '/System', '/Library', '/private/tmp']).map(
    safeRealpath,
  )

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow file-read-metadata)',
  ]

  for (const r of readOnly) {
    lines.push(`(allow file-read* (subpath "${escapeSbpl(r)}"))`)
  }
  for (const w of writable) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSbpl(w)}"))`)
  }

  if (policy.allowNetwork === true) {
    lines.push('(allow network*)')
  } else {
    lines.push('(deny network*)')
  }

  return lines.join('\n')
}

function escapeSbpl(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function safeRealpath(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function buildSeatbeltArgv(command: readonly string[], policy: SandboxPolicy): BuiltSandboxCommand {
  const profile = buildSeatbeltProfile(policy)
  return {
    platform: 'darwin',
    binary: '/usr/bin/sandbox-exec',
    argv: ['-p', profile, '--', ...command],
    profile,
  }
}

export function buildBwrapArgv(command: readonly string[], policy: SandboxPolicy): BuiltSandboxCommand {
  const realRoot = safeRealpath(policy.workspaceRoot)
  const argv: string[] = ['--die-with-parent', '--unshare-pid']
  if (policy.allowNetwork !== true) {
    argv.push('--unshare-net')
  }

  const readOnly = policy.readOnlyRoots ?? ['/usr', '/bin', '/lib', '/lib64']
  for (const r of readOnly) {
    argv.push('--ro-bind', r, r)
  }
  argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  argv.push('--bind', realRoot, realRoot)
  for (const w of policy.writableRoots ?? []) {
    const rw = safeRealpath(w)
    argv.push('--bind', rw, rw)
  }
  argv.push('--chdir', realRoot, '--', ...command)

  return {
    platform: 'linux',
    binary: 'bwrap',
    argv,
  }
}

export interface RunnerFailureRule {
  readonly name: string
  readonly code: 'RUNNER_ENOENT' | 'RUNNER_TIMEOUT' | 'RUNNER_SIGNAL' | 'RUNNER_PROFILE_INVALID' | 'RUNNER_INTERNAL_ERROR'
  readonly matches: (input: SandboxRunObservation) => boolean
}

export interface SandboxRunObservation {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly signal?: NodeJS.Signals | null
  readonly timedOut?: boolean
  readonly runnerErrorCode?: string
}

export type SandboxRunClassification =
  | { readonly kind: 'ok' }
  | { readonly kind: 'runner_failure'; readonly rule: string; readonly code: RunnerFailureRule['code']; readonly detail: string }
  | { readonly kind: 'policy_denial'; readonly signature: string; readonly detail: string }
  | { readonly kind: 'command_error'; readonly exitCode: number | null; readonly detail: string }

/**
 * Postmortem 0004：先检查运行器自身故障规则（RunnerFailureRule），再检查策略拒绝特征（denialSignatures）。
 * 否则 sandbox-exec 语法错误、bwrap 缺失或进程超时可能被 stderr 中的字样误判为策略拒绝。
 */
export const DEFAULT_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [
  {
    name: 'enoent',
    code: 'RUNNER_ENOENT',
    matches: (obs) => obs.runnerErrorCode === 'ENOENT' || /sandbox-exec:\s*.*No such file/i.test(obs.stderr),
  },
  {
    name: 'timeout',
    code: 'RUNNER_TIMEOUT',
    matches: (obs) => obs.timedOut === true,
  },
  {
    name: 'profile_invalid',
    code: 'RUNNER_PROFILE_INVALID',
    matches: (obs) =>
      /sandbox-exec:\s*(invalid|syntax|unbound variable|pattern)/i.test(obs.stderr) ||
      /bwrap:\s*(Unknown option|Failed to mount|Can't find source path)/i.test(obs.stderr),
  },
  {
    name: 'runner_signal',
    code: 'RUNNER_SIGNAL',
    matches: (obs) => obs.signal === 'SIGKILL' || obs.signal === 'SIGSEGV' || obs.signal === 'SIGABRT',
  },
]

export const DEFAULT_DENIAL_SIGNATURES: readonly RegExp[] = [
  /Operation not permitted/i,
  /Permission denied/i,
  /deny\s+file-(read|write)/i,
  /sandbox:\s*deny/i,
  /Read-only file system/i,
]

export function classifySandboxRunResult(
  obs: SandboxRunObservation,
  options?: {
    readonly runnerFailureRules?: readonly RunnerFailureRule[]
    readonly denialSignatures?: readonly RegExp[]
  },
): SandboxRunClassification {
  if (obs.exitCode === 0 && !obs.timedOut && !obs.signal && !obs.runnerErrorCode) {
    return { kind: 'ok' }
  }

  // 第一优先级：运行器自身故障（Postmortem 0004）
  const rules = options?.runnerFailureRules ?? DEFAULT_RUNNER_FAILURE_RULES
  for (const rule of rules) {
    if (rule.matches(obs)) {
      return {
        kind: 'runner_failure',
        rule: rule.name,
        code: rule.code,
        detail: obs.stderr.trim() || obs.runnerErrorCode || `signal=${obs.signal ?? 'none'}`,
      }
    }
  }

  // 第二优先级：沙箱策略拒绝特征
  const signatures = options?.denialSignatures ?? DEFAULT_DENIAL_SIGNATURES
  const combined = `${obs.stderr}\n${obs.stdout}`
  for (const sig of signatures) {
    if (sig.test(combined)) {
      return {
        kind: 'policy_denial',
        signature: sig.source,
        detail: obs.stderr.trim() || obs.stdout.trim(),
      }
    }
  }

  return {
    kind: 'command_error',
    exitCode: obs.exitCode,
    detail: obs.stderr.trim() || `命令以退出码 ${obs.exitCode ?? 'null'} 结束`,
  }
}

export interface LocalSandboxAvailability {
  readonly available: boolean
  readonly code?: 'SANDBOX_UNAVAILABLE'
  readonly platform: string
  readonly binary?: string
  readonly reason?: string
}

export class LocalSandboxProvider {
  private readonly platformOverride?: NodeJS.Platform
  private readonly binaryExists?: (binary: string) => boolean

  constructor(options?: {
    readonly platform?: NodeJS.Platform
    readonly binaryExists?: (binary: string) => boolean
  }) {
    this.platformOverride = options?.platform
    this.binaryExists = options?.binaryExists
  }

  private get platform(): NodeJS.Platform {
    return this.platformOverride ?? process.platform
  }

  private hasBinary(bin: string): boolean {
    if (this.binaryExists) return this.binaryExists(bin)
    if (path.isAbsolute(bin)) return fs.existsSync(bin)
    const probe = spawnSync('which', [bin], { stdio: 'ignore' })
    return probe.status === 0
  }

  public checkAvailability(): LocalSandboxAvailability {
    if (this.platform === 'darwin') {
      const bin = '/usr/bin/sandbox-exec'
      if (this.hasBinary(bin)) {
        return { available: true, platform: 'darwin', binary: bin }
      }
      return {
        available: false,
        code: 'SANDBOX_UNAVAILABLE',
        platform: 'darwin',
        binary: bin,
        reason: '未找到 macOS Seatbelt 可执行文件 /usr/bin/sandbox-exec',
      }
    }

    if (this.platform === 'linux') {
      const bin = 'bwrap'
      if (this.hasBinary(bin)) {
        return { available: true, platform: 'linux', binary: bin }
      }
      return {
        available: false,
        code: 'SANDBOX_UNAVAILABLE',
        platform: 'linux',
        binary: bin,
        reason: '未找到 Linux bubblewrap (bwrap)，按 fail-closed 策略拒绝无沙箱降级',
      }
    }

    return {
      available: false,
      code: 'SANDBOX_UNAVAILABLE',
      platform: this.platform,
      reason: `当前平台 "${this.platform}" 无受支持的本地沙箱后端，按 fail-closed 策略拒绝执行`,
    }
  }

  public buildCommand(command: readonly string[], policy: SandboxPolicy):
    | { readonly ok: true; readonly spec: BuiltSandboxCommand }
    | { readonly ok: false; readonly code: 'SANDBOX_UNAVAILABLE'; readonly reason: string } {
    const avail = this.checkAvailability()
    if (!avail.available) {
      return {
        ok: false,
        code: 'SANDBOX_UNAVAILABLE',
        reason: avail.reason ?? '本地沙箱不可用',
      }
    }

    const spec =
      this.platform === 'darwin'
        ? buildSeatbeltArgv(command, policy)
        : buildBwrapArgv(command, policy)
    return { ok: true, spec }
  }
}
