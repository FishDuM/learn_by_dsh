# 3.4 适配器 Seam 与预算护栏：离线 Mock、DeepSeek SSE 与实时计量插件

> **本讲目标**：亲手掌握如何把任意外部大模型厂商（或离线模拟器）包装进同一个 **`LlmAdapter` 接口**，重点解析 `OpenAICompatibleAdapter` 如何把我们的 `Message[]`（含工具调用与工具结果）无损翻译为线上协议报文，以及如何利用 `prepend: true` 的 **`createQuotaMeterPlugin`** 实现精确的 TTFT 延迟测量、Token 计费与 **硬预算熔断保护**！
>
> **配套实验**：`pnpm stage3:ex3`

---

## 1. 一套业务代码，如何在“离线单测”与“真实大模型”间零成本切换？

这是初学者写 Agent 项目时最容易陷入的痛苦循环：
- 没配 API Key → 整个仓库连 `npm test` 都跑不起来，开源项目劝退 80% 的读者！
- 配了 API Key → 每次跑一遍单元测试都要花真钱、等 5 秒、而且因为大模型概率输出不稳定，断言动不动随机变红（Flaky Tests）！

**在 `Mini-DSH` 与 `deepseek-harness` 中，`LlmAdapter` 接口彻底终结了这个困境：**

```ts
// LLM 适配器统一契约（Seam 接口）：屏蔽离线 Mock 与各家云端 SSE 的实现差异
export interface LlmAdapter {
  // 适配器唯一注册名，对应请求中的 config.provider
  readonly provider: string
  // 发起流式推理并产出统一的 StreamChunk 异步流，支持 AbortSignal 取消
  stream(request: LlmRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>
}
```

看看我们实现了哪两个平等对等的适配器：
1. **`MockLlmAdapter`**：支持通过剧本函数 `(request, callIndex) => MockScriptedTurn` 精确控制每一轮返回什么 `reasoning`、`text`、`toolCalls`、`failWith` 甚至 `chunkDelayMs`——让 CI 100% 确定性、零成本、毫秒级跑通！
2. **`OpenAICompatibleAdapter`**：用原生 `fetch` 对接任意兼容 OpenAI Chat Completions SSE 协议的端点（DeepSeek 官方、vLLM、SGLang、Ollama、OneAPI、甚至**本阶段大作业启动的 `Mini LLM Gateway`！**）。

---

## 2. 拆解 `OpenAICompatibleAdapter` 的 3 个核心翻译难点

### 难点 1：内部 `Message[]` → 线上 OpenAI 协议消息（`toOpenAIMessages`）

在我们的 `Session` 里，消息内容统一是结构化的 `ContentBlock[]` 数组，且工具结果的角色叫 `'tool-result'`；而线上 OpenAI 兼容 API 期望的却是：
- `system` / `user` → `{ role, content: string }`
- `assistant` → `{ role: 'assistant', content: text || null, tool_calls?: [...] }`
- `tool-result` → `{ role: 'tool', tool_call_id, content: string }`

**特别注意一个极易踩坑的小细节：**
当 `assistant` 消息只包含 `tool-call` 而不包含可见文本时，必须把 `content` 传成 **`null`**（或按厂商要求处理），不能乱拼一段无意义的 `"undefined"`！

### 难点 2：同时处理 `reasoning_content`、`content` 和交错 `tool_calls`

在 SSE 流循环中，因为同一个响应里可能依次出现思考块、正文块和多个并行工具调用块，我们用 `nextBlockIdx++` 动态为首次出现的块分配唯一的 `blockIdx`，并维护一张 `toolMap: Map<number, ...>` 按服务端返回的 `tc.index` 追踪每一个并行工具调用：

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

### 难点 3：别忘了在 `[DONE]` 或流结束时发出所有打开块的 `block-end`！

很多刚手写适配器的开发者经常漏掉这一步——导致消费方 `StreamAssembler` 的 `completed` Map 是空的，最后拿到的 `toolCalls` 全部丢光！务必在循环结束后依次关闭 `reasoning`、`content` 和 `toolMap.values()` 中每一个已经打开的块，并准确发出 `finish.reason = sawToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }`！

> [!WARNING]
> **给未来写生产适配器留个提示**：在 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 的简化教学版 `OpenAICompatibleAdapter` 中，SSE 行切分直接用了 `buffer.indexOf('\n')`；如果要面对极苛刻的企业代理或高频跨包中文，推荐直接复用阶段 0 写好的 **`parseSseStream`**（完整处理 `\r\n` 归一化、`: keep-alive` 注释与多行 `data:` 拼接）！

---

## 3. 为什么每个 AI 网关都必须有硬预算护栏（`QuotaMeter`）？

想象一下周五晚上你部署了一个能自主循环调工具的 Agent，结果因为一个死循环 Prompt 在凌晨 2 点连续跑了 3,000 次请求……周六早上醒来信用卡账单直接吓醒！

打开 `stages/stage-03-llm-streaming/capstone/quota-meter.ts`，看看我们如何只用一个独立的 **`createQuotaMeterPlugin`** 就筑起防烧钱防线：

### 3.1 `{ prepend: true }` 守住最外层入口

当新请求到达时，第一毫秒先检查 `meter.isBudgetExceeded()`：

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

**注意这里的 `retryable: false`！** 既然已经超预算了，绝不能让内层的重试插件或熔断器再尝试切去备路由花更多的钱！

### 3.2 无侵入测量真实 TTFT 与总耗时

```ts
// 仅在 ttftMs 尚未记录时，于首次收到任一可见增量块（思考/正文/工具参数）瞬间定格 TTFT
if (
  ttftMs === 0 &&
  (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')
) {
  ttftMs = Date.now() - startedAt
}
```

不管底层是 `deepseek-chat`、`deepseek-reasoner` 还是离线模拟器，只要流出了**第 1 个可见增量块**，计时器立刻定格记录 `TTFT`——同时把累计请求数、失败数、输入/输出 Token、美元费用和最近 50 条请求明细（环形缓冲）暴露给观测台 `GET /api/metrics`！

---

## 4. 反面踩坑对比：为什么不能只靠“本地估算”做最终账单？

```ts
// ❌ 粗暴估算：永远自己猜 token 数，忽略服务端返回的真实 usage
// ✅ 正确做法：流式请求时始终带上 stream_options: { include_usage: true }，
//    由 QuotaMeter 优先捕获服务端权威返回的 chunk.type === 'usage'；
//    只有在阶段 6/7 做“请求发出前预判压缩”时才使用启发式估算！
```

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/llm/llm-deepseek/` 与 `packages/llm/token-meter/`：
- 官方同样把不同接入方式拆成了独立的适配器包（`llm-deepseek-api-key`、`llm-deepseek-account`、`llm-pi-ai`）；
- 官方把 `dsh-token-meter` 设计成一个单例服务 `ctx.tokenMeter`，专门负责计价与回放估算；
- 当适配器支持**私有回放状态**时，仅在同一适配器实例同时拥有历史与目标路由的前提下才透传 `replayState`，防止跨厂商协议污染！

---

## 6. 动手实验与思考题

运行本讲实验脚本，体验同一套代码在零 Key 离线模式和真实 DeepSeek 模式之间无缝切换：

```bash
pnpm stage3:ex3
```

**思考题：**
1. 如果你把 `QuotaMeter` 插件里的 `registerAdapter` 换成接入你本地跑着的 Ollama（`http://localhost:11434/v1`），需要改动业务调用方的一行代码吗？
2. 在 `QuotaMeterService` 中，为什么 `this.recent` 要限制最多保留 `maxRecentEntries`（默认 50）条，而不无限 `push`？
3. 在 `createQuotaMeterPlugin` 中，如果用户同时开启了 `maxBudgetUsd = 0.01`，当前累计花费 `0.0099` 时突然进来 10 个并发请求，会不会瞬间一起穿透预算线？（提示：思考预扣/预留配额 Reservation 模式！）

---

## 7. 源码附录说明

下方自动同步块嵌入了 `03-mock-and-deepseek-adapter.ts` 与完整 `quota-meter.ts` 源文件，零省略可直接跟着敲出全部功能。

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

1. **多维度预算护栏**：在 2026 年的企业级 AI 网关中，预算控制不仅按“全局总美元”，还会细分到 **按用户 / 按租户 / 按会话 / 按小时滚动窗口**，以及区分 **Cache Hit** 和 **Cache Miss** 的两档真实单价（把阶段 0 的 `cost-analyzer.ts` 融合进来！）。
2. **动手挑战**：把 `OpenAICompatibleAdapter` 中的手动 `buffer.indexOf('\n')` 替换为复用阶段 0 的 `parseSseStream`，并让 `QuotaMeterService` 支持可选的 `cachedInputTokens` 命中折扣计费！
3. **下一讲实战**：阶段 3 的压轴大作业 **[3.5 从零构建『Mini LLM Gateway 本地多模型 AI 网关与观测台』](/stages/stage-03/05-capstone-mini-llm-gateway)**！
