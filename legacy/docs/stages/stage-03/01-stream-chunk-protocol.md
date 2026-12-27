# 3.1 统一多厂商协议：封闭联合 `StreamChunk` 与交错流式分块设计

> **本讲目标**：弄清楚 `deepseek-harness` 为什么禁止上层 Agent 直接依赖 DeepSeek、OpenAI 或 Anthropic 的原始流式报文，而是收敛出一套提供方无关的封闭可辨识联合协议 `StreamChunk`。读完这一讲，你会掌握 `index` 交错关联、`block-end` 为什么必须带回已组装完成的块、规范化错误 `LlmFailure`，以及官方 `ContentBlockMap`、`MessageSource.kind` 与 `ContextForm` 的双轴设计。
>
> **配套实验**：`pnpm stage3:ex1`
>
> **前情衔接与新生直觉**：阶段 1 搭好了插件骨架，阶段 2 备好了防丢不改的流水账本，现在该给系统接上真正能抗风浪的“供电总闸”了。现实世界里各家大模型接口格式五花八门，网络随时可能限流、断流或被用户按 `Ctrl+C` 取消；这一阶段做的统一流式网关，就像一个**万能电源转换器加稳压器**——上层代码永远只插同一个标准插座，换厂商、重试和熔断都由底层默默接住。想温习 SSE 帧解析和 `AbortSignal` 取消信号的话，推荐先看 [新生起步 2：网络、HTTP、SSE 与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)。

---

## 1. 先看一段真实的跨厂商线上抓包

在阶段 0 里，我们直接用原生 `fetch` 接了 DeepSeek 的 OpenAI 兼容 SSE。但只要项目开始跑真实业务，需求很快就会变成下面这样：

- 主对话走 DeepSeek Chat，复杂规划切到 DeepSeek Reasoner，内网离线环境还要兜底接一个本地 Ollama；
- 一旦接入 Anthropic Messages API，事件名立刻变成 `content_block_delta`，思考增量叫 `thinking_delta`，工具参数叫 `input_json_delta`——字段结构和 OpenAI 兼容协议几乎没有共同点；
- CI 单元测试不想每次都花真钱打外网，需要一个零延迟、可编程的离线 Mock 适配器。

如果让上层直接消费厂商原始 chunk，`AgentLoop`、终端渲染器、计费统计、重试中间件、会话落盘就会在几个月内长出几十处 `if (provider === 'openai') ... else if (provider === 'anthropic') ...`。更麻烦的是，每次新增一家模型或改一个代理字段，漏改任何一个分支都不会在编译期报错，只会在某次线上回复里悄无声息地丢掉半段工具参数。

解法就是阶段 1 讲过的能力 Seam：把“调用大模型拿流式响应”收口到统一的 `ctx.llm` 契约上，适配器负责把各家私有协议翻译成 `StreamChunk`，上层代码永远只面对同一套数据结构。

![阶段 3：LLM 流式协议、Waterfall 中间件与双适配器架构](/images/stage3-llm-streaming.svg)

---

## 2. 逐变体拆解 `StreamChunk` 协议

打开 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts`，先看教学版 `StreamChunk` 的 7 个变体：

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

这 7 个成员里藏着 4 个很实际的工程决定。

### 2.1 用 `index` 把交错抵达的分片投递回正确槽位

一次推理回复完全可能同时包含多种内容块，甚至在网络层交错推送：

- `index = 0`：`reasoning`（内部思考草稿）
- `index = 1`：`text`（面向用户的解释正文）
- `index = 2`：`tool-call`（调用 `read_file`）
- `index = 3`：`tool-call`（并行调用 `calculate`）

靠从 0 开始的整数键 `index`，无论是终端实时渲染器还是后端的 `StreamAssembler`，都可以把任意交错抵达的分片准确归回各自槽位。没有 `index`，并行工具调用的 JSON 参数一混在一起就会彻底报废。

### 2.2 既有 `*-delta` 又有 `block-start` / `block-end`

只靠 `*-delta` 也能拼出文本，但体验和职责边界会变差：

- 收到 `block-start { index: 2, blockType: 'tool-call' }` 时，界面可以在第一个参数碎片还没吐出来之前就立刻渲染出“正在准备调用工具”的占位状态；
- 收到 `block-end { index: 2, block: { type: 'tool-call', ... } }` 时，适配器已经把该块完整定稿并随 `block-end` 交付出来。下游不必在 UI、日志、落盘三个地方各自重复写一遍“收集 20 个 delta 再拼成完整对象”的逻辑。

当然，代价是适配器本身要多维护一份按 `index` 分桶的暂存状态，并在流正常结束时逐个补发 `block-end`。这个代价是值得的——它把复杂度压死在最贴近厂商协议的那一层。

### 2.3 `usage` 在 `finish` 之前发出，`finish` 是唯一终点

先看 `LlmFailure` 和 `FinishReason`：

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

这个顺序规定了一个硬不变式：先吐内容块，再吐 `usage` 计量，最后恰好吐出一个 `finish` 终态，此后绝不再发出任何 chunk。

把 `retryable: boolean` 和可选的 `retryAfterMs?: number` 收敛进 `LlmFailure` 后，重试插件和熔断器根本不需要知道 HTTP 429、Anthropic 的 `overloaded_error` 还是某家代理的私有错误码长什么样，只读取 `failure.retryable` 就能做决策。

### 2.4 封闭联合 `StreamChunk` 与可合并扩展 `ContentBlockMap`

在 `dsh` 的流式协议设计里，这两者故意采用了不同的扩展策略：

- **`StreamChunk` 是封闭可辨识联合（Closed Discriminated Union）**：消费者在 `switch (chunk.type)` 的结尾配 `assertNever`。一旦协议新增第 8 种 chunk，TypeScript 编译器会在全仓库每一个未处理的分支当场报错，避免运行时静默丢数据。
- **`ContentBlockMap` 是可合并扩展的映射表（Merge-Extensible Map）**：在 `llm` 模块的类型层中定义为：

```ts
interface ContentBlockMap {
  'text': TextBlock
  'reasoning': ReasoningBlock
  'image': ImageBlock
  'file': FileBlock
  'tool-call': ToolCallBlock
  'tool-addition': ToolAdditionBlock
  'tool-removal': ToolRemovalBlock
}
```

然后派生出 `ContentBlock = ContentBlockMap[ContentBlockType]`。这里有三个容易被初学者忽略的关键细节：

1. **`tool-result` 不是内容块**：它是独立的一等 `ToolResultMessage`，携带 `toolCallId`、结果 `content` 和可选的 `isError`。把它和 `assistant` 内部的内容块分开，可以在类型层就杜绝“把工具返回结果误塞进用户或助手消息”的错误。
2. **`FileBlock` 与 `ImageBlock` 的处理差异**：`FileBlock` 是持久的原样文件附件，请求组装时对每条路由都投影为 handle 文本；`ImageBlock` 的宿主机只读路径则通过 `resolveImageAttachmentAccess()` 在本次请求序列化时生成 `readonlyPath`，它不参与持久附件本身，也不影响确定性 `variantId`。
3. **新增块不是“声明一个接口就完事”**：只有在适配器、UI、压缩（compaction）和持久回放路径都支持某种新模态时，才允许向 `ContentBlockMap` 增加新键。至于 `tool-addition` 和 `tool-removal`，它们只属于 `developer` 角色消息（其他角色拒绝），用来按对话顺序记录增量工具变更，再由 `projectToolUpdates` 按已解析路由的能力（`in-history` 或 `addition-only`）投影为提供方声明。

---

## 3. 正反对比：直接把厂商原始 chunk 往外抛会怎样

```ts
// 反例：上层业务直接依赖 OpenAI 原始 delta 结构
for await (const raw of adapter.stream(req)) {
  const txt = raw.choices?.[0]?.delta?.content
  const think = raw.choices?.[0]?.delta?.reasoning_content
  // 切换厂商或代理时，UI、日志、遥测、重试逻辑必须全部跟着改
}

// 正例（Mini-DSH & deepseek-harness）：面向统一 StreamChunk 联合分派
for await (const chunk of llm.stream(req)) {
  switch (chunk.type) {
    case 'reasoning-delta': renderThinking(chunk.text); break // 实时展示思考过程
    case 'text-delta': renderText(chunk.text); break          // 实时展示回答正文
    case 'tool-call-delta': renderToolPending(chunk.name, chunk.argumentsDelta); break // 展示工具参数流
    case 'usage': meterTokens(chunk.usage); break             // 捕获权威 Token 统计
    case 'finish': handleTerminal(chunk.reason); break        // 统一处理结束/错误/取消终态
  }
}
```

写适配器时多做一次字段归一化，换来的是整个上层架构对供应商切换免疫。

---

## 4. `MessageSource.kind` 与 `ContextForm`：两个正交轴

在消息协议设计中，还有一组非常克制但值得掌握的分层：消息来源 `MessageSourceMap` 同样是可合并扩展的和类型（没有万能的 `plugin` 兜底 kind，每个生产方都在自己的模块里声明专属 `kind`），而且它把两个维度彻底拆开：

- **`MessageSource.kind` 回答“由谁产生”**（例如 `user`、`model`、`tool`、`system-prompt` 或某个子系统自己的 kind）；
- **可选的 `ContextForm` 回答“这是什么类型的信息”**（语义维度，当前包含 `instructions`、`catalog`、`snapshot`、`notice`、`relay`、`recall`）。

多个生产方可以共用同一种 `form`，同一个生产方在一次会话里也可以发出多种 `form`。关键约束在于：**`ContextForm` 永远只描述语义，绝不包含视觉属性**。颜色、图标、排序和默认折叠状态都是消费方（UI 或 TUI）自己的决定，不能渗入协议联合。

更进一步，用可辨识联合 `ContextFormed` 把 `form` 与它所需的必填结构字段绑定起来：声明 `form: 'snapshot'` 时必须提供按组装顺序排列的 `sections`；声明 `form: 'notice'` 时必须提供一行摘要字段；不声明 `form` 仍然合法，消费方会按文档规定的默认方式将其当作不透明内容呈现。

这种克制的分层带来的好处很实在：后端核心和协议层永远不会被某个前端改版牵着走，新的插件也不必为了在 UI 上显示一张卡片而去篡改共享的消息协议。

---

## 5. 紧凑流回放、诊断标识与后续演进

在本阶段的 `StreamChunk` 骨架之上，后续章节还会继续把协议层推进两步：

1. **紧凑流回放**：用 `AssistantStreamAccumulator` 把每个 `StreamChunk` 与精确整数时间戳配对，合并相邻同类型 delta（只去重事件信封、不合并原始 token 边界），生成紧凑的 `AssistantStreamRecord[]`，避免长推理任务把日志体积撑爆。
2. **诊断标识与私有扩展**：成功的 `finish` 块携带可选的 `requestId` 与 `traceId`，方便把一次用户可见的回答精确关联回提供方侧的请求日志。关于 DeepSeek 专属的 Wire Extensions（`x-deepseek-harness-*` 标头、`dsh_plugin_packages`、`dsh_session_log` 两阶段水位线）以及 `replayState` 归属隔离，我们会在 [阶段 9.4](/stages/stage-09/04-deepseek-wire-extensions-and-replay) 完整实现。

---

## 6. 动手实验与思考题

运行本讲实验脚本，观察模型如何通过统一的 `StreamChunk` 协议交错输出 `reasoning`、`text` 与 `tool-call`：

```bash
pnpm stage3:ex1
```

**思考题：**
1. 如果一个 `StreamChunk` 流里包含 2 个并行工具调用，适配器在 `block-start` → `tool-call-delta` → `block-end` 过程中是如何确保两个工具的 JSON 参数碎片不会拼成一团的？
2. 为什么 `LlmFailure` 把 `retryAfterMs` 定位成“提供方请求的延迟事实”，而不是直接在适配器里 `sleep` 后原地重试？
3. 在 `OpenAICompatibleAdapter` 中，如果代理先推来了 `tool-call` 的 `arguments`，下一帧才补齐函数 `name`，适配器应该如何安全拼接？
4. 为什么 `ContextForm` 不允许塞进 `icon` 或 `collapsedByDefault` 这类字段？如果塞进去了，在同时存在 Web UI、CLI 和评估脚本的仓库里会出现什么问题？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-03-llm-streaming/examples/01-stream-chunks-and-assembler.ts` 实验脚本，可直接复现。

## 8. 延伸阅读提示

阅读本讲源码时，可以同时打开 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 中的 `StreamChunk` 与 `MockLlmAdapter` 定义对照观察。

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

1. **为什么长推理模型让紧凑流持久化成为刚需**：一次长思考任务可能吐出 8,000 个 `reasoning-delta` 小包，如果把 8,000 个完整 JSON 信封逐条存进数据库，体积会膨胀好几倍。参考 `dsh` 的 `AssistantStreamRecord`，试着设计一个把连续文本 delta 压缩成 `{ time0, dt: number[], chunks: string[] }` 的编码器与解码器。
2. **动手挑战**：修改 `01-stream-chunks-and-assembler.ts`，让 `MockLlmAdapter` 一次性返回 2 个并行工具调用，并打印每个 `block-start`、`tool-call-delta` 与 `block-end` 的 `index`，验证它们彼此独立组装。
3. **下一讲预告**：[3.2 `StreamAssembler` 状态机、错误收敛与中途取消前缀保全](/stages/stage-03/02-stream-assembler-and-interruption)。
