/**
 * 阶段 5 动手练习（TDD Starter）：ReAct 智能体循环驱动器 (Agent & AgentLoop)
 *
 * 目标：从零实现 `MiniAgent` 与 `AgentLoopService`，理解 DeepSeek Harness 的双队列收件箱、
 * Turn/Step 生命周期、KV-Cache 去重、取消前缀保全、`pre-step` 拒绝与 `request-finish` 原地重试。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-05-agent-loop/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-05-agent-loop/capstone/agent-loop.ts
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Session, SessionMeta, UserMessage } from '../../stage-02-session-log/capstone/session-engine.ts'
import type { SystemPromptService } from '../capstone/system-prompt.ts'

/** Agent 对外暴露的粗粒度运行状态 */
export type AgentStatus = 'idle' | 'running'

/** 单个 Agent 实例的模型调用与循环保护配置 */
export interface AgentOptions {
  /** 模型服务商路由标识（如 `'mock'`、`'deepseek'`） */
  readonly provider: string
  /** 目标模型名称（如 `'deepseek-reasoner'`、`'mock-coder-v1'`） */
  readonly model: string
  /** 可选采样温度 */
  readonly temperature?: number
  /** 可选单次响应最大输出 Token 上限 */
  readonly maxTokens?: number
  /** 单轮（Turn）允许执行的最大步骤数（Step），默认 12 */
  readonly maxStepsPerTurn?: number
  /** 单步内并发安全工具的最大并行度 */
  readonly maxParallelToolCalls?: number
}

/** `agent/pre-step` waterfall 钩子的返回值契约 */
export type PreStepDecision =
  | { readonly action: 'enter'; readonly messages: UserMessage[] }
  | { readonly action: 'reject'; readonly reason?: string }

/** `agent/request-finish` waterfall 钩子的返回值契约 */
export type RequestFinishDecision =
  | { readonly kind: 'keep' }
  | { readonly kind: 'retry'; readonly reason?: string }

/** 基于能力所有权的 Agent 控制句柄（仅创建者持有 `dispose()`） */
export interface AgentHandle {
  readonly agent: MiniAgent
  /** 安全销毁该 Agent：取消运行中任务、等待完全空闲、销毁独立作用域并广播 `agent/disposed` */
  dispose(): Promise<void>
}

/** `AgentLoopService.create()` 的创建请求参数 */
export interface CreateAgentOptions {
  readonly sessionId?: string
  readonly existingSession?: Session
  readonly meta?: SessionMeta
  readonly options: AgentOptions
  readonly setup?: (agentCtx: MiniContext, agent: MiniAgent) => void | Promise<void>
}

/**
 * 单个智能体 Actor 实例：封装单消费者驱动协程、双队列收件箱与 KV-Cache 去重状态。
 *
 * TODO 步骤指引：
 * 1. 实现双队列收件箱 `AgentInbox`：
 *    - `nextTurn`：存放 `followup()` 普通消息，每个新 Turn 只认领队首 1 条（`shift()`）；
 *    - `nextStep`：存放 `steer()` 与 `inject()` 消息，每次认领整批取走（`splice(0)`）；
 *    - `inject()` 写入 `nextStep` 但**绝不主动唤醒**空闲的 Agent。
 * 2. 实现单消费者互斥驱动 `wake()` / `drainLoop()`：
 *    - 使用 `driverPromise` 确保同一时刻最多只有一个驱动协程运行；
 *    - 在 `finally` 中清空 `driverPromise`、切回 `idle`，并检查收尾瞬间是否有新消息涌入。
 * 3. 实现 `runSingleTurn()` 内外双层循环：
 *    - 进入时写入 `turn/start`，在 `finally` 中成对写入 `turn/end`；
 *    - 每步组装 `SystemPrompt`，先触发 `agent/pre-step` waterfall（位于 `step/start` 之前）：
 *      若返回 `{ action: 'reject' }`，在 `step === 0` 时直接关闭零步骤空轮次；
 *    - 写入 `step/start` 后，仅在首次、内容变更或 `session.surfaceGeneration` 变化时写入 `system/message` 与动态上下文；
 *    - 内层重试循环调用 `llm.stream()` + `assembleStream()`，再触发 `agent/request-finish` waterfall：
 *      若返回 `{ kind: 'retry' }` 且尝试次数 < 3、未取消，则写入 `assistant/attempt { status: 'retried' }` 原地重试，
 *      且不重复写入 `user/message`；
 *    - 取消路径（`aborted`）：保留可见 `text`/`reasoning` 前缀并标记 `interrupted: true`，剔除残缺 `tool-call`；
 *    - 若包含 `tool-call`，交给 `ToolRegistry.executeBatch()` 执行并进入下一步；
 *    - 若无工具调用，触发 `await rootCtx.serial('agent/turn-stopping', ...)` 检查点；若产生新注入消息则继续循环。
 */
export class MiniAgent {
  readonly id: string
  readonly session: Session
  readonly ctx: MiniContext
  readonly options: AgentOptions

  constructor(
    id: string,
    session: Session,
    agentCtx: MiniContext,
    rootCtx: MiniContext,
    options: AgentOptions,
  ) {
    this.id = id
    this.session = session
    this.ctx = agentCtx
    this.options = options
    void rootCtx
    void (undefined as SystemPromptService | undefined)
  }

  get status(): AgentStatus {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  get disposed(): boolean {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 排入 `nextTurn` 队尾，广播 `agent/inbox/inserted` 并调用 `wake()`。
   */
  followup(_text: string): UserMessage {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 排入 `nextStep` 队列，广播 `agent/inbox/inserted` 并调用 `wake()`。
   */
  steer(_text: string): UserMessage {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 排入 `nextStep` 队列，广播 `agent/inbox/inserted`，但**不要**调用 `wake()`。
   */
  inject(_text: string, _source: UserMessage['source'] = 'context'): UserMessage {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 默认清空 `nextTurn`/`nextStep` 并中止当前 `AbortController`；
   * 若 `options?.keepInbox === true`，保留收件箱仅中止当前控制器。
   */
  cancel(_reason = 'user-cancelled', _options?: { keepInbox?: boolean }): void {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 使用 `while (this.driverPromise) await this.driverPromise` 等待彻底空闲。
   */
  async whenIdle(): Promise<void> {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * TODO: 幂等唤醒单消费者驱动循环。
   */
  wake(): void {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  /**
   * @internal
   * TODO: 标记已销毁 -> 调用 `cancel('agent-disposed')` -> 等待 `whenIdle()` -> 销毁 `this.ctx`。
   */
  async _internalDispose(): Promise<void> {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }
}

/**
 * 智能体生命周期注册表服务（挂载为 `ctx.agents`）。
 *
 * TODO 步骤指引：
 * 1. `create(req)`：
 *    - 生成或复用 `sessionId`，检查未重复创建；
 *    - 从 `ctx.getService<SessionService>('sessions')` 创建/复用并登记 `Session`；
 *    - 使用 `this.ctx.rootContext.scope(id)` 创建独立作用域（避免多出一层 plugin 前缀）；
 *    - 执行可选 `req.setup(agentScope, agent)`，失败时立刻回滚 `agentScope.dispose()`；
 *    - 封装幂等 `AgentHandle` 存入 `active`，并串行广播 `agent/created`。
 * 2. `get(id)` / `list()`：只读返回裸 `MiniAgent`，不授予销毁权限。
 * 3. `disposeAll()`：按创建逆序逐一销毁所有活跃句柄。
 */
export class AgentLoopService {
  private readonly ctx: MiniContext

  constructor(ctx: MiniContext) {
    this.ctx = ctx
    void this.ctx
  }

  async create(_req: CreateAgentOptions): Promise<AgentHandle> {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  get(_id: string): MiniAgent | undefined {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  list(): MiniAgent[] {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }

  async disposeAll(): Promise<void> {
    throw new Error('TODO: 请按阶段 5 教程完成实现')
  }
}

/**
 * TODO: 返回名为 `'agent-loop'` 的插件定义：
 * - 声明 `inject: ['sessions', 'llm', 'tools', 'systemPrompt']`；
 * - 在 `apply(ctx)` 中创建 `AgentLoopService` 并 `ctx.provide('agents', svc)`；
 * - 通过 `ctx.effect()` 注册卸载清理 `void svc.disposeAll()`。
 */
export function createAgentLoopPlugin(): PluginDefinition {
  throw new Error('TODO: 请按阶段 5 教程完成实现')
}
