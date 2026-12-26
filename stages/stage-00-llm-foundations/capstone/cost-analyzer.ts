/**
 * 阶段 0 大作业：Token 估算器 & KV-Cache（Prefix Caching）成本分析器
 *
 * 核心直觉：
 * 1. BPE 分词器对英文单词、代码符号和中文汉字的切分密度完全不同；
 * 2. LLM 服务端的 Prefix Caching（前缀缓存）只在“从第 0 个 Token 开始连续完全一致”时命中；
 *    只要开头改了一个字符（例如把当前时间写进 System Prompt），后面的整段历史缓存就会瞬间雪崩击穿！
 */

import type { ChatMessage, ModelPricing, PrefixCacheAnalysis } from './types.ts'

/**
 * 内置 2026 常见参考计价表（仅用于教学估算，单位：USD / 1M Tokens，真实计价以各家官网为准）。
 * 注意 Hit 与 Miss 单价相差约 4 倍，这就是保持静态前缀稳定能显著省钱的经济学来源。
 */
export const DEFAULT_PRICING_TABLE: Record<string, ModelPricing> = {
  'deepseek-chat': {
    model: 'deepseek-chat',
    inputMissPerMillion: 0.27,
    inputHitPerMillion: 0.07,
    outputPerMillion: 1.1,
    contextWindow: 128_000,
  },
  'deepseek-reasoner': {
    model: 'deepseek-reasoner',
    inputMissPerMillion: 0.55,
    inputHitPerMillion: 0.14,
    outputPerMillion: 2.19,
    contextWindow: 128_000,
  },
}

/**
 * 查询指定模型的计价与窗口配置。
 * 对未收录的自定义模型名（如兼容代理或本地模型），优雅回退到 `deepseek-chat` 基准单价，
 * 避免命令行切换模型时直接抛错。
 *
 * @param model 模型标识字符串
 * @returns 对应的 `ModelPricing` 配置对象
 */
export function getPricing(model: string): ModelPricing {
  // 1. 优先命中内置计价表；2. 未命中时返回保守默认配置并保留调用方传入的 model 名称
  return (
    DEFAULT_PRICING_TABLE[model] ?? {
      model,
      inputMissPerMillion: 0.27,
      inputHitPerMillion: 0.07,
      outputPerMillion: 1.1,
      contextWindow: 128_000,
    }
  )
}

/**
 * 教学级精确启发式 Token 估算器（无需下载几百 MB 的 tiktoken wasm 词表）
 *
 * 经验规则（与主流 BPE 分词器实测高度接近）：
 * - CJK 中文/日文/韩文字符：平均约 0.65 token / 字（部分高频双字词会合并，生僻字可能 1~2 token）
 * - ASCII 英文单词：平均约 1.3 token / 词（或约 4 字符 / token）
 * - 代码符号/标点/换行：密集符号通常会单独成 token
 *
 * @param text 待估算的原始文本
 * @returns 估算的 Token 数；空字符串返回 0，非空字符串至少返回 1
 */
export function estimateTokens(text: string): number {
  // 1. 空文本不产生任何 Token，直接短路返回
  if (!text) return 0

  let cjkChars = 0
  let symbolChars = 0
  let otherAsciiChars = 0

  // 2. 用 for...of 按 Unicode 码点遍历（而非下标），避免 4 字节 Emoji 代理对被重复拆成两个半字符
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    // CJK 统一表意文字（0x4e00~0x9fff）、CJK 标点（0x3000~0x303f）及全角 ASCII/标点（0xff00~0xffef）
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1
    } else if (/[{}[\]().,;:!?<>+\-*/=\\|`~@#$%^&"']/.test(ch)) {
      // 代码与 JSON 中高频出现的标点/运算符，BPE 很难将它们与相邻词合并
      symbolChars += 1
    } else {
      // 其余字母、数字与空白字符（近似按每 4 个字符 1 个 Token 折算）
      otherAsciiChars += 1
    }
  }

  // 3. 加权求和并向上取整；非空文本保底 1 token，防止出现“有内容但估算为 0”的反直觉结果
  const total = cjkChars * 0.65 + symbolChars * 0.55 + otherAsciiChars / 4
  return Math.max(1, Math.ceil(total))
}

/**
 * 估算整个 `messages[]` 数组的输入 Token 数（包含角色/消息边界的协议开销）。
 *
 * 为什么不能只累加 `content`？因为服务端会通过 Chat Template 在每条消息外包裹
 * 特殊控制 Token（如 `<|im_start|>role\n...<|im_end|>`），空消息依然消耗固定开销。
 *
 * @param messages 按顺序排列的对话消息列表
 * @returns 包含消息结构开销的估算总输入 Token 数
 */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  if (messages.length === 0) return 0
  // 1. 整段请求收尾的 priming overhead（引导模型开始作为 assistant 续写）
  let total = 3
  // 2. 逐条累加消息边界开销、正文 Token 及可选的工具调用参数 Token
  for (const msg of messages) {
    total += 4 // 每条消息的 <|role|> / 换行 / <|end|> 分隔符协议开销
    if (msg.content) {
      total += estimateTokens(msg.content)
    }
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        // 工具调用除函数名与参数 JSON 字符串外，还包含 id/type/结构键名的固定开销（约 6 tokens）
        total += estimateTokens(tc.function.name) + estimateTokens(tc.function.arguments) + 6
      }
    }
  }
  return total
}

/**
 * 将消息数组序列化为用于 Prefix Caching 最长公共前缀（LCP）比对的稳定规范文本。
 *
 * 不变式：
 * - 刻意剥离仅用于前端展示的 `reasoning` 与 `createdAt` 字段，
 *   确保 LCP 严格反映真正发往模型上下文的字节序列。
 * - 使用显式分隔标记（`<|role:...|>`, `<|end|>`）防止不同消息边界拼接后发生误命中。
 *
 * @param messages 待序列化的消息列表
 * @returns 确定性的规范前缀字符串
 */
export function serializePromptPrefix(messages: readonly ChatMessage[]): string {
  return messages
    .map((m) => {
      // 将 null 内容归一化为空串，与协议中无正文的工具调用消息保持稳定格式
      const base = `<|role:${m.role}|>\n${m.content ?? ''}`
      // 若包含工具调用，将其完整纳入序列化串（顺序或参数变化都会导致前缀失配）
      const tools =
        m.tool_calls && m.tool_calls.length > 0
          ? `\n<|tools:${JSON.stringify(m.tool_calls)}|>`
          : ''
      // 工具回填消息必须包含 tool_call_id，确保配对 ID 变化能被检测出来
      const callId = m.tool_call_id ? `\n<|call_id:${m.tool_call_id}|>` : ''
      return `${base}${tools}${callId}\n<|end|>\n`
    })
    .join('')
}

/**
 * 计算两个字符串的最长公共前缀长度（LCP，Longest Common Prefix）。
 * 使用 `charCodeAt` 逐 UTF-16 码元比对，避免产生额外子串内存分配。
 *
 * @param a 上一轮规范化前缀文本
 * @param b 当前轮规范化前缀文本
 * @returns 公共前缀的字符数（UTF-16 code unit 计数）
 */
export function longestCommonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  // 一旦遇到首个不相等字符立即终止：Causal Attention 链式依赖决定后续全部失配
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1
  }
  return i
}

/**
 * 分析当前请求相对上一轮请求的 Prefix Caching 命中率与输入成本变化。
 *
 * 物理机制背景：
 * 真实 GPU 推理引擎（如 vLLM PagedAttention / SGLang / DeepSeek）以固定大小的块
 * （block，常见 64 tokens）为最小粒度哈希并复用 KV Cache，因此不足一个完整 block
 * 的公共前缀尾部无法命中缓存，本函数通过 `Math.floor(capped / blockSize) * blockSize`
 * 向下对齐模拟真实账单（传入 `blockSize = 1` 可关闭对齐）。
 *
 * @param previousMessages 上一轮真实发给模型的消息数组
 * @param currentMessages 当前轮准备发给模型的消息数组
 * @param pricing 模型计价配置（Hit / Miss 单价）
 * @param blockSize KV Cache 块对齐粒度，默认 64 tokens
 * @returns 包含命中 Token 数、命中率、节省金额与 System 变更告警的分析对象
 */
export function analyzePrefixCache(
  previousMessages: readonly ChatMessage[],
  currentMessages: readonly ChatMessage[],
  pricing: ModelPricing,
  blockSize = 64,
): PrefixCacheAnalysis {
  // 1. 先估算当前轮总输入 Token，并独立检查 System Prompt 是否被改写（用于弹出击穿告警）
  const totalInputTokens = estimateMessagesTokens(currentMessages)
  const prevSystem = previousMessages.find((m) => m.role === 'system')?.content ?? ''
  const currSystem = currentMessages.find((m) => m.role === 'system')?.content ?? ''
  const systemPromptChanged = previousMessages.length > 0 && prevSystem !== currSystem

  // 2. 冷启动分支：没有上一轮请求时缓存必然为空，全部按 Miss 单价执行 Prefill
  if (previousMessages.length === 0) {
    const cost = (totalInputTokens / 1_000_000) * pricing.inputMissPerMillion
    return {
      totalInputTokens,
      cachedTokens: 0,
      uncachedInputTokens: totalInputTokens,
      cacheHitRate: 0,
      lcpChars: 0,
      inputCostWithoutCache: cost,
      inputCostWithCache: cost,
      savedUsd: 0,
      systemPromptChanged: false,
    }
  }

  // 3. 将两轮消息规范化后求最长公共前缀（LCP）长度
  const prevSerialized = serializePromptPrefix(previousMessages)
  const currSerialized = serializePromptPrefix(currentMessages)
  const lcpChars = longestCommonPrefixLength(prevSerialized, currSerialized)

  // 4. 估算公共前缀对应的 Token 数，钳制在 totalInputTokens 内并按 blockSize 向下取整
  const rawCached = estimateTokens(currSerialized.slice(0, lcpChars))
  const capped = Math.min(rawCached, totalInputTokens)
  // 例：rawCached = 190、blockSize = 64 -> 仅前 2 个完整块（128 tokens）可被复用
  const alignedCached = blockSize > 1 ? Math.floor(capped / blockSize) * blockSize : capped

  // 5. 分别计算“无缓存基准输入费”与“命中后实际输入费”，差值即本轮节省金额
  const uncachedInputTokens = Math.max(0, totalInputTokens - alignedCached)
  const inputCostWithoutCache = (totalInputTokens / 1_000_000) * pricing.inputMissPerMillion
  const inputCostWithCache =
    (alignedCached / 1_000_000) * pricing.inputHitPerMillion +
    (uncachedInputTokens / 1_000_000) * pricing.inputMissPerMillion

  return {
    totalInputTokens,
    cachedTokens: alignedCached,
    uncachedInputTokens,
    cacheHitRate: totalInputTokens > 0 ? alignedCached / totalInputTokens : 0,
    lcpChars,
    inputCostWithoutCache,
    inputCostWithCache,
    savedUsd: Math.max(0, inputCostWithoutCache - inputCostWithCache),
    systemPromptChanged,
  }
}

/**
 * 计算输出 Token 的美元费用（输出不参与 Prefix Caching，一律按 `outputPerMillion` 计费）。
 *
 * @param outputTokens 本轮生成（含思考与正文）的 Token 数
 * @param pricing 模型计价配置
 * @returns 输出费用（USD）
 */
export function computeOutputCost(outputTokens: number, pricing: ModelPricing): number {
  return (outputTokens / 1_000_000) * pricing.outputPerMillion
}

/**
 * 生成用于终端展示的上下文窗口占用进度条（ASCII 块状可视化）。
 *
 * @param usedTokens 当前已占用的上下文 Token 数
 * @param contextWindow 模型标称上下文窗口上限
 * @param width 进度条字符宽度，默认 20 格
 * @returns 形如 `[████░░░░░░░░░░░░░░░░] 20.0%` 的字符串
 */
export function renderContextBar(usedTokens: number, contextWindow: number, width = 20): string {
  // 钳制比例到 [0, 1]，防止异常超大输入导致 String.repeat 传入负数抛 RangeError
  const ratio = Math.min(1, Math.max(0, usedTokens / contextWindow))
  const filled = Math.round(ratio * width)
  const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
  return `[${bar}] ${(ratio * 100).toFixed(1)}%`
}
