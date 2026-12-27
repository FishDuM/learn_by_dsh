/**
 * 阶段 0 练习骨架：零依赖 SSE 字节流解析器 + DeepSeek HTTP 客户端 + 离线模拟器
 *
 * 重点掌握三个工业级流式工程细节：
 * 1. TCP 不保证按“行”或“UTF-8 字符”切包——必须使用 `TextDecoder('utf-8')` + `{ stream: true }`；
 * 2. SSE 支持 `\r\n`/`\n` 混用、`: comment` 心跳注释、多行 `data:` 拼接，以空行 `\n\n` 作为事件边界；
 * 3. `AbortSignal` 取消时必须在 `finally` 中安全释放 `reader` 锁，避免连接泄漏。
 *
 * 参考实现：`../capstone/sse-client.ts`
 */

import type { ChatRequest, ChatStreamClient, ChatStreamEvent } from '../capstone/types.ts'

export type { ChatRequest, ChatStreamClient, ChatStreamEvent }

/**
 * 严格遵循 WHATWG SSE 规范的异步流解析器。
 *
 * TODO 实现步骤：
 * 1. 通过 `stream.getReader()` 获取 reader，创建 `new TextDecoder('utf-8')`、行缓冲 `buffer` 与 `dataLines: string[]`；
 * 2. 在 `while (true)` 中检查 `signal?.aborted`，读取 `{ value, done }`；
 * 3. 使用 `decoder.decode(value, { stream: true })` 解码并统一将 `\r\n` / `\r` 归一化为 `\n`；
 * 4. 逐行切出完整行：
 *    - 空行（`line === ''`）：将 `dataLines.join('\n')` 弹出；若为 `'[DONE]'` 立即 return，否则 `yield`；
 *    - 冒号开头（`: keep-alive`）：注释行，直接跳过；
 *    - `data:` 开头：剥离可选的单个前导空格后 push 到 `dataLines`；
 * 5. 流结束后无参调用 `decoder.decode()` 冲刷残留字节，兜底发出缺少末尾空行的最后一条 `data:`；
 * 6. 在 `finally` 中 `await reader.cancel().catch(() => {})` 并 `reader.releaseLock()`。
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  void stream
  void signal
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * `DeepSeekHttpClient` 初始化选项。
 */
export interface DeepSeekClientOptions {
  /** API 访问密钥（通过 `Authorization: Bearer ...` 发送） */
  readonly apiKey: string
  /** 可选自定义网关根路径，默认 `https://api.deepseek.com/v1` */
  readonly baseUrl?: string
}

/**
 * 零依赖原生 `fetch` 实现的 DeepSeek / OpenAI 兼容流式客户端。
 *
 * TODO 实现步骤：
 * 1. 在构造函数中保存 `apiKey`，移除 `baseUrl` 末尾多余斜杠；
 * 2. 在 `streamChat()` 中组装请求体（开启 `stream: true` 和 `stream_options: { include_usage: true }`，
 *    仅透传协议字段 `role`/`content`/`tool_calls`/`tool_call_id`）；
 * 3. 捕获网络异常与 `AbortError`，将其转为 `{ type: 'error', message }` 事件；
 * 4. 非 2xx HTTP 响应也转为 `{ type: 'error', status, message }`；
 * 5. 用 `parseSseStream(response.body, request.signal)` 逐帧解析 JSON，依次 yield `usage` / `reasoning` / `text` / `done`。
 */
export class DeepSeekHttpClient implements ChatStreamClient {
  readonly provider = 'deepseek' as const
  private readonly apiKey: string
  private readonly baseUrl: string

  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
  }

  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    void this.apiKey
    void this.baseUrl
    void request
    throw new Error('TODO: 请按阶段 0 教程完成实现')
  }
}

/**
 * `OfflineSimulatorClient` 的延迟模拟配置。
 */
export interface OfflineSimulatorOptions {
  /** 每个流式分块的模拟延迟（毫秒），单元测试中可设为 0 */
  readonly chunkDelayMs?: number
  /** 未命中缓存时的 Prefill 基础延迟（毫秒） */
  readonly prefillDelayMs?: number
}

/**
 * 高保真离线流式模拟器：无需 API Key 即可跑通完整对话、思考折叠与 KV Cache 命中率演示。
 *
 * TODO 实现步骤：
 * 1. 保存上一轮 `lastMessages`，每轮调用 `analyzePrefixCache` 计算缓存命中情况；
 * 2. 按未命中比例模拟 Prefill 延迟（支持 `request.signal` 提前中断）；
 * 3. 若 `request.model` 包含 `'reasoner'`，先分块 yield `{ type: 'reasoning', text }`；
 * 4. 再分块 yield `{ type: 'text', text }`；
 * 5. 最后 yield `{ type: 'usage', usage: { inputTokens, outputTokens, cachedInputTokens } }` 与 `{ type: 'done', finishReason: 'stop' }`。
 */
export class OfflineSimulatorClient implements ChatStreamClient {
  readonly provider = 'offline-simulator' as const
  private readonly chunkDelayMs: number
  private readonly prefillDelayMs: number

  constructor(options: OfflineSimulatorOptions = {}) {
    this.chunkDelayMs = options.chunkDelayMs ?? 12
    this.prefillDelayMs = options.prefillDelayMs ?? 45
  }

  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    void this.chunkDelayMs
    void this.prefillDelayMs
    void request
    throw new Error('TODO: 请按阶段 0 教程完成实现')
  }
}
