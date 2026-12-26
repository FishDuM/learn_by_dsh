/**
 * 阶段 0 大作业：零依赖 SSE 字节流解析器 + DeepSeek HTTP 客户端 + 高保真离线模拟器
 *
 * 重点掌握三个工业级流式工程细节：
 * 1. TCP 不保证按“行”或按“UTF-8 字符”切包——必须使用 `TextDecoder({ stream: true })` 跨包拼装多字节中文；
 * 2. SSE 允许 `\r\n` / `\n` 混用、`: comment` 心跳注释行、多行 `data:` 拼接，以空行 `\n\n` 作为事件边界；
 * 3. `AbortSignal` 触发取消时必须在 finally 中安全释放 reader 锁，避免连接泄漏。
 */

import { analyzePrefixCache, estimateMessagesTokens, estimateTokens, getPricing } from './cost-analyzer.ts'
import type { ChatRequest, ChatStreamClient, ChatStreamEvent } from './types.ts'

/**
 * 严格遵循 WHATWG SSE 规范的异步流解析器。
 *
 * 将原始字节流 `ReadableStream<Uint8Array>` 逐帧转换为完整的 `data` 载荷字符串，
 * 自动忽略 `: keep-alive` 心跳注释行并在遇到 `data: [DONE]` 终止哨兵时立即停止。
 * 使用 `async function*` 异步生成器以天然支持上层 `for await` 背压消费与随时 `break`。
 *
 * @param stream HTTP 响应体等提供的原始二进制字节流
 * @param signal 可选取消信号，中断读取并触发 `finally` 释放连接
 * @yields 每条完整 SSE 事件合并后的 `data` 文本载荷（多行 `data:` 以 `\n` 连接）
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  // 1. 获取流的独占读取器（注意：必须在 finally 中 cancel + releaseLock 归还所有权）
  const reader = stream.getReader()
  // 关键！启用 stream: true 状态机后会暂存末尾未凑齐的 UTF-8 字节
  // （例如 3 字节中文汉字“你” E4 BD A0 若被 TCP 拆成 [E4, BD] 与 [A0]，不会提前变成乱码替换符）
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  // 同一条 SSE 事件允许出现多个 `data:` 行，先暂存并在遇到空行时用 `\n` 拼接
  let dataLines: string[] = []

  // 将已累积的 data 行弹出为一条完整事件载荷；若无内容则返回 null
  const flushEvent = (): string | null => {
    if (dataLines.length === 0) return null
    const payload = dataLines.join('\n')
    dataLines = []
    return payload
  }

  try {
    // 2. 循环读取底层字节分块，直到流自然结束或外部取消
    while (true) {
      if (signal?.aborted) return
      const { value, done } = await reader.read()
      if (done) break

      // 3. 以流模式解码新字节并追加到行缓冲区（避免半个多字节字符被提前替换）
      buffer += decoder.decode(value, { stream: true })
      // 统一将 CRLF(\r\n) 和孤立 CR(\r) 归一化为 LF(\n)，防止网关转换换行符导致空行判定失效
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

      // 4. 逐行消费缓冲区中已凑齐换行符的完整行；末尾未换行的半行留在 buffer 等待下一包
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')

        // 4a. 空行标志着一条完整 SSE Event 的边界（而非单个换行符）
        if (line === '') {
          const payload = flushEvent()
          if (payload !== null) {
            // OpenAI 兼容流式协议以 `[DONE]` 表示全部生成结束，之后若仍有残留帧也不再发出
            if (payload.trim() === '[DONE]') return
            yield payload
          }
          continue
        }

        // 4b. 冒号开头是 SSE 注释行（服务端在长推理期间常用 `: keep-alive` 保活防止代理超时断连）
        if (line.startsWith(':')) continue

        // 4c. 收集 `data:` 字段载荷；规范规定冒号后若紧跟单个空格必须剥离该空格
        if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
        // event: / id: / retry: 字段在 LLM Chat API 中通常无需处理，保持容错跳过
      }
    }

    // 5. 流正常关闭时，无参数调用 decode() 刷出解码器内部可能残留的末尾字节
    buffer += decoder.decode()
    // 若服务端关闭连接前最后一条 `data:` 缺少末尾空行 `\n\n`，在此处兜底抢救发出
    if (buffer.trim().startsWith('data:')) {
      const rest = buffer.trim()
      const content = rest.startsWith('data: ') ? rest.slice(6) : rest.slice(5)
      dataLines.push(content)
    }
    const tail = flushEvent()
    if (tail !== null && tail.trim() !== '[DONE]') {
      yield tail
    }
  } finally {
    // 6. 无论正常结束、上层提前 break、抛错还是 Abort，都确保通知底层取消并释放 reader 锁，防句柄泄漏
    try {
      await reader.cancel()
    } catch {
      // 忽略流已结束或已取消时的重复 cancel 错误
    }
    reader.releaseLock()
  }
}

/**
 * `DeepSeekHttpClient` 的初始化选项。
 */
export interface DeepSeekClientOptions {
  /** API 访问密钥（通过 `Authorization: Bearer ...` 请求头发送） */
  readonly apiKey: string
  /** 可选自定义网关根路径，默认直连 DeepSeek 官方 v1 端点，兼容 Ollama/代理服务 */
  readonly baseUrl?: string
}

/**
 * 零依赖原生 `fetch` 实现的 DeepSeek / OpenAI 兼容流式客户端。
 */
export class DeepSeekHttpClient implements ChatStreamClient {
  /** 固定提供方标识，供会话快照与 CLI 横幅区分真实 API 与离线模拟器 */
  readonly provider = 'deepseek' as const
  private readonly apiKey: string
  private readonly baseUrl: string

  /**
   * 构造 HTTP 客户端实例，并移除 `baseUrl` 末尾多余斜杠以免拼出 `//chat/completions`。
   *
   * @param options 密钥与可选端点地址
   */
  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
  }

  /**
   * 发起流式 Chat Completions POST 请求，并将服务端 SSE 帧翻译为统一的 `ChatStreamEvent`。
   *
   * @param request 模型、规范消息列表、可选采样参数与取消信号
   * @yields 统一的 reasoning / text / usage / done / error 流式事件
   */
  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    // 1. 组装请求体：显式开启 stream_options.include_usage，否则流末尾默认不返回 Token 用量与缓存命中数
    const body = {
      model: request.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      // 仅透传协议允许的字段，避免本地 reasoning / createdAt 等展示属性泄漏到 HTTP 报文
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      })),
    }

    // 2. 发起 HTTP 请求；将网络异常或 Abort 转为 `error` 事件而非直接抛出，保持上层流式消费流程统一
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      })
    } catch (err) {
      if (request.signal?.aborted) {
        yield { type: 'error', message: '请求已由用户取消' }
        return
      }
      yield {
        type: 'error',
        message: `网络请求失败: ${err instanceof Error ? err.message : String(err)}`,
      }
      return
    }

    // 3. 处理非 2xx HTTP 错误或空响应体，截取前 300 字符防止错误 HTML 刷爆终端
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => response.statusText)
      yield {
        type: 'error',
        status: response.status,
        message: `HTTP ${response.status}: ${text.slice(0, 300)}`,
      }
      return
    }

    // 4. 逐帧解析 SSE 载荷并映射为内部统一事件
    let finishReason = 'stop'
    for await (const payload of parseSseStream(response.body, request.signal)) {
      let parsed: any
      try {
        parsed = JSON.parse(payload)
      } catch {
        // 个别网关可能夹杂非 JSON 状态帧，容错跳过以免中断整条回复
        continue
      }

      // 服务端通常在最后一个 choices 为空的帧中返回整轮 usage 统计
      if (parsed.usage) {
        yield {
          type: 'usage',
          usage: {
            inputTokens: parsed.usage.prompt_tokens ?? 0,
            outputTokens: parsed.usage.completion_tokens ?? 0,
            cachedInputTokens: parsed.usage.prompt_cache_hit_tokens,
          },
        }
      }

      const choice = parsed.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason

      const delta = choice.delta
      if (!delta) continue

      // 分别推送推理思考流与可见正文流，确保 UI 层可独立折叠渲染
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        yield { type: 'reasoning', text: delta.reasoning_content }
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text', text: delta.content }
      }
    }

    // 5. 流顺利消费完毕，发出携带最终结束原因的 done 帧
    yield { type: 'done', finishReason }
  }
}

/**
 * `OfflineSimulatorClient` 的延迟模拟配置。
 */
export interface OfflineSimulatorOptions {
  /** 模拟每个流式文本分块的生成延迟（毫秒），单元测试中可设为 0 以加速执行 */
  readonly chunkDelayMs?: number
  /** 模拟未命中缓存时的 Prefill 基础延迟（毫秒），用于直观体现命中率对 TTFT 的影响 */
  readonly prefillDelayMs?: number
}

/**
 * 高保真离线流式模拟器：
 * - 不需要任何 API Key 即可跑通全部交互命令与测试；
 * - 会真实记录上一轮请求消息，模拟 KV-Cache 命中率对首字延迟（TTFT）与 `cachedInputTokens` 的影响；
 * - 会模拟推理模型（deepseek-reasoner）先吐 reasoning 思考过程再吐正文！
 */
export class OfflineSimulatorClient implements ChatStreamClient {
  /** 固定提供方标识 */
  readonly provider = 'offline-simulator' as const
  private readonly chunkDelayMs: number
  private readonly prefillDelayMs: number
  /** 模拟推理集群内存中保留的上一轮前缀消息，用于计算跨轮 KV 命中率 */
  private lastMessages: ChatRequest['messages'] = []

  constructor(options: OfflineSimulatorOptions = {}) {
    this.chunkDelayMs = options.chunkDelayMs ?? 12
    this.prefillDelayMs = options.prefillDelayMs ?? 45
  }

  /**
   * 模拟一次完整的流式推理过程（Prefill 延迟 -> reasoning 分块 -> text 分块 -> usage -> done）。
   *
   * @param request 会话请求参数
   * @yields 与真实 DeepSeek 客户端完全同构的 `ChatStreamEvent` 序列
   */
  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    // 1. 复盘本轮相对上一轮的 Prefix Cache 命中情况，并浅拷贝消息防止外部后续修改影响记录
    const pricing = getPricing(request.model)
    const cache = analyzePrefixCache(this.lastMessages, request.messages, pricing)
    this.lastMessages = request.messages.map((m) => ({ ...m }))

    // 2. 模拟真实 TTFT：保留 25% 固定网络/调度开销，其余 75% 随未命中 Token 比例线性缩放
    const uncachedRatio = cache.totalInputTokens > 0 ? cache.uncachedInputTokens / cache.totalInputTokens : 1
    const simulatedPrefill = Math.round(this.prefillDelayMs * (0.25 + 0.75 * uncachedRatio))
    if (simulatedPrefill > 0) {
      await sleepWithAbort(simulatedPrefill, request.signal)
      if (request.signal?.aborted) return
    }

    // 3. 提取最新用户提问与当前轮数，决定是否生成推理模型的思考过程
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    const userTurns = request.messages.filter((m) => m.role === 'user').length
    const isReasoner = request.model.includes('reasoner')

    const { reasoning, answer } = buildSimulatedReply(lastUser, userTurns, cache.cacheHitRate, cache.systemPromptChanged, isReasoner)

    // 4. 若为推理模型，先按 6 字符步长流式吐出思考过程；每次等待前后均检查取消信号
    if (reasoning) {
      for (const piece of sliceText(reasoning, 6)) {
        if (request.signal?.aborted) return
        if (this.chunkDelayMs > 0) await sleepWithAbort(this.chunkDelayMs, request.signal)
        if (request.signal?.aborted) return
        yield { type: 'reasoning', text: piece }
      }
    }

    // 5. 再按相同步长流式吐出可见回答正文
    for (const piece of sliceText(answer, 6)) {
      if (request.signal?.aborted) return
      if (this.chunkDelayMs > 0) await sleepWithAbort(this.chunkDelayMs, request.signal)
      if (request.signal?.aborted) return
      yield { type: 'text', text: piece }
    }

    // 6. 补发估算的 usage 统计（含模拟的真实服务端缓存命中数）与 done 帧
    const inputTokens = estimateMessagesTokens(request.messages)
    const outputTokens = estimateTokens(reasoning) + estimateTokens(answer)

    yield {
      type: 'usage',
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: cache.cachedTokens,
      },
    }
    yield { type: 'done', finishReason: 'stop' }
  }
}

/**
 * 根据用户关键词与当前缓存状态构造教学向的模拟回复内容。
 */
function buildSimulatedReply(
  userText: string,
  turnCount: number,
  cacheHitRate: number,
  systemChanged: boolean,
  isReasoner: boolean,
): { reasoning: string; answer: string } {
  const hitPercent = (cacheHitRate * 100).toFixed(1)
  // 根据三种典型场景生成对应的缓存诊断说明（击穿 / 冷启动 / 命中）
  const cacheNote = systemChanged
    ? '⚠️ 检测到 System Prompt 被修改，前缀缓存发生击穿（命中率归零），所有历史 Token 都必须重新执行 Prefill。'
    : turnCount === 1
      ? '这是第 1 轮对话，服务端尚未建立前缀缓存，所以本次为冷启动 Prefill。'
      : `本次为第 ${turnCount} 轮对话，前面的稳定前缀已命中 KV Cache（命中率约 ${hitPercent}%），首字延迟和输入费用显著下降。`

  const reasoning = isReasoner
    ? `分析用户输入：“${userText.slice(0, 40)}”。当前处于第 ${turnCount} 轮对话，${systemChanged ? '系统提示词刚发生变更，需要提示缓存击穿风险' : '前缀结构稳定，可以重点阐述核心机制'}。我将用清晰易懂的中文分点回答。`
    : ''

  if (userText.includes('缓存') || userText.includes('KV') || userText.includes('cache')) {
    return {
      reasoning,
      answer: [
        `KV Cache（键值缓存）与 Prefix Caching（前缀缓存）是 2026 年 AI Agent 省钱提速的第一铁律。`,
        `1. Prefill 阶段负责并行吞入全部输入并生成 K/V 矩阵；Decode 阶段每次只预测 1 个新 Token。`,
        `2. 只要两次请求“从第 0 个 Token 开始连续完全一致”，服务端就可以直接复用已有 K/V，无需重算！`,
        `3. ${cacheNote}`,
      ].join('\n'),
    }
  }

  if (userText.includes('SSE') || userText.includes('流式') || userText.includes('stream')) {
    return {
      reasoning,
      answer: [
        `SSE（Server-Sent Events）是 LLM API 最常用的单向流式传输协议：`,
        `- 服务端保持一条 HTTP 长连接，不断推送 \`data: {...}\\n\\n\` 文本帧；`,
        `- 客户端必须使用 \`TextDecoder('utf-8')\` 配合 \`{ stream: true }\`，避免中文 3 字节被 TCP 拆包劈成乱码；`,
        `- ${cacheNote}`,
      ].join('\n'),
    }
  }

  return {
    reasoning,
    answer: [
      `收到你的第 ${turnCount} 轮提问：“${userText}”。`,
      `（离线模拟器模式已启用：当前无需 API Key 即可完整体验流式输出、思考折叠、成本统计与 Markdown 导出；配置 \`DEEPSEEK_API_KEY\` 后可直连真实 DeepSeek。）`,
      `📊 缓存状态：${cacheNote}`,
    ].join('\n'),
  }
}

/**
 * 按固定步长切分字符串以模拟服务端逐 Token 推送的效果。
 */
function sliceText(text: string, step: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += step) {
    out.push(text.slice(i, i + step))
  }
  return out
}

/**
 * 支持 `AbortSignal` 即时唤醒并彻底清理事件监听器的异步延时函数。
 *
 * 工程要点：
 * - 若定时器先到期，必须调用 `removeEventListener` 摘掉 `onAbort`，防止长循环中同一个 `AbortSignal` 堆积闭包导致内存泄漏；
 * - 若 `abort` 先触发，立即 `clearTimeout` 避免产生悬空定时器。
 */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
