import { createHash } from 'node:crypto'
import type { ToolCallOutcome, ToolCallRequest, ToolPipeline } from './pipeline.ts'

export interface PromptSplit {
  readonly staticPrefix: string
  readonly dynamicSuffix: string
  readonly staticHash: string
  readonly estimatedStaticTokens: number
  readonly alignedStaticTokens: number
}

/**
 * 估算文本 token 数（近似规则：每 4 个字符约 1 个 token，中文按 1.5 字符近似）。
 */
function estimateTokens(text: string): number {
  let cjkCount = 0
  let otherCount = 0
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      cjkCount += 1
    } else {
      otherCount += 1
    }
  }
  return Math.ceil(cjkCount / 1.5 + otherCount / 4)
}

/**
 * KV-Cache 友好的系统提示词构建器：
 * 将恒定指令与变化上下文严格拆分，静态前缀按 64-token 块边界估算并计算哈希，
 * 确保轮次间时间戳/待办状态等动态内容不污染静态缓存前缀。
 */
export class SystemPromptService {
  private readonly staticSections: string[] = []

  constructor(initialStaticSections: readonly string[] = []) {
    this.staticSections.push(...initialStaticSections)
  }

  public addStaticSection(section: string): void {
    const trimmed = section.trim()
    if (trimmed.length > 0) {
      this.staticSections.push(trimmed)
    }
  }

  public build(dynamicContext: readonly string[] = []): PromptSplit {
    const staticPrefix = this.staticSections.join('\n\n')
    const dynamicSuffix = dynamicContext
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join('\n\n')

    const estimatedStaticTokens = estimateTokens(staticPrefix)
    const alignedStaticTokens = Math.ceil(estimatedStaticTokens / 64) * 64
    const staticHash = createHash('sha256').update(staticPrefix).digest('hex')

    return {
      staticPrefix,
      dynamicSuffix,
      staticHash,
      estimatedStaticTokens,
      alignedStaticTokens,
    }
  }
}

export type InboxChannel = 'followup' | 'steer' | 'inject'

export interface InboxMessage {
  readonly id: string
  readonly channel: InboxChannel
  readonly content: string
  readonly createdAt: number
}

/**
 * 三通道消息收件箱：
 * - steer: 立即打断或重定向当前轮次
 * - inject: 注入到下一步模型上下文
 * - followup: 等待当前轮次结束后作为下一轮输入
 */
export class Inbox {
  private seq = 0
  private readonly steerQueue: InboxMessage[] = []
  private readonly injectQueue: InboxMessage[] = []
  private readonly followupQueue: InboxMessage[] = []

  public push(channel: InboxChannel, content: string): InboxMessage {
    this.seq += 1
    const msg: InboxMessage = {
      id: `msg-${this.seq}`,
      channel,
      content,
      createdAt: Date.now(),
    }
    if (channel === 'steer') {
      this.steerQueue.push(msg)
    } else if (channel === 'inject') {
      this.injectQueue.push(msg)
    } else {
      this.followupQueue.push(msg)
    }
    return msg
  }

  public drain(channel: InboxChannel): InboxMessage[] {
    const target =
      channel === 'steer'
        ? this.steerQueue
        : channel === 'inject'
          ? this.injectQueue
          : this.followupQueue
    const items = [...target]
    target.length = 0
    return items
  }

  public size(channel?: InboxChannel): number {
    if (channel === 'steer') return this.steerQueue.length
    if (channel === 'inject') return this.injectQueue.length
    if (channel === 'followup') return this.followupQueue.length
    return this.steerQueue.length + this.injectQueue.length + this.followupQueue.length
  }
}

export type AgentMode = 'plan' | 'execute'

export interface PlanExitRecord {
  readonly summary: string
  readonly exitedAt: number
  readonly approved: boolean
}

/**
 * 计划模式控制器：
 * 在 `plan` 阶段仅允许只读或元工具（以及 `exitPlanMode`）执行，避免在方案确认前修改工作区。
 */
export class PlanModeController {
  private mode: AgentMode
  private readonly history: PlanExitRecord[] = []

  constructor(initialMode: AgentMode = 'execute') {
    this.mode = initialMode
  }

  public getMode(): AgentMode {
    return this.mode
  }

  public enterPlanMode(): void {
    this.mode = 'plan'
  }

  public isToolAllowed(toolEffect: 'read' | 'write' | 'exec' | 'network' | 'meta', toolName: string): boolean {
    if (this.mode === 'execute') return true
    if (toolName === 'exitPlanMode') return true
    return toolEffect === 'read' || toolEffect === 'meta'
  }

  public exitPlanMode(summary: string, approved = true): PlanExitRecord {
    const record: PlanExitRecord = {
      summary,
      exitedAt: Date.now(),
      approved,
    }
    this.history.push(record)
    if (approved) {
      this.mode = 'execute'
    }
    return record
  }

  public getHistory(): readonly PlanExitRecord[] {
    return [...this.history]
  }
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface TodoItem {
  readonly id: string
  readonly title: string
  readonly status: TodoStatus
  readonly notes?: string
}

export class TodoService {
  private items: TodoItem[] = []

  public replaceAll(nextItems: readonly TodoItem[]): readonly TodoItem[] {
    this.items = nextItems.map((item) => ({ ...item }))
    return this.list()
  }

  public upsert(item: TodoItem): TodoItem {
    const idx = this.items.findIndex((x) => x.id === item.id)
    if (idx >= 0) {
      this.items[idx] = { ...item }
    } else {
      this.items.push({ ...item })
    }
    return { ...item }
  }

  public list(): readonly TodoItem[] {
    return this.items.map((item) => ({ ...item }))
  }

  public summary(): Record<TodoStatus, number> {
    const counts: Record<TodoStatus, number> = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
    }
    for (const item of this.items) {
      counts[item.status] += 1
    }
    return counts
  }
}

export interface UserQuestion {
  readonly id: string
  readonly prompt: string
  readonly options?: readonly string[]
  readonly createdAt: number
}

export interface UserQuestionRecord extends UserQuestion {
  readonly status: 'pending' | 'answered' | 'cancelled'
  readonly answer?: string
}

/**
 * 交互式提问服务：挂起等待用户决策，支持选项校验与取消。
 */
export class UserQuestionsService {
  private seq = 0
  private readonly records = new Map<string, UserQuestionRecord>()
  private readonly waiters = new Map<
    string,
    { resolve: (answer: string) => void; reject: (err: Error) => void }
  >()

  public ask(prompt: string, options?: readonly string[]): {
    readonly question: UserQuestion
    readonly promise: Promise<string>
  } {
    this.seq += 1
    const id = `q-${this.seq}`
    const question: UserQuestion = {
      id,
      prompt,
      options,
      createdAt: Date.now(),
    }
    this.records.set(id, { ...question, status: 'pending' })
    const promise = new Promise<string>((resolve, reject) => {
      this.waiters.set(id, { resolve, reject })
    })
    return { question, promise }
  }

  public answer(id: string, answer: string): boolean {
    const rec = this.records.get(id)
    const waiter = this.waiters.get(id)
    if (!rec || rec.status !== 'pending' || !waiter) return false

    this.records.set(id, { ...rec, status: 'answered', answer })
    this.waiters.delete(id)
    waiter.resolve(answer)
    return true
  }

  public cancel(id: string, reason = '用户已取消'): boolean {
    const rec = this.records.get(id)
    const waiter = this.waiters.get(id)
    if (!rec || rec.status !== 'pending' || !waiter) return false

    this.records.set(id, { ...rec, status: 'cancelled' })
    this.waiters.delete(id)
    waiter.reject(new Error(reason))
    return true
  }

  public listPending(): readonly UserQuestionRecord[] {
    return [...this.records.values()].filter((r) => r.status === 'pending')
  }
}

export interface LoopMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly toolCalls?: readonly ToolCallRequest[]
}

export interface ModelStepOutput {
  readonly assistantText: string
  readonly toolCalls?: readonly ToolCallRequest[]
  readonly stopReason?: 'stop' | 'tool_calls' | 'max_tokens'
}

export interface AgentLoopEvent {
  readonly type: 'turn_start' | 'step_start' | 'inbox_drained' | 'tool_blocked_by_plan' | 'tool_result' | 'turn_end'
  readonly turn: number
  readonly step?: number
  readonly detail: unknown
}

export interface AgentLoopOptions {
  readonly pipeline: ToolPipeline
  readonly inbox: Inbox
  readonly planMode: PlanModeController
  readonly systemPrompt: SystemPromptService
  readonly todoService?: TodoService
  readonly modelStep: (input: {
    readonly turn: number
    readonly step: number
    readonly prompt: PromptSplit
    readonly messages: readonly LoopMessage[]
    readonly signal?: AbortSignal
  }) => Promise<ModelStepOutput>
  readonly maxTurns?: number
  readonly maxStepsPerTurn?: number
  readonly signal?: AbortSignal
}

export interface AgentLoopResult {
  readonly turnsExecuted: number
  readonly stepsExecuted: number
  readonly finalAssistantText: string
  readonly messages: readonly LoopMessage[]
  readonly events: readonly AgentLoopEvent[]
}

/**
 * Turn/Step ReAct 循环：
 * - 外层 Turn：消耗用户初始输入与 `followup` 队列；
 * - 内层 Step：检查 `steer`/`inject` 通道，调用模型决策，通过 `ToolPipeline` 执行工具调用并回填结果。
 */
export async function runAgentLoop(
  initialUserPrompt: string,
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const maxTurns = options.maxTurns ?? 4
  const maxStepsPerTurn = options.maxStepsPerTurn ?? 8
  const messages: LoopMessage[] = [{ role: 'user', content: initialUserPrompt }]
  const events: AgentLoopEvent[] = []
  let turnsExecuted = 0
  let stepsExecuted = 0
  let finalAssistantText = ''

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (options.signal?.aborted) break
    turnsExecuted = turn
    events.push({ type: 'turn_start', turn, detail: { messageCount: messages.length } })

    for (let step = 1; step <= maxStepsPerTurn; step += 1) {
      if (options.signal?.aborted) break
      stepsExecuted += 1

      // 优先处理 steer（重定向）与 inject（上下文注入）
      const steers = options.inbox.drain('steer')
      if (steers.length > 0) {
        events.push({ type: 'inbox_drained', turn, step, detail: { channel: 'steer', count: steers.length } })
        for (const msg of steers) {
          messages.push({ role: 'user', content: `[STEER] ${msg.content}` })
        }
      }

      const injects = options.inbox.drain('inject')
      if (injects.length > 0) {
        events.push({ type: 'inbox_drained', turn, step, detail: { channel: 'inject', count: injects.length } })
        for (const msg of injects) {
          messages.push({ role: 'user', content: `[INJECT] ${msg.content}` })
        }
      }

      const dynamicLines: string[] = [`mode=${options.planMode.getMode()}`, `turn=${turn}`, `step=${step}`]
      if (options.todoService) {
        const s = options.todoService.summary()
        dynamicLines.push(`todo=pending:${s.pending},in_progress:${s.in_progress},completed:${s.completed}`)
      }
      const prompt = options.systemPrompt.build(dynamicLines)

      events.push({ type: 'step_start', turn, step, detail: { staticHash: prompt.staticHash } })

      const modelOut = await options.modelStep({
        turn,
        step,
        prompt,
        messages,
        signal: options.signal,
      })
      finalAssistantText = modelOut.assistantText

      const calls = modelOut.toolCalls ?? []
      messages.push({
        role: 'assistant',
        content: modelOut.assistantText,
        toolCalls: calls.length > 0 ? calls : undefined,
      })

      if (calls.length === 0) {
        break
      }

      const runnable: ToolCallRequest[] = []
      const planBlockedOutcomes: ToolCallOutcome[] = []

      for (const req of calls) {
        const def = options.pipeline.get(req.name)
        if (def && !options.planMode.isToolAllowed(def.effect, def.name)) {
          events.push({
            type: 'tool_blocked_by_plan',
            turn,
            step,
            detail: { name: req.name, callId: req.callId },
          })
          planBlockedOutcomes.push({
            callId: req.callId,
            name: req.name,
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            errorMessage: `当前处于只读 plan 模式，禁止执行工具 "${req.name}" (${def.effect})`,
            durationMs: 0,
            stepsCompleted: ['plan-mode-gate'],
          })
        } else {
          runnable.push(req)
        }
      }

      const executedOutcomes =
        runnable.length > 0 ? await options.pipeline.executeBatch(runnable, options.signal) : []
      const allOutcomes = [...planBlockedOutcomes, ...executedOutcomes]

      for (const outcome of allOutcomes) {
        events.push({ type: 'tool_result', turn, step, detail: outcome })
        messages.push({
          role: 'tool',
          toolCallId: outcome.callId,
          content: outcome.ok
            ? (outcome.spill?.inlineText ?? JSON.stringify(outcome.output))
            : `ERROR(${outcome.errorCode}): ${outcome.errorMessage ?? ''}`,
        })
      }
    }

    events.push({ type: 'turn_end', turn, detail: { finalAssistantText } })

    const followups = options.inbox.drain('followup')
    if (followups.length === 0) {
      break
    }
    events.push({ type: 'inbox_drained', turn, detail: { channel: 'followup', count: followups.length } })
    for (const msg of followups) {
      messages.push({ role: 'user', content: msg.content })
    }
  }

  return {
    turnsExecuted,
    stepsExecuted,
    finalAssistantText,
    messages,
    events,
  }
}
