/**
 * 阶段 4 大作业：工具注册表与受守卫的执行流水线 (Tools Seam)
 *
 * 对应 dsh 源码：
 * - packages/core/tools/src/schema.ts
 * - packages/core/tools/src/pipeline.ts
 * - packages/core/tools/src/batch.ts
 * - packages/core/tools/src/registry.ts
 * - docs/tool-execution-pipeline.zh.md
 *
 * 核心设计亮点：
 * 1. `defineTool` 声明式参数 Schema DSL + 运行时参数校验 + `projectToolSchema()`（绝不把内部回调/超时配置泄漏给模型）。
 * 2. 完整 6 步安全流水线：
 *    tool/call -> tools/pre-execute (allow/deny/ask) -> 单调守卫 (Monotonic Guards)
 *    -> tools/execute (超时/沙箱/监控) -> execute() -> tools/post-execute (结果改写/附加信息) -> tool/result
 * 3. 有界并发与独占屏障：连续的 `isConcurrencySafe === true` 工具（如多次只读 read_file）并行执行，
 *    而写操作/命令执行等非安全工具作为独占屏障串行运行；所有结果严格按模型发出的顺序写回 Session！
 * 4. 作用域权限过滤 `ToolRestriction`（allow / deny）：让不同子代理只看到被授权的工具子集。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type {
  ContentBlock,
  Session,
  ToolCallBlock,
  ToolResultMessage,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import type { ToolSchema } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'

// ===================== 1. 参数 Schema DSL 与校验 =====================

/**
 * 单个工具参数的声明式 Schema 描述。
 * 既用于投影面向大模型的 JSON Schema，也驱动 `validateToolArgs()` 的运行时类型校验。
 */
export interface ParameterPropSchema {
  /** 允许的基础 JSON 类型（特意区分 number 与 integer，防止模型把浮点数传给计数参数） */
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  /** 给模型阅读的参数语义说明 */
  readonly description?: string
  /** 是否为必填字段（默认为可选） */
  readonly required?: boolean
  /** 可选的值域白名单 */
  readonly enum?: readonly (string | number | boolean)[]
}

/** 工具参数的键值映射表（参数名 -> 属性 Schema） */
export type ParameterSchemaSpec = Record<string, ParameterPropSchema>

/**
 * 注入到工具 `execute()` 实现函数中的运行时上下文。
 */
export interface ToolRunContext {
  /** 本次调用的唯一 ID，与大模型发出的 `tool_call_id` 一一对应 */
  readonly callId: string
  /** 正在执行的工具名称 */
  readonly toolName: string
  /** 当前调用所属的作用域路径 ID（如 `root` 或 `root/sub-agent`） */
  readonly scopeId: string
  /** 可选的协作式取消信号，供网络请求或子进程提前终止 */
  readonly signal?: AbortSignal
  /** 允许工具在执行后追加上下文提示（在整批工具结果写入后再注入，不破坏 tool_call/tool_result 配对） */
  addAdditionalContext(text: string): void
}

/**
 * 完整的工具定义契约：同时承载“面向模型的元数据”与“仅宿主可见的执行与调度信息”。
 *
 * 注意：绝不能直接把整份 `ToolDefinition` 发给大模型，必须经过 `projectToolSchema()` 白名单投影。
 */
export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  /** 工具唯一名称（模型调用时以此名定位） */
  readonly name: string
  /** 面向模型的工具用途说明，建议重点描述“何时应该调用” */
  readonly description: string
  /** 声明式参数 Schema */
  readonly parameters: ParameterSchemaSpec
  /**
   * 仅宿主可见：是否允许与同批次的其他并发安全工具并行执行。
   * 安全默认值是 `false`（未显式声明时一律按独占屏障串行运行，避免共享状态竞态）。
   */
  readonly isConcurrencySafe?: boolean
  /** 仅宿主可见：协作式超时时间（毫秒），未设置或 <= 0 表示不启用超时包装 */
  readonly timeoutMs?: number
  /**
   * 仅宿主可见：真正的工具执行体。
   * @param args 已通过 `validateToolArgs()` 校验的参数对象
   * @param exec 运行时上下文
   */
  execute(args: TArgs, exec: ToolRunContext): Promise<unknown>
  /** 可选、仅宿主可见：将结构化返回值自定义渲染为给模型看的内容块数组 */
  renderResult?(value: unknown): ContentBlock[]
}

/**
 * 声明工具的辅助函数：利用泛型参数提供编译期 `args` 类型推导，并收敛为注册表统一存储类型。
 * @param def 带具体参数类型的工具定义
 * @returns 可直接传给 `tools.register()` 的统一工具定义
 */
export function defineTool<TArgs extends Record<string, unknown>>(
  def: ToolDefinition<TArgs>,
): ToolDefinition<Record<string, unknown>> {
  return def as ToolDefinition<Record<string, unknown>>
}

/**
 * 将 `ToolDefinition` 投影为仅包含面向模型字段的 `ToolSchema`。
 *
 * 采用**显式白名单机制**而非黑名单剔除：无论将来宿主在 `ToolDefinition` 上新增多少
 * 内部配置（如 `timeoutMs`、`isConcurrencySafe`、回调或敏感标签），都不会泄漏进模型请求体。
 *
 * @param def 完整的宿主工具定义
 * @returns 纯净的 `{ name, description, parameters }` 模型协议 Schema
 */
export function projectToolSchema(def: ToolDefinition): ToolSchema {
  const properties: Record<string, Record<string, unknown>> = {}
  const required: string[] = []

  // 1. 仅按白名单复制面向模型的属性字段：type、description、enum
  for (const [key, spec] of Object.entries(def.parameters)) {
    properties[key] = {
      type: spec.type,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.enum ? { enum: [...spec.enum] } : {}),
    }
    // 2. 收集所有 required: true 的字段名，生成 JSON Schema 标准的 required 数组
    if (spec.required) {
      required.push(key)
    }
  }

  // 3. 只返回 name / description / parameters 三个安全字段，彻底隔离宿主私有字段
  return {
    name: def.name,
    description: def.description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  }
}

/**
 * 在真正调用工具前，对解析后的参数对象执行严格运行时校验。
 *
 * 不变式：校验失败不抛异常中断整个 Agent，而是返回结构化 `{ ok: false, error }`，
 * 由上层包装为 `INVALID_ARGS` 错误消息回传给大模型，让模型在下一轮自我纠正。
 *
 * @param def 目标工具定义（提供 Schema 规则）
 * @param rawArgs `JSON.parse()` 得到的未知输入
 * @returns 校验成功时返回参数对象，失败时返回可读的中文错误信息
 */
export function validateToolArgs(
  def: ToolDefinition,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  // 1. 顶层必须是普通 JSON 对象，排除 null、原始值和数组
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, error: '工具参数必须是一个 JSON 对象' }
  }
  const args = rawArgs as Record<string, unknown>

  // 2. 逐字段校验必填项、基础类型、integer 精确性与 enum 白名单
  for (const [key, spec] of Object.entries(def.parameters)) {
    const val = args[key]
    if (val === undefined) {
      if (spec.required) {
        return { ok: false, error: `缺少必填参数 "${key}"` }
      }
      // 可选参数缺省时直接跳过后续类型检查
      continue
    }
    if (spec.type === 'string' && typeof val !== 'string') {
      return { ok: false, error: `参数 "${key}" 必须是 string` }
    }
    if (spec.type === 'number' && (typeof val !== 'number' || Number.isNaN(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 number` }
    }
    if (spec.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 integer` }
    }
    if (spec.type === 'boolean' && typeof val !== 'boolean') {
      return { ok: false, error: `参数 "${key}" 必须是 boolean` }
    }
    if (spec.type === 'array' && !Array.isArray(val)) {
      return { ok: false, error: `参数 "${key}" 必须是 array` }
    }
    if (spec.type === 'object' && (typeof val !== 'object' || val === null || Array.isArray(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 object` }
    }
    if (spec.enum && !spec.enum.includes(val as string | number | boolean)) {
      return { ok: false, error: `参数 "${key}" 的值 "${String(val)}" 不在允许列表 [${spec.enum.join(', ')}] 中` }
    }
  }
  return { ok: true, args }
}

// ===================== 2. 流水线决策与单调守卫类型 =====================

/**
 * 贯穿 6 步流水线的冻结调用信封。
 * 传递给 `tools/pre-execute`、审批弹窗与单调守卫时必须保持只读，防止 TOCTOU 竞态篡改参数。
 */
export interface ToolExecutionEnvelope {
  /** 工具调用唯一 ID */
  readonly callId: string
  /** 目标工具名称 */
  readonly name: string
  /** 已通过校验且冻结的参数对象 */
  readonly arguments: Record<string, unknown>
  /** 调用发起所在的作用域 ID */
  readonly scopeId: string
  /** 可选的协作式取消信号 */
  readonly signal?: AbortSignal
}

/**
 * `tools/pre-execute` waterfall 钩子可返回的三种前置策略决策：
 * - `allow`：允许进入下一阶段（单调守卫仍会继续执行）
 * - `deny`：直接拒绝执行，生成 `PERMISSION_DENIED`
 * - `ask`：挂起并请求 `ctx.approval` 审批（若审批服务缺席则按 fail-closed 拒绝）
 */
export type PreExecuteDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason: string }

/**
 * 单调守卫（Monotonic Guard）的函数签名。
 *
 * 数学不变式（单调性）：只能投反对票（`deny`）或弃权（`abstain`），不能返回 `allow`！
 * 因此只要众多守卫中任意一个判定拒绝，就没有任何其他守卫或审批决策可以覆盖或“赦免”它。
 */
export type MonotonicGuard = (
  env: Readonly<ToolExecutionEnvelope>,
) => { readonly action: 'deny'; readonly reason: string } | { readonly action: 'abstain' }

/**
 * 审批服务契约（挂载为 `ctx.approval`）。
 * 流水线在遇到 `ask` 决策时才会调用该服务。
 */
export interface ApprovalService {
  /** 向用户或策略后端请求一次授权，返回 true 表示同意执行 */
  ask(env: Readonly<ToolExecutionEnvelope>, reason: string): Promise<boolean>
}

/**
 * 单条工具调用完成流水线后的规范化执行结果。
 */
export interface ToolExecutionOutcome {
  /** 对应的大模型 `tool_call_id` */
  readonly callId: string
  /** 工具名称 */
  readonly toolName: string
  /** 返回给模型的内容块数组 */
  readonly content: ContentBlock[]
  /** 是否为错误结果（包括参数错误、拒绝、守卫拦截、超时与异常） */
  readonly isError: boolean
  /** 机器可读的结构化错误码（如 `INVALID_ARGS`、`GUARD_DENIED`） */
  readonly errorCode?: string
  /** 面向人类/模型的可读错误原因 */
  readonly errorReason?: string
  /** 工具在执行期间挂载的额外上下文提示（整批结果提交后再统一注入） */
  readonly additionalContexts: string[]
}

/**
 * 作用域工具权限过滤器。
 *
 * 重要语义：**仅作用于从祖先作用域继承下来的工具**，不会过滤本作用域自己新注册的工具。
 * 这使得受限子代理即便 `allow: []` 禁止了全部父级工具，仍能保留自己注册的回报工具。
 */
export interface ToolRestriction {
  /** 可选白名单：仅允许列表内存在的继承工具继续可见 */
  readonly allow?: readonly string[]
  /** 可选黑名单：移除列表中指定的继承工具 */
  readonly deny?: readonly string[]
}

/**
 * 一批工具调用的执行请求。
 */
export interface ToolBatchRequest {
  /** 模型在同一轮回复中发出的工具调用列表（顺序即为权威提交顺序） */
  readonly calls: readonly ToolCallBlock[]
  /** 可选的会话日志实例，传入后会先落盘 `tool/call` 再落盘 `tool/result` */
  readonly session?: Session
  /** 当前对话轮次编号（默认 1） */
  readonly turn?: number
  /** 当前推理步编号（默认 1） */
  readonly step?: number
  /** 本批次执行的作用域 ID（默认 `'root'`） */
  readonly scopeId?: string
  /** 并发安全工具的最大并行数（默认 4，设 1 则退化为全串行） */
  readonly maxParallelToolCalls?: number
  /** 可选取消信号；一旦触发，剩余未派发调用会补齐 `ABORTED_BEFORE_DISPATCH` */
  readonly signal?: AbortSignal
}

/**
 * 一批工具调用的执行汇总。
 */
export interface ToolBatchResult {
  /** 严格按模型原始调用顺序排列的执行结果列表 */
  readonly results: ToolExecutionOutcome[]
  /** 从整批所有工具结果中汇总的额外上下文提示（应追加在所有 tool/result 之后） */
  readonly additionalContexts: string[]
}

// ===================== 3. ToolRegistry（提供 ctx.tools 服务） =====================

/**
 * 工具注册表与受守卫执行引擎（挂载为 `ctx.tools`）。
 *
 * 核心职责：
 * - 按作用域链管理可见工具定义与 `ToolRestriction` 继承过滤器；
 * - 维护不可绕过的 `MonotonicGuard` 安全底线列表；
 * - 按“有界并行池 + 独占屏障 + 严格模型顺序提交”调度整批工具调用；
 * - 对单条工具调用执行完整的 6 步受守卫流水线。
 */
export class ToolRegistry {
  private readonly ctx: MiniContext
  /** scopeId -> Map<toolName, ToolDefinition> */
  private readonly scopedTools = new Map<string, Map<string, ToolDefinition>>()
  /** scopeId -> ToolRestriction[]（同作用域多个限制依次叠加，等价于取交集） */
  private readonly restrictions = new Map<string, ToolRestriction[]>()
  /** 单调守卫列表（无法被普通 waterfall 或审批弹窗绕过） */
  private readonly guards: MonotonicGuard[] = []

  /**
   * @param ctx 所属插件上下文，用于触发 waterfall / emit 事件与绑定资源清理效应
   */
  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 注册工具到指定作用域（未传 `scopeCtx` 时默认注册到 `'root'` 全局可见）。
   * 绑定在 `owner.effect()` 上，作用域销毁时会自动卸载（仅当引用仍指向当前定义时）。
   *
   * @param def 通过 `defineTool()` 创建的工具定义
   * @param scopeCtx 可选的目标作用域上下文
   * @returns 用于提前注销该工具的清理函数
   */
  register(def: ToolDefinition, scopeCtx?: MiniContext): Disposer {
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'
    let map = this.scopedTools.get(scopeId)
    if (!map) {
      map = new Map()
      this.scopedTools.set(scopeId, map)
    }
    map.set(def.name, def)

    return owner.effect(() => {
      const current = this.scopedTools.get(scopeId)
      // 仅在未被同名新定义覆盖时删除，防止旧插件卸载误删新工具
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.scopedTools.delete(scopeId)
      }
    })
  }

  /**
   * 为某个作用域添加继承工具过滤器（allow/deny）。
   * 注意：只限制从祖先继承的工具，不限制该作用域自己注册的工具。
   *
   * @param scopeId 目标作用域 ID
   * @param restriction 白名单/黑名单过滤规则
   * @param ownerCtx 规则生命周期宿主（销毁时自动移除该规则）
   * @returns 用于撤销该过滤规则的清理函数
   */
  restrict(scopeId: string, restriction: ToolRestriction, ownerCtx: MiniContext = this.ctx): Disposer {
    let list = this.restrictions.get(scopeId)
    if (!list) {
      list = []
      this.restrictions.set(scopeId, list)
    }
    list.push(restriction)
    return ownerCtx.effect(() => {
      const current = this.restrictions.get(scopeId)
      if (!current) return
      const idx = current.indexOf(restriction)
      if (idx !== -1) current.splice(idx, 1)
      if (current.length === 0) this.restrictions.delete(scopeId)
    })
  }

  /**
   * 注册一个单调守卫（安全底线）。
   * 所有已注册守卫在每次工具执行时都会被逐一检查，任意一个返回 `deny` 即拦截。
   *
   * @param guard 只能返回 `deny` 或 `abstain` 的守卫函数
   * @param ownerCtx 守卫生命周期宿主（销毁时自动注销）
   * @returns 用于撤销该守卫的清理函数
   */
  addGuard(guard: MonotonicGuard, ownerCtx: MiniContext = this.ctx): Disposer {
    this.guards.push(guard)
    return ownerCtx.effect(() => {
      const idx = this.guards.indexOf(guard)
      if (idx !== -1) this.guards.splice(idx, 1)
    })
  }

  /**
   * 按作用域链解析可见工具集合：
   * 作用域链从根向下（例如 `root -> root/agent-1 -> root/agent-1/sub-1`）。
   * 每一层先应用该层的 `ToolRestriction` 过滤继承工具，再叠加该层自身注册的工具。
   *
   * @param scopeId 待解析的目标作用域 ID（默认 `'root'`）
   * @returns 当前作用域最终可见的 `toolName -> ToolDefinition` 映射
   */
  resolveVisibleTools(scopeId = 'root'): Map<string, ToolDefinition> {
    // 1. 将层级路径拆解为自顶向下的作用域链，并确保根作用域 'root' 始终处于链首
    const parts = scopeId.split('/')
    const chain: string[] = []
    for (let i = 0; i < parts.length; i++) {
      chain.push(parts.slice(0, i + 1).join('/'))
    }
    if (chain[0] !== 'root') {
      chain.unshift('root')
    }

    const visible = new Map<string, ToolDefinition>()
    for (const currentScope of chain) {
      // 2. 先用本作用域的限制规则过滤从祖先继承来的工具（多条规则按顺序叠加，逐步收窄）
      const rules = this.restrictions.get(currentScope) ?? []
      for (const rule of rules) {
        if (rule.allow) {
          const allowSet = new Set(rule.allow)
          for (const name of [...visible.keys()]) {
            if (!allowSet.has(name)) visible.delete(name)
          }
        }
        if (rule.deny) {
          for (const name of rule.deny) {
            visible.delete(name)
          }
        }
      }

      // 3. 再叠加本作用域自己注册的工具（本作用域自己的注册不受本层 ToolRestriction 影响）
      const own = this.scopedTools.get(currentScope)
      if (own) {
        for (const [name, def] of own.entries()) {
          visible.set(name, def)
        }
      }
    }
    return visible
  }

  /**
   * 导出当前作用域面向模型的全部 `ToolSchema`（均已通过 `projectToolSchema()` 白名单投影）。
   * @param scopeId 目标作用域 ID（默认 `'root'`）
   * @returns 可直接发送给大模型 API 的工具 Schema 数组
   */
  listSchemas(scopeId = 'root'): ToolSchema[] {
    return [...this.resolveVisibleTools(scopeId).values()].map(projectToolSchema)
  }

  /**
   * 执行模型返回的一整批工具调用：
   * - 连续的 `isConcurrencySafe === true` 工具按有界池并发执行（默认上限 4）
   * - 独占工具（非并发安全或未知工具）作为屏障单独执行
   * - 所有 `tool/result` 严格按模型发出的原始顺序提交，并把 `additionalContexts` 放在整批最后！
   *
   * @param req 批次执行请求
   * @returns 按模型原始顺序排列的结果数组与汇总的附加提示
   */
  async executeBatch(req: ToolBatchRequest): Promise<ToolBatchResult> {
    const scopeId = req.scopeId ?? 'root'
    // 至少保留 1 个 worker，避免传入 0 或负数导致循环卡死
    const maxParallel = Math.max(1, req.maxParallelToolCalls ?? 4)
    const visible = this.resolveVisibleTools(scopeId)
    const turn = req.turn ?? 1
    const step = req.step ?? 1

    const outcomes: ToolExecutionOutcome[] = []
    const allAdditionalContexts: string[] = []

    let i = 0
    while (i < req.calls.length) {
      // 1. 取消配对保障：一旦信号触发，不再派发后续调用，但必须为剩余每条调用
      //    补齐成对的 tool/call 与 ABORTED_BEFORE_DISPATCH 合成 tool/result，
      //    防止下一轮请求模型时因 tool_call_id 缺失配对而触发 HTTP 400
      if (req.signal?.aborted) {
        for (let j = i; j < req.calls.length; j++) {
          const skipped = req.calls[j]!
          req.session?.append('tool/call', {
            turn,
            step,
            callId: skipped.id,
            name: skipped.name,
            arguments: skipped.arguments,
          })
          const out = this.makeErrorOutcome(
            skipped.id,
            skipped.name,
            'ABORTED_BEFORE_DISPATCH',
            '轮次已取消，工具未派发执行',
          )
          this.commitOutcome(out, req.session, turn, step)
          outcomes.push(out)
        }
        break
      }

      const first = req.calls[i]!
      const firstDef = visible.get(first.name)
      // 保守默认：未找到工具或未显式声明 isConcurrencySafe === true 时，一律视作独占屏障
      const isParallel = Boolean(firstDef?.isConcurrencySafe)

      if (!isParallel) {
        // 2. 独占屏障：单条串行执行并立即按序提交，绝不与前后任何工具并发重叠
        const out = await this.executeSingle(first, visible, scopeId, req.session, turn, step, req.signal)
        this.commitOutcome(out, req.session, turn, step)
        outcomes.push(out)
        allAdditionalContexts.push(...out.additionalContexts)
        i += 1
        continue
      }

      // 3. 动态收集一段连续的并发安全工具调用，直到遇到首个非并发安全工具或批次末尾
      const group: ToolCallBlock[] = []
      while (i < req.calls.length) {
        const candidate = req.calls[i]!
        const def = visible.get(candidate.name)
        if (!def?.isConcurrencySafe) break
        group.push(candidate)
        i += 1
      }

      // 4. 在有界并发池中并行运行本组工具；返回值数组严格保持 group 原始顺序
      const groupOutcomes = await runWithConcurrencyLimit(group, maxParallel, (call) =>
        this.executeSingle(call, visible, scopeId, req.session, turn, step, req.signal),
      )

      // 5. 统一在主循环中按模型原始顺序提交结果与日志，杜绝并行完成顺序漂移
      for (const out of groupOutcomes) {
        this.commitOutcome(out, req.session, turn, step)
        outcomes.push(out)
        allAdditionalContexts.push(...out.additionalContexts)
      }
    }

    return {
      results: outcomes,
      additionalContexts: allAdditionalContexts,
    }
  }

  /**
   * 对单条工具调用执行完整的 6 步受守卫流水线。
   * 注意：此方法只计算并返回 `ToolExecutionOutcome`，提交与广播统一由 `commitOutcome()` 按模型原序执行。
   */
  private async executeSingle(
    call: ToolCallBlock,
    visible: Map<string, ToolDefinition>,
    scopeId: string,
    session: Session | undefined,
    turn: number,
    step: number,
    signal: AbortSignal | undefined,
  ): Promise<ToolExecutionOutcome> {
    // 1. 第 1 步（派发前记录 + 参数校验）：执行前先写持久事件 tool/call，
    //    即使进程在工具执行途中崩溃，恢复时也能识别出“已派发但结果未知”的调用
    session?.append('tool/call', {
      turn,
      step,
      callId: call.id,
      name: call.name,
      arguments: call.arguments,
    })

    // 1.1 检查工具是否存在且在当前作用域可见
    const def = visible.get(call.name)
    if (!def) {
      return this.makeErrorOutcome(call.id, call.name, 'TOOL_NOT_FOUND', `工具 "${call.name}" 不存在或在当前作用域不可见`)
    }

    // 1.2 安全解析模型输出的 JSON 参数字符串（语法错误转化为 INVALID_JSON_ARGS 回传自愈）
    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(call.arguments || '{}')
    } catch (e) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'INVALID_JSON_ARGS',
        `参数不是合法 JSON: ${e instanceof Error ? e.message : String(e)}`,
      )
    }

    // 1.3 按声明式 Schema 严格校验必填、类型与枚举值
    const validated = validateToolArgs(def, parsedArgs)
    if (!validated.ok) {
      return this.makeErrorOutcome(call.id, call.name, 'INVALID_ARGS', validated.error)
    }

    // 1.4 浅冻结信封与参数对象，防止 pre-execute 钩子偷偷篡改参数导致 TOCTOU 绕过
    const envelope: Readonly<ToolExecutionEnvelope> = Object.freeze({
      callId: call.id,
      name: call.name,
      arguments: Object.freeze({ ...validated.args }),
      scopeId,
      signal,
    })

    // 2. 第 2 步（Stage A）：tools/pre-execute waterfall（策略、钩子、审批触发）
    let decision: PreExecuteDecision
    try {
      decision = await this.ctx.waterfall<Promise<PreExecuteDecision> | PreExecuteDecision>(
        'tools/pre-execute',
        [envelope],
        () => ({ action: 'allow' as const }),
      )
    } catch (err) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'PRE_EXECUTE_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }

    // 2.1 策略直接拒绝时立刻短路返回
    if (decision.action === 'deny') {
      return this.makeErrorOutcome(call.id, call.name, 'PERMISSION_DENIED', `已拒绝执行：${decision.reason}`)
    }

    // 2.2 策略要求人工审批时检查 ctx.approval；服务缺席必须 fail-closed 安全拒绝！
    if (decision.action === 'ask') {
      if (!this.ctx.hasService('approval')) {
        return this.makeErrorOutcome(
          call.id,
          call.name,
          'APPROVAL_UNAVAILABLE',
          `需要人工审批（${decision.reason}），但未挂载审批服务，默认拒绝`,
        )
      }
      const approval = this.ctx.getService<ApprovalService>('approval')
      const approved = await approval.ask(envelope, decision.reason)
      if (!approved) {
        return this.makeErrorOutcome(call.id, call.name, 'APPROVAL_REJECTED', `用户拒绝了操作：${decision.reason}`)
      }
    }

    // 3. 第 3 步（Stage B）：单调守卫（Monotonic Guards）—— 绝对底线，位于审批之后运行，
    //    即使 pre-execute 放行或用户误点允许，只要任意守卫返回 deny 仍会被强制拦截
    for (const guard of this.guards) {
      const verdict = guard(envelope)
      if (verdict.action === 'deny') {
        return this.makeErrorOutcome(call.id, call.name, 'GUARD_DENIED', `安全守卫拦截：${verdict.reason}`)
      }
    }

    // 4. 第 4 步（Stage C）：tools/execute waterfall（超时包装、指标采集、沙箱执行与真实调用）
    const additionalContexts: string[] = []
    const runCtx: ToolRunContext = {
      callId: call.id,
      toolName: call.name,
      scopeId,
      signal,
      addAdditionalContext: (text) => {
        if (text.trim()) additionalContexts.push(text)
      },
    }

    let rawOutcome: ToolExecutionOutcome
    try {
      const value = await this.ctx.waterfall<Promise<unknown>>(
        'tools/execute',
        [envelope, def, runCtx],
        async (env: ToolExecutionEnvelope, toolDef: ToolDefinition, exec: ToolRunContext) => {
          // 默认执行终结点：按工具声明的 timeoutMs 包裹协作式超时保护
          return runWithOptionalTimeout(toolDef.execute(env.arguments, exec), toolDef.timeoutMs, env.name)
        },
      )

      // 若工具提供自定义渲染器则交由其转换，否则将返回值规范化为文本块
      const content: ContentBlock[] = def.renderResult
        ? def.renderResult(value)
        : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]

      rawOutcome = {
        callId: call.id,
        toolName: call.name,
        content,
        isError: false,
        additionalContexts,
      }
    } catch (err) {
      rawOutcome = this.makeErrorOutcome(
        call.id,
        call.name,
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }

    // 5. 第 5 步（Stage D）：tools/post-execute waterfall（Spill 溢写、脱敏、补充上下文）
    try {
      const postOutcome = await this.ctx.waterfall<Promise<ToolExecutionOutcome> | ToolExecutionOutcome>(
        'tools/post-execute',
        [envelope, rawOutcome],
        (_env: ToolExecutionEnvelope, out: ToolExecutionOutcome) => out,
      )
      return postOutcome
    } catch (err) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'POST_EXECUTE_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  /**
   * 第 6 步：将单条冻结后的工具结果同步广播给观测监听器并持久化写入 Session。
   * 仅由 `executeBatch()` 的主循环按模型原始顺序调用，保证回放确定性。
   */
  private commitOutcome(out: ToolExecutionOutcome, session: Session | undefined, turn: number, step: number): void {
    const message: ToolResultMessage = {
      role: 'tool-result',
      toolCallId: out.callId,
      toolName: out.toolName,
      content: out.content,
      ...(out.isError ? { isError: true } : {}),
    }
    // 6.1 同步广播最终冻结结果，防止观测插件原地篡改事实
    this.ctx.emit('tools/result', Object.freeze({ ...out }))
    // 6.2 写入持久事件 tool/result，与执行前写入的 tool/call 严格成对闭合
    session?.append('tool/result', {
      turn,
      step,
      message,
      ...(out.isError && out.errorCode ? { error: { code: out.errorCode, reason: out.errorReason } } : {}),
    })
  }

  /**
   * 构造统一格式的结构化错误结果，让模型能根据错误码与原因进行自我修正。
   */
  private makeErrorOutcome(callId: string, toolName: string, code: string, reason: string): ToolExecutionOutcome {
    return {
      callId,
      toolName,
      content: [{ type: 'text', text: `[错误 ${code}] ${reason}` }],
      isError: true,
      errorCode: code,
      errorReason: reason,
      additionalContexts: [],
    }
  }
}

/**
 * 创建并挂载工具注册表核心插件（向当前作用域提供 `ctx.tools` 服务）。
 * @returns 插件定义
 */
export function createToolRegistryPlugin(): PluginDefinition {
  return {
    name: 'tool-registry',
    apply(ctx) {
      ctx.provide('tools', new ToolRegistry(ctx))
    },
  }
}

// ===================== 辅助函数 =====================

/**
 * 为工具执行 Promise 增加可选的超时竞速包装。
 * @param promise 工具执行体返回的 Promise
 * @param timeoutMs 超时毫秒数（未定义或 <= 0 时原样透传）
 * @param toolName 用于生成超时报错信息的工具名
 * @returns 原始执行结果；若超时则 reject
 */
async function runWithOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, toolName: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`工具 "${toolName}" 执行超过 ${timeoutMs}ms 已超时`)), timeoutMs)
      }),
    ])
  } finally {
    // 无论成功还是失败都必须清除定时器，防止事件循环悬挂泄漏
    if (timer) clearTimeout(timer)
  }
}

/**
 * 无外部依赖的有界滚动并发池：最多同时启动 `limit` 个异步工作协程，
 * 并保证返回的结果数组严格按照输入 `items` 的原始下标对齐。
 *
 * @param items 待并行执行的输入任务列表
 * @param limit 最大并发数
 * @param worker 单个任务的异步执行函数
 * @returns 与 `items` 一一对应、保持原始顺序的结果数组
 */
async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  // 1. 预分配等长结果数组，确保每个任务都能写回自己的原始槽位
  const results = new Array<R>(items.length)
  let nextIdx = 0
  // 2. 启动 min(limit, items.length) 个工作协程，任意协程完成后立即滚动领取下一项
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      // 在单线程事件循环中，同步读取并自增 nextIdx 不会发生两个协程领到同一索引的竞争
      const current = nextIdx++
      results[current] = await worker(items[current]!, current)
    }
  })
  // 3. 等待整组并发任务全部结算，随后返回严格按输入排序的结果
  await Promise.all(runners)
  return results
}
