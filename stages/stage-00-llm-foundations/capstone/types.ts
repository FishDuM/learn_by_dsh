/**
 * 阶段 0 大作业：dsh-chat-cli 核心数据模型
 *
 * 设计原则：
 * 1. 零第三方 SDK 依赖：直接按 OpenAI/DeepSeek Chat Completions 原始 HTTP 协议建模，
 *    让读者看清一次 LLM 流式对话到底由哪些字段和约束构成。
 * 2. 全局使用 `readonly`：这些对象代表协议载荷、历史快照或指标记录，
 *    在 TypeScript 编译期阻止上层逻辑就地篡改历史消息（篡改历史不仅难排查，还会击穿 KV Cache）。
 */

/**
 * 对话消息的角色枚举（OpenAI 兼容协议的四元集合）：
 * - `system`：全局指令与规则边界，通常固定在消息数组最前面以最大化前缀缓存命中；
 * - `user`：终端用户或宿主注入的输入内容；
 * - `assistant`：大模型生成的回复，既可以是自然语言，也可以包含 `tool_calls` 请求；
 * - `tool`：宿主执行完本地函数后回填的结果，必须通过 `tool_call_id` 精确配对。
 */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

/**
 * 单个工具调用请求规格（对应响应体 `assistant.tool_calls[]` 元素）。
 * 该结构只描述“模型希望宿主执行什么函数”，模型本身不会直接执行任何代码。
 */
export interface ToolCallSpec {
  /** 本次工具调用的唯一配对 ID（例如 `call_wx_001`），后续 `role: 'tool'` 消息必须原样回填 */
  readonly id: string
  /** 当前 Chat Completions 协议固定为字面量 `'function'` */
  readonly type: 'function'
  /** 目标函数名与序列化参数 */
  readonly function: {
    /** 需与请求 `tools[].function.name` 中注册的名称完全一致 */
    readonly name: string
    /**
     * 协议层始终传递原始 JSON 字符串而非对象。
     * 原因：SSE 流式传输中参数按 Token 逐段到达，结束前并非合法 JSON；
     * 保留原始字符串也能在模型输出损坏 JSON 时无损留存审计现场。
     */
    readonly arguments: string
  }
}

/**
 * 一条对话消息的统一内部表示。
 * 注意区分“本地展示/持久化字段”（`reasoning`、`createdAt`）和“真正发往模型 API 的协议字段”。
 */
export interface ChatMessage {
  /** 消息角色，决定服务端如何套用 Chat Template 特殊分隔符 */
  readonly role: ChatRole
  /**
   * 文本正文。允许为 `null` 是因为当 `assistant` 仅发起工具调用、不输出自然语言时，
   * 兼容协议会返回 `content: null`。
   */
  readonly content: string | null
  /**
   * DeepSeek Reasoner 等推理模型的思考过程（对应流式响应 `delta.reasoning_content`）。
   * 不变式：仅用于终端展示和 Markdown 导出，组装下一轮请求时必须剥离，避免污染上下文和浪费输入 Token。
   */
  readonly reasoning?: string
  /** 仅 `role === 'assistant'` 发起工具调用时携带；使用 `readonly` 数组防止误 push 破坏快照 */
  readonly tool_calls?: readonly ToolCallSpec[]
  /**
   * 仅 `role === 'tool'` 时携带，必须精确匹配前一条 `assistant.tool_calls[].id`。
   * 若缺失或不匹配，服务端会以 HTTP 400 拒绝整次请求。
   */
  readonly tool_call_id?: string
  /** 可选：Unix 毫秒时间戳，仅用于本地回放与导出，不参与模型输入序列化和 LCP 缓存计算 */
  readonly createdAt?: number
}

/**
 * 单轮对话的 Token 用量统计。
 * `cachedInputTokens` 为可选字段，因为并非所有兼容网关都会在 `usage` 中返回缓存命中细节。
 */
export interface TokenUsage {
  /** 本轮输入总 Token 数（对应协议字段 `prompt_tokens`），包含未命中与命中缓存两部分 */
  readonly inputTokens: number
  /** 本轮输出总 Token 数（对应协议字段 `completion_tokens`），推理模型通常包含思考 Token */
  readonly outputTokens: number
  /** 由大模型服务端返回的真实前缀缓存命中 Token 数（对应 `prompt_cache_hit_tokens`） */
  readonly cachedInputTokens?: number
}

/**
 * 统一流式增量帧（可辨识联合类型 Discriminated Union）。
 * 上层消费者通过 `event.type` 收窄分支，避免手动判空；
 * Stage 3 将在此基础上升级为包含工具调用增量的完整 `StreamChunk` 协议。
 */
export type ChatStreamEvent =
  /** 推理模型的思考过程增量片段，与正文分离以便 UI 折叠展示 */
  | { readonly type: 'reasoning'; readonly text: string }
  /** 可见回复正文增量片段 */
  | { readonly type: 'text'; readonly text: string }
  /** 服务端随流末尾发回的 Token 计费统计（需开启 `stream_options.include_usage`） */
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  /** 流正常结束信号，携带 `finish_reason`（如 `stop`、`length`、`tool_calls`） */
  | { readonly type: 'done'; readonly finishReason: string }
  /** 网络异常、HTTP 非 2xx 或用户取消等终态事件；以数据事件而非未捕获异常向上传递 */
  | { readonly type: 'error'; readonly message: string; readonly status?: number }

/**
 * 单个模型的计价与窗口约束配置。
 * 统一使用“美元 / 百万 Token（USD / 1M tokens）”作为计价单位，与主流 LLM 官方账单一致。
 */
export interface ModelPricing {
  /** 模型标识（如 `deepseek-chat`、`deepseek-reasoner`） */
  readonly model: string
  /** 未命中缓存（Cache Miss）的输入单价，单位：USD / 1M tokens */
  readonly inputMissPerMillion: number
  /** 命中 KV Cache（Cache Hit）的输入单价，单位：USD / 1M tokens，通常远低于 Miss 单价 */
  readonly inputHitPerMillion: number
  /** 输出单价（USD / 1M tokens）；受限于 Decode 阶段显存带宽瓶颈，通常显著高于输入 */
  readonly outputPerMillion: number
  /** 模型上下文窗口上限（输入 + 输出共享的 Token 总预算） */
  readonly contextWindow: number
}

/**
 * 一轮请求相对上一轮的前缀缓存（Prefix Caching）分析结果。
 * 所有金额单位均为美元（USD），比例字段范围固定在 [0, 1]。
 */
export interface PrefixCacheAnalysis {
  /** 当前请求估算的总输入 Token 数 */
  readonly totalInputTokens: number
  /** 按推理引擎块大小（默认 64 tokens）向下对齐后可复用的缓存 Token 数 */
  readonly cachedTokens: number
  /** 未命中缓存、必须重新执行 Prefill 计算并按全价计费的输入 Token 数 */
  readonly uncachedInputTokens: number
  /** 前缀缓存命中率（`cachedTokens / totalInputTokens`，范围 0 ~ 1） */
  readonly cacheHitRate: number
  /** 与上一轮规范化前缀文本的最长公共前缀字符数（LCP） */
  readonly lcpChars: number
  /** 假设完全没有 KV Cache（全部按 Miss 单价）时的输入成本（USD） */
  readonly inputCostWithoutCache: number
  /** 启用 KV Cache（命中部分按 Hit 单价、其余按 Miss 单价）后的实际输入成本（USD） */
  readonly inputCostWithCache: number
  /** 本轮通过前缀缓存节省的美元金额，恒 >= 0 */
  readonly savedUsd: number
  /** 相对上一轮是否发生 System Prompt 内容变更（通常会引发第 0 块哈希变化与缓存雪崩） */
  readonly systemPromptChanged: boolean
}

/**
 * 持久化到会话统计与 Markdown 成本表中的单轮实测指标。
 */
export interface TurnMetrics {
  /** 从 1 开始递增的轮次序号 */
  readonly turnIndex: number
  /** 本轮实际调用的模型标识（支持会话中途切换模型） */
  readonly model: string
  /** 首字延迟 Time To First Token（毫秒），收到首个 reasoning 或 text 分块时记录 */
  readonly ttftMs: number
  /** 本轮请求从发出到流结束的总耗时（毫秒） */
  readonly totalMs: number
  /** 本轮输入总 Token 数（优先采信服务端 `usage`，否则回退本地估算） */
  readonly inputTokens: number
  /** 本轮输出总 Token 数（优先采信服务端 `usage`，否则回退本地估算） */
  readonly outputTokens: number
  /** 本轮命中 KV Cache 的输入 Token 数 */
  readonly cachedTokens: number
  /** 本轮缓存命中率（0 ~ 1） */
  readonly cacheHitRate: number
  /** 本轮总费用（实际输入费用 + 输出费用，单位 USD） */
  readonly costUsd: number
  /** 本轮相对无缓存基准节省的输入费用（USD） */
  readonly savedUsd: number
  /** 本轮是否检测到 System Prompt 变更导致的缓存击穿 */
  readonly systemPromptChanged: boolean
  /** 本轮是否因错误或 `AbortSignal` 取消而提前终止 */
  readonly aborted: boolean
}

/**
 * 可落盘为 JSON 文件的会话完整快照。
 * 携带 `version: 1` 字面量用于加载时的结构校验，便于未来演进格式时安全迁移。
 */
export interface SessionSnapshot {
  /** 快照 Schema 版本号，当前固定为 1 */
  readonly version: 1
  /** 会话唯一标识 */
  readonly id: string
  /** 创建时间（ISO 8601 字符串） */
  readonly createdAt: string
  /** 最近一次保存/导出时间（ISO 8601 字符串） */
  readonly updatedAt: string
  /** 生成该会话所使用的客户端提供方标识 */
  readonly provider: 'deepseek' | 'offline-simulator'
  /** 当前激活的模型标识 */
  readonly model: string
  /** 按时间顺序排列的完整对话消息（包含供展示/导出的 `reasoning`） */
  readonly messages: ChatMessage[]
  /** 与对话轮次一一对应的延迟、Token 与成本指标记录 */
  readonly metrics: TurnMetrics[]
}

/**
 * 发起一次流式对话所需的请求参数对象。
 * 与具体 HTTP 实现解耦，可同时被真实 DeepSeek 客户端与离线模拟器消费。
 */
export interface ChatRequest {
  /** 目标模型标识 */
  readonly model: string
  /** 发送给模型的消息数组（调用方应已剥离 `reasoning` 等纯 UI 字段） */
  readonly messages: readonly ChatMessage[]
  /** 可选采样温度，越低输出越确定；推理模型场景下通常省略 */
  readonly temperature?: number
  /** 可选输出 Token 硬上限（注意：对推理模型而言此预算同时覆盖思考与正文） */
  readonly maxTokens?: number
  /** 可选取消信号，触发后底层必须中止 HTTP 请求或定时器并释放流资源 */
  readonly signal?: AbortSignal
}

/**
 * 统一的流式对话客户端接口（面向接口编程的最小能力 Seam）。
 * 上层 `DshChatSession` 仅依赖该契约，因此无需 API Key 即可无缝切换到离线模拟器。
 */
export interface ChatStreamClient {
  /** 实现来源标识，用于在终端横幅与导出的会话快照中标记真实 API 或离线模拟 */
  readonly provider: 'deepseek' | 'offline-simulator'
  /** 发起一次流式补全并返回异步事件流，支持上层 `for await` 背压消费与随时中断 */
  streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent>
}
