# 3.2 `StreamAssembler` 状态机、错误收敛与中途取消前缀保全

> **本讲目标**：剖析把零碎 `StreamChunk` 拼装成完整 `ContentBlock[]` 的状态机 `assembleStream()`，以及 `LlmRuntime.dispatchToAdapter()` 如何把所有异常收敛为终态 `finish(error | aborted)`，不让未捕获异常冲垮主循环。同时理解流式中断时如何保全已输出的文本前缀、丢弃残缺的 `tool-call`，并预告协议扩展的两阶段事务模型。

---

## 1. 三个经常在生产里炸锅的流式故障

没有 `LlmRuntime` 和 `StreamAssembler` 这层统一收口时，Agent 主循环通常会以三种方式出故障：

1. 某个模型适配器漏判了空字段，直接在异步生成器里 `throw new TypeError(...)`。外层的 `for await` 当场崩掉，当前轮次既没有 `turn/end`，也没有机会把失败尝试记入审计日志。
2. 推理模型已经往终端流式打印了 400 字分析，用户发现方向不对按下 `Ctrl+C`。如果主循环直接把半截输出整个丢掉，下一轮用户追问“刚才说的第二步再展开一下”，模型会表示自己什么都没说过。
3. 模型刚吐了半截工具参数 `{"path": "READ` 就断流或被取消。如果代码图省事，把这半截残缺的 `tool-call` 写进了会话历史，下一轮请求上游 API 会直接返回 **HTTP 400**——因为历史里出现了没有对应 `tool/result` 的 `tool_call_id`。

`StreamAssembler` 和 `LlmRuntime` 用两套小型状态机分别管住“块拼装”和“异常收敛”，把上面三类问题关在运行时边界之内。

![DeepSeek 协议扩展两阶段事务与 StreamAssembler 状态机](/images/stage3-wire-extensions-and-assembler.svg)

---

## 2. 逐行拆解 `assembleStream()` 状态机

打开 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts`，`assembleStream()` 内部维护了两张 Map：

```ts
// completed：已收到 block-end 的定稿块（键为 block index）
const completed = new Map<number, ContentBlock>()
// partials：尚在进行中的草稿块；一旦流中途中断，仍留在其中的 text/reasoning 可作为前缀保留
const partials = new Map<number, { type: ContentBlock['type']; text: string; id?: string; name?: string }>()
```

同时维护 `completed`（已定稿）和 `partials`（进行中）这两张表，是为了把“正常收尾”和“异常中断”的语义拆开：

- 正常完成时，每个块按 `block-start`（写入 `partials`）→ 若干次 `*-delta`（往 `partials` 追加）→ `block-end`（将适配器确认的完整 `block` 写入 `completed`，并从 `partials` 移除）的顺序流转；
- 一旦流在中途取消或断连，还没来得及收到 `block-end` 的块仍然留在 `partials` 里。

于是 `for await` 循环结束后的收尾逻辑非常克制：

```ts
// 如果流被中断，保留已经流出的文本/推理前缀（绝不保留不完整的 tool-call！）
for (const [idx, p] of partials.entries()) {
  if (p.type === 'text' && p.text.length > 0) {
    // 保留非空正文前缀，方便下一轮模型自然承接
    completed.set(idx, { type: 'text', text: p.text })
  } else if (p.type === 'reasoning' && p.text.length > 0) {
    // 保留非空思考前缀；残缺的 tool-call 故意跳过，避免破坏 tool_call_id 配对不变式
    completed.set(idx, { type: 'reasoning', text: p.text })
  }
}

// 必须传数值比较器 `(a, b) => a - b`，避免 JS 默认按字符串字典序把 10 排在 2 前面
const orderedBlocks = [...completed.entries()]
  .sort(([a], [b]) => a - b)
  .map(([, block]) => block)
```

这里有两个容易写错、但线上很关键的细节：

1. **只保全 `text` 和 `reasoning`，坚决丢弃残缺的 `tool-call`**：用户已经看到的那 400 字分析可以作为中断前缀保留下来（在阶段 5 会标记 `interrupted: true` 落盘），但半截 `tool-call` 的 JSON 不完整且无法执行，丢弃它才能保住 `tool_call_id` 必须成对出现的不变式。代价是用户如果只关心工具进度，需要从 UI 或失败尝试日志里回看中断发生前的原始流记录。
2. **显式传数值比较器 `(a, b) => a - b`**：JavaScript 默认的 `Array.prototype.sort()` 会把数字转成字符串按字典序排，一旦单次回复超过 10 个块，`index = 10` 就会被排到 `index = 2` 前面。

---

## 3. 错误收敛：不把适配器异常裸抛给上游

再看 `LlmRuntime.dispatchToAdapter()` 的三道检查：

```ts
private async *dispatchToAdapter(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
  // 1. 防御门 1：适配器不存在 -> 收敛为 NO_ADAPTER（不可重试，避免无意义重试）
  const adapter = this.adapters.get(request.config.provider)
  if (!adapter) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'NO_ADAPTER',
          message: `未找到 provider="${request.config.provider}" 对应的 LLM 适配器`,
          retryable: false,
        },
      },
    }
    return
  }

  try {
    for await (const chunk of adapter.stream(request, signal)) {
      // 2. 防御门 2：每次 chunk 边界都检查 AbortSignal -> 收敛为 aborted 终态
      if (signal?.aborted) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { code: 'ABORTED', message: String(signal.reason ?? '请求已取消'), retryable: false },
          },
        }
        return
      }
      // 正常分片直接零缓冲向外转发
      yield chunk
    }
  } catch (err) {
    // 3. 防御门 3：底层网络异常或适配器内部 Bug -> 统一收敛为终态，绝不裸抛！
    const isAbort = signal?.aborted || (err instanceof Error && err.name === 'AbortError')
    yield {
      type: 'finish',
      reason: isAbort
        ? {
            // 主动取消不可重试
            kind: 'aborted',
            failure: { code: 'ABORTED', message: '请求被取消', retryable: false },
          }
        : {
            // 瞬时网络/服务异常标记 retryable: true，交由重试中间件决策
            kind: 'error',
            failure: {
              code: 'NETWORK_ERROR',
              message: err instanceof Error ? err.message : String(err),
              retryable: true,
            },
          },
    }
  }
}
```

### `retryable: false` 与 `retryable: true` 的边界

- **`NO_ADAPTER`、`AUTH_ERROR`（401 密钥错误）、`ABORTED`（用户主动取消）、`CONTEXT_OVERFLOW`（上下文超窗口）**：原地重试多少次都不可能成功，只会拖慢报错并浪费额度，必须标记 `retryable: false`。
- **`RATE_LIMIT`（429 限流）、`NETWORK_ERROR`（5xx 或瞬时断网）**：属于典型的瞬时故障，标记 `retryable: true`，把决策权交给下一讲的重试中间件和熔断器。

注意这里有一个真实的权衡：`catch (err)` 兜底把未知异常统一归类为 `NETWORK_ERROR` 并标成 `retryable: true`，这适合网络抖动，但如果某个适配器内部存在必现的空指针 Bug，外层重试就会白跑几遍。在生产适配器里，应当尽量把编程错误或参数序列化错误显式分类为不可重试，而不是统统交给兜底分支。

---

## 4. `onChunk` 瞬态渲染与 `rawChunks` 审计

```ts
// 反例：在 onChunk 回调里做重活或让 UI 异常向外传播，连带中断 assembleStream
// 正例：保持 onChunk 轻量，只负责实时帧投递；
//       真正写入会话历史的数据只认收尾结算后的 AssembledResponse
```

同时注意，`LlmRuntime.stream()` 本身**不是 `async` 函数**：它直接同步调用 `this.ctx.waterfall('llm/stream', ...)` 并返回 `AsyncIterable<StreamChunk>`。这让中间件可以在不提前消费流的前提下自由包装自己的 `async function*` 生成器，形成惰性流式洋葱管道。

---

## 5. 中止前缀分轨与协议扩展两阶段事务

把本讲的 `StreamAssembler` 放进整套 `dsh` 架构来看，它和另外两条核心机制共同划出了一条清晰的故障分界线：

1. **中止前缀与失败尝试分轨落盘**：`LlmRuntime.stream()` 在向消费方暴露前会把适配器抛出的异常规范化为终态 `error` 或 `aborted` finish。流中途取消时，阶段 5 的 `agent-loop` 会把保留下来的前缀作为带 `interrupted: true` 的 `assistant/message` 落盘；至于最终失败、被重试丢弃、或没有任何可见内容的取消尝试，则记录为不进入模型上下文的 `assistant/attempt`。审计真相和模型派生历史各走各的轨道。
2. **协议扩展的两阶段事务（与 SSE 消费分离）**：DeepSeek 适配器在发送扩展字段（如 `dsh_plugin_packages`、`dsh_session_log`）时，并不是等 SSE 流读完才确认送达，而是严格执行两阶段事务：`prepare()` 在请求发出前基于不可变基础请求体准备扩展 JSON 并与提供方状态分离；一旦配置端点返回 **HTTP 2xx**，适配器会**在读取 SSE 正文之前**立即调用已准备的 `accept()` 事务。传输失败或非 2xx 响应不会接受任何贡献；`accept()` 自身失败只记告警、不让本次模型请求失败，未接受的状态会在后续请求重发。注意它的准确语义：`accept()` 只记录端点级 HTTP 成功，不表示 SSE 流已完整结束，也不表示远端已持久化该扩展。

这两条约束合在一起，就确立了整本书贯穿始终的边界：HTTP 头（2xx）之前归传输与扩展事务管，HTTP 头之后归 `StreamAssembler` 与中断前缀保全管。完整实现 `x-deepseek-harness-*` 标头、`dsh_plugin_packages`、`dsh_session_log` 两阶段水位线以及 `replayState` 隔离的代码将在 [阶段 9.4](/stages/stage-09/04-deepseek-wire-extensions-and-replay) 落地。

---

## 6. 动手实验与思考题

运行阶段 3 的单元测试，观察缺少适配器时如何收敛为 `NO_ADAPTER`：

```bash
pnpm test stages/stage-03-llm-streaming
```

**思考题：**
1. 如果一个流先吐出了 2 个 `text-delta`（共 10 个字），但适配器忘了发 `block-end` 就直接发了 `finish: { kind: 'stop' }`，`assembleStream()` 会丢掉这 10 个字吗？
2. 为什么 `assembleStream()` 要额外保存 `rawChunks: StreamChunk[]`？在哪些排障或回放场景里它不可替代？
3. 假设 `AbortSignal` 在 `adapter.stream()` 等待 `fetch` 响应头时触发，但该适配器没有把 `signal` 透传给 `fetch`。会发生什么？`dispatchToAdapter()` 的防御门 2 能救回来吗？
4. 为什么 DeepSeek 协议扩展要在拿到 HTTP 2xx 之后、**开始读取 SSE 正文之前**就执行 `accept()`，而不是等整条流完全结束再执行？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 核心源码（含 `StreamChunk`、`assembleStream`、`LlmRuntime`、`createLlmRetryPlugin`、`MockLlmAdapter` 与 `OpenAICompatibleAdapter`），可直接对照通读。

<!-- BEGIN FULL-SOURCE:stage3-core -->

### 完整可运行源码（LlmRuntime + StreamAssembler + 双适配器）

#### 配套核心模块：llm-runtime.ts

完整文件：`stages/stage-03-llm-streaming/capstone/llm-runtime.ts`

```ts
/**
 * 阶段 3 大作业：LLM 流式协议与适配器层 (LLM Seam)
 *
 * 对应 dsh 源码：
 * - packages/llm/llm/src/types.ts
 * - packages/llm/llm/src/assembler.ts
 * - packages/llm/llm/src/index.ts
 * - packages/llm/llm-deepseek/
 * - packages/llm/llm-retry/
 *
 * 核心设计亮点：
 * 1. 封闭的 `StreamChunk` 联合协议：统一 text、reasoning、tool-call 的流式分块，`block-end` 携带组装完成的块。
 * 2. 规范化错误模型 `LlmFailure`：适配器内部抛错都会收敛成终态 `finish(error|aborted)`，不让上游崩溃。
 * 3. `llm/stream` waterfall 扩展点：重试策略、Token 计量、流式日志全部作为外部插件无侵入挂载！
 * 4. 零门槛 Mock 适配器 + 真实 DeepSeek/OpenAI 兼容 SSE 适配器，一套协议无缝切换！
 *
 * 关键架构不变式：
 * - 每个流式请求在正常或异常结束时，统一收敛到 `finish` 终态，绝不把底层异常裸抛给调用方。
 * - `index` 字段把交错抵达的增量分片精准归位到各自内容块，避免并行工具调用互相串台。
 * - `LlmRuntime` 本身不包含重试、熔断或计费逻辑，所有横切能力都通过 `llm/stream` waterfall 插件叠加。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ContentBlock, Message, TokenUsage, ToolCallBlock } from '../../stage-02-session-log/capstone/session-engine.ts'

// ===================== 1. 协议与类型定义 =====================

/**
 * 向大模型声明的单个工具模式（JSON Schema 风格）。
 * 适配器会将其翻译成目标厂商要求的工具定义格式（例如 OpenAI 的 `{ type: 'function', function: ... }`）。
 */
export interface ToolSchema {
  /** 工具唯一名称，模型在 tool-call 中会原样引用该名称 */
  readonly name: string
  /** 给模型阅读的用途说明，直接影响模型是否以及何时选择调用该工具 */
  readonly description: string
  /** 工具入参的 JSON Schema 对象，约束模型生成的 arguments JSON 结构 */
  readonly parameters: Record<string, unknown>
}

/**
 * 单次 LLM 调用的路由与采样配置。
 * 使用 `readonly` 防止中间件在传参链路中意外原地修改调用方传入的配置对象。
 */
export interface LlmCallConfig {
  /** 目标适配器标识（如 'deepseek'、'mock'、'primary'），用于从 LlmRuntime 查找对应适配器 */
  readonly provider: string
  /** 目标模型名称（如 'deepseek-chat'、'deepseek-reasoner'） */
  readonly model: string
  /** 可选采样温度，数值越低输出越确定 */
  readonly temperature?: number
  /** 可选单次响应最大输出 Token 数 */
  readonly maxTokens?: number
}

/**
 * 发送给 `LlmRuntime.stream()` 与各 `LlmAdapter` 的统一请求信封。
 * 将路由配置、内部规范化消息历史与可选工具列表解耦打包，屏蔽厂商 HTTP 请求体差异。
 */
export interface LlmRequest {
  readonly config: LlmCallConfig
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
}

/**
 * 提供方无关的规范化错误模型。
 * 设计目的：上游重试插件、熔断器与 UI 无需认识 HTTP 429/503 或各厂商私有错误码，
 * 只需检查 `code` 与 `retryable` 即可做出一致决策。
 */
export interface LlmFailure {
  /**
   * 规范化错误分类：
   * - RATE_LIMIT：限流（通常可重试）
   * - NETWORK_ERROR：网络抖动或 5xx 服务端异常（通常可重试）
   * - CONTEXT_OVERFLOW：上下文超窗口（不可原地重试，需先压缩历史）
   * - AUTH_ERROR：鉴权失败（不可重试）
   * - NO_ADAPTER：未注册对应 provider 的适配器（不可重试）
   * - ABORTED：调用方主动取消（不可重试）
   * - UNKNOWN：其他兜底错误（如预算超限）
   */
  readonly code: 'RATE_LIMIT' | 'NETWORK_ERROR' | 'CONTEXT_OVERFLOW' | 'AUTH_ERROR' | 'NO_ADAPTER' | 'ABORTED' | 'UNKNOWN'
  /** 面向日志与用户的可读错误描述 */
  readonly message: string
  /** 可选 HTTP 状态码，便于排查与遥测 */
  readonly status?: number
  /** 核心判定字段：是否允许重试插件在不改变请求的前提下原地重试 */
  readonly retryable: boolean
  /** 服务端建议的重试等待毫秒数（例如解析自 Retry-After 响应头） */
  readonly retryAfterMs?: number
}

/**
 * 流的唯一终态原因（可辨识联合类型，以 `kind` 作为判别字段）。
 * 正常完成、达到输出上限、工具调用交接、错误和取消全部收敛到此联合中。
 */
export type FinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'error'; readonly failure: LlmFailure }
  | { readonly kind: 'aborted'; readonly failure: LlmFailure }

/**
 * 提供方无关的封闭可辨识联合流式协议（Closed Discriminated Union）。
 *
 * 为什么刻意保持“封闭”而非开放接口？
 * 因为消费方 `switch (chunk.type)` 可以借助 TypeScript 的穷尽性检查，
 * 一旦未来新增第 8 种 chunk，编译器会在所有未处理处立刻报错，杜绝静默漏处理。
 *
 * 为什么用 `index` 关联分块？
 * 一次模型回复可能同时包含 reasoning、text 与多个并行 tool-call，且网络分片可能交错抵达；
 * 整数索引 `index` 确保每个增量都能精准投递回对应的槽位，绝不串台。
 */
export type StreamChunk =
  /** 某个新内容块开始：让 UI 可以第一时间创建占位卡片（如“思考中…”或“准备调用工具…”） */
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: ContentBlock['type'] }
  /** 普通可见正文增量 */
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  /** 深度思考过程（reasoning_content）增量 */
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  /**
   * 工具调用增量：并行工具调用通过 `index` 区分槽位。
   * `name` 设为可选是因为部分 SSE 协议仅在首帧给出工具名，后续帧只推送 JSON 参数碎片。
   */
  | {
      readonly type: 'tool-call-delta'
      readonly index: number
      readonly id: string
      readonly name?: string
      readonly argumentsDelta: string
    }
  /** 某个内容块结束：由适配器直接携带已拼装完成的完整 `ContentBlock`，避免每个消费方重复拼接 */
  | { readonly type: 'block-end'; readonly index: number; readonly block: ContentBlock }
  /** Token 消耗统计（通常在内容块之后、finish 之前发出） */
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  /** 流的唯一终点，包含 FinishReason */
  | { readonly type: 'finish'; readonly reason: FinishReason }

/**
 * LLM 适配器契约（Seam 接口）。
 * 无论是离线 Mock、DeepSeek 官方 SSE，还是本地 Ollama/Gateway，只要实现该接口就能无缝接入。
 */
export interface LlmAdapter {
  /** 适配器注册名，需与 `LlmCallConfig.provider` 对应 */
  readonly provider: string
  /** 发起流式推理并返回 `StreamChunk` 异步可迭代对象，支持通过 `AbortSignal` 取消 */
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>
}

/**
 * `assembleStream()` 的最终组装结果。
 * 同时保留结构化 `blocks` 与原始 `rawChunks`，兼顾上层消费与事后审计/回放需求。
 */
export interface AssembledResponse {
  /** 按 `index` 升序排列的完整内容块数组 */
  readonly blocks: ContentBlock[]
  /** 可选的服务端 Token 用量（若流在 usage 前被中断则可能为 undefined） */
  readonly usage?: TokenUsage
  /** 流结束时的终态原因 */
  readonly finishReason: FinishReason
  /** 按收到的原始顺序保存的全部 chunk（用于持久化、调试与审计回放） */
  readonly rawChunks: StreamChunk[]
}

// ===================== 2. StreamAssembler（流组装器） =====================

/**
 * 消费 `AsyncIterable<StreamChunk>`，把零碎的 delta 组装成完整的 `ContentBlock[]`。
 *
 * 关键不变式：
 * - 正常完成的块以 `block-end` 携带的完整 `block` 为准，并从进行中草稿表 `partials` 移除。
 * - 若流在中途被取消或断流，`partials` 中尚未闭合的 `text` 与 `reasoning` 会作为前缀完整保留；
 *   但**绝不保留**不完整的 `tool-call`，以防止残缺 JSON 与缺失 `tool-result` 破坏下一轮请求的配对约束。
 * - 最终返回的 `blocks` 严格按 `index` 数值升序排列。
 *
 * @param stream 上游产出的 `StreamChunk` 异步流
 * @param onChunk 可选的瞬态观察回调（例如用于终端实时打字机渲染），每收到一帧立即调用
 * @returns 组装后的响应对象，包含 `blocks`、`usage`、`finishReason` 与 `rawChunks`
 */
export async function assembleStream(
  stream: AsyncIterable<StreamChunk>,
  onChunk?: (chunk: StreamChunk) => void,
): Promise<AssembledResponse> {
  // 1. 初始化两张按 block index 索引的状态表：
  //    completed 存放已经收到 block-end 的定稿块；partials 暂存尚未结束的草稿块
  const completed = new Map<number, ContentBlock>()
  const partials = new Map<number, { type: ContentBlock['type']; text: string; id?: string; name?: string }>()
  const rawChunks: StreamChunk[] = []
  let usage: TokenUsage | undefined
  // 默认终态设为 stop，防止极简适配器忘记发送 finish 时出现 undefined
  let finishReason: FinishReason = { kind: 'stop' }

  // 2. 逐帧消费流式分块，更新草稿/定稿状态表
  for await (const chunk of stream) {
    // 保留原始分片供调试与回放，并同步触发瞬态展示回调
    rawChunks.push(chunk)
    onChunk?.(chunk)

    switch (chunk.type) {
      case 'block-start':
        // 为新块初始化空草稿槽位，等待后续 delta 累加
        partials.set(chunk.index, { type: chunk.blockType, text: '' })
        break
      case 'text-delta': {
        // 兜底创建草稿槽位：即使上游漏发 block-start 也能稳健累加正文
        const p = partials.get(chunk.index) ?? { type: 'text' as const, text: '' }
        p.text += chunk.text
        partials.set(chunk.index, p)
        break
      }
      case 'reasoning-delta': {
        const p = partials.get(chunk.index) ?? { type: 'reasoning' as const, text: '' }
        p.text += chunk.text
        partials.set(chunk.index, p)
        break
      }
      case 'tool-call-delta': {
        // 累加工具调用参数碎片；name 可能仅在首帧出现，因此用 truthy 判断避免被 undefined 覆盖
        const p = partials.get(chunk.index) ?? { type: 'tool-call' as const, text: '' }
        p.id = chunk.id
        if (chunk.name) p.name = chunk.name
        p.text += chunk.argumentsDelta
        partials.set(chunk.index, p)
        break
      }
      case 'block-end':
        // 收到适配器确认的完整块：写入 completed 并从 partials 移除，防止收尾阶段重复处理
        completed.set(chunk.index, chunk.block)
        partials.delete(chunk.index)
        break
      case 'usage':
        // 记录服务端权威返回的 Token 统计（若多次发送则以最新一次为准）
        usage = chunk.usage
        break
      case 'finish':
        // 捕获终态原因（stop / tool-calls / max-tokens / error / aborted）
        finishReason = chunk.reason
        break
    }
  }

  // 3. 中断前缀保全：遍历仍停留在 partials 中未收到 block-end 的草稿块
  //    只保留已有非空内容的 text/reasoning 前缀，刻意丢弃残缺的 tool-call 块
  for (const [idx, p] of partials.entries()) {
    if (p.type === 'text' && p.text.length > 0) {
      completed.set(idx, { type: 'text', text: p.text })
    } else if (p.type === 'reasoning' && p.text.length > 0) {
      completed.set(idx, { type: 'reasoning', text: p.text })
    }
  }

  // 4. 按 index 数值升序重排（注意必须传数字比较器，避免 JS 默认字典序把 10 排在 2 前面）
  const orderedBlocks = [...completed.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, block]) => block)

  return {
    blocks: orderedBlocks,
    usage,
    finishReason,
    rawChunks,
  }
}

// ===================== 3. LlmRuntime（提供 ctx.llm 服务） =====================

/**
 * LLM 运行时服务（挂载在 `ctx.llm`）。
 * 职责：
 * 1. 管理按 `provider` 索引的适配器注册表，并通过 `ctx.effect` 在上下文销毁时自动清理；
 * 2. 提供统一的 `stream()` 入口，经由 `llm/stream` waterfall 暴露可扩展的插件拦截链；
 * 3. 在最底层 `dispatchToAdapter()` 收敛所有缺失适配器、主动取消与未知异常为终态 `finish`。
 */
export class LlmRuntime {
  /** 已注册适配器映射表：provider 名称 -> LlmAdapter 实例 */
  private readonly adapters = new Map<string, LlmAdapter>()
  /** 所属插件上下文，用于触发 waterfall 与登记副作用清理器 */
  private readonly ctx: MiniContext

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 注册一个 LLM 适配器。
   * 同名 provider 不允许重复覆盖，防止静默劫持路由；
   * 返回的 `Disposer` 既支持手动卸载，也会随 `ctx.dispose()` 自动回收。
   */
  registerAdapter(adapter: LlmAdapter): Disposer {
    if (this.adapters.has(adapter.provider)) {
      throw new Error(`LLM 适配器 "${adapter.provider}" 已注册`)
    }
    this.adapters.set(adapter.provider, adapter)
    // 通过引用比对删除，确保即使未来出现替换场景也不会误删新注册的适配器
    return this.ctx.effect(() => {
      if (this.adapters.get(adapter.provider) === adapter) {
        this.adapters.delete(adapter.provider)
      }
    })
  }

  /** 查询指定 `provider` 是否已注册适配器。 */
  hasAdapter(provider: string): boolean {
    return this.adapters.has(provider)
  }

  /**
   * 发起流式请求：
   * 注意这里刻意不是 `async` 函数，而是同步返回 `AsyncIterable<StreamChunk>`，
   * 以便 `llm/stream` waterfall 上的每个中间件都能把下游流包装成惰性异步生成器（零额外缓冲）。
   * 任何未捕获异常都会在最内层 `dispatchToAdapter` 被规范化为终态 `finish(error|aborted)` chunk。
   */
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    return this.ctx.waterfall<AsyncIterable<StreamChunk>>(
      'llm/stream',
      [request, signal],
      (req: LlmRequest, sig?: AbortSignal) => this.dispatchToAdapter(req, sig),
    )
  }

  /**
   * 最内层派发器：真正查找并调用目标适配器，并筑起三道错误收敛防线。
   * 不变式：无论适配器缺失、被 AbortSignal 中断还是直接抛错，此生成器都只 yield 规范化 chunk。
   */
  private async *dispatchToAdapter(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    // 1. 防御门一：未找到目标适配器，收敛为不可重试的 NO_ADAPTER 错误（盲目重试没有意义）
    const adapter = this.adapters.get(request.config.provider)
    if (!adapter) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'NO_ADAPTER',
            message: `未找到 provider="${request.config.provider}" 对应的 LLM 适配器`,
            retryable: false,
          },
        },
      }
      return
    }

    try {
      // 2. 防御门二：逐帧转发适配器流，并在每个 chunk 边界检查外部取消信号
      for await (const chunk of adapter.stream(request, signal)) {
        if (signal?.aborted) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: String(signal.reason ?? '请求已取消'), retryable: false },
            },
          }
          return
        }
        yield chunk
      }
    } catch (err) {
      // 3. 防御门三：捕获适配器抛出的任何运行时异常或 fetch AbortError
      //    主动取消收敛为不可重试的 ABORTED；其余异常归类为可重试的 NETWORK_ERROR
      const isAbort = signal?.aborted || (err instanceof Error && err.name === 'AbortError')
      yield {
        type: 'finish',
        reason: isAbort
          ? {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: '请求被取消', retryable: false },
            }
          : {
              kind: 'error',
              failure: {
                code: 'NETWORK_ERROR',
                message: err instanceof Error ? err.message : String(err),
                retryable: true,
              },
            },
      }
    }
  }
}

/**
 * 创建并注册 `LlmRuntime` 核心服务的插件定义。
 * 向当前 `MiniContext` 提供名为 `'llm'` 的服务，供其他插件通过 `inject: ['llm']` 声明依赖。
 */
export function createLlmRuntimePlugin(): PluginDefinition {
  return {
    name: 'llm-runtime',
    apply(ctx) {
      ctx.provide('llm', new LlmRuntime(ctx))
    },
  }
}

// ===================== 4. 重试中间件插件（通过 llm/stream waterfall 挂载） =====================

/**
 * 自动重试中间件配置项。
 */
export interface RetryOptions {
  /** 最大重试次数（不含首次请求，默认 2 次，即最多共尝试 3 次） */
  maxRetries?: number
  /** 线性退避基准延迟毫秒数，实际延迟优先采用 `failure.retryAfterMs`，否则为 `baseDelayMs * attempt` */
  baseDelayMs?: number
}

/**
 * 创建自动重试中间件插件，通过 `llm/stream` waterfall 零侵入挂载。
 *
 * 安全不变式：
 * - 仅当 `retryableFailure !== null` 且 `!emittedAnyVisible`（尚未产出任何可见 delta）时才允许重试，
 *   避免模型吐出半截回复后重发请求导致用户看到前后拼接错乱的双重文本。
 * - 重试前会检查 `!signal?.aborted`，用户主动取消后立刻停手，不再发起多余请求。
 */
export function createLlmRetryPlugin(options: RetryOptions = {}): PluginDefinition {
  const maxRetries = options.maxRetries ?? 2
  const baseDelayMs = options.baseDelayMs ?? 30

  return {
    name: 'llm-retry',
    inject: ['llm'],
    apply(ctx) {
      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* retryingStream(): AsyncIterable<StreamChunk> {
            // 1. 记录已执行的重试次数（0 表示当前正在进行首次尝试）
            let attempt = 0
            while (true) {
              // 每次尝试使用独立的缓冲数组与状态标志，重试时丢弃失败尝试的缓冲分片
              const buffered: StreamChunk[] = []
              let retryableFailure: LlmFailure | null = null
              let emittedAnyVisible = false

              // 2. 消费下游流：一旦发现可重试错误立即跳出，准备判断是否退避重来
              const inner = next(request, signal)
              for await (const chunk of inner) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error' && chunk.reason.failure.retryable) {
                  retryableFailure = chunk.reason.failure
                  break
                }
                // 只要收到任一可见 delta，就标记本次尝试已经产生用户可见输出，后续不可再静默重发
                if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
                  emittedAnyVisible = true
                }
                buffered.push(chunk)
              }

              // 3. 判定是否满足重试条件：可重试错误 + 尚未输出可见内容 + 未达重试上限 + 未被取消
              if (retryableFailure && !emittedAnyVisible && attempt < maxRetries && !signal?.aborted) {
                attempt += 1
                // 优先尊重服务端提供的 retryAfterMs，否则采用简单的线性退避
                const delay = retryableFailure.retryAfterMs ?? baseDelayMs * attempt
                ctx.emit('llm/retry', { attempt, maxRetries, failure: retryableFailure, delay })
                await new Promise((r) => setTimeout(r, delay))
                continue
              }

              // 4. 不可重试、已成功或已耗尽重试次数：原样释放本轮缓冲的全部 chunk
              for (const chunk of buffered) {
                yield chunk
              }
              // 若本轮以可重试错误结束但无法再重试，补发 finish(error) 确保上游收到合法终态
              if (retryableFailure) {
                yield { type: 'finish', reason: { kind: 'error', failure: retryableFailure } }
              }
              return
            }
          }
          return retryingStream()
        },
      )
    },
  }
}

// ===================== 5. 内置适配器 A：MockLlmAdapter（零 API Key 离线可运行） =====================

/**
 * `MockLlmAdapter` 单轮剧本定义。
 * 支持精确模拟思考过程、正文、并行工具调用、故障注入与分片延迟，用于零成本确定性测试与演示。
 */
export interface MockScriptedTurn {
  /** 可选的深度思考文本（会被切分后作为 reasoning-delta 流式吐出） */
  reasoning?: string
  /** 可选的最终正文文本（会被切分后作为 text-delta 流式吐出） */
  text?: string
  /** 可选的工具调用列表，每个调用会自动序列化参数并按分片流式发出 */
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  /** 可选的故障注入：设置后直接返回 finish(error)，跳过所有内容输出 */
  failWith?: LlmFailure
  /** 可选的每帧模拟延迟毫秒数，用于演示流式打字机效果 */
  chunkDelayMs?: number
}

/** 剧本回调函数：根据当前请求与累计调用序号（从 0 开始）动态决定本轮输出内容。 */
export type MockResponder = (request: LlmRequest, callIndex: number) => MockScriptedTurn

/**
 * 内置离线 Mock 适配器。
 * 无需 API Key 与网络即可完整模拟 `StreamChunk` 生命周期，是 CI 单元测试零抖动的核心利器。
 */
export class MockLlmAdapter implements LlmAdapter {
  readonly provider: string
  /** 累计被调用次数，传入 responder 便于编写“前两次失败、第三次成功”的测试剧本 */
  private callIndex = 0
  private readonly responder: MockResponder

  constructor(responder: MockResponder, provider = 'mock') {
    this.provider = provider
    this.responder = responder
  }

  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    // 1. 取本轮剧本并读取可选帧延迟；若配置了 failWith 则立即返回错误终态
    const turn = this.responder(request, this.callIndex++)
    const delay = turn.chunkDelayMs ?? 0

    if (turn.failWith) {
      yield { type: 'finish', reason: { kind: 'error', failure: turn.failWith } }
      return
    }

    // 使用单调递增的 blockIdx 保证 reasoning、text 与每个 tool-call 都拥有唯一槽位
    let blockIdx = 0

    // 2. 可选：流式输出推理过程 (reasoning)，每 6 个字符切为一帧
    if (turn.reasoning) {
      const idx = blockIdx++
      yield { type: 'block-start', index: idx, blockType: 'reasoning' }
      for (const piece of splitIntoChunks(turn.reasoning, 6)) {
        if (signal?.aborted) return
        if (delay > 0) await sleep(delay)
        yield { type: 'reasoning-delta', index: idx, text: piece }
      }
      yield { type: 'block-end', index: idx, block: { type: 'reasoning', text: turn.reasoning } }
    }

    // 3. 可选：流式输出可见文本 (text)，每 6 个字符切为一帧
    if (turn.text) {
      const idx = blockIdx++
      yield { type: 'block-start', index: idx, blockType: 'text' }
      for (const piece of splitIntoChunks(turn.text, 6)) {
        if (signal?.aborted) return
        if (delay > 0) await sleep(delay)
        yield { type: 'text-delta', index: idx, text: piece }
      }
      yield { type: 'block-end', index: idx, block: { type: 'text', text: turn.text } }
    }

    // 4. 可选：流式输出工具调用 (tool-call)，将 arguments 对象序列化后按 12 字符切分推送
    if (turn.toolCalls && turn.toolCalls.length > 0) {
      for (const tc of turn.toolCalls) {
        const idx = blockIdx++
        const rawArgs = JSON.stringify(tc.arguments)
        yield { type: 'block-start', index: idx, blockType: 'tool-call' }
        for (const piece of splitIntoChunks(rawArgs, 12)) {
          if (signal?.aborted) return
          if (delay > 0) await sleep(delay)
          yield { type: 'tool-call-delta', index: idx, id: tc.id, name: tc.name, argumentsDelta: piece }
        }
        const block: ToolCallBlock = { type: 'tool-call', id: tc.id, name: tc.name, arguments: rawArgs }
        yield { type: 'block-end', index: idx, block }
      }
    }

    // 5. 协议收尾：先发 usage（估算输入输出 Token），再发唯一终态 finish
    const inputTokens = estimateMessagesTokens(request.messages)
    const outputTokens = Math.max(8, Math.ceil(((turn.reasoning?.length ?? 0) + (turn.text?.length ?? 0)) / 3))
    yield { type: 'usage', usage: { inputTokens, outputTokens } }
    yield {
      type: 'finish',
      reason: turn.toolCalls && turn.toolCalls.length > 0 ? { kind: 'tool-calls' } : { kind: 'stop' },
    }
  }
}

// ===================== 6. 内置适配器 B：DeepSeek / OpenAI 兼容 HTTP SSE 适配器 =====================

/** OpenAI 兼容 SSE 适配器构造选项。 */
export interface OpenAICompatibleOptions {
  /** 注册到 LlmRuntime 的 provider 名称（默认 'deepseek'） */
  provider?: string
  /** 厂商 Bearer API Key */
  apiKey: string
  /** 接口基础地址（默认 'https://api.deepseek.com/v1'，末尾斜杠会自动去除） */
  baseUrl?: string
}

/**
 * 真实的 DeepSeek / OpenAI 兼容流式适配器！
 * 支持解析标准 SSE 流（`data: {...}`），同时兼容 DeepSeek 的 `reasoning_content`、普通 `content` 与 `tool_calls`。
 * 可直接对接 DeepSeek 官方、vLLM、SGLang、Ollama、OneAPI 以及本阶段大作业的 Mini LLM Gateway。
 */
export class OpenAICompatibleAdapter implements LlmAdapter {
  readonly provider: string
  private readonly apiKey: string
  private readonly baseUrl: string

  constructor(options: OpenAICompatibleOptions) {
    this.provider = options.provider ?? 'deepseek'
    this.apiKey = options.apiKey
    // 统一去掉 baseUrl 末尾斜杠，防止拼接 `/chat/completions` 时出现双斜杠
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
  }

  async *stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    // 1. 组装 OpenAI Chat Completions 兼容请求体：
    //    强制开启 stream 与 include_usage，确保流结束前能拿到服务端权威 Token 计费数据
    const body = {
      model: request.config.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(request.config.temperature !== undefined ? { temperature: request.config.temperature } : {}),
      ...(request.config.maxTokens !== undefined ? { max_tokens: request.config.maxTokens } : {}),
      messages: toOpenAIMessages(request.messages),
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }

    // 2. 发起 HTTP POST 流式请求，透传 AbortSignal 以支持底层连接级取消
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    })

    // 3. 将非 2xx HTTP 状态收敛为规范化的 LlmFailure，按状态码区分可重试性
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => res.statusText)
      const code = res.status === 429 ? 'RATE_LIMIT' : res.status === 401 ? 'AUTH_ERROR' : 'NETWORK_ERROR'
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code,
            status: res.status,
            message: `HTTP ${res.status}: ${errText.slice(0, 300)}`,
            // 仅限流(429)与服务端异常(5xx)允许原地重试；401/400 等客户端错误重试无效
            retryable: res.status === 429 || res.status >= 500,
          },
        },
      }
      return
    }

    // 4. 初始化 SSE 行解码器与多块组装状态（支持 reasoning、content 与并行 tool_calls 交错到达）
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    // 跨网络分包的未完整行缓冲（TCP 分片可能把一条 `data: {...}` 截成两半）
    let buffer = ''

    let reasoningText = ''
    let reasoningStarted = false
    let contentText = ''
    let contentStarted = false
    // 用服务端返回的 tc.index 映射到我们内部唯一的 blockIdx，防止并行工具调用参数互相污染
    const toolMap = new Map<number, { blockIdx: number; id: string; name: string; args: string }>()
    let nextBlockIdx = 0
    let reasoningIdx = -1
    let contentIdx = -1
    let sawToolCalls = false

    // 5. 循环读取字节流 -> 按换行切分 SSE 事件 -> 翻译为 StreamChunk
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      // 使用 `{ stream: true }` 避免多字节 UTF-8 中文字符被分包边界拆成乱码
      buffer += decoder.decode(value, { stream: true })

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')

        // 跳过空行、SSE 注释行（如 keep-alive 心跳）及非 data 字段
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') continue

        let parsed: any
        try {
          parsed = JSON.parse(payload)
        } catch {
          // 跳过格式异常的碎片行，避免单行坏数据中断整个响应流
          continue
        }

        // 5a. 若当前帧携带 usage 统计（通常在最后一个 choices 为空的 SSE 帧中），先透出 usage
        if (parsed.usage) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: parsed.usage.prompt_tokens ?? 0,
              outputTokens: parsed.usage.completion_tokens ?? 0,
            },
          }
        }

        const delta = parsed.choices?.[0]?.delta
        if (!delta) continue

        // 5b. 翻译 DeepSeek 思考流字段 `reasoning_content`
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
          if (!reasoningStarted) {
            reasoningStarted = true
            reasoningIdx = nextBlockIdx++
            yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' }
          }
          reasoningText += delta.reasoning_content
          yield { type: 'reasoning-delta', index: reasoningIdx, text: delta.reasoning_content }
        }

        // 5c. 翻译普通正文流字段 `content`
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (!contentStarted) {
            contentStarted = true
            contentIdx = nextBlockIdx++
            yield { type: 'block-start', index: contentIdx, blockType: 'text' }
          }
          contentText += delta.content
          yield { type: 'text-delta', index: contentIdx, text: delta.content }
        }

        // 5d. 翻译并行工具调用增量 `delta.tool_calls`
        if (Array.isArray(delta.tool_calls)) {
          sawToolCalls = true
          for (const tc of delta.tool_calls) {
            const tcIndex: number = tc.index ?? 0
            let entry = toolMap.get(tcIndex)
            if (!entry) {
              // 首次见到该工具槽位：分配唯一 blockIdx 并发出 block-start 占位通知
              entry = {
                blockIdx: nextBlockIdx++,
                id: tc.id ?? `call_${tcIndex}`,
                name: tc.function?.name ?? '',
                args: '',
              }
              toolMap.set(tcIndex, entry)
              yield { type: 'block-start', index: entry.blockIdx, blockType: 'tool-call' }
            }
            // id 与 name 可能分帧到达，按到达内容安全更新/拼接
            if (tc.id) entry.id = tc.id
            if (tc.function?.name) entry.name += tc.function.name
            const argDelta: string = tc.function?.arguments ?? ''
            entry.args += argDelta
            yield {
              type: 'tool-call-delta',
              index: entry.blockIdx,
              id: entry.id,
              name: entry.name,
              argumentsDelta: argDelta,
            }
          }
        }
      }
    }

    // 6. 流读取结束后，统一关闭所有已经打开的块（发出携带完整 ContentBlock 的 block-end）
    if (reasoningStarted) {
      yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningText } }
    }
    if (contentStarted) {
      yield { type: 'block-end', index: contentIdx, block: { type: 'text', text: contentText } }
    }
    for (const entry of toolMap.values()) {
      yield {
        type: 'block-end',
        index: entry.blockIdx,
        // 若工具没有参数碎片，兜底补为合法空 JSON 对象 '{}'
        block: { type: 'tool-call', id: entry.id, name: entry.name, arguments: entry.args || '{}' },
      }
    }

    // 7. 发出唯一终态 finish：若本轮出现过工具调用则交由 AgentLoop 进入工具执行分支
    yield { type: 'finish', reason: sawToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' } }
  }
}

// ===================== 辅助函数 =====================

/**
 * 将内部规范化的 `Message[]` 转换为 OpenAI Chat Completions 线上报文格式。
 * 重点差异：
 * - 内部 `assistant` 的工具调用存储在 `content` 数组中，线上需拆分为顶层 `tool_calls` 字段；
 * - 仅含工具调用、没有可见文本的 `assistant` 消息，`content` 需传 `null`；
 * - 内部 `role: 'tool-result'` 需映射为线上 `role: 'tool'` 并携带 `tool_call_id`。
 */
function toOpenAIMessages(messages: readonly Message[]): unknown[] {
  const result: unknown[] = []
  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'user') {
      const text = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      result.push({ role: msg.role, content: text })
    } else if (msg.role === 'assistant') {
      const text = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      const toolCalls = msg.content
        .filter((b): b is ToolCallBlock => b.type === 'tool-call')
        .map((b) => ({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: b.arguments },
        }))
      result.push({
        role: 'assistant',
        content: text || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
    } else if (msg.role === 'tool-result') {
      const text = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      result.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: text,
      })
    }
  }
  return result
}

/** 将字符串按固定步长切分为分片数组，供 `MockLlmAdapter` 模拟逐帧流式输出。 */
function splitIntoChunks(str: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size))
  }
  return out
}

/** 基于 `setTimeout` 的简易异步等待辅助函数。 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 启发式估算消息历史的 Token 数量（粗略按 3 个字符约等于 1 Token 估算）。
 * 仅用于离线 Mock 或请求前预算预估；真实计费应以服务端返回的 `usage` 为准。
 */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  let chars = 0
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text' || b.type === 'reasoning') chars += b.text.length
      if (b.type === 'tool-call') chars += b.name.length + b.arguments.length
    }
  }
  return Math.max(1, Math.ceil(chars / 3))
}
```

<!-- END FULL-SOURCE:stage3-core -->

---

## 8. 2026 前沿拓展实验室

1. **TTFT 与流式背压（Backpressure）**：在 Web UI 场景下，如果模型 1 秒钟吐出 200 个 token，而浏览器刷新率只有 60 FPS，直接把每个 `text-delta` 推送到前端会导致频繁重排。常见的做法是在网关与 UI 之间加一层 `16ms` 帧合批器（Frame Coalescing），同时保持持久化层里的原始边界不被合并。
2. **动手挑战**：为 `assembleStream()` 添加一个测试：手动构造一个只发了 `block-start` + `text-delta` + `tool-call-delta`、没发 `block-end` 就提前中断的模拟流，断言返回结果保留了 `text` 前缀且不包含残缺的 `tool-call` 块。
3. **下一讲预告**：[3.3 高可用弹性工程：Waterfall 退避重试、三态熔断器与多路由 Failover](/stages/stage-03/03-waterfall-retry-and-circuit-breaker)。
