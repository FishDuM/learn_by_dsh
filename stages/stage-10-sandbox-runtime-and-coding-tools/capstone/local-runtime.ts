/**
 * 阶段 10 统一本地运行时装配器（`createLocalStage10Runtime`）
 *
 * 将全部 10 项能力装配到一个清晰的上下文对象 `Stage10Context` 中：
 * - `ctx.subprocess`
 * - `ctx.sandboxPolicy`
 * - `ctx.sandbox`
 * - `ctx.shell`
 * - `ctx.terminals`
 * - `ctx.jobs`
 * - `ctx.lsp`（默认挂载 `TypeScriptCompilerLspProvider`）
 * - `ctx.attachments`
 * - `ctx.worktrees`
 * - `ctx.planMode`
 */

import * as path from 'node:path'
import {
  LocalAttachmentStore,
  LspService,
  TypeScriptCompilerLspProvider,
} from './lsp-and-attachments.ts'
import {
  JobService,
  LocalShellExecutor,
  TerminalSessionService,
} from './shell-and-terminals.ts'
import {
  LocalSandboxProvider,
  LocalSubprocessService,
  SandboxPolicyService,
  type LocalSandboxProviderOptions,
} from './subprocess-and-sandbox.ts'
import { PlanModeController, WorktreeService } from './worktrees-and-plan.ts'

export * from './subprocess-and-sandbox.ts'
export * from './shell-and-terminals.ts'
export * from './lsp-and-attachments.ts'
export * from './worktrees-and-plan.ts'

/** 阶段 10 完整运行时上下文。 */
export interface Stage10Context {
  readonly workspaceRoot: string
  readonly subprocess: LocalSubprocessService
  readonly sandboxPolicy: SandboxPolicyService
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly terminals: TerminalSessionService
  readonly jobs: JobService
  readonly lsp: LspService
  readonly tsLsp: TypeScriptCompilerLspProvider
  readonly attachments: LocalAttachmentStore
  readonly worktrees: WorktreeService
  readonly planMode: PlanModeController
  /** 释放终端会话与 TypeScript LanguageService 资源。 */
  dispose(ownerAgentId?: string): void
}

/** 阶段 10 运行时装配选项。 */
export interface CreateStage10RuntimeOptions {
  workspaceRoot: string
  attachmentRoot?: string
  defaultSandboxMode?: string
  sandboxOptions?: LocalSandboxProviderOptions
  initialTsFiles?: Record<string, string>
}

/**
 * 创建阶段 10 完整本地运行时上下文。
 */
export function createLocalStage10Runtime(options: CreateStage10RuntimeOptions): Stage10Context {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const subprocess = new LocalSubprocessService()
  const sandboxPolicy = new SandboxPolicyService({
    defaultMode: options.defaultSandboxMode ?? 'workspace-write',
    writableRoots: [workspaceRoot],
  })
  const sandbox = new LocalSandboxProvider(options.sandboxOptions)
  const shell = new LocalShellExecutor(subprocess)
  const terminals = new TerminalSessionService(subprocess)
  const jobs = new JobService(shell)

  const lsp = new LspService()
  const tsLsp = new TypeScriptCompilerLspProvider(options.initialTsFiles)
  lsp.registerProvider(tsLsp)

  const attachments = new LocalAttachmentStore({
    rootDir: options.attachmentRoot ?? path.join(workspaceRoot, '.dsh-attachments'),
  })

  const worktrees = new WorktreeService(workspaceRoot)
  const planMode = new PlanModeController()

  return {
    workspaceRoot,
    subprocess,
    sandboxPolicy,
    sandbox,
    shell,
    terminals,
    jobs,
    lsp,
    tsLsp,
    attachments,
    worktrees,
    planMode,
    dispose(ownerAgentId?: string): void {
      if (ownerAgentId) {
        terminals.disposeOwner(ownerAgentId)
      }
      tsLsp.dispose()
    },
  }
}
