/**
 * 阶段 12 大作业核心：统一可运行的 my-dsh 运行时（unified-runtime.ts）
 *
 * 本模块将阶段 1–11 的所有核心子系统真正焊接到同一个 `MiniContext` 根宿主中：
 * - Stage 1: `MiniContext` 插件微内核（统一生命周期、依赖注入与可逆副作用回收）
 * - Stage 9: `composeProfileConfig` / `dumpComposedConfig`、`ProductionSessionStore`（gzip 落盘）、
 *            `SessionProjectionRegistry`、`DeepSeekLlmApiExtensionRegistry`
 * - Stage 2: `createSessionPlugin`（不可变事件溯源日志，并实时镜像到 Stage 9 gzip 持久化）
 * - Stage 3: `createLlmRuntimePlugin` + `createLlmRetryPlugin`（支持真实 OpenAI/DeepSeek SSE 与智能 Mock）
 * - Stage 4: `createToolRegistryPlugin`、`createApprovalPolicyPlugin`、`createSpillPolicyPlugin`、
 *            `createWorkspaceToolsPlugin`（含 `.env*` 单调安全红线与 Read-Before-Edit）
 * - Stage 10: `createLocalRuntimeToolsPlugin`（封装沙箱、Shell、真实 TypeScript Compiler LSP、Plan 模式、Worktree）
 * - Stage 5: `createSystemPromptPlugin` + `createAgentLoopPlugin`（ReAct 循环与 KV-Cache 友好提示词）
 * - Stage 6: `createSkillsPlugin` + 可选 Loopback `createMcpPlugin`
 * - Stage 7: `createCompactionPlugin` + `createGoalPlugin` + `createSubagentPlugin` + `createAgentTeamPlugin`
 * - Stage 11: `StatefulPtcRuntime`、`ScheduleService`、`WebhookRuntime`、`TypertRegistry`、`TypertGateway`、
 *             `SessionReferenceManager`、`SessionReadStateStore`、`SlotRegistry`、
 *             独立双视图 `buildChatView` / `buildTrajectoryView` 以及内嵌纸墨风 Web Studio HTTP 服务。
 */

import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  MiniContext,
  type Disposer,
  type PluginDefinition,
} from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  createSessionPlugin,
  type Session,
  type SessionEvent,
  type SessionEventMap,
  type SessionService,
  type ToolCallBlock,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  type LlmRequest,
  type LlmRuntime,
  type MockResponder,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import {
  createApprovalPolicyPlugin,
  type ApprovalChoice,
} from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import {
  createToolRegistryPlugin,
  defineTool,
  type ToolExecutionEnvelope,
  type ToolRegistry,
} from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import {
  createAgentLoopPlugin,
  type AgentHandle,
  type AgentLoopService,
  type MiniAgent,
} from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import {
  createSystemPromptPlugin,
  type SystemPromptService,
} from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  LoopbackMcpTransport,
  createMcpPlugin,
  type McpClientManager,
} from '../../stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts'
import { createSampleMcpHandler } from '../../stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts'
import {
  InMemorySkillProvider,
  createSkillsPlugin,
  type SkillRegistry,
} from '../../stage-06-skills-mcp-ptc/capstone/skills-registry.ts'
import { createAgentTeamPlugin } from '../../stage-07-teams-and-goals/capstone/agent-team.ts'
import { createCompactionPlugin } from '../../stage-07-teams-and-goals/capstone/compaction.ts'
import { createGoalPlugin } from '../../stage-07-teams-and-goals/capstone/goal-engine.ts'
import { createSubagentPlugin } from '../../stage-07-teams-and-goals/capstone/subagent.ts'
import {
  composeProfileConfig,
  dumpComposedConfig,
  type ComposedProfileConfig,
  type DshBundleConfig,
  type DshProfileConfig,
  type YamlObject,
} from '../../stage-09-boot-storage-and-wire/capstone/config-loader.ts'
import {
  ProductionSessionStore,
  asSessionId,
  generationFileName,
  type ProductionSessionEvent,
  type SessionHandle,
} from '../../stage-09-boot-storage-and-wire/capstone/production-persistence.ts'
import {
  SessionProjectionRegistry,
  type ProjectableSession,
  type ProjectionSnapshot,
} from '../../stage-09-boot-storage-and-wire/capstone/session-projections.ts'
import { DeepSeekLlmApiExtensionRegistry } from '../../stage-09-boot-storage-and-wire/capstone/wire-extensions.ts'
import { TypeScriptCompilerLspProvider } from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts'
import { LocalShellExecutor } from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts'
import {
  LocalSandboxProvider,
  LocalSubprocessService,
  SandboxPolicyService,
} from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts'
import {
  PlanModeController,
  WorktreeService,
  type PlanModeValue,
} from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts'
import {
  ScheduleService,
  WebhookRuntime,
} from '../../stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  type ChatViewModel,
  type DshProfileName,
  type RawSessionLogEntry,
  type TrajectoryViewModel,
} from '../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import { StatefulPtcRuntime } from '../../stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts'
import {
  SessionReadStateStore,
  SessionReferenceManager,
  TypertGateway,
  TypertRegistry,
} from '../../stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts'

// ===================== 1. 公共类型契约 =====================

/** 12 层统一运行时生命周期跟踪事件（用于端到端可观测排障） */
export interface TraceEvent {
  readonly index: number
  readonly layer:
    | 'stage-01-kernel'
    | 'stage-02-session'
    | 'stage-03-llm'
    | 'stage-04-tools'
    | 'stage-05-agent-loop'
    | 'stage-06-skills-mcp'
    | 'stage-07-goals-team'
    | 'stage-09-boot-storage'
    | 'stage-10-local-runtime'
    | 'stage-11-protocols-ui'
    | 'stage-12-extension'
  readonly stage: string
  readonly message: string
  readonly timestamp: number
  readonly data?: Record<string, unknown>
}

/** 斜杠命令执行结果 */
export interface SlashCommandResult {
  readonly handled: boolean
  readonly command: string
  readonly output: string
  readonly data?: unknown
}

/** 斜杠命令处理器签名 */
export type SlashCommandHandler = (
  args: string,
  runtimeCtx: { session: Session; trace: (layer: TraceEvent['layer'], stage: string, message: string, data?: Record<string, unknown>) => void },
) => Promise<SlashCommandResult | string> | SlashCommandResult | string

/** 斜杠命令注册中心服务（供第三方插件通过 `ctx.getService('slashCommands')` 挂载命令） */
export class SlashCommandRegistry {
  private readonly handlers = new Map<string, SlashCommandHandler>()

  register(name: string, handler: SlashCommandHandler): Disposer {
    const normalized = name.startsWith('/') ? name.slice(1).toLowerCase() : name.toLowerCase()
    this.handlers.set(normalized, handler)
    return () => {
      if (this.handlers.get(normalized) === handler) {
        this.handlers.delete(normalized)
      }
    }
  }

  has(name: string): boolean {
    const normalized = name.startsWith('/') ? name.slice(1).toLowerCase() : name.toLowerCase()
    return this.handlers.has(normalized)
  }

  list(): string[] {
    return [...this.handlers.keys()].sort().map((k) => `/${k}`)
  }

  async execute(
    input: string,
    runtimeCtx: { session: Session; trace: (layer: TraceEvent['layer'], stage: string, message: string, data?: Record<string, unknown>) => void },
  ): Promise<SlashCommandResult> {
    const trimmed = input.trim()
    if (!trimmed.startsWith('/')) {
      return { handled: false, command: trimmed, output: '不是有效的斜杠命令' }
    }
    const spaceIdx = trimmed.indexOf(' ')
    const rawCmd = spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)
    const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()
    const key = rawCmd.toLowerCase()
    const handler = this.handlers.get(key)
    if (!handler) {
      return {
        handled: false,
        command: `/${key}`,
        output: `未注册的斜杠命令: /${key}。可用命令: ${this.list().join(', ') || '(无)'}`,
      }
    }
    const result = await handler(args, runtimeCtx)
    if (typeof result === 'string') {
      return { handled: true, command: `/${key}`, output: result }
    }
    return result
  }
}

/** 统一 `my-dsh` 运行时启动配置 */
export interface UnifiedDshOptions {
  /** 运行画像（复用 Stage 11 的 5 种官方 Profile） */
  readonly profile?: DshProfileName
  /** 工作区根目录（用于 Stage 4 文件工具、Stage 10 Shell/LSP/Worktree） */
  readonly workspaceDir?: string
  /** gzip 会话持久化根目录（默认临时目录） */
  readonly persistDir?: string
  /** Spill 溢写目录（默认 `<persistDir>/spills`） */
  readonly spillDir?: string
  /** 主会话 ID（默认 `'unified-main'`） */
  readonly sessionId?: string
  /** 若提供真实 API Key，则切换为 `OpenAICompatibleAdapter` */
  readonly apiKey?: string
  /** 自定义 OpenAI 兼容接口地址 */
  readonly baseUrl?: string
  /** 模型名（默认 `'mock-dsh-v1'` 或 `'deepseek-chat'`） */
  readonly model?: string
  /** 分层覆盖补丁（YAML 字符串或对象） */
  readonly patchYaml?: string | YamlObject
  /** 是否挂载 Stage 6 Loopback MCP 示例服务（默认 `true`） */
  readonly enableMcpLoopback?: boolean
  /** 审批决策回调（默认自动 `allow-session`，测试可自定义拒绝） */
  readonly approvalHandler?: (env: Readonly<ToolExecutionEnvelope>, reason: string) => Promise<ApprovalChoice> | ApprovalChoice
  /** 自定义 Mock 剧本（仅在未提供 `apiKey` 时生效） */
  readonly mockResponder?: MockResponder
  /** 初始 Plan 模式（默认 `'off'`） */
  readonly initialPlanMode?: PlanModeValue
  /** 额外在启动阶段挂载的扩展插件列表 */
  readonly extensions?: readonly PluginDefinition[]
}

/** `runPrompt()` 返回的完整结构化结果 */
export interface RunPromptResult {
  readonly reply: string
  readonly turn: number
  readonly trace: TraceEvent[]
  readonly chatView: ChatViewModel
  readonly trajectoryView: TrajectoryViewModel
  readonly persistedPath: string
  readonly unreadCount: number
  readonly projections: ProjectionSnapshot
}

/** `/api/state` 与 `getState()` 返回的运行时全景快照 */
export interface UnifiedRuntimeState {
  readonly profile: DshProfileName
  readonly sessionId: string
  readonly planMode: PlanModeValue
  readonly persistedPath: string
  readonly unreadCount: number
  readonly eventCount: number
  readonly services: string[]
  readonly slashCommands: string[]
  readonly chatView: ChatViewModel
  readonly trajectoryView: TrajectoryViewModel
  readonly slots: Record<string, unknown[]>
  readonly projections: ProjectionSnapshot
  readonly traceCount: number
}

/** 统一 `my-dsh` 运行时实例句柄 */
export interface UnifiedDshInstance {
  readonly ctx: MiniContext
  readonly profile: DshProfileName
  readonly composedConfig: ComposedProfileConfig
  readonly sessionId: string
  readonly session: Session
  readonly agent: MiniAgent
  readonly persistence: ProductionSessionStore
  readonly projections: SessionProjectionRegistry
  readonly wireExtensions: DeepSeekLlmApiExtensionRegistry
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly lsp: TypeScriptCompilerLspProvider
  readonly planMode: PlanModeController
  readonly worktrees: WorktreeService
  readonly ptc: StatefulPtcRuntime
  readonly schedules: ScheduleService
  readonly webhooks: WebhookRuntime
  readonly typertRegistry: TypertRegistry
  readonly typertGateway: TypertGateway
  readonly sessionRefs: SessionReferenceManager
  readonly readStates: SessionReadStateStore
  readonly slots: SlotRegistry
  readonly slashCommands: SlashCommandRegistry
  readonly trace: TraceEvent[]
  dumpConfig(): string
  useExtension(plugin: PluginDefinition): Disposer
  registerSlashCommand(name: string, handler: SlashCommandHandler): Disposer
  executeSlashCommand(input: string): Promise<SlashCommandResult>
  runPrompt(prompt: string): Promise<RunPromptResult>
  reloadPersistedSession(sessionId?: string): Promise<ProductionSessionEvent[]>
  getState(): UnifiedRuntimeState
  startWebServer(port?: number, host?: string): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

// ===================== 2. Stage 10 本地运行时工具插件 =====================

export interface LocalRuntimePluginOptions {
  readonly workspaceDir: string
  readonly sessionId: string
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly lsp: TypeScriptCompilerLspProvider
  readonly planMode: PlanModeController
  readonly worktrees: WorktreeService
  readonly recordTrace: (
    layer: TraceEvent['layer'],
    stage: string,
    message: string,
    data?: Record<string, unknown>,
  ) => void
}

/** 需要被 Plan 模式只读策略拦截的写/副作用工具集合 */
const PLAN_MODE_MUTATING_TOOLS = new Set([
  'ws_edit',
  'run_shell',
  'record_review_finding',
])

/**
 * 将 Stage 10 核心服务（沙箱、Shell、真实 TS Compiler LSP、Plan 模式、Worktree）
 * 封装为标准的 Stage 1 `MiniContext` 插件，并把受守卫的工具注册进 Stage 4 `ToolRegistry`。
 */
export function createLocalRuntimeToolsPlugin(options: LocalRuntimePluginOptions): PluginDefinition {
  const { workspaceDir, sessionId, sandbox, shell, lsp, planMode, worktrees, recordTrace } = options

  return {
    name: 'stage-10-local-runtime-tools',
    inject: ['tools', 'systemPrompt'],
    provides: ['sandbox', 'shell', 'lsp', 'planMode', 'worktrees'],
    apply(ctx: MiniContext) {
      // 1. 将 Stage 10 核心能力正式暴露为 MiniContext 服务，供其他插件依赖注入
      ctx.provide('sandbox', sandbox)
      ctx.provide('shell', shell)
      ctx.provide('lsp', lsp)
      ctx.provide('planMode', planMode)
      ctx.provide('worktrees', worktrees)

      const tools = ctx.getService<ToolRegistry>('tools')
      const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')

      // 2. Plan 模式静态政策段（固定 order: 50，保护 KV-Cache）
      systemPrompt.section({
        name: 'plan:policy',
        order: 50,
        text: () => planMode.buildPolicySection(sessionId).content,
      })

      // 3. 在 Stage 4 tools/pre-execute 瀑布流前置挂载 Plan 模式只读守卫
      ctx.on(
        'tools/pre-execute',
        (env: ToolExecutionEnvelope, next: () => unknown) => {
          if (planMode.get(sessionId) === 'plan' && PLAN_MODE_MUTATING_TOOLS.has(env.name)) {
            recordTrace('stage-10-local-runtime', 'plan-mode-deny', `Plan 只读模式拦截变更工具: ${env.name}`)
            return {
              action: 'deny' as const,
              reason: `Plan 模式只读保护：当前禁止执行变更工具 "${env.name}"，请先切换为 off 或提交计划审批`,
            }
          }
          return next()
        },
        { prepend: true },
      )

      // 4. 注册受守卫的 `run_shell` 工具（复用 Stage 10 LocalShellExecutor + 环境变量净化）
      tools.register(
        defineTool<{ command: string; timeoutMs?: number }>({
          name: 'run_shell',
          description: '在受环境变量净化的本地 Shell 中执行命令（受 Plan 模式与审批策略约束）',
          parameters: {
            command: { type: 'string', description: '要执行的 Shell 命令', required: true },
            timeoutMs: { type: 'integer', description: '超时毫秒数，默认 5000' },
          },
          isConcurrencySafe: false,
          timeoutMs: 10_000,
          async execute(args) {
            recordTrace('stage-10-local-runtime', 'run_shell', `执行 Shell: ${args.command}`)
            const res = await shell.run({
              command: args.command,
              cwd: workspaceDir,
              timeoutMs: args.timeoutMs ?? 5000,
            })
            return {
              exitCode: res.exitCode,
              stdout: res.stdout.trim(),
              stderr: res.stderr.trim(),
              timedOut: res.timedOut,
              aborted: res.aborted,
              durationMs: res.durationMs,
            }
          },
        }),
      )

      // 5. 注册真实 TypeScript Compiler API 语义诊断工具 `ts_diagnostics`
      tools.register(
        defineTool<{ filePath: string; code?: string }>({
          name: 'ts_diagnostics',
          description: '使用真实 TypeScript LanguageService 对指定文件或代码片段执行语义诊断（只读并发安全）',
          parameters: {
            filePath: { type: 'string', description: '相对或绝对 TypeScript 文件路径', required: true },
            code: { type: 'string', description: '可选：待直接诊断的内存 TypeScript 源码' },
          },
          isConcurrencySafe: true,
          timeoutMs: 8000,
          async execute(args) {
            const fullPath = path.resolve(workspaceDir, args.filePath)
            if (args.code !== undefined) {
              lsp.updateFile(fullPath, args.code)
            } else if (!fs.existsSync(fullPath)) {
              return { filePath: args.filePath, diagnostics: [], note: '文件不存在，未执行诊断' }
            }
            const diagnostics = lsp.getDiagnostics(fullPath)
            recordTrace('stage-10-local-runtime', 'ts_diagnostics', `TS 诊断完成: ${args.filePath}`, {
              count: diagnostics.length,
            })
            return {
              filePath: args.filePath,
              diagnosticCount: diagnostics.length,
              diagnostics,
            }
          },
        }),
      )

      // 6. 注册 `plan_mode` 工具（查询/切换/退出审批）
      tools.register(
        defineTool<{ action: 'get' | 'set' | 'exit'; mode?: PlanModeValue; planMarkdown?: string }>({
          name: 'plan_mode',
          description: '查询或切换 Plan 只读规划模式，或提交以 # 开头的 Markdown 计划文档',
          parameters: {
            action: { type: 'string', enum: ['get', 'set', 'exit'], required: true },
            mode: { type: 'string', enum: ['off', 'plan'] },
            planMarkdown: { type: 'string' },
          },
          isConcurrencySafe: false,
          async execute(args) {
            if (args.action === 'get') {
              return { mode: planMode.get(sessionId), pending: planMode.getPending(sessionId) }
            }
            if (args.action === 'set') {
              const target = args.mode ?? 'plan'
              const status = planMode.set(sessionId, target)
              return { mode: planMode.get(sessionId), status }
            }
            return planMode.exitPlanMode(sessionId, args.planMarkdown ?? '', { action: 'approve' })
          },
        }),
      )
    },
  }
}

// ===================== 3. Profile 默认配置构建与智能 Mock =====================

/** 各 Profile 对应的 Stage 9 Bundle 声明 */
const PROFILE_BUNDLES: Record<DshProfileName, DshBundleConfig[]> = {
  web: [
    {
      name: 'core',
      defaults: { surface: 'web', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
    {
      name: 'web-studio',
      defaults: { web: { host: '127.0.0.1', port: 0, views: ['ui-chat', 'ui-trajectory'] } },
      plugins: [{ name: 'ui-slots' }, { name: 'typert-gateway' }],
    },
  ],
  cli: [
    {
      name: 'core',
      defaults: { surface: 'cli', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
  ],
  desktop: [
    {
      name: 'core',
      defaults: { surface: 'desktop', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
    {
      name: 'desktop-host',
      defaults: { desktop: { isolatedProfile: true, ipc: 'node-ipc' } },
      plugins: [{ name: 'ui-slots' }, { name: 'typert-gateway' }],
    },
  ],
  sdk: [
    {
      name: 'core',
      defaults: { surface: 'sdk', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
  ],
  'sdk-minimal': [
    {
      name: 'minimal',
      defaults: { surface: 'sdk-minimal', persistence: { format: 'v2-gzip' }, features: { ptc: false, mcp: false } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }],
    },
  ],
}

/** 根据最后一条用户消息生成确定性的多步工具调用剧本 */
function createDefaultSmartMockResponder(): MockResponder {
  const stepTracker = new Map<string, number>()

  return (request: LlmRequest): MockScriptedTurn => {
    const messages = request.messages
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.source === 'user')
    const userText =
      lastUser?.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join(' ') ?? ''
    const hasTool = (name: string) => Boolean(request.tools?.some((t) => t.name === name))

    const key = lastUser && lastUser.role === 'user' ? lastUser.id : 'default'
    const turnStage = stepTracker.get(key) ?? 0
    stepTracker.set(key, turnStage + 1)

    // 场景 1：显式请求审查并记录发现（配合 code-review-plugin）
    if (/(review|审查|评审)/i.test(userText) && hasTool('record_review_finding')) {
      if (turnStage === 0) {
        return {
          reasoning: '先检查当前类型诊断，再记录一条结构化代码审查结论。',
          toolCalls: [
            {
              id: `call_review_${turnStage}`,
              name: 'record_review_finding',
              arguments: {
                file: 'src/demo.ts',
                line: 1,
                severity: 'warning',
                summary: `自动审查完成：针对请求「${userText.slice(0, 40)}」建议补充边界校验`,
              },
            },
          ],
        }
      }
      return {
        text: '已完成代码审查并通过 `record_review_finding` 记录了 1 条 warning 级发现，请查看 `code-review-summary` 投影或 `review-findings-panel` 插槽。',
      }
    }

    // 场景 2：触发 Stage 10 TypeScript 诊断工具
    if (/(ts|type|诊断|diagnostic|类型)/i.test(userText) && hasTool('ts_diagnostics')) {
      if (turnStage === 0) {
        return {
          reasoning: '调用 Stage 10 的真实 TypeScript Compiler API 语义诊断工具检查示例代码。',
          toolCalls: [
            {
              id: `call_ts_${turnStage}`,
              name: 'ts_diagnostics',
              arguments: {
                filePath: '__virtual_check.ts',
                code: 'const count: number = "oops"; console.log(count);',
              },
            },
          ],
        }
      }
      return {
        text: '已通过 Stage 10 `ts_diagnostics` 完成真实 TypeScript 编译器诊断，并已将结果写入不可变会话日志与 gzip 存储。',
      }
    }

    // 场景 3：触发 Stage 10 run_shell 工具
    if (/(shell|echo|命令|终端)/i.test(userText) && hasTool('run_shell')) {
      if (turnStage === 0) {
        return {
          reasoning: '调用受环境变量净化的 run_shell 工具验证执行链路。',
          toolCalls: [
            {
              id: `call_sh_${turnStage}`,
              name: 'run_shell',
              arguments: { command: 'echo unified-dsh-shell-ok' },
            },
          ],
        }
      }
      return {
        text: '已通过 Stage 10 `run_shell` 完成命令执行，所有输出均已按 Stage 2/9/11 管线同步记录。',
      }
    }

    // 场景 4：访问 .env 安全红线演示
    if (/\.env/i.test(userText) && hasTool('ws_read')) {
      if (turnStage === 0) {
        return {
          toolCalls: [
            {
              id: `call_env_${turnStage}`,
              name: 'ws_read',
              arguments: { path: '.env' },
            },
          ],
        }
      }
      return {
        text: '尝试读取 `.env` 已被 Stage 4 单调安全守卫（Monotonic Guard）拒绝，凭据文件受到绝对保护。',
      }
    }

    // 场景 5：默认全链路演示（列目录 -> 执行一次 TS 诊断 -> 总结）
    if (turnStage === 0 && hasTool('ts_diagnostics')) {
      return {
        reasoning: '先调用 Stage 10 TypeScript 诊断工具验证全栈工具流水线。',
        toolCalls: [
          {
            id: `call_diag_${key}`,
            name: 'ts_diagnostics',
            arguments: {
              filePath: '__unified_probe.ts',
              code: 'const answer: number = 42; console.log(answer);',
            },
          },
        ],
      }
    }

    const lastToolResult = [...messages].reverse().find((m) => m.role === 'tool-result')
    const toolNote = lastToolResult ? `（已执行工具 ${lastToolResult.toolName}）` : ''
    return {
      text: `my-dsh 已完成处理${toolNote}：收到指令「${userText}」。事件已写入不可变日志并持久化为 gzip 代际文件。`,
    }
  }
}

// ===================== 4. 事件转换辅助函数 =====================

/** 将 Stage 2 会话事件投影为 Stage 9 生产级持久化事件载荷（用于 gzip 落盘） */
function toProductionEventDraft(
  ev: SessionEvent,
): Omit<ProductionSessionEvent, 'seq' | 'ts'> | null {
  if (ev.type === 'user/message') {
    const data = ev.data as SessionEventMap['user/message']
    if (data.message.source === 'context') return null
    const text = data.message.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
    return { type: 'user/message', data: { text } }
  }
  if (ev.type === 'assistant/message') {
    const data = ev.data as SessionEventMap['assistant/message']
    return {
      type: 'assistant/message',
      data: {
        content: data.message.content,
        provider: data.message.provider,
        model: data.message.model,
        stream: [],
      },
    }
  }
  if (ev.type === 'assistant/attempt') {
    const data = ev.data as SessionEventMap['assistant/attempt']
    return {
      type: 'assistant/attempt',
      data: {
        attemptIndex: data.step,
        provider: 'unified-dsh',
        model: data.status,
        errorMessage: data.error ?? data.status,
        durationMs: 0,
      },
    }
  }
  if (ev.type === 'tool/call') {
    const data = ev.data as SessionEventMap['tool/call']
    return {
      type: 'developer/message',
      data: {
        change: 'tool-addition',
        toolName: data.name,
        detail: data.arguments,
      },
    }
  }
  return null
}

/** 将 Stage 2 会话事件转换为 Stage 11 双视图共同消费的原始日志条目 */
function toRawLogEntries(events: readonly SessionEvent[]): RawSessionLogEntry[] {
  const entries: RawSessionLogEntry[] = []
  for (const ev of events) {
    if (ev.type === 'system/message') {
      const data = ev.data as SessionEventMap['system/message']
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({ id: `ev-${ev.seq}`, type: 'system', text, timestamp: ev.time })
    } else if (ev.type === 'user/message') {
      const data = ev.data as SessionEventMap['user/message']
      if (data.message.source === 'context') continue
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({ id: `ev-${ev.seq}`, type: 'user', text, timestamp: ev.time })
    } else if (ev.type === 'tool/call') {
      const data = ev.data as SessionEventMap['tool/call']
      let parsed: unknown = data.arguments
      try {
        parsed = JSON.parse(data.arguments || '{}')
      } catch {
        parsed = data.arguments
      }
      entries.push({
        id: `ev-${ev.seq}`,
        type: 'tool_call',
        toolName: data.name,
        input: parsed,
        timestamp: ev.time,
      })
    } else if (ev.type === 'tool/result') {
      const data = ev.data as SessionEventMap['tool/result']
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({
        id: `ev-${ev.seq}`,
        type: 'tool_result',
        toolName: data.message.toolName,
        output: { isError: Boolean(data.message.isError), text },
        timestamp: ev.time,
      })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as SessionEventMap['assistant/message']
      const text = data.message.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n')
      if (text) {
        entries.push({ id: `ev-${ev.seq}`, type: 'assistant', text, timestamp: ev.time })
      }
    }
  }
  return entries
}

// ===================== 5. 纸墨风 Web Studio HTML 渲染 =====================

function renderUnifiedWebStudioHtml(profile: DshProfileName, sessionId: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>my-dsh Unified Studio (${profile})</title>
  <style>
    :root {
      --paper: #faf6f0;
      --surface: #fffdf9;
      --ink: #1f2428;
      --muted: #5c636a;
      --border: #e6dfd3;
      --accent: #b45309;
      --accent-soft: #fef3c7;
      --badge: #b91c1c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-serif, Georgia, "Songti SC", "PingFang SC", system-ui, sans-serif;
      background: var(--paper);
      color: var(--ink);
      line-height: 1.55;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand h1 { font-size: 18px; margin: 0; letter-spacing: 0.01em; }
    .pill {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--paper);
      color: var(--muted);
    }
    .badge {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--badge);
      color: #fff;
    }
    .tabs button {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--ink);
      padding: 6px 14px;
      border-radius: 6px;
      cursor: pointer;
      margin-left: 6px;
      font-size: 13px;
    }
    .tabs button.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    main {
      display: grid;
      grid-template-columns: 1fr 320px;
      gap: 20px;
      max-width: 1180px;
      margin: 20px auto;
      padding: 0 20px 32px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .composer { display: flex; gap: 8px; margin-bottom: 14px; }
    .composer input {
      flex: 1;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--paper);
      color: var(--ink);
      font-size: 14px;
    }
    .composer button {
      background: var(--accent);
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 0 18px;
      cursor: pointer;
      font-weight: 600;
    }
    pre {
      background: #f5efe6;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      max-height: 460px;
      margin: 0;
    }
    h2 { font-size: 14px; margin: 0 0 10px; color: var(--accent); }
    .bubble { padding: 10px 12px; border-radius: 8px; margin-bottom: 10px; border: 1px solid var(--border); }
    .bubble.user { background: var(--accent-soft); }
    .bubble.assistant { background: #fff; }
    .meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; margin-bottom: 4px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>my-dsh 统一工作台</h1>
      <span class="pill">profile: ${profile}</span>
      <span class="pill">session: ${sessionId}</span>
      <span id="unread-badge" class="badge">未读 0</span>
    </div>
    <div class="tabs">
      <button id="btn-chat" class="active" onclick="switchView('chat')">ui-chat</button>
      <button id="btn-traj" onclick="switchView('trajectory')">ui-trajectory</button>
    </div>
  </header>
  <main>
    <section class="card">
      <div class="composer">
        <input id="prompt-input" type="text" placeholder="输入指令，例如：运行 ts 诊断 / 审查代码" />
        <button onclick="sendPrompt()">发送</button>
      </div>
      <div id="panel-chat"></div>
      <pre id="panel-traj" style="display:none"></pre>
    </section>
    <aside class="card">
      <h2>插槽与投影快照</h2>
      <pre id="panel-meta">加载中...</pre>
    </aside>
  </main>
  <script>
    function switchView(mode) {
      document.getElementById('panel-chat').style.display = mode === 'chat' ? 'block' : 'none';
      document.getElementById('panel-traj').style.display = mode === 'trajectory' ? 'block' : 'none';
      document.getElementById('btn-chat').className = mode === 'chat' ? 'active' : '';
      document.getElementById('btn-traj').className = mode === 'trajectory' ? 'active' : '';
    }
    async function refreshState() {
      const res = await fetch('/api/state');
      const state = await res.json();
      document.getElementById('unread-badge').textContent = '未读 ' + state.unreadCount;
      const chatEl = document.getElementById('panel-chat');
      chatEl.innerHTML = (state.chatView.bubbles || []).map((b) =>
        '<div class="bubble ' + b.role + '"><div class="meta">' + b.role + (b.toolSummary ? ' · tools: ' + b.toolSummary.join(', ') : '') + '</div><div>' + escapeHtml(b.content) + '</div></div>'
      ).join('') || '<p style="color:#5c636a">暂无对话，请发送一条指令。</p>';
      document.getElementById('panel-traj').textContent = JSON.stringify(state.trajectoryView, null, 2);
      document.getElementById('panel-meta').textContent = JSON.stringify({
        planMode: state.planMode,
        persistedPath: state.persistedPath,
        slots: state.slots,
        projections: state.projections.values,
        slashCommands: state.slashCommands,
      }, null, 2);
    }
    async function sendPrompt() {
      const input = document.getElementById('prompt-input');
      const prompt = input.value.trim();
      if (!prompt) return;
      input.value = '';
      await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      await refreshState();
    }
    function escapeHtml(text) {
      return String(text).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
    }
    refreshState();
  </script>
</body>
</html>`
}

// ===================== 6. 核心装配工厂：createUnifiedDsh() =====================

/**
 * 装配并启动一个完整的统一 `my-dsh` 运行时实例。
 * 零内核修改即可通过 `useExtension()` 或 `options.extensions` 动态挂载第三方插件。
 */
export async function createUnifiedDsh(options: UnifiedDshOptions = {}): Promise<UnifiedDshInstance> {
  const profile: DshProfileName = options.profile ?? 'web'
  const workspaceDir = path.resolve(options.workspaceDir ?? process.cwd())
  const persistDir = path.resolve(
    options.persistDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-unified-')),
  )
  const spillDir = path.resolve(options.spillDir ?? path.join(persistDir, 'spills'))
  const sessionId = options.sessionId ?? 'unified-main'
  const brandedSessionId = asSessionId(sessionId)

  const trace: TraceEvent[] = []
  let traceSeq = 0
  const recordTrace = (
    layer: TraceEvent['layer'],
    stage: string,
    message: string,
    data?: Record<string, unknown>,
  ): void => {
    trace.push({
      index: ++traceSeq,
      layer,
      stage,
      message,
      timestamp: Date.now(),
      ...(data ? { data } : {}),
    })
  }

  // ── 阶段 1：创建唯一的 MiniContext 根插件宿主 ──
  const ctx = new MiniContext('root')
  recordTrace('stage-01-kernel', 'boot', 'MiniContext 根插件微内核已创建')

  // ── 阶段 9：Profile/Bundle/Patch 分层配置合成、gzip 持久化、投影注册中心、线协议扩展 ──
  const profileConfig: DshProfileConfig = {
    name: profile,
    version: '1.0.0',
    bundles: PROFILE_BUNDLES[profile].map((b) => b.name),
    settings: {
      model: options.model ?? (options.apiKey ? 'deepseek-chat' : 'mock-dsh-v1'),
      workspaceDir,
    },
  }
  const composedConfig = composeProfileConfig({
    profile: profileConfig,
    bundles: PROFILE_BUNDLES[profile],
    patchYaml: options.patchYaml,
  })
  const persistence = new ProductionSessionStore({ baseDir: persistDir, batchWindowMs: 10 })
  const persistHandle: SessionHandle = await persistence.open(brandedSessionId, {
    access: 'write',
    createIfMissing: true,
    title: `Unified DSH Session (${profile})`,
  })
  const persistedPath = path.join(persistence.sessionDir(brandedSessionId), generationFileName(2))
  const projections = new SessionProjectionRegistry()
  const wireExtensions = new DeepSeekLlmApiExtensionRegistry()
  ctx.provide('persistence', persistence)
  ctx.provide('sessionProjections', projections)
  ctx.provide('wireExtensions', wireExtensions)

  // 注册一个内置的基础会话统计投影，便于开箱查看投影快照
  projections.register({
    key: 'session-stats',
    stateVersion: 1,
    init: () => ({ userMessages: 0, assistantMessages: 0, toolCalls: 0 }),
    apply: (state, ev) => {
      if (ev.type === 'user/message') return { ...state, userMessages: state.userMessages + 1 }
      if (ev.type === 'assistant/message') return { ...state, assistantMessages: state.assistantMessages + 1 }
      if (ev.type === 'developer/message' && (ev.data as { change?: string }).change === 'tool-addition') {
        return { ...state, toolCalls: state.toolCalls + 1 }
      }
      return state
    },
    wire: { view: 'summary', summary: true },
  })
  recordTrace('stage-09-boot-storage', 'boot', `配置合成与 gzip 持久化就绪 (${profile})`, {
    persistedPath,
  })

  // ── 阶段 11：创建跨端协议、触发器、插槽与读状态服务并挂载进 MiniContext ──
  const ptc = new StatefulPtcRuntime()
  const ptcOwner = { runtimeId: sessionId }
  const schedules = new ScheduleService()
  const webhooks = new WebhookRuntime()
  const typertRegistry = new TypertRegistry()
  const typertGateway = new TypertGateway(typertRegistry)
  const sessionRefs = new SessionReferenceManager()
  const readStates = new SessionReadStateStore()
  const slots = new SlotRegistry()
  const slashCommands = new SlashCommandRegistry()

  // 声明统一工作台标准插槽，允许第三方插件自由贡献面板
  slots.declareSlot({
    slotId: 'studio.panels',
    ownerPlugin: 'unified-dsh-core',
    cardinality: 'multiple',
    scope: 'root',
    description: '统一 Web Studio 右侧扩展面板插槽',
  })
  slots.declareSlot({
    slotId: 'studio.header',
    ownerPlugin: 'unified-dsh-core',
    cardinality: 'multiple',
    scope: 'root',
    description: '统一 Web Studio 顶部状态扩展插槽',
  })

  ctx.provide('ptc', ptc)
  ctx.provide('schedule', schedules)
  ctx.provide('webhookRuntime', webhooks)
  ctx.provide('typertRegistry', typertRegistry)
  ctx.provide('typertGateway', typertGateway)
  ctx.provide('sessionRefs', sessionRefs)
  ctx.provide('readStates', readStates)
  ctx.provide('slots', slots)
  ctx.provide('slashCommands', slashCommands)
  const releaseSessionRef = sessionRefs.acquire(sessionId)

  // ── 阶段 2：不可变事件溯源会话服务 ──
  ctx.plugin(createSessionPlugin())
  const sessions = ctx.getService<SessionService>('sessions')
  const session = sessions.create(sessionId, { cwd: workspaceDir, label: `unified:${profile}` })

  // 实时镜像：将 Stage 2 持久事件同步追加到 Stage 9 gzip 写句柄与投影缓存
  const persistedMirrorEvents: ProductionSessionEvent[] = []
  let mirrorWriteChain: Promise<void> = Promise.resolve()
  const unsubscribeMirror = session.subscribe((ev) => {
    const draft = toProductionEventDraft(ev)
    if (!draft) return
    mirrorWriteChain = mirrorWriteChain
      .then(async () => {
        const appended = await persistHandle.append([draft])
        persistedMirrorEvents.push(...appended)
      })
      .catch(() => {
        // 测试中若磁盘被提前销毁则保持静默，显式 flush 会在 runPrompt 中暴露真实错误
      })
  })
  recordTrace('stage-02-session', 'boot', `事件溯源会话已创建并绑定 gzip 镜像: ${sessionId}`)

  // ── 阶段 3：LLM 流式协议与重试中间件 ──
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 10 }))
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const providerName = useRealApi ? 'deepseek' : 'mock'
  const modelName = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-dsh-v1')

  if (useRealApi) {
    llm.registerAdapter(
      new OpenAICompatibleAdapter({
        provider: 'deepseek',
        apiKey: options.apiKey!,
        baseUrl: options.baseUrl,
      }),
    )
    recordTrace('stage-03-llm', 'boot', `已挂载真实 OpenAICompatibleAdapter (${modelName})`)
  } else {
    llm.registerAdapter(
      new MockLlmAdapter(options.mockResponder ?? createDefaultSmartMockResponder(), 'mock'),
    )
    recordTrace('stage-03-llm', 'boot', `已挂载离线智能 MockLlmAdapter (${modelName})`)
  }

  // ── 阶段 4：工具注册表、审批策略、Spill 溢写与受守卫工作区工具（含 .env 单调红线） ──
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (() => 'allow-session'),
    }),
  )
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1200, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceDir))
  recordTrace('stage-04-tools', 'boot', '工具流水线已挂载（含审批策略、Spill 溢写与 .env* 单调守卫）')

  // ── 阶段 5：系统提示词与 AgentLoop ──
  ctx.plugin(createSystemPromptPlugin())
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'unified-core',
    order: 10,
    text: `你是运行在 my-dsh 统一微内核（profile=${profile}）中的工程智能体，工作区为 {{cwd}}。`,
  })
  ctx.plugin(createAgentLoopPlugin())
  recordTrace('stage-05-agent-loop', 'boot', 'SystemPrompt 与 AgentLoop 插件已激活')

  // ── 阶段 10：封装并挂载沙箱、Shell、TypeScript LSP、Plan 模式、Worktree ──
  const subprocess = new LocalSubprocessService()
  const sandboxPolicy = new SandboxPolicyService({ defaultMode: 'workspace-write', writableRoots: [workspaceDir] })
  void sandboxPolicy.resolve()
  const sandbox = new LocalSandboxProvider({ backend: 'auto' })
  const shell = new LocalShellExecutor(subprocess, { defaultTimeoutMs: 5000 })
  const lsp = new TypeScriptCompilerLspProvider()
  const planMode = new PlanModeController()
  if (options.initialPlanMode) {
    planMode.set(sessionId, options.initialPlanMode)
  }
  const worktrees = new WorktreeService(workspaceDir)
  ctx.plugin(
    createLocalRuntimeToolsPlugin({
      workspaceDir,
      sessionId,
      sandbox,
      shell,
      lsp,
      planMode,
      worktrees,
      recordTrace,
    }),
  )
  recordTrace('stage-10-local-runtime', 'boot', 'Stage 10 本地运行时工具（run_shell / ts_diagnostics / plan_mode）已挂载')

  // ── 阶段 6：Skills 渐进式披露 + 可选 Loopback MCP ──
  ctx.plugin(createSkillsPlugin())
  const skills = ctx.getService<SkillRegistry>('skills')
  const builtInSkills = new InMemorySkillProvider('unified-builtin')
  builtInSkills.add({
    name: 'unified-diagnostics',
    description: '执行 TypeScript 类型诊断与工作区健康检查',
    body: '优先调用 ts_diagnostics 检查类型问题，再决定是否修改代码。',
    source: 'bundled',
    rank: 600,
  })
  skills.registerProvider(builtInSkills)
  await skills.warmup('root')

  let mcpManager: McpClientManager | undefined
  if (options.enableMcpLoopback !== false && profile !== 'sdk-minimal') {
    ctx.plugin(createMcpPlugin())
    mcpManager = ctx.getService<McpClientManager>('mcp')
    await mcpManager.connect('sample', new LoopbackMcpTransport(createSampleMcpHandler()))
    recordTrace('stage-06-skills-mcp', 'boot', 'Skills 目录已预热，Loopback MCP 示例服务已连接')
  } else {
    recordTrace('stage-06-skills-mcp', 'boot', 'Skills 目录已预热（已跳过 Loopback MCP）')
  }

  // ── 阶段 7：压缩引擎、长期目标、子代理与团队协作 ──
  ctx.plugin(createCompactionPlugin({ tokenThreshold: 6000, keepRecentNodes: 2 }))
  ctx.plugin(createGoalPlugin())
  ctx.plugin(createSubagentPlugin())
  ctx.plugin(createAgentTeamPlugin(() => session))
  recordTrace('stage-07-goals-team', 'boot', 'Compaction / Goal / Subagent / AgentTeam 插件已激活')

  // ── 创建主 Agent 实例 ──
  const agents = ctx.getService<AgentLoopService>('agents')
  const agentHandle: AgentHandle = await agents.create({
    existingSession: session,
    options: {
      provider: providerName,
      model: modelName,
      maxStepsPerTurn: 8,
    },
  })
  const agent = agentHandle.agent

  // 订阅核心生命周期事件以采集 12 层实时 trace
  ctx.on('tools/result', (outcome: { toolName: string; isError: boolean; errorCode?: string }) => {
    recordTrace('stage-04-tools', 'tool-result', `工具 ${outcome.toolName} 执行${outcome.isError ? '被拦截/失败' : '成功'}`, {
      isError: outcome.isError,
      errorCode: outcome.errorCode,
    })
  })
  ctx.on('agent/status', (_agent: MiniAgent, status: string) => {
    recordTrace('stage-05-agent-loop', 'agent-status', `Agent 状态切换为 ${status}`)
  })

  // 注册内置 `/plan` 斜杠命令（与 Stage 10 PlanModeController 联动）
  slashCommands.register('plan', (args) => {
    const trimmed = args.trim().toLowerCase()
    if (trimmed === 'off') {
      const status = planMode.set(sessionId, 'off')
      return { handled: true, command: '/plan', output: `Plan 模式已关闭（${status}）`, data: { mode: planMode.get(sessionId) } }
    }
    const status = planMode.set(sessionId, 'plan')
    return { handled: true, command: '/plan', output: `已进入 Plan 只读模式（${status}）`, data: { mode: planMode.get(sessionId) } }
  })

  // 挂载启动时传入的第三方扩展插件
  for (const ext of options.extensions ?? []) {
    ctx.plugin(ext)
    recordTrace('stage-12-extension', 'mount', `已挂载扩展插件: ${ext.name}`)
  }

  // 构建投影输入对象
  const projectableSession = (): ProjectableSession => ({
    header: persistHandle.header,
    inheritedEventCount: persistHandle.inheritedEventCount,
    events: persistedMirrorEvents,
  })

  const buildSlotsSnapshot = (): Record<string, unknown[]> => ({
    'studio.panels': slots.resolve('studio.panels', 'root'),
    'studio.header': slots.resolve('studio.header', 'root'),
  })

  const computeUnreadCount = (): number => (readStates.isUnread(sessionId) ? 1 : 0)

  const getState = (): UnifiedRuntimeState => {
    const rawEntries = toRawLogEntries(session.events())
    return {
      profile,
      sessionId,
      planMode: planMode.get(sessionId),
      persistedPath,
      unreadCount: computeUnreadCount(),
      eventCount: session.length,
      services: ctx.listServices().sort(),
      slashCommands: slashCommands.list(),
      chatView: buildChatView(rawEntries),
      trajectoryView: buildTrajectoryView(rawEntries),
      slots: buildSlotsSnapshot(),
      projections: projections.getProjections(projectableSession()),
      traceCount: trace.length,
    }
  }

  const runPrompt = async (prompt: string): Promise<RunPromptResult> => {
    const turnStartTraceIdx = trace.length
    recordTrace('stage-05-agent-loop', 'prompt-start', `收到用户指令: ${prompt.slice(0, 60)}`)
    const endInflight = sessionRefs.beginInflight(sessionId)

    try {
      agent.followup(prompt)
      await agent.whenIdle()
      await mirrorWriteChain
      await persistHandle.flush()
      recordTrace('stage-09-boot-storage', 'flush', `会话已刷新为 gzip 代际文件`, {
        persistedPath,
        events: persistedMirrorEvents.length,
      })

      const turn = session.currentTurnNumber()
      readStates.recordTurnCompleted(sessionId, turn)
      recordTrace('stage-11-protocols-ui', 'read-state', `轮次 #${turn} 已完成，更新未读状态`)

      const rawEntries = toRawLogEntries(session.events())
      const chatView = buildChatView(rawEntries)
      const trajectoryView = buildTrajectoryView(rawEntries)
      const lastAssistant = [...chatView.bubbles].reverse().find((b) => b.role === 'assistant')
      const reply = lastAssistant?.content ?? '(本轮未生成文本回复)'

      return {
        reply,
        turn,
        trace: trace.slice(turnStartTraceIdx),
        chatView,
        trajectoryView,
        persistedPath,
        unreadCount: computeUnreadCount(),
        projections: projections.getProjections(projectableSession()),
      }
    } finally {
      endInflight()
    }
  }

  const reloadPersistedSession = async (targetId = sessionId): Promise<ProductionSessionEvent[]> => {
    const readHandle = await persistence.open(asSessionId(targetId), { access: 'read' })
    try {
      return await readHandle.read(0)
    } finally {
      await readHandle.close()
    }
  }

  // HTTP Web Studio 服务器引用（用于 dispose 时彻底关闭零泄漏）
  let webServer: http.Server | null = null
  const startWebServer = async (port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> => {
    if (webServer) {
      const addr = webServer.address()
      const currentPort = typeof addr === 'object' && addr ? addr.port : port
      return { url: `http://${host}:${currentPort}`, port: currentPort }
    }

    const server = http.createServer(async (req, res) => {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/'

      if (req.method === 'GET' && pathname === '/api/state') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(getState(), null, 2))
        return
      }

      if (req.method === 'GET' && pathname === '/api/trace') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ trace }, null, 2))
        return
      }

      if (req.method === 'POST' && pathname === '/api/mark-read') {
        readStates.mark(sessionId, 'read')
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ unreadCount: computeUnreadCount() }))
        return
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const chunks: Buffer[] = []
        await new Promise<void>((resolve, reject) => {
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => resolve())
          req.on('error', reject)
        })
        let body: { prompt?: string } = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string }
        } catch {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ error: 'Invalid JSON body' }))
          return
        }
        const prompt = String(body.prompt ?? '').trim()
        if (!prompt) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ error: 'prompt 不能为空' }))
          return
        }
        const result = await runPrompt(prompt)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(result, null, 2))
        return
      }

      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(renderUnifiedWebStudioHtml(profile, sessionId))
    })

    webServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })
    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    recordTrace('stage-11-protocols-ui', 'web-server', `Web Studio 已启动: http://${host}:${boundPort}`)
    return { url: `http://${host}:${boundPort}`, port: boundPort }
  }

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true

    if (webServer) {
      const srv = webServer
      webServer = null
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }

    schedules.dispose()
    await webhooks.disposeAll()
    unsubscribeMirror()
    await mirrorWriteChain
    await agentHandle.dispose()
    await persistHandle.close()
    if (mcpManager) {
      await mcpManager.disconnectAll()
    }
    releaseSessionRef()
    lsp.dispose()
    ptc.release(ptcOwner)
    ctx.dispose()
  }

  recordTrace('stage-11-protocols-ui', 'ready', '12 层统一 my-dsh 运行时初始化完成')

  return {
    ctx,
    profile,
    composedConfig,
    sessionId,
    session,
    agent,
    persistence,
    projections,
    wireExtensions,
    sandbox,
    shell,
    lsp,
    planMode,
    worktrees,
    ptc,
    schedules,
    webhooks,
    typertRegistry,
    typertGateway,
    sessionRefs,
    readStates,
    slots,
    slashCommands,
    trace,
    dumpConfig: () => dumpComposedConfig(composedConfig),
    useExtension: (plugin: PluginDefinition) => {
      const disposer = ctx.plugin(plugin)
      recordTrace('stage-12-extension', 'mount', `已动态挂载第三方扩展: ${plugin.name}`)
      return disposer
    },
    registerSlashCommand: (name: string, handler: SlashCommandHandler) => slashCommands.register(name, handler),
    executeSlashCommand: (input: string) => slashCommands.execute(input, { session, trace: recordTrace }),
    runPrompt,
    reloadPersistedSession,
    getState,
    startWebServer,
    dispose,
  }
}

export type { ToolCallBlock }
