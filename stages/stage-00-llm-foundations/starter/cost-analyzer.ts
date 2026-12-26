/**
 * 阶段 0 练习骨架：Token 估算器 & KV-Cache（Prefix Caching）成本分析器
 *
 * 使用方法：
 * 1. 先运行 `pnpm test:starter stages/stage-00-llm-foundations/starter/starter.test.ts` 看到红灯（TODO 报错）；
 * 2. 按下面各函数的步骤提示逐个补全实现；
 * 3. 卡住时可对照参考实现 `../capstone/cost-analyzer.ts`；
 * 4. 全部通过后可继续完成 `sse-client.ts`。
 */

import type { ChatMessage, ModelPricing, PrefixCacheAnalysis } from '../capstone/types.ts'

export type { ChatMessage, ModelPricing, PrefixCacheAnalysis }

/**
 * 内置 2026 常见参考计价表（仅用于教学估算，单位：USD / 1M Tokens）。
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
 *
 * TODO 实现步骤：
 * 1. 优先从 `DEFAULT_PRICING_TABLE[model]` 查找内置模型单价；
 * 2. 未命中时返回保守默认配置（保留传入的 `model` 名称，单价参考 `deepseek-chat`）。
 */
export function getPricing(model: string): ModelPricing {
  void model
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 教学级启发式 Token 估算器（无需下载 tiktoken wasm 词表）。
 *
 * TODO 实现步骤：
 * 1. 若 `text` 为空字符串，直接返回 `0`；
 * 2. 使用 `for (const ch of text)` 按 Unicode 码点遍历（避免 4 字节 Emoji 代理对被拆错），统计：
 *    - `cjkChars`：CJK 统一表意文字（0x4e00~0x9fff）、CJK 标点（0x3000~0x303f）、全角字符（0xff00~0xffef）；
 *    - `symbolChars`：高频代码/JSON 符号（括号、标点、运算符、引号等，参见 `../capstone/cost-analyzer.ts` 中的正则）；
 *    - `otherAsciiChars`：其余字母、数字与空白字符；
 * 3. 按经验权重求和：`cjkChars * 0.65 + symbolChars * 0.55 + otherAsciiChars / 4`；
 * 4. 向上取整并保底至少为 `1`（`Math.max(1, Math.ceil(total))`）。
 */
export function estimateTokens(text: string): number {
  void text
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 估算整个 `messages[]` 数组的输入 Token 数（包含角色/消息边界协议开销）。
 *
 * TODO 实现步骤：
 * 1. 空数组直接返回 `0`；
 * 2. 初始 priming overhead 计 `3` tokens；
 * 3. 遍历每条消息：
 *    - 每条消息固定加 `4` tokens 分隔符开销；
 *    - 若有 `msg.content`，累加 `estimateTokens(msg.content)`；
 *    - 若有 `msg.tool_calls`，逐个累加 `estimateTokens(name) + estimateTokens(arguments) + 6`。
 */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  void messages
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 将消息数组序列化为用于 Prefix Caching LCP 比对的稳定规范文本。
 *
 * TODO 实现步骤：
 * 1. 刻意剥离纯展示字段（`reasoning`、`createdAt`），只保留发往模型的协议字段；
 * 2. 每条消息格式化为 `<|role:${m.role}|>\n${m.content ?? ''}`；
 * 3. 若有 `tool_calls`，追加 `\n<|tools:${JSON.stringify(m.tool_calls)}|>`；
 * 4. 若有 `tool_call_id`，追加 `\n<|call_id:${m.tool_call_id}|>`；
 * 5. 末尾拼 `\n<|end|>\n` 并 `join('')`。
 */
export function serializePromptPrefix(messages: readonly ChatMessage[]): string {
  void messages
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 计算两个字符串的最长公共前缀长度（LCP）。
 *
 * TODO 实现步骤：
 * 1. 取 `limit = Math.min(a.length, b.length)`；
 * 2. 使用 `while` 循环逐个比较 `a.charCodeAt(i) === b.charCodeAt(i)`；
 * 3. 一旦遇到首个不同字符立刻停止并返回 `i`。
 */
export function longestCommonPrefixLength(a: string, b: string): number {
  void a
  void b
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 分析当前请求相对上一轮请求的 Prefix Caching 命中率与输入成本变化。
 *
 * TODO 实现步骤：
 * 1. 计算 `totalInputTokens = estimateMessagesTokens(currentMessages)`；
 * 2. 分别提取 `previousMessages` 与 `currentMessages` 中首条 `system` 消息的 `content`，
 *    判断 `systemPromptChanged = previousMessages.length > 0 && prevSystem !== currSystem`；
 * 3. 若 `previousMessages.length === 0`（冷启动）：全部按 `inputMissPerMillion` 计费，`cachedTokens = 0`；
 * 4. 否则序列化两轮消息并计算 `lcpChars = longestCommonPrefixLength(prevSerialized, currSerialized)`；
 * 5. 估算公共前缀 Token 数，钳制在 `totalInputTokens` 内，并按 `blockSize`（默认 64）向下对齐：
 *    `alignedCached = blockSize > 1 ? Math.floor(capped / blockSize) * blockSize : capped`；
 * 6. 计算 `uncachedInputTokens`、`inputCostWithoutCache`、`inputCostWithCache`、`savedUsd` 与 `cacheHitRate`。
 */
export function analyzePrefixCache(
  previousMessages: readonly ChatMessage[],
  currentMessages: readonly ChatMessage[],
  pricing: ModelPricing,
  blockSize = 64,
): PrefixCacheAnalysis {
  void previousMessages
  void currentMessages
  void pricing
  void blockSize
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 计算输出 Token 的美元费用（输出不参与 Prefix Caching，一律按 `outputPerMillion` 计费）。
 *
 * TODO 实现步骤：
 * 返回 `(outputTokens / 1_000_000) * pricing.outputPerMillion`。
 */
export function computeOutputCost(outputTokens: number, pricing: ModelPricing): number {
  void outputTokens
  void pricing
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}

/**
 * 生成用于终端展示的上下文窗口占用进度条（ASCII 块状可视化）。
 *
 * TODO 实现步骤：
 * 1. 将 `ratio = usedTokens / contextWindow` 钳制在 `[0, 1]` 之间；
 * 2. 计算 `filled = Math.round(ratio * width)`；
 * 3. 返回 `[${'█'.repeat(filled)}${'░'.repeat(width - filled)}] ${(ratio * 100).toFixed(1)}%`。
 */
export function renderContextBar(usedTokens: number, contextWindow: number, width = 20): string {
  void usedTokens
  void contextWindow
  void width
  throw new Error('TODO: 请按阶段 0 教程完成实现')
}
