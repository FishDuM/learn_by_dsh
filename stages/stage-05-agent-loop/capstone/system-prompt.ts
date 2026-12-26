/**
 * 阶段 5 大作业模块 1：系统提示词与动态上下文组装 (SystemPrompt Seam)
 *
 * 对应 dsh 源码：
 * - packages/core/system-prompt/src/index.ts
 * - packages/core/system-prompt/src/admission.ts
 * - packages/core/agent-loop/src/runtime-context.ts
 *
 * 核心工程智慧（KV Cache 友好设计！）：
 * 1. 静态段落（PromptSection）按 `order` 排序拼接，支持 `{{变量}}` 插值与作用域覆盖。
 *    稳定不变的 System Prompt 放在对话最开头，最大限度命中大模型 KV Cache（Prefix Cache）！
 * 2. 动态运行时上下文（PromptContextItem，例如当前时间、工作目录、TODO 清单）绝不改写开头 System Prompt，
 *    而是独立渲染成 `user/message` 快照并在变化时才追加到历史尾部！
 * 3. 默认注册到 `'root'` 全局作用域，避免插件私有子作用域导致其他 Agent 看不见全局规则。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ToolSchema } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * 组装提示词时的输入参数。
 * - `scopeId`: 目标 Agent 或子代理的作用域路径（如 `'root'` 或 `'root/code-reviewer'`），用于按作用域链继承与覆盖。
 * - `variables`: 可选模板变量字典，供 `{{var}}` 插值及动态 `text(input)` 函数读取。
 */
export interface AssembleInput {
  readonly scopeId: string
  readonly variables?: Record<string, string>
}

/**
 * 静态系统提示词段落（PromptSection）。
 * 适用内容：长期稳定不变的人设、安全守则、编码规范、工具使用指引。
 * 渲染位置：对话最开头的 `system/message`，是命中大模型 KV Cache 的核心前缀。
 */
export interface PromptSection {
  /** 段落唯一标识；子作用域注册同名 `name` 会覆盖父作用域中的段落 */
  readonly name: string
  /** 排序权重：数值越小越靠前；相同 order 按 `name` 字典序兜底，保证跨启动顺序 100% 确定 */
  readonly order: number
  /** 支持纯静态字符串，也支持按本次 `AssembleInput` 惰性计算的函数 */
  readonly text: string | ((input: AssembleInput) => string)
  /** 是否启用 `{{变量}}` 模板插值；默认开启（设为 `false` 可原样保留字面量双花括号） */
  readonly interpolate?: boolean
}

/**
 * 动态运行时上下文条目（PromptContextItem）。
 * 适用内容：会随运行过程变化的信息，如工作目录 `cwd`、当前模型路由、TODO 任务看板、活跃子代理状态。
 * 渲染位置：独立打包进 `<runtime-context>...</runtime-context>`，以 `user/message`（source='context'）追加在历史尾部，
 * 绝不修改开头的 System Prompt，从而保护 KV Cache 前缀不被抖动破坏！
 */
export interface PromptContextItem {
  /** 上下文条目标识；同样支持子作用域同名覆盖，渲染时会作为 `[name]` 小标题显示 */
  readonly name: string
  /** 排序权重：数值越小越靠前；相同 order 按 `name` 字典序稳定排列 */
  readonly order: number
  /** 支持静态模板字符串或每次组装时动态求值的函数 */
  readonly text: string | ((input: AssembleInput) => string)
  /** 是否启用 `{{变量}}` 插值；包含模板源码或用户文本时建议显式设为 `false` */
  readonly interpolate?: boolean
}

/**
 * 单次 `assemble()` 的完整输出快照。
 * 将静态系统文本、动态上下文文本以及当前作用域可见的 `toolSchemas` 一次性原子打包，
 * 防止在同一步内先组装提示词、后查工具列表时因并发卸载出现不一致。
 */
export interface PromptAssembly {
  /** 拼接后的静态 System Prompt 正文；空字符串表示当前没有任何生效段落 */
  readonly systemText: string
  /** 包裹在 `<runtime-context>` 标签中的动态上下文快照；无条目时为空字符串 */
  readonly runtimeContextText: string
  /** 当前 `scopeId` 实际可见的工具 JSON Schema 快照，随本次模型请求一并发送 */
  readonly toolSchemas: ToolSchema[]
}

/**
 * 执行简单的 `{{key}}` 占位符替换。
 * - 若 `vars` 中存在对应键值（哪怕是空字符串），则替换为该值；
 * - 若 `vars` 中未提供该键，则原样保留 `{{key}}`，方便开发者在调试 `/prompt` 时一眼发现漏传的变量。
 */
function interpolateVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? `{{${key}}}`)
}

/**
 * 系统提示词与运行时上下文组装服务（挂载为 `ctx.systemPrompt`）。
 *
 * 核心不变式：
 * 1. 静态段落（`sections`）与动态上下文（`contexts`）严格分表存储，互不污染；
 * 2. 两条注册 API 都绑定到 `owner.effect(...)`，作用域销毁时自动精准撤销对应条目；
 * 3. 排序与作用域回溯完全确定性，确保插件乱序挂载时拼出的提示词前缀依然字节级一致。
 */
export class SystemPromptService {
  /** 插件激活时注入的宿主上下文（注意：经 `ctx.plugin()` 安装时，它可能是插件子作用域） */
  private readonly ctx: MiniContext
  /** 静态段落注册表：scopeId -> Map<sectionName, PromptSection> */
  private readonly sections = new Map<string, Map<string, PromptSection>>()
  /** 动态上下文注册表：scopeId -> Map<contextName, PromptContextItem> */
  private readonly contexts = new Map<string, Map<string, PromptContextItem>>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 注册静态系统提示词段落。
   *
   * 关键踩坑防护（`'root'` 默认作用域陷阱）：
   * - 插件调用 `sp.section(def)` 时通常不传 `scopeCtx`；
   * - 此时 `this.ctx` 其实是 `root/plugin:...` 私有子作用域，若直接用 `this.ctx.scopeId` 作为键，
   *   其他业务 Agent（如 `root/agent-1`）在作用域链上回溯时将永远找不到该段落！
   * - 因此未传 `scopeCtx` 时必须显式归入 `'root'` 全局可见层；传入 `scopeCtx` 时才做局部覆盖。
   *
   * 销毁语义：返回的 `Disposer` 挂在 `owner` 上，且仅当表内条目仍是当前 `def` 引用时才删除，
   * 防止后来注册的同名新段落被旧插件的清理函数误删。
   */
  section(def: PromptSection, scopeCtx?: MiniContext): Disposer {
    // 1. 决定清理钩子的生命周期宿主与存储作用域键
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'

    // 2. 惰性创建该作用域对应的段落 Map 并写入当前定义
    let map = this.sections.get(scopeId)
    if (!map) {
      map = new Map()
      this.sections.set(scopeId, map)
    }
    map.set(def.name, def)

    // 3. 注册引用校验式卸载逻辑：仅移除自己写入的那一份对象，并在 Map 清空后回收外层键
    return owner.effect(() => {
      const current = this.sections.get(scopeId)
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.sections.delete(scopeId)
      }
    })
  }

  /**
   * 注册动态运行时上下文条目（独立渲染为尾部 `user/message` 快照，保护 KV Cache）。
   *
   * 参数与作用域规则与 `section()` 完全对称：
   * - 未传 `scopeCtx` 时注册到 `'root'` 全局可见；
   * - 传入 `scopeCtx` 时仅对该作用域及其子作用域生效，并覆盖父级同名条目。
   */
  context(def: PromptContextItem, scopeCtx?: MiniContext): Disposer {
    // 1. 确定生命周期宿主与目标作用域（默认 `'root'` 全局可见）
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'

    // 2. 惰性建表并登记动态上下文定义
    let map = this.contexts.get(scopeId)
    if (!map) {
      map = new Map()
      this.contexts.set(scopeId, map)
    }
    map.set(def.name, def)

    // 3. 绑定自动卸载逻辑，确保子代理销毁后零残留污染
    return owner.effect(() => {
      const current = this.contexts.get(scopeId)
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.contexts.delete(scopeId)
      }
    })
  }

  /**
   * 按作用域链从根到子收集生效的段落与上下文，打包当前可见工具 Schema，
   * 并经由 `system-prompt/assemble` waterfall 交由外部插件做最后微调。
   *
   * 返回值保证：
   * - 相同配置与变量下多次调用结果字节级完全一致（保护 Prefix Cache）；
   * - 空白文本段落会被自动过滤，不会产生多余空行或空的 `<runtime-context>` 标签。
   */
  assemble(input: AssembleInput): PromptAssembly {
    // 1. 准备插值变量字典，并构建从 'root' 到目标 scopeId 的继承链
    const vars = input.variables ?? {}
    const chain = buildScopeChain(input.scopeId)

    // 2. 从父到子遍历作用域链合并 Map：越靠近子作用域的同名定义会覆盖父级，未重名的自动继承
    const effectiveSections = new Map<string, PromptSection>()
    const effectiveContexts = new Map<string, PromptContextItem>()
    for (const s of chain) {
      for (const [k, v] of this.sections.get(s)?.entries() ?? []) effectiveSections.set(k, v)
      for (const [k, v] of this.contexts.get(s)?.entries() ?? []) effectiveContexts.set(k, v)
    }

    // 3. 静态段落按 `order` 升序 + `name` 字典序确定性排列，渲染并过滤空串
    const sortedSections = [...effectiveSections.values()].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    )
    const renderedSections: string[] = []
    for (const sec of sortedSections) {
      const raw = typeof sec.text === 'function' ? sec.text(input) : sec.text
      const text = (sec.interpolate === false ? raw : interpolateVars(raw, vars)).trim()
      if (text) renderedSections.push(text)
    }

    // 4. 动态上下文按同样规则稳定排序，每项加上 `[name]` 小标题以便模型区分信息来源
    const sortedContexts = [...effectiveContexts.values()].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    )
    const renderedContexts: string[] = []
    for (const item of sortedContexts) {
      const raw = typeof item.text === 'function' ? item.text(input) : item.text
      const text = (item.interpolate === false ? raw : interpolateVars(raw, vars)).trim()
      if (text) renderedContexts.push(`[${item.name}]\n${text}`)
    }

    // 5. 若工具服务已挂载，同时拍下当前作用域可见工具的 Schema 快照
    const toolSchemas = this.ctx.hasService('tools')
      ? this.ctx.getService<ToolRegistry>('tools').listSchemas(input.scopeId)
      : []

    // 6. 构造基础组装结果：静态段落用空行分隔，动态上下文包裹在显式 XML 风格边界标签中
    const baseAssembly: PromptAssembly = {
      systemText: renderedSections.join('\n\n'),
      runtimeContextText: renderedContexts.length > 0 ? `<runtime-context>\n${renderedContexts.join('\n\n')}\n</runtime-context>` : '',
      toolSchemas,
    }

    // 7. 经过 waterfall 扩展点，允许插件动态追加目录规范（如 AGENTS.md）、技能目录或裁剪工具列表
    return this.ctx.waterfall<PromptAssembly>('system-prompt/assemble', [baseAssembly, input], (a: PromptAssembly) => a)
  }
}

/**
 * 将作用域路径拆解为从根到叶的有序查找链。
 * 例如 `'root/agent/sub'` -> `['root', 'root/agent', 'root/agent/sub']`；
 * 若路径不以 `'root'` 开头（如 `'code-reviewer'`），会自动在队首补上 `'root'`，确保全局段落始终可见。
 */
function buildScopeChain(scopeId: string): string[] {
  const parts = scopeId.split('/')
  const chain: string[] = []
  for (let i = 0; i < parts.length; i++) {
    chain.push(parts.slice(0, i + 1).join('/'))
  }
  if (chain[0] !== 'root') chain.unshift('root')
  return chain
}

/**
 * 创建并导出 SystemPrompt 插件定义。
 * 向当前上下文提供 `'systemPrompt'` 服务实例，供 AgentLoop 与业务插件注入使用。
 */
export function createSystemPromptPlugin(): PluginDefinition {
  return {
    name: 'system-prompt',
    apply(ctx) {
      ctx.provide('systemPrompt', new SystemPromptService(ctx))
    },
  }
}
