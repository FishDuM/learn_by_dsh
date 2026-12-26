# 3.1 统一多厂商协议：封闭联合 `StreamChunk` 与交错流式分块设计

> **本讲目标**：彻底理解为什么 `deepseek-harness` 不允许上层 Agent 直接依赖 DeepSeek、OpenAI 或 Anthropic 的原始流格式，而要抽象出一套**提供方无关的封闭可辨识联合协议 `StreamChunk`**。读完本讲，你将掌握 `index` 交错关联设计、为什么 `block-end` 必须携带组装完成的块、规范化错误模型 `LlmFailure`，以及“封闭联合 vs 可合并扩展 `ContentBlockMap`”的架构权衡。
>
> **配套实验**：`pnpm stage3:ex1`

---

## 1. 现实世界是多么混乱：每家厂商的流式协议都不一样！

在阶段 0 我们直接用原生 `fetch` 接了 DeepSeek 的 OpenAI 兼容 SSE。但如果你的产品只活了三个月，业务方一定会提出下面这些要求：
- “帮我接上 DeepSeek R1 做深度规划，接上 DeepSeek Chat 做快答，再接一个本地 Ollama 开源模型做离线兜底！”
- “Anthropic 的流式事件叫 `content_block_delta`，`thinking` 叫 `thinking_delta`，工具调用叫 `input_json_delta`——跟 OpenAI 完全不一样！”
- “单元测试里我们不想每次跑 CI 都花真钱调外部网络，能不能塞一个 0 延迟离线 Mock 进去？”

如果你没有一层统一协议，业务代码（`AgentLoop`、UI 渲染器、遥测、重试中间件、会话落盘）就会被 `if (provider === 'openai') ... else if (provider === 'anthropic') ...` 彻底淹没！

**解法就是阶段 1 学过的能力 Seam 三角模型——把“模型推理流”定义为一个极其干净、提供方无关的契约 `ctx.llm`！**

![阶段 3：LLM 流式协议、Waterfall 中间件与双适配器架构](/images/stage3-llm-streaming.svg)

---

## 2. 逐变体解剖 `StreamChunk` 协议

打开 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts`，看看我们的 7 种 `StreamChunk`：

```ts
// 封闭可辨识联合：type 字段作为判别标签，配合 switch 实现编译期穷尽性检查
export type StreamChunk =
  // 某内容块开始：让 UI 第一时间展示占位卡片（如“思考中…”或“准备调用工具…”）
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: ContentBlock['type'] }
  // 可见正文增量分片；index 保证多个块交错抵达时不串台
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  // 深度思考过程（reasoning_content）增量分片
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  // 工具调用增量分片；name 设为可选是因为部分厂商仅在首帧发送函数名
  | {
      readonly type: 'tool-call-delta'
      readonly index: number
      readonly id: string
      readonly name?: string
      readonly argumentsDelta: string
    }
  // 某内容块结束：由适配器直接携带已拼装完成的完整 block，避免消费方重复拼装
  | { readonly type: 'block-end'; readonly index: number; readonly block: ContentBlock }
  // Token 统计（通常在所有内容块之后、finish 终态之前发出）
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  // 流的唯一终点，承载正常完成 / 工具调用 / 错误 / 取消等终态原因
  | { readonly type: 'finish'; readonly reason: FinishReason }
```

请仔细品味这 7 个成员背后藏着的 **4 个大师级设计决定**：

### 2.1 为什么用 `index` 关联每一个增量块？

一次大模型回复完全可能**同时包含多种块**，甚至在网络层**交错抵达**：
- `index = 0`：`reasoning`（深度思考草稿）
- `index = 1`：`text`（面向用户的解释正文）
- `index = 2`：`tool-call`（调用 `read_file`）
- `index = 3`：`tool-call`（并行调用 `calculate`）

靠 `index` 这个从 0 开始的整数键，消费方（不管是 UI 实时渲染器还是后端的 `StreamAssembler`）可以瞬间把任意乱序或交错的碎片准确投递回各自对应的槽位，绝不串台！

### 2.2 为什么有了 `*-delta`，还要专门设计 `block-start` 和 `block-end`？

设想 UI 正在实时渲染一条回复：
- 收到 `block-start { index: 2, blockType: 'tool-call' }` 时，界面可以立刻弹出一个转圈的“正在准备调用工具…”占位卡片，用户体验丝滑极了！
- 收到 `block-end { index: 2, block: { type: 'tool-call', ... } }` 时，**适配器已经替所有消费方把该块完整拼装完毕了！** 下游无需每个消费方都自己重复写一遍“把 20 个 delta 拼成完整 JSON 再校验”的繁琐代码。

### 2.3 为什么 `usage` 必须在终态 `finish` 之前发出，且 `finish` 是唯一终点？

看看 `FinishReason` 与 `LlmFailure`：

```ts
// 提供方无关的规范化错误模型：屏蔽各家 HTTP 状态码与私有错误结构
export interface LlmFailure {
  readonly code: 'RATE_LIMIT' | 'NETWORK_ERROR' | 'CONTEXT_OVERFLOW' | 'AUTH_ERROR' | 'NO_ADAPTER' | 'ABORTED' | 'UNKNOWN'
  readonly message: string
  // 可选原始 HTTP 状态码，便于日志与遥测排查
  readonly status?: number
  // 重试插件与熔断器的核心判断依据：仅 true 时才允许原地重试
  readonly retryable: boolean
  // 若服务端返回 Retry-After，则记录建议等待毫秒数
  readonly retryAfterMs?: number
}

// 流的唯一终态联合：用 kind 字段区分正常结束、工具交接、超限、错误与取消
export type FinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'error'; readonly failure: LlmFailure }
  | { readonly kind: 'aborted'; readonly failure: LlmFailure }
```

这个设计带来了一个无比清爽的不变式：
- **先吐内容块 → 再吐 `usage` 计费 → 最后恰好吐出 1 个 `finish` 终态，此后绝不再吐任何 chunk！**
- 把 `retryable: boolean` 和可选的 `retryAfterMs?: number` 收敛进提供方无关的 `LlmFailure` 里——从此你的重试插件和熔断器插件**根本不需要知道** HTTP 429 还是 Anthropic `overloaded_error` 长什么样，只需看 `failure.retryable` 即可做出精准决策！

### 2.4 为什么 `StreamChunk` 是“封闭联合”，而 `ContentBlockMap` 是“开放可扩展”？

在 `reference/deepseek-harness/docs/subsystems/llm-streaming.zh.md` 里有一句极具洞察力的话：
- **`ContentBlockMap`** 可以通过 Declaration Merging 谨慎扩展新模态（例如未来加入音频块、文件块）；
- **`StreamChunk`** 刻意设计成一个**封闭联合类型（Closed Discriminated Union）**！消费者 `switch (chunk.type)` 结尾配 `assertNever`，意味着只要有人敢给协议增加第 8 种 chunk，TypeScript 编译器就会**在全仓库每一个没有处理它的地方当场报错提醒**，绝不留下静默漏处理的运行时隐患！

---

## 3. 反面踩坑对比：如果适配器直接把厂商原始 chunk 往外抛会怎样？

```ts
// ❌ 糟糕设计：上层业务直接消费 OpenAI 原始 delta
for await (const raw of adapter.stream(req)) {
  const txt = raw.choices?.[0]?.delta?.content
  const think = raw.choices?.[0]?.delta?.reasoning_content
  // 一旦哪天切到 Gemini 或 Anthropic，所有 UI、日志、遥测、重试代码全部崩盘！
}

// ✅ 正确设计（Mini-DSH & deepseek-harness）：
for await (const chunk of llm.stream(req)) {
  // 面向统一 StreamChunk 联合分派，更换底层厂商时业务层零改动
  switch (chunk.type) {
    case 'reasoning-delta': renderThinking(chunk.text); break // 实时展示思考过程
    case 'text-delta': renderText(chunk.text); break          // 实时展示回答正文
    case 'tool-call-delta': renderToolPending(chunk.name, chunk.argumentsDelta); break // 展示工具参数流
    case 'usage': meterTokens(chunk.usage); break             // 捕获权威 Token 统计
    case 'finish': handleTerminal(chunk.reason); break        // 统一处理结束/错误/取消终态
  }
}
```

---

## 4. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/llm/llm/src/types.ts` 与 `docs/subsystems/llm-streaming.zh.md`：
- 官方甚至设计了 **`AssistantStreamAccumulator`** 来把每个 `StreamChunk` 与精确整数时间戳配对，合并相邻同类型 delta（只去重事件信封、**绝不合并原始 token 边界**）生成紧凑的 `AssistantStreamRecord[]`，使大历史回放和首字耗时统计从 $O(\text{tokens})$ 降到 $O(\text{records})$！
- 成功的 `finish` 块还携带 `requestId?: ProviderRequestId` 与 `traceId?: ProviderTraceId`（诊断追踪神器），失败则记在 `LlmFailure` 中。

---

## 5. 动手实验与思考题

运行本讲实验脚本，亲眼看模型如何通过统一的 `StreamChunk` 协议交错吐出 `reasoning`、`text` 与 `tool-call`：

```bash
pnpm stage3:ex1
```

**思考题：**
1. 如果一个 `StreamChunk` 流里包含 2 个并行工具调用，适配器在 `block-start` → `tool-call-delta` → `block-end` 过程中是如何确保两个工具的 JSON 参数碎片不会拼成一团乱麻的？
2. 为什么在 `LlmFailure` 中我们特意把 `providerRetryAfterMs` 定位为“提供方请求的延迟事实”，而不是“自动决定重试”？
3. 在 `OpenAICompatibleAdapter` 中，如果模型在流式阶段还没来得及给 `tool-call` 的 `name` 字段就先推来了 `arguments`（部分兼容代理会出现），我们的适配器应该如何安全拼接？

---

## 6. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-03-llm-streaming/examples/01-stream-chunks-and-assembler.ts` 实验脚本，零省略可直接复现！

## 7. 延伸阅读提示

在阅读本讲源码时，试着同时打开 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 中的 `StreamChunk` 与 `MockLlmAdapter` 定义对照观察，你会对协议的优雅度有更直观的感受。

<!-- BEGIN FULL-SOURCE:stage3-ex1 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 3-1：统一 StreamChunk 交错流式分块与组装

完整文件：`stages/stage-03-llm-streaming/examples/01-stream-chunks-and-assembler.ts`

```ts
/**
 * 示例 3-1：统一 StreamChunk 流式协议与 StreamAssembler
 *
 * 运行方式：
 *   pnpm stage3:ex1
 *
 * 实验目标：
 * 观察大模型如何通过同一套 `StreamChunk` 协议依次/交错输出：
 * 1. reasoning（深度思考过程）
 * 2. text（最终回答）
 * 3. tool-call（带原始 JSON 参数的工具调用）
 * 并由 `assembleStream` 自动组装为完整的 `ContentBlock[]`。
 *
 * 预期输出说明：
 * - 实时阶段：先看到灰色思考文本逐段打印，再看到正文，最后看到工具调用 JSON 参数碎片；
 * - 组装阶段：输出 `finishReason: { kind: 'tool-calls' }`、估算的 Token 用量与 3 个有序内容块。
 */

import { assembleStream, MockLlmAdapter } from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 构造离线剧本：同时包含 reasoning、text 与 toolCall，并以 10ms 帧延迟模拟真实打字机流
  const mock = new MockLlmAdapter(() => ({
    reasoning: '用户想知道北京的天气，我应该先调用 get_weather 工具查询。',
    text: '我来帮你查一下北京今天的天气。',
    toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Beijing', unit: 'celsius' } }],
    chunkDelayMs: 10,
  }))

  // 2. 消费流式分块：利用第二个参数 onChunk 回调在终端实时渲染增量内容
  console.log('=== 开始接收 StreamChunk 流 ===')
  const assembled = await assembleStream(
    mock.stream({
      config: { provider: 'mock', model: 'mock-r1' },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '北京天气如何？' }] }],
    }),
    (chunk) => {
      // 使用 ANSI 转义序列把深度思考渲染为灰色，与正式回答区分开
      if (chunk.type === 'reasoning-delta') process.stdout.write(`\x1b[90m${chunk.text}\x1b[0m`)
      if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
      // 收到 block-start 时立即打印块类型标题，体现占位提示能力
      if (chunk.type === 'block-start') process.stdout.write(`\n[${chunk.blockType} 开始] `)
      if (chunk.type === 'tool-call-delta') process.stdout.write(chunk.argumentsDelta)
    },
  )

  // 3. 打印流组装完成的终态摘要：验证零碎 delta 已被无损拼装成结构化 ContentBlock[]
  console.log('\n\n=== 组装完成的结果 ===')
  console.log('FinishReason:', assembled.finishReason)
  console.log('Usage:', assembled.usage)
  console.log('Blocks:', JSON.stringify(assembled.blocks, null, 2))
}

main()
```

<!-- END FULL-SOURCE:stage3-ex1 -->

---

## 8. 2026 前沿拓展实验室

1. **为什么 2026 年的推理模型让“紧凑流持久化”成为标配？** 一次长思考任务可能吐出 8,000 个 `reasoning-delta` 小包，如果把 8,000 个完整 JSON 信封逐条存进数据库，体积会膨胀 10 倍。参考 `dsh` 的 `AssistantStreamRecord`，试着设计一个把连续文本 delta 压缩成 `{ time0, dt: number[], chunks: string[] }` 的编码器与解码器！
2. **动手挑战**：修改 `01-stream-chunks-and-assembler.ts`，让 `MockLlmAdapter` 一次性返回 **2 个并行工具调用**，并打印每个 `block-start`、`tool-call-delta` 与 `block-end` 的 `index` 验证它们严格独立组装。
3. **下一讲预告**：**[3.2 `StreamAssembler` 状态机、错误收敛与中途取消前缀保全](/stages/stage-03/02-stream-assembler-and-interruption)**！
