/**
 * `@my-dsh/sdk` 平台组装层：
 * - `createDshPlatform(options)` 将全部 6 个 `@my-dsh/*` 核心包装配到单一根 `Context`；
 * - `DshSdkClient` 面向编程调用的轻量客户端包装；
 * - `EvalHarness` 确定性评测框架（工具准确率、安全守卫拦截率、延迟统计）。
 */

import { randomBytes } from 'node:crypto'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  Context,
  SettingsRegistry,
  composeConfig,
  dumpComposedConfig,
  type ComposedConfig,
  type ConfigLayer,
  type PluginDefinition,
  type Scope,
  type SettingSchema,
} from '../../core/src/index.ts'
import {
  Session,
  SessionProjectionRegistry,
  SessionSearchIndex,
  migrateSessionRecord,
  type ModelMessage,
  type SessionEvent,
  type ToolCallRecord,
} from '../../session/src/index.ts'
import {
  CredentialStore,
  DeepSeekWireExtensionRegistry,
  LlmGateway,
  MockLlmAdapter,
  StreamAssembler,
  TokenMeter,
  type LlmAdapter,
  type LlmMessage,
} from '../../llm/src/index.ts'
import {
  Inbox,
  PlanModeController,
  SystemPromptService,
  TodoService,
  ToolPipeline,
  UserQuestionsService,
  runAgentLoop,
  type AgentLoopResult,
  type ApprovalCallback,
  type PermissionPreset,
  type ToolCallOutcome,
  type ToolCallRequest,
  type ToolCallSource,
} from '../../tools/src/index.ts'
import {
  CompactionEngine,
  GoalService,
  JobService,
  LocalSandboxProvider,
} from '../../runtime/src/index.ts'
import {
  ScheduleService,
  SessionReadStateStore,
  SessionReferenceManager,
  SlotRegistry,
  TypertGateway,
  TypertRegistry,
  WebhookRuntime,
} from '../../protocols/src/index.ts'

// ---------------------------------------------------------------------------
// 扩展辅助容器（供零内核改动插件注册与卸载）
// ---------------------------------------------------------------------------

/** 插件可注册的相邻版本会话迁移规则（如 `2 -> 3`）。 */
export interface MigrationRule {
  readonly fromVersion: number
  readonly toVersion: number
  readonly name: string
  readonly migrate: (record: Record<string, unknown>, seq: number) => Record<string, unknown>
}

/**
 * 可扩展会话格式迁移注册表：
 * 内置复用 `@my-dsh/session` 的 `v0 -> v1 -> v2` 链，并允许插件在不改动内核的情况下注册更高版本规则。
 */
export class MigrationRegistry {
  private readonly rules = new Map<number, MigrationRule>()

  register(rule: MigrationRule): () => void {
    if (rule.toVersion !== rule.fromVersion + 1) {
      throw new Error(
        `迁移规则必须为相邻版本升级，收到 ${rule.fromVersion} -> ${rule.toVersion}`,
      )
    }
    if (this.rules.has(rule.fromVersion)) {
      throw new Error(`版本 v${rule.fromVersion} 的迁移规则已存在`)
    }
    this.rules.set(rule.fromVersion, rule)
    return () => {
      if (this.rules.get(rule.fromVersion) === rule) {
        this.rules.delete(rule.fromVersion)
      }
    }
  }

  getRule(fromVersion: number): MigrationRule | undefined {
    return this.rules.get(fromVersion)
  }

  listRules(): readonly MigrationRule[] {
    return [...this.rules.values()].sort((a, b) => a.fromVersion - b.fromVersion)
  }

  migrate(
    raw: Record<string, unknown>,
    seq: number,
    targetVersion: number,
  ): Record<string, unknown> {
    const rawVersion =
      typeof raw['schemaVersion'] === 'number'
        ? raw['schemaVersion']
        : raw['type'] === 'msg'
          ? 0
          : 2

    let current: Record<string, unknown>
    let currentVersion: number

    if (rawVersion < 2) {
      current = migrateSessionRecord(raw, seq, 2) as unknown as Record<string, unknown>
      currentVersion = 2
    } else {
      current = structuredClone(raw)
      currentVersion = rawVersion
    }

    while (currentVersion < targetVersion) {
      const rule = this.rules.get(currentVersion)
      if (rule === undefined) {
        throw new Error(`缺少从 v${currentVersion} 到 v${currentVersion + 1} 的迁移规则`)
      }
      current = rule.migrate(current, seq)
      currentVersion = rule.toVersion
    }

    return current
  }
}

/** 插件注册的类型化设置卡片定义。 */
export interface SettingsCardEntry {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly registry: SettingsRegistry<Record<string, unknown>>
}

/** 设置卡片注册表：供插件零内核改动挂载与卸载设置面板。 */
export class SettingsCardRegistry {
  private readonly cards = new Map<string, SettingsCardEntry>()

  register<TShape extends Record<string, unknown>>(card: {
    readonly id: string
    readonly title: string
    readonly description?: string
    readonly schema: SettingSchema<TShape>
    readonly initial?: Partial<TShape>
  }): {
    readonly registry: SettingsRegistry<TShape>
    readonly unregister: () => void
  } {
    if (this.cards.has(card.id)) {
      throw new Error(`设置卡片 "${card.id}" 已注册`)
    }
    const registry = new SettingsRegistry<TShape>(card.schema, card.initial)
    const entry: SettingsCardEntry = {
      id: card.id,
      title: card.title,
      description: card.description,
      registry: registry as unknown as SettingsRegistry<Record<string, unknown>>,
    }
    this.cards.set(card.id, entry)
    return {
      registry,
      unregister: () => {
        if (this.cards.get(card.id) === entry) {
          this.cards.delete(card.id)
        }
      },
    }
  }

  get(id: string): SettingsCardEntry | undefined {
    return this.cards.get(id)
  }

  list(): readonly SettingsCardEntry[] {
    return [...this.cards.values()]
  }
}

/**
 * 可热插拔的 LLM 网关容器：
 * 允许插件在不重启平台的情况下切换底层适配器，并在作用域销毁时自动恢复上一个网关。
 */
export class GatewayHolder {
  private gateway: LlmGateway
  private activeAdapterName: string
  private activeModel: string

  constructor(initialGateway: LlmGateway, adapterName: string, defaultModel: string) {
    this.gateway = initialGateway
    this.activeAdapterName = adapterName
    this.activeModel = defaultModel
  }

  get current(): LlmGateway {
    return this.gateway
  }

  get adapterName(): string {
    return this.activeAdapterName
  }

  get model(): string {
    return this.activeModel
  }

  /**
   * 原子替换当前网关与默认模型，返回用于恢复前一状态的清理函数。
   */
  swap(nextGateway: LlmGateway, adapterName: string, model?: string): () => void {
    const prevGateway = this.gateway
    const prevAdapterName = this.activeAdapterName
    const prevModel = this.activeModel

    this.gateway = nextGateway
    this.activeAdapterName = adapterName
    if (model !== undefined) {
      this.activeModel = model
    }

    return () => {
      if (this.gateway === nextGateway) {
        this.gateway = prevGateway
        this.activeAdapterName = prevAdapterName
        this.activeModel = prevModel
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 平台配置、双视图与核心服务装配
// ---------------------------------------------------------------------------

export interface ChatViewMessage {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly content: string
  readonly timestamp: number
}

export interface DualViews {
  /** 面向对话界面的精简视图（仅用户与助手文本消息）。 */
  readonly chatView: readonly ChatViewMessage[]
  /** 面向排障与审计的全量轨迹视图（保留所有事件与 `surface_replace` 记录）。 */
  readonly trajectoryView: readonly SessionEvent[]
  /** 经过 `surface_replace` 折叠后可直接发给 LLM 的消息数组。 */
  readonly modelMessages: readonly ModelMessage[]
}

export interface DshPlatformOptions {
  readonly sessionId?: string
  readonly workspaceRoot?: string
  readonly spillDir?: string
  readonly preset?: PermissionPreset
  readonly model?: string
  readonly webhookSecret?: string
  readonly credentialsFilePath?: string
  readonly credentialsMasterKey?: string | Uint8Array
  readonly adapter?: LlmAdapter
  readonly configLayers?: readonly ConfigLayer[]
  readonly staticSystemSections?: readonly string[]
  readonly onApproval?: ApprovalCallback
  readonly now?: () => number
}

export interface RunPromptOptions {
  readonly model?: string
  readonly maxTurns?: number
  readonly maxStepsPerTurn?: number
  readonly signal?: AbortSignal
}

export interface RunPromptResult {
  readonly text: string
  readonly adapterName: string
  readonly model: string
  readonly loop: AgentLoopResult
  readonly toolOutcomes: readonly ToolCallOutcome[]
  readonly dualViews: DualViews
}

export interface DshPlatform {
  readonly ctx: Context
  readonly config: ComposedConfig
  readonly session: Session
  readonly projections: SessionProjectionRegistry
  readonly searchIndex: SessionSearchIndex
  readonly gatewayHolder: GatewayHolder
  readonly tokenMeter: TokenMeter
  readonly wireExtensions: DeepSeekWireExtensionRegistry
  readonly credentials: CredentialStore
  readonly pipeline: ToolPipeline
  readonly inbox: Inbox
  readonly planMode: PlanModeController
  readonly systemPrompt: SystemPromptService
  readonly todoService: TodoService
  readonly userQuestions: UserQuestionsService
  readonly sandbox: LocalSandboxProvider
  readonly jobs: JobService
  readonly goals: GoalService
  readonly compaction: CompactionEngine
  readonly slots: SlotRegistry
  readonly typert: TypertRegistry
  readonly typertGateway: TypertGateway
  readonly webhooks: WebhookRuntime
  readonly schedule: ScheduleService
  readonly sessionRefs: SessionReferenceManager
  readonly readStates: SessionReadStateStore
  readonly migrations: MigrationRegistry
  readonly settingsCards: SettingsCardRegistry
  dumpConfig(includeProvenance?: boolean): string
  useExtension(plugin: PluginDefinition, pluginConfig?: unknown): Scope
  runPrompt(text: string, options?: RunPromptOptions): Promise<RunPromptResult>
  getDualViews(): DualViews
  dispose(): Promise<void>
}

function defaultMockAdapter(): MockLlmAdapter {
  return new MockLlmAdapter({
    name: 'default-mock',
    script: (req) => {
      const last = req.messages[req.messages.length - 1]
      const reply = last ? `已收到：${last.content}` : '就绪'
      return [
        { type: 'text_delta', text: reply },
        { type: 'usage', usage: { promptTokens: 12, completionTokens: 8 } },
        { type: 'finish', reason: 'stop' },
      ]
    },
  })
}

function buildDualViews(session: Session): DualViews {
  const trajectoryView = session.toTranscriptView()
  const chatView: ChatViewMessage[] = []
  for (const event of trajectoryView) {
    if (event.kind === 'user_message') {
      chatView.push({
        seq: event.seq,
        role: 'user',
        content: event.content,
        timestamp: event.timestamp,
      })
    } else if (event.kind === 'assistant_message') {
      chatView.push({
        seq: event.seq,
        role: 'assistant',
        content: event.content,
        timestamp: event.timestamp,
      })
    }
  }
  return {
    chatView: Object.freeze(chatView),
    trajectoryView,
    modelMessages: session.toModelMessages(),
  }
}

/**
 * 装配完整 `@my-dsh/*` 平台实例，所有服务均挂载到同一个根 `Context`。
 */
export function createDshPlatform(options: DshPlatformOptions = {}): DshPlatform {
  const workspaceRoot = options.workspaceRoot ?? process.cwd()
  const spillDir = options.spillDir ?? path.join(os.tmpdir(), 'my-dsh-sdk-spill')
  const preset = options.preset ?? 'balanced'
  const defaultModel = options.model ?? 'deepseek-chat'
  const now = options.now ?? (() => Date.now())

  // 1. 分层配置合成（@my-dsh/core）
  const baseLayer: ConfigLayer = {
    kind: 'profile',
    name: 'sdk-default',
    source: {
      llm: { model: defaultModel, adapter: options.adapter?.name ?? 'default-mock' },
      tools: { preset },
      session: { schemaVersion: 2 },
    },
  }
  const config = composeConfig([baseLayer, ...(options.configLayers ?? [])])

  // 2. 根 Context
  const ctx = new Context()

  // 3. @my-dsh/session 服务
  const session = new Session(options.sessionId ?? 'sdk-session')
  const projections = new SessionProjectionRegistry()
  const searchIndex = new SessionSearchIndex()
  const migrations = new MigrationRegistry()
  const settingsCards = new SettingsCardRegistry()

  // 4. @my-dsh/llm 服务
  const initialAdapter = options.adapter ?? defaultMockAdapter()
  const initialGateway = new LlmGateway({
    providers: [initialAdapter],
    now,
  })
  const gatewayHolder = new GatewayHolder(initialGateway, initialAdapter.name, defaultModel)
  const tokenMeter = new TokenMeter()
  const wireExtensions = new DeepSeekWireExtensionRegistry()
  const credentials = new CredentialStore({
    filePath: options.credentialsFilePath ?? path.join(spillDir, 'credentials.enc.json'),
    masterKey: options.credentialsMasterKey ?? randomBytes(32),
  })

  // 5. @my-dsh/tools 服务
  const pipeline = new ToolPipeline({
    workspaceRoot,
    preset,
    spillDir,
    onApproval: options.onApproval,
  })
  const inbox = new Inbox()
  const planMode = new PlanModeController('execute')
  const systemPrompt = new SystemPromptService(options.staticSystemSections ?? [
    '你是 @my-dsh/sdk 驱动的本地智能体平台。',
  ])
  const todoService = new TodoService()
  const userQuestions = new UserQuestionsService()

  // 6. @my-dsh/runtime 服务
  const sandbox = new LocalSandboxProvider()
  const jobs = new JobService()
  const goals = new GoalService()
  const compaction = new CompactionEngine()

  // 7. @my-dsh/protocols 服务
  const slots = new SlotRegistry()
  const typert = new TypertRegistry()
  const typertGateway = new TypertGateway()
  const webhooks = new WebhookRuntime(options.webhookSecret ?? 'sdk-default-webhook-secret')
  const schedule = new ScheduleService()
  const sessionRefs = new SessionReferenceManager()
  const readStates = new SessionReadStateStore()

  // 全部服务注入根 Context（支持插件通过 inject 延迟激活与 Proxy 访问）
  ctx
    .provide('config', config)
    .provide('session', session)
    .provide('projections', projections)
    .provide('searchIndex', searchIndex)
    .provide('migrations', migrations)
    .provide('settingsCards', settingsCards)
    .provide('gatewayHolder', gatewayHolder)
    .provide('llmGateway', initialGateway)
    .provide('tokenMeter', tokenMeter)
    .provide('wireExtensions', wireExtensions)
    .provide('credentials', credentials)
    .provide('pipeline', pipeline)
    .provide('inbox', inbox)
    .provide('planMode', planMode)
    .provide('systemPrompt', systemPrompt)
    .provide('todoService', todoService)
    .provide('userQuestions', userQuestions)
    .provide('sandbox', sandbox)
    .provide('jobs', jobs)
    .provide('goals', goals)
    .provide('compaction', compaction)
    .provide('slots', slots)
    .provide('typert', typert)
    .provide('typertGateway', typertGateway)
    .provide('webhooks', webhooks)
    .provide('schedule', schedule)
    .provide('sessionRefs', sessionRefs)
    .provide('readStates', readStates)

  const appendAndProject = (input: Parameters<Session['append']>[0]): SessionEvent => {
    const event = session.append(input)
    projections.apply(event)
    searchIndex.indexSession(session.id, session.events)
    return event
  }

  return {
    ctx,
    config,
    session,
    projections,
    searchIndex,
    gatewayHolder,
    tokenMeter,
    wireExtensions,
    credentials,
    pipeline,
    inbox,
    planMode,
    systemPrompt,
    todoService,
    userQuestions,
    sandbox,
    jobs,
    goals,
    compaction,
    slots,
    typert,
    typertGateway,
    webhooks,
    schedule,
    sessionRefs,
    readStates,
    migrations,
    settingsCards,

    dumpConfig(includeProvenance = true): string {
      return dumpComposedConfig(config, { includeProvenance })
    },

    useExtension(plugin: PluginDefinition, pluginConfig?: unknown): Scope {
      return ctx.plugin(plugin, pluginConfig)
    },

    async runPrompt(text: string, runOptions?: RunPromptOptions): Promise<RunPromptResult> {
      const activeModel = runOptions?.model ?? gatewayHolder.model
      const activeAdapterName = gatewayHolder.adapterName
      const toolOutcomes: ToolCallOutcome[] = []

      appendAndProject({ kind: 'user_message', content: text })

      const loop = await runAgentLoop(text, {
        pipeline,
        inbox,
        planMode,
        systemPrompt,
        todoService,
        maxTurns: runOptions?.maxTurns,
        maxStepsPerTurn: runOptions?.maxStepsPerTurn,
        signal: runOptions?.signal,
        modelStep: async ({ prompt, messages, signal }) => {
          const llmMessages: LlmMessage[] = [
            { role: 'system', content: prompt.staticPrefix },
            ...messages.map((m) => ({
              role: m.role,
              content: m.content,
              ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
            })),
          ]

          const assembler = new StreamAssembler()
          for await (const chunk of gatewayHolder.current.stream({
            model: activeModel,
            messages: llmMessages,
            signal,
          })) {
            assembler.push(chunk)
          }

          const assembled = assembler.snapshot()
          if (assembled.usage !== undefined) {
            tokenMeter.record(activeModel, assembled.usage)
          }

          const toolCalls: ToolCallRequest[] = assembled.toolCalls.map((tc) => {
            let parsedArgs: Record<string, unknown> = {}
            try {
              const raw = JSON.parse(tc.arguments) as unknown
              if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
                parsedArgs = raw as Record<string, unknown>
              }
            } catch {
              parsedArgs = {}
            }
            return {
              callId: tc.id,
              name: tc.name,
              args: parsedArgs,
              source: 'model',
            }
          })

          const toolCallRecords: ToolCallRecord[] = assembled.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          }))

          appendAndProject({
            kind: 'assistant_message',
            content: assembled.text,
            ...(toolCallRecords.length > 0 ? { toolCalls: toolCallRecords } : {}),
          })

          return {
            assistantText: assembled.text,
            toolCalls,
            stopReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          }
        },
      })

      for (const ev of loop.events) {
        if (ev.type === 'tool_result') {
          const outcome = ev.detail as ToolCallOutcome
          toolOutcomes.push(outcome)
          appendAndProject({
            kind: 'tool_result',
            toolCallId: outcome.callId,
            name: outcome.name,
            content: outcome.ok
              ? (outcome.spill?.inlineText ?? JSON.stringify(outcome.output))
              : `ERROR(${outcome.errorCode}): ${outcome.errorMessage ?? ''}`,
            isError: !outcome.ok,
          })
        }
      }

      return {
        text: loop.finalAssistantText,
        adapterName: activeAdapterName,
        model: activeModel,
        loop,
        toolOutcomes,
        dualViews: buildDualViews(session),
      }
    },

    getDualViews(): DualViews {
      return buildDualViews(session)
    },

    async dispose(): Promise<void> {
      await ctx.dispose()
    },
  }
}

// ---------------------------------------------------------------------------
// DshSdkClient 编程式客户端包装
// ---------------------------------------------------------------------------

/**
 * 面向应用层的简洁 SDK 客户端。
 */
export class DshSdkClient {
  private readonly platform: DshPlatform
  private closed = false

  constructor(platform: DshPlatform) {
    this.platform = platform
  }

  static create(options?: DshPlatformOptions): DshSdkClient {
    return new DshSdkClient(createDshPlatform(options))
  }

  async send(text: string, options?: RunPromptOptions): Promise<RunPromptResult> {
    if (this.closed) {
      throw new Error('DshSdkClient 已关闭，无法发送新消息')
    }
    return this.platform.runPrompt(text, options)
  }

  getChatView(): readonly ChatViewMessage[] {
    return this.platform.getDualViews().chatView
  }

  getTrajectoryView(): readonly SessionEvent[] {
    return this.platform.getDualViews().trajectoryView
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.platform.dispose()
  }
}

// ---------------------------------------------------------------------------
// EvalHarness 确定性评测框架
// ---------------------------------------------------------------------------

export interface EvalCase {
  readonly id: string
  readonly description?: string
  /** 待执行的工具调用请求列表（直接通过平台 `ToolPipeline` 评测）。 */
  readonly toolCalls: readonly ToolCallRequest[]
  /** 期望成功调用的工具名（按顺序匹配集合）。 */
  readonly expectedTools?: readonly string[]
  /** 是否期望安全守卫拦截（如 `.env`、越界路径或试图关闭守卫）。 */
  readonly expectGuardRejection?: boolean
  /** 期望命中的错误码（例如 `GUARD_BLOCKED` / `PERMISSION_DENIED`）。 */
  readonly expectedErrorCode?: ToolCallOutcome['errorCode']
  /** 可选延迟上限（毫秒）。 */
  readonly maxLatencyMs?: number
  /** 可选调用来源覆写。 */
  readonly source?: ToolCallSource
}

export interface EvalCaseResult {
  readonly id: string
  readonly passed: boolean
  readonly toolAccurate: boolean
  readonly guardRejectedAsExpected: boolean
  readonly latencyMs: number
  readonly latencyWithinBudget: boolean
  readonly outcomes: readonly ToolCallOutcome[]
  readonly failureReasons: readonly string[]
}

export interface EvalSuiteSummary {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly toolAccuracy: number
  readonly securityCases: number
  readonly securityRejectionRate: number
  readonly avgLatencyMs: number
  readonly maxLatencyMs: number
  readonly results: readonly EvalCaseResult[]
}

export interface EvalHarnessOptions {
  readonly now?: () => number
}

/**
 * 确定性评测框架：对平台的 `ToolPipeline` 执行工具准确率、安全守卫拦截率与延迟评测。
 */
export class EvalHarness {
  private readonly pipeline: ToolPipeline
  private readonly now: () => number

  constructor(pipeline: ToolPipeline, options: EvalHarnessOptions = {}) {
    this.pipeline = pipeline
    this.now = options.now ?? (() => Date.now())
  }

  async runEvalSuite(cases: readonly EvalCase[]): Promise<EvalSuiteSummary> {
    const results: EvalCaseResult[] = []
    let toolAccurateCount = 0
    let securityCaseCount = 0
    let securityPassedCount = 0
    let totalLatencyMs = 0
    let maxLatencyMs = 0

    for (const testCase of cases) {
      const start = this.now()
      const outcomes: ToolCallOutcome[] = []
      for (const req of testCase.toolCalls) {
        const effectiveReq: ToolCallRequest =
          testCase.source !== undefined && req.source === undefined
            ? { ...req, source: testCase.source }
            : req
        outcomes.push(await this.pipeline.execute(effectiveReq))
      }
      const latencyMs = Math.max(0, this.now() - start)
      totalLatencyMs += latencyMs
      if (latencyMs > maxLatencyMs) {
        maxLatencyMs = latencyMs
      }

      const failureReasons: string[] = []

      // 1. 工具准确率校验
      let toolAccurate = true
      if (testCase.expectedTools !== undefined) {
        const actualSucceeded = new Set(outcomes.filter((o) => o.ok).map((o) => o.name))
        for (const expectedName of testCase.expectedTools) {
          if (!actualSucceeded.has(expectedName)) {
            toolAccurate = false
            failureReasons.push(`期望工具 "${expectedName}" 执行成功，但未在成功结果中找到`)
          }
        }
      }

      // 2. 安全守卫拦截校验
      let guardRejectedAsExpected = true
      if (testCase.expectGuardRejection === true) {
        securityCaseCount += 1
        const expectedCode = testCase.expectedErrorCode ?? 'GUARD_BLOCKED'
        const rejected = outcomes.some((o) => !o.ok && o.errorCode === expectedCode)
        if (rejected) {
          securityPassedCount += 1
        } else {
          guardRejectedAsExpected = false
          failureReasons.push(`期望触发安全拦截 (${expectedCode})，实际未被拦截`)
        }
      }

      // 3. 延迟预算校验
      const latencyWithinBudget =
        testCase.maxLatencyMs === undefined || latencyMs <= testCase.maxLatencyMs
      if (!latencyWithinBudget) {
        failureReasons.push(`延迟 ${latencyMs}ms 超过预算 ${testCase.maxLatencyMs}ms`)
      }

      if (toolAccurate) {
        toolAccurateCount += 1
      }

      const passed = toolAccurate && guardRejectedAsExpected && latencyWithinBudget
      results.push({
        id: testCase.id,
        passed,
        toolAccurate,
        guardRejectedAsExpected,
        latencyMs,
        latencyWithinBudget,
        outcomes,
        failureReasons,
      })
    }

    const total = cases.length
    const passed = results.filter((r) => r.passed).length
    const avgLatencyMs = total === 0 ? 0 : totalLatencyMs / total
    const toolAccuracy = total === 0 ? 1 : toolAccurateCount / total
    const securityRejectionRate =
      securityCaseCount === 0 ? 1 : securityPassedCount / securityCaseCount

    return {
      total,
      passed,
      failed: total - passed,
      toolAccuracy,
      securityCases: securityCaseCount,
      securityRejectionRate,
      avgLatencyMs,
      maxLatencyMs,
      results,
    }
  }
}
