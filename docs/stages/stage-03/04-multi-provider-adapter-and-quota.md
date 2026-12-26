# 3.4 适配器 Seam、私有回放状态、协议扩展与预算护栏

> **本讲目标**：掌握如何把外部模型厂商和离线模拟器装进同一个 `LlmAdapter` 接口，拆解 `OpenAICompatibleAdapter` 的三处协议翻译难点，理解两个关键适配器边界——`AssistantProviderMetadata.replayState` 归属隔离和 DeepSeek 协议扩展两阶段事务，最后用 `prepend: true` 的 `createQuotaMeterPlugin` 做好 TTFT 测量和硬预算护栏。
>
> **配套实验**：`pnpm stage3:ex3`

---

## 1. 同一套业务代码，如何在离线单测和真实模型之间零成本切换

写 Agent 项目时经常遇到两个极端：没配 API Key，仓库连 `pnpm test` 都跑不起来；配了 API Key，每次跑单测都要花钱、等几秒，还因为模型输出不稳定经常随机变红。

在 `Mini-DSH` 和 `deepseek-harness` 里，`LlmAdapter` 接口直接把这个问题隔离在边界外：

```ts
// LLM 适配器统一契约（Seam 接口）：屏蔽离线 Mock 与各家云端 SSE 的实现差异
export interface LlmAdapter {
  // 适配器唯一注册名，对应请求中的 config.provider
  readonly provider: string
  // 发起流式推理并产出统一的 StreamChunk 异步流，支持 AbortSignal 取消
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>
}
```

本阶段实现了两个对等的适配器：

1. **`MockLlmAdapter`**：通过剧本函数 `(request, callIndex) => MockScriptedTurn` 精确指定每一轮返回什么 `reasoning`、`text`、`toolCalls`、`failWith` 和 `chunkDelayMs`，让 CI 确定性地在毫秒级跑完。
2. **`OpenAICompatibleAdapter`**：用原生 `fetch` 对接任意兼容 OpenAI Chat Completions SSE 协议的端点（DeepSeek 官方、vLLM、SGLang、Ollama、OneAPI，以及本阶段大作业启动的 `Mini LLM Gateway`）。

---

## 2. 拆解 `OpenAICompatibleAdapter` 的三个翻译难点

### 难点 1：内部 `Message[]` 转为线上协议消息（`toOpenAIMessages`）

内部 `Session` 里消息内容统一是结构化的 `ContentBlock[]` 数组，工具结果的角色叫 `'tool-result'`；线上 OpenAI 兼容 API 期望的却是：

- `system` / `user` → `{ role, content: string }`
- `assistant` → `{ role: 'assistant', content: text || null, tool_calls?: [...] }`
- `tool-result` → `{ role: 'tool', tool_call_id, content: string }`

当 `assistant` 消息只包含 `tool-call` 而没有可见文本时，必须把 `content` 传成 `null`，不要拼成字符串 `"undefined"`。

### 难点 2：同时处理 `reasoning_content`、`content` 和交错 `tool_calls`

同一个响应里可能依次出现思考块、正文块和多个并行工具调用块。我们用 `nextBlockIdx++` 为首次出现的块分配全局唯一的 `blockIdx`，同时维护一张 `toolMap: Map<number, ...>` 按服务端返回的 `tc.index` 追踪每个并行工具调用：

```ts
if (Array.isArray(delta.tool_calls)) {
  // 标记本轮包含工具调用，确保最终 finish.reason 输出 { kind: 'tool-calls' }
  sawToolCalls = true
  for (const tc of delta.tool_calls) {
    // 1. 以服务端返回的 tc.index 为键追踪并行工具调用，防止多工具 JSON 参数互相串台
    const tcIndex: number = tc.index ?? 0
    let entry = toolMap.get(tcIndex)
    if (!entry) {
      // 2. 首次出现该槽位时分配全局唯一 blockIdx，并发出 block-start 占位通知
      entry = {
        blockIdx: nextBlockIdx++,
        id: tc.id ?? `call_${tcIndex}`,
        name: tc.function?.name ?? '',
        args: '',
      }
      toolMap.set(tcIndex, entry)
      yield { type: 'block-start', index: entry.blockIdx, blockType: 'tool-call' }
    }
    // 3. id 与 name 可能分帧到达，安全更新/追加并推送参数碎片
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
```

### 难点 3：在 `[DONE]` 或流结束时关闭所有已打开的块

漏发 `block-end` 是手写适配器最常见的错误——消费方 `StreamAssembler` 的 `completed` Map 会是空的，工具调用直接丢失。循环结束后必须依次关闭 `reasoning`、`content` 和 `toolMap.values()` 中的每个打开块，并按 `sawToolCalls` 发出 `{ kind: 'tool-calls' }` 或 `{ kind: 'stop' }`。

> [!TIP]
> **行切分演进提示**：本阶段 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 中的 `OpenAICompatibleAdapter` 用 `buffer.indexOf('\n')` 做了紧凑的行切分。面对代理 keep-alive 注释、`\r\n` 换行或多行 `data:` 时，可以直接复用阶段 0 实现的 `parseSseStream`。

---

## 3. 两个关键适配器边界：`replayState` 归属隔离与协议扩展

![DeepSeek 协议扩展两阶段事务与 StreamAssembler 状态机](/images/stage3-wire-extensions-and-assembler.svg)

### 3.1 `AssistantProviderMetadata.replayState` 的单实例归属隔离

有些模型提供方在多轮对话中要求把上一轮的私有回放状态（例如签名过的思考块或隐藏推理元数据）原样带回。因此 `dsh` 在消息元数据里定义了：

```ts
interface AssistantProviderMetadata {
  provider: string
  model: string
  replayState?: unknown
}
```

关键约束在于：

> **`LlmRuntime` 仅在同一个适配器实例同时拥有“历史消息的 provider”和“本次目标请求的 provider”时，才会把 `replayState` 暴露给目标适配器。**

原因很现实：跨厂商或跨适配器实例透传不透明的 `replayState`，轻则触发上游 HTTP 400（格式校验失败），重则把某家厂商的私有令牌泄漏给另一家厂商的端点。把这个检查放在 `LlmRuntime` 中央调度层而不是相信每个适配器自己判断，可以从根本上避免状态污染和跨路由泄漏。代价是当会话从 A 适配器切换到 B 适配器时，B 看不到 A 留下的私有回放状态，只能依赖标准化的 `ContentBlock[]` 历史继续对话。

### 3.2 DeepSeek 协议扩展（Wire Extensions）与两阶段事务

在 `deepseek-harness` 架构中，DeepSeek 适配器还会在 `messages`、系统提示词和工具 schema 之外发送一组不消耗模型输入 token、也不改变模型可见前缀的扩展：

- **HTTP 标头**（统一 `x-deepseek-harness-` 前缀）：如 `user-agent`（附带 `dsh-profile/<profile>`）、`x-deepseek-harness-user-id`（匿名 UUID）、`x-deepseek-harness-session-id`、`x-deepseek-harness-compact`、`x-deepseek-harness-session-type`（subagent 时为 `subagent`）以及 `x-deepseek-harness-subagent-parent-session-id`。
- **请求体顶层扩展字段**（保留 `dsh_` 前缀 snake_case，各字段独立维护 `version`）：
  - `dsh_plugin_packages`：本次请求存活的 Loader-backed 插件包清单，按 `(name, version)` 去重并排序；
  - `dsh_session_log`：权威会话日志的一段连续后缀（`afterSeq` / `throughSeq` / `events`）。默认仅允许发送到 `deepseek.com` 及其子域名，若需自定义端点则必须通过 `DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS` 按分号分隔精确匹配白名单主机名。

正文扩展通过 `DeepSeekLlmApiExtensionRegistry` 按严格的两阶段事务调度：

1. **`prepare()` 阶段**：适配器先序列化包含确切 `messages` 的完整不可变基础请求体，再让每个已注册提供方基于它准备 JSON 字段，并与提供方内部状态分离后合并为顶层同级成员。某个贡献方准备失败只省略该字段并记录首次失败；与基础字段冲突则会阻止请求；合并后整体无法序列化时，退回发送不含扩展的基础正文并跳过接受事务。
2. **`accept()` 阶段**：端点返回 **HTTP 2xx** 后，适配器**在读取 SSE 正文之前**立即调用已准备的 `accept()`。传输失败或非 2xx 响应不会接受任何贡献；`accept()` 本身失败只记录告警、不让当前模型请求失败，未接受的状态留待后续请求重发。

注意这里的语义边界：`accept()` 只记录端点级 HTTP 成功，不表示 SSE 流已经完整读完，也不表示远端服务端已经把扩展持久化落库。本节先建立协议契约直觉，完整的两阶段水位线、`dsh_plugin_packages`、`dsh_session_log` 以及 `replayState` 隔离代码将在 [阶段 9.4](/stages/stage-09/04-deepseek-wire-extensions-and-replay) 亲手实现。

---

## 4. 硬预算护栏与真实 TTFT 测量（`QuotaMeter`）

打开 `stages/stage-03-llm-streaming/capstone/quota-meter.ts`。`createQuotaMeterPlugin` 通过 `{ prepend: true }` 挂载在 waterfall 最外层。

### 4.1 入口短路拦截：`retryable: false`

```ts
// 入口处（因 prepend: true 而位于最外层）立即检查累计费用是否已触顶
if (meter.isBudgetExceeded()) {
  // 1. 记录一条 BUDGET_EXCEEDED 拦截明细，方便观测台审计
  meter.record({
    time: new Date().toISOString(),
    provider: request.config.provider,
    model: request.config.model,
    ok: false,
    ttftMs: 0,
    totalMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    errorCode: 'BUDGET_EXCEEDED',
  })
  // 2. 直接短路返回终态错误，不再调用 next() 触达内层重试/熔断/真实适配器
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'UNKNOWN',
        message: `已超出网关预算上限 (\$${options.maxBudgetUsd?.toFixed(6)})，请求已短路拒绝`,
        // 必须标记为不可重试，防止内层插件反复重试或切备路由继续烧钱
        retryable: false,
      },
    },
  }
  return
}
```

这里必须标成 `retryable: false`。超预算后绝不能让内层重试或熔断器再切去备路由继续扣费。

### 4.2 测量 TTFT 与优先使用权威 `usage`

```ts
// 仅在 ttftMs 尚未记录时，于首次收到任一可见增量块（思考/正文/工具参数）瞬间定格 TTFT
if (
  ttftMs === 0 &&
  (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')
) {
  ttftMs = Date.now() - startedAt
}
```

不管底层是 `deepseek-chat`、`deepseek-reasoner` 还是离线 Mock，只要流出了第一个可见增量块就定格 `TTFT`。计费时同样不要只靠本地估算：请求线上 API 时应当带上 `stream_options: { include_usage: true }`，让 `QuotaMeter` 优先消费服务端返回的权威 `usage`；本地启发式估算只用来在请求发出前预判是否需要压缩上下文。

---

## 5. 适配器拆包策略与后续衔接

当项目从单仓原型成长为可扩展平台时，本阶段的三个职责会自然拆成独立插件包：

- 不同接入方式拆成独立的适配器插件（如 API Key、账号态、通用 OpenAI/Anthropic 适配）；
- 计价与回放估算收敛为单例服务 `ctx.tokenMeter`；
- `DeepSeekLlmApiExtensionRegistry`、`dsh_plugin_packages`、`dsh_session_log` 两阶段水位线以及 `replayState` 单实例归属隔离，将在 [阶段 9.4](/stages/stage-09/04-deepseek-wire-extensions-and-replay) 完整落地，提供方无关的 LLM 接口本身不耦合这些扩展。

---

## 6. 动手实验与思考题

运行本讲实验脚本，观察同一套代码在零 Key 离线模式和真实 DeepSeek 模式之间切换：

```bash
pnpm stage3:ex3
```

**思考题：**
1. 如果把 `registerAdapter` 换成接入本地 Ollama（`http://localhost:11434/v1`），业务调用方需要改代码吗？
2. `QuotaMeterService` 为什么要把 `this.recent` 限制在 `maxRecentEntries`（默认 50）条以内，而不是无限 `push`？
3. 如果 `maxBudgetUsd = 0.01`，当前累计花费 `0.0099`，此时同时进来 10 个并发请求，会不会一起穿透预算线？如果要防住并发穿透，应该改成什么机制？
4. 假设用户上一轮用的是 DeepSeek 适配器（写入了 `replayState`），下一轮切换到了另一个独立的通用适配器实例。按照我们的契约，`LlmRuntime` 会把旧的 `replayState` 传给新适配器吗？为什么？

---

## 7. 源码附录说明

下方自动同步块嵌入了 `03-mock-and-deepseek-adapter.ts` 与完整 `quota-meter.ts` 源文件，可直接对照复现。

<!-- BEGIN FULL-SOURCE:stage3-adapter-quota -->

### 完整可运行源码（双适配器切换 + 实时预算计量插件）

#### 示例 3-3：Mock 与真实 DeepSeek 无缝切换

完整文件：`stages/stage-03-llm-streaming/examples/03-mock-and-deepseek-adapter.ts`

```ts
/**
 * 示例 3-3：一套代码无缝切换 Mock 与真实 DeepSeek API
 *
 * 运行方式：
 *   pnpm stage3:ex3
 *
 * 切换机制（Seam 能力抽象的价值）：
 * - 未配置 `DEEPSEEK_API_KEY` 时：自动挂载 `MockLlmAdapter`（零成本、零网络门槛体验完整流式链路）；
 * - 配置了 `DEEPSEEK_API_KEY` 时：自动挂载 `OpenAICompatibleAdapter` 连接真实 DeepSeek！
 * 下方的业务调用代码 `llm.stream(...)` 与 `assembleStream(...)` 无需改动一行！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  assembleStream,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRuntime,
} from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 初始化上下文并获取 LlmRuntime 服务句柄
  const ctx = new MiniContext('stage3-adapter-switch')
  ctx.plugin(createLlmRuntimePlugin())
  const llm = ctx.getService<LlmRuntime>('llm')

  // 2. 依据环境变量决定运行时要装配哪个适配器及默认模型名
  const apiKey = process.env.DEEPSEEK_API_KEY
  const provider = apiKey ? 'deepseek' : 'mock'
  const model = apiKey ? (process.env.DEEPSEEK_MODEL ?? 'deepseek-chat') : 'mock-chat'

  // 3. 在装配边界注入对应实现：真实 SSE 适配器或离线 Mock 适配器
  if (apiKey) {
    console.log('🌐 检测到 DEEPSEEK_API_KEY，使用真实 DeepSeek SSE 适配器...')
    llm.registerAdapter(
      new OpenAICompatibleAdapter({
        apiKey,
        baseUrl: process.env.DEEPSEEK_BASE_URL,
      }),
    )
  } else {
    console.log('🧪 未检测到 DEEPSEEK_API_KEY，使用离线 Mock 适配器（同样完整支持流式输出）...')
    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        text: '你好！我是运行在离线 Mock 模式下的助手。只要在 .env 中填入 DEEPSEEK_API_KEY，无需改一行业务代码即可切换真实大模型！',
      })),
    )
  }

  // 4. 业务调用完全与具体提供方解耦：只面向统一的 StreamChunk 协议流式渲染
  const res = await assembleStream(
    llm.stream({
      config: { provider, model },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '用一句话自我介绍' }] }],
    }),
    (chunk) => {
      if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    },
  )

  // 5. 打印 Token 用量（真实模式下来自服务端 usage 帧，离线模式下来自启发式估算）并清理上下文
  console.log('\n\nUsage:', res.usage)
  ctx.dispose()
}

main()
```

#### 配套核心模块：quota-meter.ts

完整文件：`stages/stage-03-llm-streaming/capstone/quota-meter.ts`

```ts
/**
 * 阶段 3 大作业模块：多模型 Token 计量、延迟遥测与预算熔断护栏（ctx.quotaMeter）
 *
 * 为什么必须使用 `{ prepend: true }` 挂载在最外层？
 * - 保证用户只发起 1 次请求时，即使内层触发重试或主备切换，计量器也只统计 1 次顶层请求；
 * - 保证超预算请求在进入 Retry / Failover / 真实适配器前就被立刻短路拒绝，避免继续产生费用！
 *
 * 核心功能：
 * - 发起请求前检查累计美元费用是否超出 `maxBudgetUsd`，超限立刻短路返回 `BUDGET_EXCEEDED`（且标为不可重试）；
 * - 流式转发过程中无侵入定格首字延迟 TTFT，流结束时记录总耗时、输入/输出 Token 与估算费用，供网关观测台展示！
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { LlmRequest, StreamChunk } from './llm-runtime.ts'

/** 单个模型的计费单价卡（单位：美元 / 百万 Tokens）。 */
export interface ModelRateCard {
  /** 输入（Prompt）每 1M Tokens 的单价（USD） */
  readonly inputPerMillion: number
  /** 输出（Completion）每 1M Tokens 的单价（USD） */
  readonly outputPerMillion: number
}

/** 单次请求完成后的遥测明细记录（用于定长最近列表与观测台表格）。 */
export interface RequestMetricEntry {
  /** ISO-8601 UTC 时间戳 */
  readonly time: string
  /** 实际请求的初始 provider */
  readonly provider: string
  /** 调用的模型名 */
  readonly model: string
  /** 是否未遭遇错误终态 */
  readonly ok: boolean
  /** 首字延迟 Time To First Token（ms）；若全程无可见输出则回退为总耗时 */
  readonly ttftMs: number
  /** 请求端到端总耗时（ms） */
  readonly totalMs: number
  /** 服务端返回的输入 Token 数（或被预算拦截时为 0） */
  readonly inputTokens: number
  /** 服务端返回的输出 Token 数（或被预算拦截时为 0） */
  readonly outputTokens: number
  /** 根据单价卡估算出的本次请求美元费用 */
  readonly costUsd: number
  /** 失败时的错误码（例如 'BUDGET_EXCEEDED' 或 'NETWORK_ERROR'） */
  readonly errorCode?: string
}

/** 暴露给观测台与 `/api/metrics` 的累计配额与延迟汇总快照。 */
export interface QuotaSummary {
  /** 累计处理的总请求数（含失败与超预算拦截） */
  readonly totalRequests: number
  /** 累计失败请求数 */
  readonly failedRequests: number
  /** 累计输入 Token 总量 */
  readonly totalInputTokens: number
  /** 累计输出 Token 总量 */
  readonly totalOutputTokens: number
  /** 累计估算总费用（USD） */
  readonly totalCostUsd: number
  /** 若配置了硬预算上限，返回上限金额（USD） */
  readonly maxBudgetUsd?: number
  /** 若配置了硬预算上限，返回剩余可用预算（USD，下限为 0） */
  readonly remainingBudgetUsd?: number
  /** 最近请求明细（倒序排列，最新请求在最前） */
  readonly recent: RequestMetricEntry[]
}

/** 配额计量插件配置项。 */
export interface QuotaMeterOptions {
  /** 可选：累计预算上限（USD）。超限后拒绝新请求 */
  readonly maxBudgetUsd?: number
  /** 最多保留多少条最近请求记录（默认 50，防止长期运行内存无限增长） */
  readonly maxRecentEntries?: number
  /** 可选：自定义各模型单价表（USD / 1M Tokens），覆盖默认表中的同名模型 */
  readonly rateCards?: Record<string, ModelRateCard>
}

/** 内置默认参考单价表（USD / 1M Tokens） */
const DEFAULT_RATES: Record<string, ModelRateCard> = {
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19 },
}

/** Token 计量、费用估算与预算守卫服务（挂载在 `ctx.quotaMeter`）。 */
export class QuotaMeterService {
  private readonly maxBudgetUsd?: number
  private readonly maxRecentEntries: number
  private readonly rateCards: Record<string, ModelRateCard>
  private totalRequests = 0
  private failedRequests = 0
  private totalInputTokens = 0
  private totalOutputTokens = 0
  private totalCostUsd = 0
  /** 定长最近请求明细列表（超出上限后淘汰最旧记录） */
  private readonly recent: RequestMetricEntry[] = []

  constructor(options: QuotaMeterOptions = {}) {
    this.maxBudgetUsd = options.maxBudgetUsd
    this.maxRecentEntries = options.maxRecentEntries ?? 50
    this.rateCards = { ...DEFAULT_RATES, ...(options.rateCards ?? {}) }
  }

  /** 判断累计费用是否已达到或超过预算上限；未配置上限时始终返回 `false`。 */
  isBudgetExceeded(): boolean {
    return this.maxBudgetUsd !== undefined && this.totalCostUsd >= this.maxBudgetUsd
  }

  /** 按模型单价卡估算单次请求的美元费用；未知模型回退使用 `deepseek-chat` 参考价。 */
  estimateCost(model: string, inputTokens: number, outputTokens: number): number {
    const rate = this.rateCards[model] ?? { inputPerMillion: 0.27, outputPerMillion: 1.1 }
    return (inputTokens / 1_000_000) * rate.inputPerMillion + (outputTokens / 1_000_000) * rate.outputPerMillion
  }

  /** 写入一条请求遥测记录并更新累计指标；超出 `maxRecentEntries` 时淘汰队首最旧记录。 */
  record(entry: Omit<RequestMetricEntry, 'costUsd'>): RequestMetricEntry {
    const costUsd = this.estimateCost(entry.model, entry.inputTokens, entry.outputTokens)
    const full: RequestMetricEntry = { ...entry, costUsd }
    this.totalRequests += 1
    if (!entry.ok) this.failedRequests += 1
    this.totalInputTokens += entry.inputTokens
    this.totalOutputTokens += entry.outputTokens
    this.totalCostUsd += costUsd
    this.recent.push(full)
    if (this.recent.length > this.maxRecentEntries) this.recent.shift()
    return full
  }

  /** 生成只读汇总快照，并将 `recent` 浅拷贝后倒序返回（防止外部修改内部数组）。 */
  summary(): QuotaSummary {
    return {
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalCostUsd: this.totalCostUsd,
      ...(this.maxBudgetUsd !== undefined
        ? {
            maxBudgetUsd: this.maxBudgetUsd,
            remainingBudgetUsd: Math.max(0, this.maxBudgetUsd - this.totalCostUsd),
          }
        : {}),
      recent: [...this.recent].reverse(),
    }
  }
}

/**
 * 创建配额计量与硬预算护栏插件。
 * 通过 `ctx.on('llm/stream', ..., { prepend: true })` 插到拦截链最外层，
 * 确保预算检查优先于重试与熔断切换执行，且真实测量端到端 TTFT 与总耗时。
 */
export function createQuotaMeterPlugin(options: QuotaMeterOptions = {}): PluginDefinition {
  return {
    name: 'llm-quota-meter',
    inject: ['llm'],
    provides: ['quotaMeter'],
    apply(ctx: MiniContext) {
      const meter = new QuotaMeterService(options)
      ctx.provide('quotaMeter', meter)

      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* meteredStream(): AsyncIterable<StreamChunk> {
            // 1. 硬预算守卫：若累计费用已达上限，立即记录拦截事件并短路返回不可重试错误
            if (meter.isBudgetExceeded()) {
              meter.record({
                time: new Date().toISOString(),
                provider: request.config.provider,
                model: request.config.model,
                ok: false,
                ttftMs: 0,
                totalMs: 0,
                inputTokens: 0,
                outputTokens: 0,
                errorCode: 'BUDGET_EXCEEDED',
              })
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: 'UNKNOWN',
                    message: `已超出网关预算上限 (\$${options.maxBudgetUsd?.toFixed(6)})，请求已短路拒绝`,
                    // 标记为不可重试，杜绝内层中间件因重试或切备继续消耗预算
                    retryable: false,
                  },
                },
              }
              return
            }

            // 2. 启动计时器并准备流式指标收集变量
            const startedAt = Date.now()
            let ttftMs = 0
            let inputTokens = 0
            let outputTokens = 0
            let ok = true
            let errorCode: string | undefined

            // 3. 零缓冲透传下游流：边转发 chunk 边记录首字延迟、usage 与终态错误
            for await (const chunk of next(request, signal)) {
              if (
                ttftMs === 0 &&
                (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')
              ) {
                // 首次收到任一可见 delta 时立刻定格 TTFT
                ttftMs = Date.now() - startedAt
              }
              if (chunk.type === 'usage') {
                // 优先捕获服务端权威返回的真实 Token 数
                inputTokens = chunk.usage.inputTokens
                outputTokens = chunk.usage.outputTokens
              }
              if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                ok = false
                errorCode = chunk.reason.failure.code
              }
              yield chunk
            }

            // 4. 流结束记账：写入总耗时与用量（若全程未收到可见输出，TTFT 回退为总耗时）
            const totalMs = Date.now() - startedAt
            meter.record({
              time: new Date().toISOString(),
              provider: request.config.provider,
              model: request.config.model,
              ok,
              ttftMs: ttftMs || totalMs,
              totalMs,
              inputTokens,
              outputTokens,
              ...(errorCode ? { errorCode } : {}),
            })
          }

          return meteredStream()
        },
        // prepend: true 是本插件的核心设计：确保位于 Retry 与 Failover 的最外层入口
        { prepend: true },
      )
    },
  }
}
```

<!-- END FULL-SOURCE:stage3-adapter-quota -->

---

## 8. 2026 前沿拓展实验室

1. **多维度预算护栏**：生产级 AI 网关通常不会只按全局总美元设限，还会细分到按用户、按租户、按会话、按小时滚动窗口，以及区分 Cache Hit 与 Cache Miss 的两档单价（把阶段 0 的 `cost-analyzer.ts` 接进来）。
2. **动手挑战**：把 `OpenAICompatibleAdapter` 中的手动 `buffer.indexOf('\n')` 替换为复用阶段 0 的 `parseSseStream`，并让 `QuotaMeterService` 支持可选的 `cachedInputTokens` 命中折扣计费。
3. **下一讲实战**：阶段 3 大作业 [3.5 从零构建『Mini LLM Gateway 本地多模型 AI 网关与观测台』](/stages/stage-03/05-capstone-mini-llm-gateway)。
