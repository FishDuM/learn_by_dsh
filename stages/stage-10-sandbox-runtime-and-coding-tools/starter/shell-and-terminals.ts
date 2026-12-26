/**
 * 阶段 10 练习骨架 2：Shell 执行器、持久化终端与后台作业表（`TODO` 实现区）
 */

export type TerminalSessionId = string & { readonly __brand: 'TerminalSessionId' }
export type JobId = string & { readonly __brand: 'JobId' }
export type TerminalWaitReason = 'stdin_read' | 'inferred_idle' | 'timeout' | 'session_exit'

export interface ShellRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}

export class LocalShellExecutor {
  async run(_request: { command: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ShellRunResult> {
    // TODO: 使用融合截止时间保证 timedOut 与 aborted 严格互斥
    throw new Error('TODO: implement LocalShellExecutor.run')
  }
}

export class TerminalSessionService {
  create(_options: { ownerAgentId: string; command?: string }): TerminalSessionId {
    // TODO: 创建绑定精确 ownerAgentId 的持久化终端
    throw new Error('TODO: implement TerminalSessionService.create')
  }

  read(_id: TerminalSessionId, _ownerAgentId: string, _fromByte = 0, _limitBytes = 4096): { text: string } {
    // TODO: 校验 ownerAgentId 后分页读取滚动缓冲区
    throw new Error('TODO: implement TerminalSessionService.read')
  }
}
