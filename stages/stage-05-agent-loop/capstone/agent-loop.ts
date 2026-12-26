/**
 * 阶段 5 大作业模块 2：ReAct 智能体循环驱动器 (Agent & AgentLoop)
 *
 * 对应 dsh 源码：
 * - packages/core/agent/src/types.ts
 * - packages/core/agent-loop/src/agent.ts
 * - packages/core/agent-loop/src/inbox.ts
 * - docs/agent-lifecycle.zh.md
 *
 * 完整还原 DeepSeek Harness 的轮次（Turn）与步骤（Step）生命周期：
 *
 *   User -> followup / steer / inject -> Inbox 双队列
 *     └─> 唤醒 Driver -> turn/start
 *           ├─ 认领本步输入（nextStep 整批 + 1 条 nextTurn 排队消息）
 *           ├─ SystemPrompt 组装 + ToolSchema 快照
 *           ├─ agent/pre-step waterfall（可改写消息、触发压缩或拒绝进入步骤）
 *           ├─ step/start -> 仅在变更或压缩后写入 system/message 与动态上下文快照 -> 写入 user/message
 *           ├─ session.deriveMessages() 纯函数派生不可变历史
 *           ├─ ctx.llm.stream() 流式调用 -> 广播瞬态事件 agent/assistant-stream
 *           ├─ agent/request-finish waterfall（keep | retry，支持溢出压缩后原地重试且不重复写入 user/message）
 *           ├─ 写入 assistant/message（取消时保留可见前缀并带 interrupted: true）
 *           ├─ 若模型调用了工具 -> ctx.tools.executeBatch() -> 写入 tool/result
 *           ├─ step/end
 *           ├─ 若执行了工具 或 inbox.nextStep 非空 -> 进入下一步！
 *           └─ 否则触发 agent/turn-stopping (serial) 检查点 -> 无新消息则 turn/end -> idle
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  Session,
  type SessionMeta,
  type SessionService,
  type ToolCallBlock,
  type UserMessage,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  assembleStream,
  type AssembledResponse,
  type LlmCallConfig,
  type LlmRuntime,
  type StreamChunk,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from './system-prompt.ts'

/** Agent 对外暴露的粗粒度运行状态：`'idle'` 表示驱动协程静止，`'running'` 表示正在消化轮次 */
export type AgentStatus = 'idle' | 'running'

/**
 * 单个 Agent 实例的模型调用与循环保护配置。
 * 每次模型请求都会从中读取最新采样参数，循环保险丝用于防止失控的死循环烧穿预算。
 */
export interface AgentOptions {
  /** 模型服务商路由标识（如 `'mock'`、`'deepseek'`） */
  readonly provider: string
  /** 目标模型名称（如 `'deepseek-reasoner'`、`'mock-coder-v1'`） */
  readonly model: string
  /** 可选采样温度，未指定时交由适配器默认值处理 */
  readonly temperature?: number
  /** 可选单次响应最大输出 Token 上限 */
  readonly maxTokens?: number
  /** 单轮（Turn）允许执行的最大步骤数（Step），默认 12；触顶后以 `reason: 'error'` 熔断 */
  readonly maxStepsPerTurn?: number
  /** 单步内并发安全工具的最大并行度，透传给 `ToolRegistry.executeBatch()` */
  readonly maxParallelToolCalls?: number
}

/**
 * `agent/pre-step` waterfall 钩子的返回值契约。
 * 触发时机在 `step/start` 与 `user/message` 落盘之前，因此拦截插件可无痕改写或拒绝本步输入：
 * - `{ action: 'enter', messages }`: 允许进入步骤，并提交（可能已被改写或裁剪的）`messages`；
 * - `{ action: 'reject', reason }`: 拒绝进入步骤；若发生在 `step === 0`，则会关闭一个零步骤空轮次。
 */
export type PreStepDecision =
  | { readonly action: 'enter'; readonly messages: UserMessage[] }
  | { readonly action: 'reject'; readonly reason?: string }

/**
 * `agent/request-finish` waterfall 钩子的返回值契约。
 * 触发时机在流式请求刚刚聚合完成、尚未写入 `assistant/message` 之前，且仍处于当前开放步骤内：
 * - `{ kind: 'keep' }`: 接受本次响应，继续落盘并进入后续工具执行或收尾流程；
 * - `{ kind: 'retry', reason }`: 记录 `assistant/attempt { status: 'retried' }` 后在同一开放步骤原地重试，
 *   典型场景是检测到 `CONTEXT_OVERFLOW` 后先压缩 `Session` 表层再重算历史重发（最多重试至第 3 次尝试）。
 */
export type RequestFinishDecision =
  | { readonly kind: 'keep' }
  | { readonly kind: 'retry'; readonly reason?: string }

/**
 * 基于能力所有权（Capability-based Ownership）的 Agent 控制句柄。
 * 只有 `agents.create()` 的创建者会拿到含 `dispose()` 的句柄，其他观测插件通过 `agents.get(id)` 只拿到裸 `MiniAgent`。
 */
export interface AgentHandle {
  readonly agent: MiniAgent
  /** 安全销毁该 Agent：取消运行中任务、等待完全空闲、销毁独立作用域并广播 `agent/disposed` */
  dispose(): Promise<void>
}

/** `AgentLoopService.create()` 的创建请求参数 */
export interface CreateAgentOptions {
  /** 可选自定义会话 ID；若同时传了 `existingSession`，则优先复用其 ID */
  readonly sessionId?: string
  /** 可选已有 Session 实例（用于恢复历史会话或挂载预置事件日志） */
  readonly existingSession?: Session
  /** 创建新 Session 时写入的元数据（如工作目录 `cwd`、人类可读标签 `label`） */
  readonly meta?: SessionMeta
  /** 模型与循环护栏配置 */
  readonly options: AgentOptions
  /** 可选初始化钩子，在独立 `agentScope` 中注册 Agent 私有工具/权限/提示词；抛错时自动回滚作用域 */
  readonly setup?: (agentCtx: MiniContext, agent: MiniAgent) => void | Promise<void>
}

let msgSeq = 0
/** 生成进程内单调递增的消息 ID，避免同一毫秒内连续投递消息发生 ID 冲突 */
function nextMessageId(): string {
  msgSeq += 1
  return `msg_${Date.now()}_${msgSeq}`
}

/**
 * 双队列异步收件箱（Inbox）：严格区分“下一轮排队消息”与“下一步插队消息”。
 *
 * 两个队列的消费语义：
 * - `nextTurn`: 存放普通用户消息（`followup()`）。每开启新 Turn **严格只认领队首 1 条**（`shift()`），
 *   确保连续提交的多条任务各自拥有独立的 `turn/start ... turn/end` 边界，不互相混杂。
 * - `nextStep`: 存放中途引导（`steer()`）与静默上下文（`inject()`）。每次认领时**整批全部取走**（`splice(0)`），
 *   让模型在紧邻的下一个 Step 边界立刻看到完整的新世界视图。
 *
 * 唤醒语义汇总：
 * - `followup()`: 进 `nextTurn` + 唤醒驱动器
 * - `steer()`: 进 `nextStep` + 唤醒驱动器（运行中可在下一步立即纠偏）
 * - `inject()`: 进 `nextStep` + **不唤醒**空闲 Agent（静默上下文，等下次自然唤醒一并带入）
 */
class AgentInbox {
  /** 排队等待开启新 Turn 的普通用户消息 FIFO 队列 */
  readonly nextTurn: UserMessage[] = []
  /** 等待在最近一个 Step 边界整批注入的纠偏与背景消息队列 */
  readonly nextStep: UserMessage[] = []

  /** 检查任一队列是否仍有待消费消息，用于决定驱动循环是否继续运行或重新唤醒 */
  hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  /**
   * 为新 Turn 的首次步骤认领初始消息批次：
   * 1. 先整批领走所有积攒在 `nextStep` 中的静默背景与中途引导；
   * 2. 再仅从 `nextTurn` 队首取出 1 条普通用户消息（若有）。
   */
  claimForTurnStart(): UserMessage[] {
    const batch: UserMessage[] = []
    if (this.nextStep.length > 0) {
      batch.push(...this.nextStep.splice(0))
    }
    if (this.nextTurn.length > 0) {
      batch.push(this.nextTurn.shift()!)
    }
    return batch
  }

  /** 为同一 Turn 内的下一个 Step 整批领走期间到达的 `steer` / `inject` 消息 */
  claimForNextStep(): UserMessage[] {
    if (this.nextStep.length === 0) return []
    return this.nextStep.splice(0)
  }

  /** 清空两个队列中的全部待处理消息（默认 `cancel()` 时调用） */
  clear(): void {
    this.nextTurn.length = 0
    this.nextStep.length = 0
  }
}

/**
 * 单个智能体 Actor 实例：封装单消费者驱动协程、双队列收件箱与 KV-Cache 去重状态。
 *
 * 并发不变式：
 * - 任意时刻最多只有一个 `drainLoop()` 协程运行（由 `driverPromise` 互斥保证）；
 * - 即使多个来源同时调用 `followup()` / `steer()`，也不会并发写入同一个 `Session` 日志；
 * - 静态 `systemText` 与动态 `runtimeContextText` 仅在首次、内容变化或发生历史压缩（`surfaceGeneration` 变化）时写入。
 */
export class MiniAgent {
  /** Agent 全局唯一 ID，同时也是其对应 `Session` 的 ID */
  readonly id: string
  /** 底层仅追加事件溯源日志 */
  readonly session: Session
  /** 该 Agent 的独立作用域上下文（挂载的私有工具/权限/提示词随销毁自动回收） */
  readonly ctx: MiniContext
  /** 模型调用参数与单轮护栏配置 */
  readonly options: AgentOptions

  /** 创建 Agent 时所在的宿主根上下文，用于获取全局服务与广播生命周期事件 */
  private readonly rootCtx: MiniContext
  /** 内部双队列收件箱 */
  private readonly inbox = new AgentInbox()
  /** 当前运行状态缓存，用于状态变化去重通知 */
  private _status: AgentStatus = 'idle'
  /** 是否已被销毁；销毁后拒绝所有新消息投递与重新唤醒 */
  private _disposed = false
  /** 当前活跃驱动协程的 Promise；为 `null` 表示驱动器静止 */
  private driverPromise: Promise<void> | null = null
  /** 当前正在执行轮次的取消控制器，供 `cancel()` 精确中止模型流与工具批次 */
  private activeAbort: AbortController | null = null
  /** 上一次写入日志的静态系统提示词，用于防重复写入以保护 KV Cache */
  private lastSystemText: string | null = null
  /** 上一次写入日志的动态运行时上下文快照，仅内容变动时才追加新快照 */
  private lastRuntimeContextText: string | null = null
  /** 上一次同步时的表层代际号（`session.surfaceGeneration`），变化意味着发生过压缩重塑 */
  private lastSurfaceGen = 0

  constructor(id: string, session: Session, agentCtx: MiniContext, rootCtx: MiniContext, options: AgentOptions) {
    this.id = id
    this.session = session
    this.ctx = agentCtx
    this.rootCtx = rootCtx
    this.options = options
    // 初始化时对齐当前表层代际，避免刚创建就误判为“发生过压缩”
    this.lastSurfaceGen = session.surfaceGeneration
  }

  /** 读取当前 Agent 运行状态（`'idle'` 或 `'running'`） */
  get status(): AgentStatus {
    return this._status
  }

  /** 判断当前 Agent 是否已完成销毁 */
  get disposed(): boolean {
    return this._disposed
  }

  /**
   * 提交普通用户消息：排入 `nextTurn` 队尾并立即尝试唤醒驱动器。
   * 不直接返回答案 Promise，因为该消息可能在运行前被 `cancel()` 清空或被中途 `steer()` 改向。
   */
  followup(text: string): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source: 'user',
      content: [{ type: 'text', text }],
    }
    this.inbox.nextTurn.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    this.wake()
    return msg
  }

  /**
   * 中途引导（Steering）：排入 `nextStep` 队列并立即唤醒。
   * - 若 Agent 正在运行：不强杀当前工具，而是在紧邻的下一个 Step 边界立刻插队纠偏；
   * - 若 Agent 处于空闲：直接开启新轮次处理该引导。
   */
  steer(text: string): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source: 'steer',
      content: [{ type: 'text', text }],
    }
    this.inbox.nextStep.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    this.wake()
    return msg
  }

  /**
   * 静默上下文注入：排入 `nextStep` 队列，但**绝不主动唤醒**空闲的 Agent。
   * 适用于文件变更通知、子代理后台结果、质检反馈等场景，避免无意义的 Token 消耗。
   */
  inject(text: string, source: UserMessage['source'] = 'context'): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source,
      content: [{ type: 'text', text }],
    }
    this.inbox.nextStep.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    return msg
  }

  /**
   * 取消当前正在运行的轮次。
   * - 默认（`keepInbox` 未设为 `true`）会同时清空 `nextTurn` 与 `nextStep` 待办队列，符合用户点“停止”的直觉；
   * - 若传入 `{ keepInbox: true }`（例如想打断当前慢步骤以便让刚发来的 `steer()` 立即生效），则保留收件箱并仅中止当前 `AbortController`。
   */
  cancel(reason = 'user-cancelled', options?: { keepInbox?: boolean }): void {
    if (!options?.keepInbox) {
      this.inbox.clear()
    }
    this.activeAbort?.abort(reason)
  }

  /**
   * 等待当前 Agent 彻底进入完全静止的 `idle` 状态。
   * 使用 `while` 而非 `if`：防止旧驱动器刚结束、收尾 `finally` 中又接班唤醒了新驱动器时出现过早返回。
   */
  async whenIdle(): Promise<void> {
    while (this.driverPromise) {
      await this.driverPromise
    }
  }

  /**
   * 幂等唤醒单消费者驱动循环：
   * 若已销毁、已有驱动器在跑或收件箱为空，则直接短路返回；
   * 在 `finally` 中清理 `driverPromise` 并检查收尾瞬间是否又有新消息涌入，若有则自动续唤。
   */
  wake(): void {
    if (this._disposed || this.driverPromise || !this.inbox.hasPending()) return
    this.driverPromise = this.drainLoop().finally(() => {
      this.driverPromise = null
      this.setStatus('idle')
      // 若收尾瞬间又有新消息进来，继续唤醒确保没有“遗漏唤醒”
      if (!this._disposed && this.inbox.hasPending()) {
        this.wake()
      }
    })
  }

  /** @internal 由 `AgentLoopService` 销毁句柄时调用：置位销毁标记 -> 取消 -> 等待空闲 -> 释放作用域 */
  async _internalDispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    this.cancel('agent-disposed')
    await this.whenIdle()
    this.ctx.dispose()
  }

  /** 守卫方法：禁止向已销毁的 Agent 投递新消息 */
  private assertAlive(): void {
    if (this._disposed) {
      throw new Error(`Agent "${this.id}" 已销毁`)
    }
  }

  /** 状态机跃迁辅助函数：仅当状态真正改变时广播 `agent/status` */
  private setStatus(status: AgentStatus): void {
    if (this._status === status) return
    this._status = status
    this.rootCtx.emit('agent/status', this, status)
  }

  /** 主驱动循环（外层 Turn 循环）：只要未销毁且收件箱非空，就逐轮串行消费 */
  private async drainLoop(): Promise<void> {
    this.setStatus('running')
    while (!this._disposed && this.inbox.hasPending()) {
      await this.runSingleTurn()
    }
  }

  /**
   * 执行单个完整轮次（Turn）：内部包含 0 个或多个连续步骤（Step）。
   * 无论正常完成、被 `pre-step` 拒绝、被中途取消还是抛错，都会在 `finally` 中配对写入 `turn/end`。
   */
  private async runSingleTurn(): Promise<void> {
    const turn = this.session.currentTurnNumber() + 1
    const abort = new AbortController()
    this.activeAbort = abort
    const maxSteps = this.options.maxStepsPerTurn ?? 12

    this.session.append('turn/start', { turn })
    let turnReason: 'completed' | 'cancelled' | 'error' = 'completed'
    let turnDetail: string | undefined

    try {
      let step = 0
      // 初始输入一次性认领：nextStep 整批 + 最多 1 条 nextTurn
      let pendingMessages = this.inbox.claimForTurnStart()

      // 内层 Step 循环：一次模型请求 + 它请求的一批工具执行构成一个 Step
      while (true) {
        if (abort.signal.aborted) {
          turnReason = 'cancelled'
          turnDetail = String(abort.signal.reason ?? 'aborted')
          break
        }
        if (step >= maxSteps) {
          turnReason = 'error'
          turnDetail = `超过单轮最大步骤上限 (${maxSteps})`
          break
        }

        // 1. 组装系统提示词、动态上下文与当前作用域可见的工具 Schema 快照
        const promptSvc = this.rootCtx.getService<SystemPromptService>('systemPrompt')
        const assembly = promptSvc.assemble({
          scopeId: this.ctx.scopeId,
          variables: {
            provider: this.options.provider,
            model: this.options.model,
            cwd: this.session.meta.cwd ?? process.cwd(),
            agentId: this.id,
          },
        })

        // 2. 触发 agent/pre-step waterfall（位于 step/start 与 user/message 之前！）
        //    压缩插件、安全检查、消息改写可在此介入，拒绝时不污染 Session 历史
        const preDecision = await this.rootCtx.waterfall<Promise<PreStepDecision> | PreStepDecision>(
          'agent/pre-step',
          [this, pendingMessages, { turn, step: step + 1 }],
          (_agent: MiniAgent, msgs: UserMessage[]) => ({ action: 'enter' as const, messages: msgs }),
        )

        if (preDecision.action === 'reject') {
          if (step === 0) {
            // 首次认领即被拒绝：不写入 step/start，直接关闭一个“零步骤轮次”
            turnDetail = preDecision.reason
            break
          }
          break
        }

        // 若首步经改写后没有任何待发消息，同样优雅关闭空轮次
        if (step === 0 && preDecision.messages.length === 0) {
          break
        }

        // 正式迈入本步骤并落盘 step/start
        step += 1
        this.session.append('step/start', { turn, step })

        // 3. KV-Cache 与压缩感知：若 Session 表层代际号发生变化（发生过压缩），
        //    清空去重缓存，确保本步重新发送最新的静态系统提示词与动态运行时上下文
        const compactedSinceLastStep = this.session.surfaceGeneration !== this.lastSurfaceGen
        if (compactedSinceLastStep) {
          this.lastSystemText = null
          this.lastRuntimeContextText = null
          this.lastSurfaceGen = this.session.surfaceGeneration
        }

        // 4. 提交静态系统提示词：仅首次、内容真正变化或压缩后才写入，最大限度保护 KV Cache！
        if (assembly.systemText && assembly.systemText !== this.lastSystemText) {
          this.session.append('system/message', {
            turn,
            step,
            message: {
              role: 'system',
              content: [{ type: 'text', text: assembly.systemText }],
            },
          })
          this.lastSystemText = assembly.systemText
        }

        // 5. 提交动态运行时上下文快照：独立于 System Prompt，仅在变化时作为 user/message 追加到尾部
        if (assembly.runtimeContextText && assembly.runtimeContextText !== this.lastRuntimeContextText) {
          this.session.append('user/message', {
            turn,
            step,
            message: {
              role: 'user',
              id: nextMessageId(),
              source: 'context',
              content: [{ type: 'text', text: assembly.runtimeContextText }],
            },
          })
          this.lastRuntimeContextText = assembly.runtimeContextText
        }

        // 6. 提交本步认领的用户 / 引导（steer）/ 注入（inject）消息
        for (const msg of preDecision.messages) {
          this.session.append('user/message', { turn, step, message: msg })
        }

        // 7. 发起模型流式请求（内层重试循环：支持 agent/request-finish 原地重试！）
        //    注意：该 while 循环位于 user/message 落盘之后，因此压缩重试绝不会重复写入 user/message！
        const llm = this.rootCtx.getService<LlmRuntime>('llm')
        let assembled: AssembledResponse | null = null
        let attemptCount = 0

        while (true) {
          attemptCount += 1
          const callConfig: LlmCallConfig = {
            provider: this.options.provider,
            model: this.options.model,
            temperature: this.options.temperature,
            maxTokens: this.options.maxTokens,
          }

          // 每次尝试都重新从仅追加日志纯函数派生历史（这样压缩插件改写表层后能立刻生效）
          const derivedHistory = this.session.deriveMessages()
          const stream = llm.stream(
            {
              config: callConfig,
              messages: derivedHistory,
              tools: assembly.toolSchemas,
            },
            abort.signal,
          )

          // 实时广播瞬态推流帧（不写进持久 Session 日志，兼顾毫秒级 UI 体验与存储精简）
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'start', turn, step, attempt: attemptCount })
          const result = await assembleStream(stream, (chunk: StreamChunk) => {
            this.rootCtx.emit('agent/assistant-stream', this, { type: 'chunk', turn, step, chunk })
          })

          // agent/request-finish waterfall（例如检测到 CONTEXT_OVERFLOW 时先压缩再返回 retry）
          const finishDecision = await this.rootCtx.waterfall<Promise<RequestFinishDecision> | RequestFinishDecision>(
            'agent/request-finish',
            [this, result, { turn, step, attempt: attemptCount }],
            () => ({ kind: 'keep' as const }),
          )

          // 最多允许 2 次原地重试（即总共 3 次尝试），且已取消时不再重试，防止死循环
          if (finishDecision.kind === 'retry' && attemptCount < 3 && !abort.signal.aborted) {
            this.session.append('assistant/attempt', {
              turn,
              step,
              status: 'retried',
              error: finishDecision.reason,
            })
            this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
            continue
          }

          assembled = result
          break
        }

        // 8. 结算模型输出
        //    8a. 发生不可恢复错误：仅写入审计用的 assistant/attempt，不污染模型对话历史
        if (assembled.finishReason.kind === 'error') {
          this.session.append('assistant/attempt', {
            turn,
            step,
            status: 'failed',
            error: assembled.finishReason.failure.message,
          })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
          this.session.append('step/end', { turn, step })
          turnReason = 'error'
          turnDetail = assembled.finishReason.failure.message
          break
        }

        //    8b. 处理取消路径：保留已流出的可见 text/reasoning 前缀并标记 interrupted: true，
        //        但坚决剔除未派发的残缺 tool-call，守住 tool/call <-> tool/result 严格配对不变式！
        const isAborted = assembled.finishReason.kind === 'aborted' || abort.signal.aborted
        const committedBlocks = isAborted
          ? assembled.blocks.filter((b) => b.type !== 'tool-call')
          : assembled.blocks

        if (committedBlocks.length > 0 || !isAborted) {
          this.session.append('assistant/message', {
            turn,
            step,
            message: {
              role: 'assistant',
              content: committedBlocks,
              provider: this.options.provider,
              model: this.options.model,
            },
            ...(assembled.usage ? { usage: assembled.usage } : {}),
            ...(isAborted ? { interrupted: true as const } : {}),
          })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'message' })
        } else {
          // 没有任何可见前缀就被取消：仅记录取消审计事件，避免在历史上留空消息
          this.session.append('assistant/attempt', { turn, step, status: 'cancelled' })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
        }

        if (isAborted) {
          this.session.append('step/end', { turn, step })
          turnReason = 'cancelled'
          turnDetail = String(abort.signal.reason ?? 'aborted')
          break
        }

        // 9. 若模型发出了工具调用请求，交给 ToolRegistry 执行完整批次流水线
        const toolCalls = assembled.blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
        if (toolCalls.length > 0) {
          const tools = this.rootCtx.getService<ToolRegistry>('tools')
          const batchResult = await tools.executeBatch({
            calls: toolCalls,
            session: this.session,
            turn,
            step,
            scopeId: this.ctx.scopeId,
            maxParallelToolCalls: this.options.maxParallelToolCalls,
            signal: abort.signal,
          })

          // 若工具通过 additionalContexts 返回了补充上下文（如诊断信息），统一附在整批结果末尾
          for (const extra of batchResult.additionalContexts) {
            this.session.append('user/message', {
              turn,
              step,
              message: {
                role: 'user',
                id: nextMessageId(),
                source: 'context',
                content: [{ type: 'text', text: extra }],
              },
            })
          }

          this.session.append('step/end', { turn, step })
          // 工具结果已落盘，同时领取执行期间到达的 steer/inject 消息，进入下一步让模型继续观察与思考
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 10. 本步无工具调用：先关闭当前步骤，再依次检查收件箱与串行终局检查点
        this.session.append('step/end', { turn, step })

        if (this.inbox.nextStep.length > 0) {
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 串行终局检查点（必须是 serial 而非同步 emit！）：
        // 外部插件（如 Goal 长期目标、自动测试门禁）可在此 await 校验并调用 agent.inject()/steer() 延长当前轮次
        await this.rootCtx.serial('agent/turn-stopping', this, { turn, step })
        if (this.inbox.nextStep.length > 0) {
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 没有任何待办输入且无插件要求续跑，自然结束当前轮次
        break
      }
    } catch (err) {
      turnReason = 'error'
      turnDetail = err instanceof Error ? err.message : String(err)
    } finally {
      // 无论经由哪个分支退出，确保清空 activeAbort 并成对写入 turn/end 事件
      this.activeAbort = null
      this.session.append('turn/end', {
        turn,
        reason: turnReason,
        ...(turnDetail ? { detail: turnDetail } : {}),
      })
    }
  }
}

// ===================== AgentLoopService（提供 ctx.agents 服务） =====================

/**
 * 智能体生命周期注册表服务（挂载为 `ctx.agents`）。
 * 负责创建并托管所有活跃 `AgentHandle`，确保每个 Agent 拥有独立作用域与明确的销毁所有权。
 */
export class AgentLoopService {
  private readonly ctx: MiniContext
  /** 当前活跃的句柄映射：agentId -> AgentHandle */
  private readonly active = new Map<string, AgentHandle>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 创建并启动一个新的 `MiniAgent`，返回拥有销毁权的 `AgentHandle`。
   *
   * 关键设计细节：
   * - 使用 `this.ctx.rootContext.scope(id)` 而非 `this.ctx.scope(id)` 创建独立作用域，
   *   避免多出一层 `root/plugin:agent-loop` 前缀导致工具权限与提示词覆盖错位；
   * - 若 `setup()` 抛错，立即回滚 `agentScope.dispose()`，绝不遗留半初始化的孤儿监听器。
   */
  async create(req: CreateAgentOptions): Promise<AgentHandle> {
    // 1. 确定唯一 ID 并校验未重复创建
    const id = req.existingSession?.id ?? req.sessionId ?? `agent_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    if (this.active.has(id)) {
      throw new Error(`Agent "${id}" 已存在`)
    }

    // 2. 创建或复用底层 Session 并确保已在 SessionService 中登记
    const sessions = this.ctx.getService<SessionService>('sessions')
    const session = req.existingSession ?? sessions.create(id, req.meta)
    if (req.existingSession && !sessions.get(id)) {
      sessions.register(session)
    }

    // 3. 在根上下文下为该 Agent 划分独立作用域
    const agentScope = this.ctx.rootContext.scope(id)
    const agent = new MiniAgent(id, session, agentScope, this.ctx, req.options)

    // 4. 执行可选的局部初始化回调；失败时立刻回收作用域
    try {
      if (req.setup) {
        await req.setup(agentScope, agent)
      }
    } catch (err) {
      agentScope.dispose()
      throw err
    }

    // 5. 封装具备幂等销毁能力的句柄（仅创建者持有 dispose 权限）
    const handle: AgentHandle = {
      agent,
      dispose: async () => {
        if (!this.active.has(id)) return
        this.active.delete(id)
        await agent._internalDispose()
        this.ctx.emit('agent/disposed', agent)
      },
    }

    // 6. 登记句柄并串行通知所有插件 `agent/created`
    this.active.set(id, handle)
    await this.ctx.serial('agent/created', agent)
    return handle
  }

  /** 按 ID 查询活跃 Agent 实例（只读暴露裸 `MiniAgent`，不授予销毁权限） */
  get(id: string): MiniAgent | undefined {
    return this.active.get(id)?.agent
  }

  /** 返回当前所有活跃 Agent 实例快照 */
  list(): MiniAgent[] {
    return [...this.active.values()].map((h) => h.agent)
  }

  /** 按创建逆序优雅销毁所有活跃 Agent（宿主退出时自动调用） */
  async disposeAll(): Promise<void> {
    const handles = [...this.active.values()].reverse()
    for (const h of handles) {
      await h.dispose()
    }
  }
}

/**
 * 创建并导出 AgentLoop 插件定义。
 * 显式声明依赖 `'sessions'`, `'llm'`, `'tools'`, `'systemPrompt'` 四个基础服务，
 * 并在插件卸载时注册 `disposeAll()` 清理钩子。
 */
export function createAgentLoopPlugin(): PluginDefinition {
  return {
    name: 'agent-loop',
    inject: ['sessions', 'llm', 'tools', 'systemPrompt'],
    apply(ctx) {
      const svc = new AgentLoopService(ctx)
      ctx.provide('agents', svc)
      ctx.effect(() => {
        void svc.disposeAll()
      })
    },
  }
}
