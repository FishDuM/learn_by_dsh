/**
 * 阶段 4 练习骨架：工具注册表与受守卫的执行流水线 (Tools Seam)
 *
 * 使用方法：
 * 1. 运行 `pnpm test:starter stages/stage-04-tool-pipeline/starter/starter.test.ts` 看到红灯；
 * 2. 按各函数/类的中文 TODO 步骤实现参数校验、`projectToolSchema`、单调守卫与并发批次调度；
 * 3. 卡住时可对照参考实现 `../capstone/tool-pipeline.ts`。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type {
  ContentBlock,
  Session,
  ToolCallBlock,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import type { ToolSchema } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'

// ===================== 1. 参数 Schema DSL 与校验 =====================

export interface ParameterPropSchema {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  readonly description?: string
  readonly required?: boolean
  readonly enum?: readonly (string | number | boolean)[]
}

export type ParameterSchemaSpec = Record<string, ParameterPropSchema>

export interface ToolRunContext {
  readonly callId: string
  readonly toolName: string
  readonly scopeId: string
  readonly signal?: AbortSignal
  addAdditionalContext(text: string): void
}

export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  readonly parameters: ParameterSchemaSpec
  readonly isConcurrencySafe?: boolean
  readonly timeoutMs?: number
  execute(args: TArgs, exec: ToolRunContext): Promise<unknown>
  renderResult?(value: unknown): ContentBlock[]
}

/** 声明工具的泛型辅助函数。 */
export function defineTool<TArgs extends Record<string, unknown>>(
  def: ToolDefinition<TArgs>,
): ToolDefinition<Record<string, unknown>> {
  return def as ToolDefinition<Record<string, unknown>>
}

/**
 * 将 `ToolDefinition` 投影为仅包含面向模型字段的 `ToolSchema`（白名单机制）。
 *
 * TODO 实现步骤：
 * 1. 仅复制 `parameters` 中每个属性的 `type`、`description`、`enum`；
 * 2. 收集 `required: true` 的属性名数组；
 * 3. 只返回 `{ name, description, parameters: { type: 'object', properties, required? } }`，
 *    绝不泄漏 `timeoutMs`、`isConcurrencySafe`、`execute` 等内部字段。
 */
export function projectToolSchema(def: ToolDefinition): ToolSchema {
  void def
  throw new Error('TODO: 请按阶段 4 教程完成实现')
}

/**
 * 对解析后的参数对象执行严格运行时校验。
 *
 * TODO 实现步骤：
 * 1. 检查 `rawArgs` 是否为普通对象（非 null、非数组）；
 * 2. 逐字段检查 `required`、`type`（区分 `number` 与 `integer`）和 `enum` 白名单；
 * 3. 成功返回 `{ ok: true, args }`，失败返回 `{ ok: false, error }`。
 */
export function validateToolArgs(
  def: ToolDefinition,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  void def
  void rawArgs
  throw new Error('TODO: 请按阶段 4 教程完成实现')
}

// ===================== 2. 流水线决策与单调守卫类型 =====================

export interface ToolExecutionEnvelope {
  readonly callId: string
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly scopeId: string
  readonly signal?: AbortSignal
}

export type PreExecuteDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason: string }

/** 单调守卫：只能投反对票（`deny`）或弃权（`abstain`），永远不能返回 `allow`。 */
export type MonotonicGuard = (
  env: Readonly<ToolExecutionEnvelope>,
) => { readonly action: 'deny'; readonly reason: string } | { readonly action: 'abstain' }

export interface ApprovalService {
  ask(env: Readonly<ToolExecutionEnvelope>, reason: string): Promise<boolean>
}

export interface ToolExecutionOutcome {
  readonly callId: string
  readonly toolName: string
  readonly content: ContentBlock[]
  readonly isError: boolean
  readonly errorCode?: string
  readonly errorReason?: string
  readonly additionalContexts: string[]
}

export interface ToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface ToolBatchRequest {
  readonly calls: readonly ToolCallBlock[]
  readonly session?: Session
  readonly turn?: number
  readonly step?: number
  readonly scopeId?: string
  readonly maxParallelToolCalls?: number
  readonly signal?: AbortSignal
}

export interface ToolBatchResult {
  readonly results: ToolExecutionOutcome[]
  readonly additionalContexts: string[]
}

// ===================== 3. ToolRegistry（提供 ctx.tools 服务） =====================

/**
 * 工具注册表与 6 步受守卫执行引擎（挂载为 `ctx.tools`）。
 *
 * TODO 实现步骤：
 * 1. `register` / `restrict` / `addGuard`：全部绑定 `owner.effect()`，随作用域自动回收；
 * 2. `resolveVisibleTools(scopeId)`：自顶向下遍历作用域链，每层先应用 `ToolRestriction` 过滤继承工具，再叠加本层新注册工具；
 * 3. `executeBatch(req)`：连续的 `isConcurrencySafe === true` 工具按有界池并发执行，独占工具串行屏障执行；
 *    所有 `tool/result` 严格按模型原始调用顺序提交到 `session` 并广播 `tools/result`。
 * 4. 单条流水线 6 步：
 *    `tool/call` -> 参数校验 -> `tools/pre-execute` (allow/deny/ask) -> 单调守卫
 *    -> `tools/execute` (超时保护) -> `tools/post-execute` -> `tool/result`。
 */
export class ToolRegistry {
  constructor(ctx: MiniContext) {
    void ctx
  }

  register(def: ToolDefinition, scopeCtx?: MiniContext): Disposer {
    void def
    void scopeCtx
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }

  restrict(scopeId: string, restriction: ToolRestriction, ownerCtx?: MiniContext): Disposer {
    void scopeId
    void restriction
    void ownerCtx
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }

  addGuard(guard: MonotonicGuard, ownerCtx?: MiniContext): Disposer {
    void guard
    void ownerCtx
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }

  resolveVisibleTools(scopeId = 'root'): Map<string, ToolDefinition> {
    void scopeId
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }

  listSchemas(scopeId = 'root'): ToolSchema[] {
    void scopeId
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }

  async executeBatch(req: ToolBatchRequest): Promise<ToolBatchResult> {
    void req
    throw new Error('TODO: 请按阶段 4 教程完成实现')
  }
}

export function createToolRegistryPlugin(): PluginDefinition {
  throw new Error('TODO: 请按阶段 4 教程完成实现')
}
