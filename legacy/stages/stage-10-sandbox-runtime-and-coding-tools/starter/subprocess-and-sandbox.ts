/**
 * 阶段 10 练习骨架 1：子进程净化与沙箱策略/分类器（`TODO` 实现区）
 * 请参考 `capstone/subprocess-and-sandbox.ts` 与 `starter/starter.test.ts` 完成实现。
 */

export type EnvPatch = Record<string, string | undefined>

export interface OutputReadChunk {
  text: string
  data: Buffer
  nextByte: number
  totalBytes: number
  windowStart: number
  lossy: boolean
  spillPath?: string
}

export interface RunnerFailureRule {
  allowedExitCodes?: number[]
  informationalLines?: string[]
  fatalSignatures?: string[]
}

export interface SandboxPolicy {
  mode: string
  source: 'explicit' | 'parent' | 'session' | 'default'
  readableRoots: string[]
  writableRoots: string[]
  allowNetwork: boolean
  bypassSandbox: boolean
}

export interface ConfinedArgv {
  backend: 'seatbelt' | 'bwrap' | 'bypass'
  argv: string[]
  originalArgv: string[]
  sbplProfile?: string
  policy: SandboxPolicy
  denialSignatures: string[]
  runnerFailureRule?: RunnerFailureRule
}

export class SandboxUnavailableError extends Error {
  public readonly code = 'SANDBOX_UNAVAILABLE' as const
  constructor(message: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}

export function scrubbedParentEnv(
  _parentEnv: NodeJS.ProcessEnv = process.env,
  _explicitEnv?: EnvPatch,
  _dshEnv?: EnvPatch,
): Record<string, string> {
  // TODO: 剥离凭据环境变量与宿主 DSH_*，依次合并 explicitEnv 与 dshEnv，尊重 undefined 墓碑
  throw new Error('TODO: implement scrubbedParentEnv')
}

export class SubprocessOutputReader {
  constructor(_options?: { maxWindowBytes?: number; spillPath?: string }) {}

  append(_chunk: Buffer | string): void {
    // TODO: 追加数据并维护有界尾部窗口与可选溢写文件
    throw new Error('TODO: implement SubprocessOutputReader.append')
  }

  readFrom(_fromByte = 0): OutputReadChunk {
    // TODO: 非消费式按偏移量读取，并在发生裁剪时置位 lossy: true
    throw new Error('TODO: implement SubprocessOutputReader.readFrom')
  }
}

export function classifySandboxRunResult(
  _exitCode: number | null,
  _stderr: string,
  _confined: Pick<ConfinedArgv, 'denialSignatures' | 'runnerFailureRule'>,
): { kind: 'success' | 'runner_failure' | 'sandbox_denied' | 'command_error'; reason: string } {
  // TODO: 按 Postmortem 0004 顺序先检查 RunnerFailureRule，再检查 denialSignatures
  throw new Error('TODO: implement classifySandboxRunResult')
}
