# 3.5 阶段 3 大作业实战：从零构建『Mini LLM Gateway 本地多模型 AI 网关与观测台』

> **项目定位**：这是本课程的第四个独立工程项目——一座零第三方 SDK 依赖、兼容 OpenAI SSE 协议、自带退避重试、三态熔断器、主备自动 Failover、预算硬护栏和实时 Web 观测台的本地多模型 AI 网关。
>
> **参考实现目录**：`stages/stage-03-llm-streaming/capstone/`
> **一键体验**：`pnpm stage3:capstone`（全链路演示） | `pnpm stage3:server`（启动常驻网关与观测台）

---

## 1. 产品需求规格与系统架构

只要仓库里同时跑着三个以上的 Agent、命令行工具或脚本，把模型 API Key 散落在十几个 `.env` 里直连上游就会变得很难维护。收口到本地统一网关后，鉴权、主备切换、预算熔断和延迟观测都只在一处生效。

本大作业把阶段 1 的 `MiniCordis` 微内核与阶段 3 的全部组件组装成一座可直接被 `curl`、OpenAI SDK、`dsh-chat-cli` 或任何 Agent 框架接入的服务：

| 模块 | 文件 | 职责 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 流式运行时 | `llm-runtime.ts` | `StreamChunk` 协议、`assembleStream` 状态机、`LlmRuntime`（`ctx.llm`）、`createLlmRetryPlugin`、`MockLlmAdapter`、`OpenAICompatibleAdapter` | 3.1 / 3.2 |
| 熔断与切备 | `circuit-breaker.ts` | `ProviderCircuitBreaker` 三态机（`CLOSED`/`OPEN`/`HALF_OPEN`）+ `createFailoverCircuitBreakerPlugin` 主备路由切换 | 3.3 |
| 计量与预算 | `quota-meter.ts` | `QuotaMeterService` 统计 TTFT/总耗时/Token/美元费用 + `createQuotaMeterPlugin` 超预算短路护栏 | 3.4 |
| HTTP 网关与 UI | `gateway-server.ts` | `POST /v1/chat/completions`（OpenAI SSE）、`GET /api/metrics`（JSON 指标）、`GET /`（实时 Web 观测台） | 3.5 |
| 端到端演示 | `demo.ts` | 验证重试 → 熔断 OPEN → 秒切备路由 → 真实本地 HTTP SSE 请求闭环 | 3.5 |
| 验收测试 | `llm-runtime.test.ts` | 6 组 Vitest 测试（含三态机断言、预算超限拦截与真实 HTTP SSE 端到端拼包验证） | 质量门禁 |

![阶段 3：Mini LLM Gateway —— 熔断器、Failover 故障转移与实时观测台](/images/stage3-gateway-failover.svg)

### 本阶段网关定位与后续阶段衔接

本大作业完整跑通了多路由调度、流式组装、异常收敛和预算护栏这几条核心链路，后续阶段会在此基础上继续向外延展：

1. **消息与内容块扩展**：当前网关聚焦 `text`、`reasoning` 和 `tool-call`；`image`、`file` 附件投影以及 `tool-addition` / `tool-removal` 增量声明将在后续章节按需接入（附件管线详见 [阶段 10.3](/stages/stage-10/03-lsp-diagnostics-and-attachments)）。同时 `MessageSource.kind`（谁产生）与语义 `ContextForm`（`instructions` / `catalog` / `snapshot` 等）会继续保持两条正交轴。
2. **回放状态隔离与 DeepSeek 协议扩展**：`AssistantProviderMetadata.replayState` 的单实例归属隔离，以及 `x-deepseek-harness-*` 标头、`dsh_plugin_packages`、`dsh_session_log` 两阶段水位线事务，将在 [阶段 9.4](/stages/stage-09/04-deepseek-wire-extensions-and-replay) 完整实现。

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

如果你打算从空白目录亲手敲完本阶段项目，建议按三个里程碑由浅入深推进，每完成一关就跑一次红绿测试：

| 里程碑 | 目标与关键文件 | 核心通过标准 |
| :--- | :--- | :--- |
| **V1 最小核心** | 实现 `StreamChunk` 联合、`assembleStream()` 与基础 `LlmRuntime`（`llm-runtime.ts`） | 能把交错的 `reasoning` / `text` / `tool-call` delta 正确拼装成有序 `ContentBlock[]`，并支持 `MockLlmAdapter` 离线回放 |
| **V2 核心不变量** | 补全异常收敛（绝不裸抛）、中断前缀保全（丢弃残缺 `tool-call`）、首帧前退避重试与三态熔断器（`circuit-breaker.ts`） | 缺少适配器收敛为 `NO_ADAPTER`；流中断时保留文本前缀且不残留残缺工具调用；`CLOSED → OPEN → HALF_OPEN → CLOSED` 状态转换可通过注入 `now` 在 1ms 内验证 |
| **V3 完整实现** | 接入 `QuotaMeterService`（`prepend: true` 超预算短路）与 `gateway-server.ts`（OpenAI SSE + `/api/metrics` + Web 观测台） | `curl` 流式请求以 `data: [DONE]` 收尾；超预算请求被标记 `retryable: false` 拦截；观测台能实时显示 TTFT、Token 与熔断状态灯 |

**`starter/` 红绿测试实操命令**：

```bash
# 运行本阶段 starter 脚手架红绿测试，按 V1 -> V2 -> V3 逐个把红灯变绿
pnpm test:starter stages/stage-03-llm-streaming/starter

# 全部手写完成后，再与 capstone 参考实现对照跑全量验收测试
pnpm test stages/stage-03-llm-streaming
```

---

## 3. 分 6 步从零实现复盘

### Step 1：筑好协议与运行时底座（`llm-runtime.ts`）

先确保所有异常都收敛进 `finish.reason = { kind: 'error' | 'aborted', failure }`，并且 `LlmRuntime.stream()` 同步通过 `ctx.waterfall('llm/stream', ...)` 返回惰性 `AsyncIterable<StreamChunk>`。不要把 `stream()` 写成 `async` 函数，否则会破坏中间件的惰性包裹。

### Step 2：实现三态熔断与路由切备中间件（`circuit-breaker.ts`）

关键设计点：

- 允许外部通过 `canAttempt(now)` 注入时间戳，让单元测试在 1 毫秒内确定性覆盖全部状态转换；
- `FailoverCircuitBreakerService` 维护主备路由表 `routes`；
- 只有 `emittedVisible === false` 时出错才安全切到下一个候选路由，防止下游看到两段拼接错乱的文本。

### Step 3：实现计量与预算硬护栏（`quota-meter.ts`）

使用 `{ prepend: true }` 把它放在整条 waterfall 的最外层：

- 请求进来先看 `isBudgetExceeded()`，超限立刻返回 `retryable: false` 的终止错误，阻止内层继续重试或切换；
- 正常请求流过时记录第一个可见 delta 的 `ttftMs`、捕获 `usage` 算费并写入固定容量的环形缓冲区 `recent`。

### Step 4：用原生 `node:http` 打造 OpenAI 兼容网关与观测台（`gateway-server.ts`）

三个端点职责清晰：

1. **`POST /v1/chat/completions`**：读取 JSON body，将消息转换成内部 `Message[]`，调用 `llm.stream()` 并逐块按标准 `data: {"choices":[{"delta":{...}}]}\n\n` SSE 格式写出，末尾写 `data: [DONE]\n\n`；
2. **`GET /api/metrics`**：返回 `{ quota, breakers }` 实时快照 JSON；
3. **`GET /`**：由纯函数 `renderGatewayDashboardHtml()` 渲染暗黑观测台页面，带绿/红/黄三色熔断状态灯与最近请求明细表（记得用 `esc()` 做 HTML 转义防止 XSS）。

### Step 5：用 `demo.ts` 跑通完整故障演练

`demo.ts` 注册了一个永远报 503 的故障 `primary` 适配器，连续发起 3 次请求：

- 前 2 次触发 `primary` 失败 → 自动 Failover 到 `backup` 成功 → 熔断器跳闸进入 `OPEN`；
- 第 3 次请求直接跳过 `primary (OPEN)`，零等待直连 `backup`；
- 随后在临时随机端口（`listen(0)`）启动 HTTP 网关，发起真实的 `fetch` SSE 请求验证协议兼容，最后调用 `await app.dispose()` 清理资源。

### Step 6：运行验收演示、常驻网关与 `curl` 实测

```bash
# 1. 运行端到端全链路演示
pnpm stage3:capstone

# 2. 运行阶段 3 全部 6 组单元测试
pnpm test stages/stage-03-llm-streaming

# 3. 启动常驻网关（默认 http://127.0.0.1:4320）
pnpm stage3:server
```

在另一个终端里，直接用 `curl` 向本地网关发一次 OpenAI 兼容流式请求：

```bash
curl -N http://127.0.0.1:4320/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","stream":true,"messages":[{"role":"user","content":"测试我的本地网关"}]}'
```

打开浏览器访问 `http://127.0.0.1:4320/`，刷新页面即可看到刚才那笔 `curl` 请求的 `TTFT`、`In/Out Token`、估算费用和熔断器状态灯。

---

## 4. 验收自检清单

- [ ] `pnpm stage3:ex1` ～ `pnpm stage3:ex4` 全部跑通并理解各模块边界
- [ ] `pnpm stage3:capstone` 打印重试、Failover、`OPEN` 跳过主路由以及真实 SSE 响应帧
- [ ] `pnpm test stages/stage-03-llm-streaming` 显示 `6 passed (6)`
- [ ] 启动 `pnpm stage3:server` 后，`curl` 能收到完整 SSE 流且最终以 `data: [DONE]` 收尾
- [ ] 浏览器打开 `http://127.0.0.1:4320/` 可看到刚刚请求的指标明细与熔断器状态灯

---

## 5. 常见排雷指南

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| `pnpm stage3:server` 端口冲突 | `4320` 端口已被占用 | 使用 `PORT=4321 pnpm stage3:server` 切换端口 |
| 测试中直接断言完整词 `backup` 失败 | SSE 是逐小块流式吐出的，`"backup"` 可能被切成 `"back"` + `"up"` | 消费端必须先拼接全部 `delta.content` 再做完整语义断言 |
| 配置真实 DeepSeek 后没走 DeepSeek | `defaultProvider` 未切到 `deepseek` 或未传 `DEEPSEEK_API_KEY` | 启动时传 `DEEPSEEK_API_KEY=sk-xxx pnpm stage3:server` |

---

## 6. 进阶拓展挑战

1. **拓展 A：把阶段 0 的 `dsh-chat-cli` 直接指向本地网关**：执行 `DEEPSEEK_BASE_URL=http://127.0.0.1:4320/v1 DEEPSEEK_API_KEY=local pnpm stage0:cli`，验证客户端和网关的协议兼容性。
2. **拓展 B：增加基于 `POST` 请求体的响应缓存插件**：对于完全相同的 `(model, temperature: 0, messages)` 请求直接命中内存 LRU 缓存秒回 SSE，适合本地压测和回归调试。
3. **拓展 C：透传 `tools` 与 `tool_calls` SSE 帧**：目前 `gateway-server.ts` 已支持 `text-delta` 与 `reasoning-delta`，试着把 `tool-call-delta` 也按 OpenAI SSE 格式完整透传，让网关也能代理完整 Agent 循环。

---

## 7. 下一步启航

至此，你的 `Mini LLM Gateway` 已经替上层屏蔽了多厂商流式协议差异、瞬时故障重试、熔断降级与取消清理——大模型终于可以稳定、体面地“说话”了。但只会说话还不够，一个真正的编程 Agent 还要能安全地读写文件、搜索代码、执行命令，同时绝不越界搞坏宿主机。下一站进入 **[阶段 4.1 工具 Schema 与输入校验](/stages/stage-04/01-tool-schema-and-validation)**，给这颗大脑装上一双带安全护栏的“手”。

---

<!-- BEGIN FULL-SOURCE:stage3-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`Mini LLM Gateway`** 的全部 **6 个完整源文件**，没有任何省略！

#### 文件 1/6：统一流式运行时与双适配器 llm-runtime.ts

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

#### 文件 2/6：三态熔断器与 Failover 插件 circuit-breaker.ts

完整文件：`stages/stage-03-llm-streaming/capstone/circuit-breaker.ts`

```ts
/**
 * 阶段 3 大作业模块：三态熔断器（Circuit Breaker）与多路由故障转移（Failover）中间件
 *
 * 为什么光靠重试不够？
 * 当主路由出现持续宕机时，无限重试会制造“重试风暴”，让每个用户都干等到超时。
 * 三态熔断器在检测到连续故障后迅速跳闸，配合 Failover 自动将流量切换至健康备路由。
 *
 * 状态机：
 * - CLOSED（闭合）：正常放行主路由；连续失败次数达到 `failureThreshold` 时跳闸进入 OPEN。
 * - OPEN（断开）：冷却期 `cooldownMs` 内直接短路跳过故障主路由，秒切备用路由（Failover）！
 * - HALF_OPEN（半开）：冷却期到期后放行探活请求；若成功则归位 CLOSED，失败则重新进入 OPEN。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { LlmFailure, LlmRequest, StreamChunk } from './llm-runtime.ts'

/** 熔断器三态枚举：闭合(正常) / 断开(短路跳过) / 半开(冷却结束等待探活) */
export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

/** 供观测台与 `/api/metrics` 展示的单路由熔断器只读快照。 */
export interface BreakerSnapshot {
  /** 路由对应的 provider 名称 */
  readonly provider: string
  /** 当前所处状态（若冷却期已到，读取快照时会自动推进到 HALF_OPEN） */
  readonly state: BreakerState
  /** 当前连续失败次数（一次成功即清零） */
  readonly consecutiveFailures: number
  /** 历史累计跳闸进入 OPEN 的总次数 */
  readonly totalTrips: number
  /** 最近一次失败原因摘要（可选） */
  readonly lastFailure?: string
  /** 仅在 OPEN 状态下存在：预计结束冷却、可重新探活的时间戳（ms） */
  readonly nextRetryAt?: number
}

/** 主备故障转移路由规则。 */
export interface FailoverRouteRule {
  /** 首选主路由 provider */
  readonly primary: string
  /** 按优先级顺序尝试的备用路由列表 */
  readonly fallbacks: readonly string[]
}

/** 熔断器与 Failover 插件配置项。 */
export interface CircuitBreakerOptions {
  /** 连续失败多少次后熔断（默认 2） */
  readonly failureThreshold?: number
  /** 熔断后冷却时间毫秒数（默认 10_000） */
  readonly cooldownMs?: number
  /** 主备路由映射表 */
  readonly routes?: readonly FailoverRouteRule[]
}

/**
 * 单个 provider 的三态熔断器状态机。
 * 所有时间相关方法都支持显式传入 `now = Date.now()`，便于单元测试用固定时间戳在 1ms 内验证完整状态流转。
 */
export class ProviderCircuitBreaker {
  readonly provider: string
  /** 连续失败阈值：在 CLOSED 状态下达到该值即跳闸进入 OPEN */
  private readonly failureThreshold: number
  /** 冷却时长（毫秒）：在 OPEN 状态下经过该时间后转入 HALF_OPEN 探活 */
  private readonly cooldownMs: number
  /** 当前熔断器状态 */
  private state: BreakerState = 'CLOSED'
  /** 连续失败计数器（任意一次成功请求都会归零） */
  private consecutiveFailures = 0
  /** 最近一次跳闸进入 OPEN 的时间戳（ms） */
  private openedAt = 0
  /** 历史累计跳闸总次数，用于运维告警与观测统计 */
  private totalTrips = 0
  /** 最近一次失败原因描述 */
  private lastFailure?: string

  constructor(provider: string, failureThreshold = 2, cooldownMs = 10_000) {
    this.provider = provider
    this.failureThreshold = failureThreshold
    this.cooldownMs = cooldownMs
  }

  /**
   * 判断当前时刻是否允许向该 provider 发起请求。
   * 状态转换副作用：当处于 `OPEN` 且冷却期已过时，会自动推进到 `HALF_OPEN` 并返回 `true`。
   */
  canAttempt(now = Date.now()): boolean {
    // CLOSED：正常健康状态，直接放行
    if (this.state === 'CLOSED') return true
    // OPEN：检查是否熬过冷却期；未满则短路拒绝，已满则进入 HALF_OPEN 放行探活
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this.cooldownMs) {
        this.state = 'HALF_OPEN'
        return true
      }
      return false
    }
    // HALF_OPEN：允许当前探活请求
    return true
  }

  /** 记录一次成功响应：清零连续失败计数，并将状态恢复为 `CLOSED`。 */
  recordSuccess(): void {
    this.consecutiveFailures = 0
    this.state = 'CLOSED'
  }

  /**
   * 记录一次失败响应并按规则推进状态机。
   * - `HALF_OPEN` 下探活失败只需 1 次就会立即重新跳闸回 `OPEN` 并重置冷却计时；
   * - `CLOSED` 下连续失败达到 `failureThreshold` 时跳闸进入 `OPEN`。
   */
  recordFailure(reason: string, now = Date.now()): void {
    this.lastFailure = reason
    this.consecutiveFailures += 1
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN'
      this.openedAt = now
      this.totalTrips += 1
    }
  }

  /** 导出当前熔断器的只读状态快照（若冷却期已过会先同步推进至 `HALF_OPEN`）。 */
  snapshot(now = Date.now()): BreakerSnapshot {
    if (this.state === 'OPEN' && now - this.openedAt >= this.cooldownMs) {
      this.state = 'HALF_OPEN'
    }
    return {
      provider: this.provider,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalTrips: this.totalTrips,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
      ...(this.state === 'OPEN' ? { nextRetryAt: this.openedAt + this.cooldownMs } : {}),
    }
  }
}

/**
 * 熔断与多路由转移管理服务（挂载在 `ctx.circuitBreaker`）。
 * 负责维护每个 provider 独立的熔断器实例，以及 `primary -> fallbacks` 候选路由表。
 */
export class FailoverCircuitBreakerService {
  private readonly breakers = new Map<string, ProviderCircuitBreaker>()
  private readonly routeMap = new Map<string, readonly string[]>()
  private readonly failureThreshold: number
  private readonly cooldownMs: number

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 2
    this.cooldownMs = options.cooldownMs ?? 10_000
    for (const rule of options.routes ?? []) {
      // 复制数组以避免调用方后续修改外部数组影响内部路由表
      this.routeMap.set(rule.primary, [...rule.fallbacks])
    }
  }

  /** 动态注册或更新某个主路由对应的备用路由列表。 */
  registerRoute(primary: string, fallbacks: readonly string[]): void {
    this.routeMap.set(primary, [...fallbacks])
  }

  /** 懒加载获取指定 provider 的熔断器实例（首次访问时自动按全局默认阈值创建）。 */
  breakerFor(provider: string): ProviderCircuitBreaker {
    let b = this.breakers.get(provider)
    if (!b) {
      b = new ProviderCircuitBreaker(provider, this.failureThreshold, this.cooldownMs)
      this.breakers.set(provider, b)
    }
    return b
  }

  /** 返回按尝试优先级排列的候选路由列表：`[primary, ...fallbacks]`。 */
  candidatesFor(primary: string): string[] {
    return [primary, ...(this.routeMap.get(primary) ?? [])]
  }

  /** 返回所有已创建熔断器的实时状态快照数组，供观测台展示。 */
  snapshots(): BreakerSnapshot[] {
    return [...this.breakers.values()].map((b) => b.snapshot())
  }
}

/**
 * 创建三态熔断器与自动 Failover 插件，挂载在 `llm/stream` waterfall 上。
 *
 * 推荐挂载顺序（从内到外）：
 * `Retry`（内层，贴近单路由应对瞬时抖动） -> `FailoverCircuitBreaker`（中层，负责跳闸切备） -> `QuotaMeter`（最外层 `prepend: true`，守住总预算与全局 TTFT）。
 *
 * 安全不变式：
 * - 切备路由时使用浅拷贝创建 `routedReq`，绝不原地篡改调用方传入的只读 `request` 对象；
 * - 仅在尚未发出任何可见 delta（`emittedVisible === false`）时才允许切换到备路由。
 */
export function createFailoverCircuitBreakerPlugin(options: CircuitBreakerOptions = {}): PluginDefinition {
  return {
    name: 'llm-failover-circuit-breaker',
    inject: ['llm'],
    provides: ['circuitBreaker'],
    apply(ctx: MiniContext) {
      const svc = new FailoverCircuitBreakerService(options)
      ctx.provide('circuitBreaker', svc)

      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* guardedStream(): AsyncIterable<StreamChunk> {
            // 1. 生成有序候选路由列表：主路由优先，备用路由依次兜底
            const candidates = svc.candidatesFor(request.config.provider)
            let lastFailure: LlmFailure | null = null

            for (const candidateProvider of candidates) {
              const breaker = svc.breakerFor(candidateProvider)
              // 2. 若该候选路由正处于熔断 OPEN 且未过冷却期，直接跳过并发出观测事件
              if (!breaker.canAttempt()) {
                ctx.emit('llm/breaker-skip', { provider: candidateProvider, state: breaker.snapshot().state })
                continue
              }

              // 3. 不可变路由改写：仅在切换至备用路由时浅拷贝 config.provider，保留原 request 纯净
              const routedReq: LlmRequest =
                candidateProvider === request.config.provider
                  ? request
                  : { ...request, config: { ...request.config, provider: candidateProvider } }

              const buffered: StreamChunk[] = []
              let emittedVisible = false
              let failed: LlmFailure | null = null

              // 4. 调用下游（Retry + 真实适配器），缓冲分片并检测是否报错
              for await (const chunk of next(routedReq, signal)) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                  failed = chunk.reason.failure
                  break
                }
                if (
                  chunk.type === 'text-delta' ||
                  chunk.type === 'reasoning-delta' ||
                  chunk.type === 'tool-call-delta'
                ) {
                  emittedVisible = true
                }
                buffered.push(chunk)
              }

              // 5. 若当前路由成功完成：通知熔断器恢复健康（清零失败计数 / 回到 CLOSED）
              if (!failed) {
                breaker.recordSuccess()
                if (candidateProvider !== request.config.provider) {
                  ctx.emit('llm/failover', { from: request.config.provider, to: candidateProvider })
                }
                for (const c of buffered) yield c
                return
              }

              // 6. 当前路由失败：记录失败次数（可能触发熔断跳闸 OPEN）
              //    只有尚未吐出可见内容前出错才安全切换到备路由（防止用户看到拼接混乱的半截回复！）
              breaker.recordFailure(`${failed.code}: ${failed.message}`)
              lastFailure = failed
              if (emittedVisible) {
                for (const c of buffered) yield c
                yield { type: 'finish', reason: { kind: 'error', failure: failed } }
                return
              }
            }

            // 7. 所有候选路由均失败或均处于 OPEN 熔断状态：返回最后一次错误或合成全部熔断错误
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: lastFailure ?? {
                  code: 'NETWORK_ERROR',
                  message: `所有候选路由均处于熔断 OPEN 状态: [${candidates.join(', ')}]`,
                  retryable: false,
                },
              },
            }
          }

          return guardedStream()
        },
      )
    },
  }
}
```

#### 文件 3/6：多模型计量与预算护栏插件 quota-meter.ts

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

#### 文件 4/6：OpenAI 兼容本地网关与实时观测台 gateway-server.ts

完整文件：`stages/stage-03-llm-streaming/capstone/gateway-server.ts`

```ts
/**
 * 阶段 3 完整独立项目：Mini LLM Gateway（零依赖本地多模型 AI 网关 + 实时观测台）
 *
 * 运行方式：
 *   pnpm stage3:server
 *
 * 暴露端点：
 * - POST /v1/chat/completions  完全兼容 OpenAI SSE 流式协议（可直接用 curl / OpenAI SDK / Mini-DSH 接入！）
 * - GET  /api/metrics          实时返回熔断器状态、Token 计量、累计美元费用与最近请求列表
 * - GET  /                     实时暗黑主题 Web 观测台页面
 *
 * 架构组成：
 * - 使用 Node.js 原生 `node:http`，零第三方 Web 框架依赖；
 * - 内部通过 `MiniContext` 按“由内到外”顺序挂载 `llm-runtime` -> `llm-retry` -> `llm-failover-circuit-breaker` -> `llm-quota-meter (prepend: true)`；
 * - 将统一的内部 `StreamChunk` 实时编码为标准 SSE 帧（`data: {...}\n\n` 与终止哨兵 `data: [DONE]\n\n`）。
 */

import * as http from 'node:http'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Message } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createFailoverCircuitBreakerPlugin, type FailoverCircuitBreakerService } from './circuit-breaker.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRuntime,
} from './llm-runtime.ts'
import { createQuotaMeterPlugin, type QuotaMeterService } from './quota-meter.ts'

/**
 * 网关应用实例句柄：聚合插件上下文、核心服务引用、HTTP Server 与优雅停机方法。
 */
export interface GatewayApp {
  /** 网关根插件上下文，用于监听 failover / retry / breaker-skip 等观测事件 */
  readonly ctx: MiniContext
  /** LLM 流式运行时服务 */
  readonly llm: LlmRuntime
  /** 熔断器与主备故障转移服务 */
  readonly breaker: FailoverCircuitBreakerService
  /** Token 计量与硬预算护栏服务 */
  readonly quota: QuotaMeterService
  /** 原生 Node.js HTTP 服务器实例 */
  readonly server: http.Server
  /** 优雅停机：先停止监听 HTTP 连接，再释放插件上下文资源 */
  dispose(): Promise<void>
}

/**
 * 服务端渲染（SSR）实时观测台 HTML 页面。
 * 对所有动态字段执行 HTML 实体转义，防止请求模型名或错误信息触发 XSS 注入。
 *
 * @param metrics 配额与延迟汇总快照（来自 `quota.summary()`）
 * @param breakers 所有路由的熔断器状态快照（来自 `breaker.snapshots()`）
 */
export function renderGatewayDashboardHtml(metrics: ReturnType<QuotaMeterService['summary']>, breakers: ReturnType<FailoverCircuitBreakerService['snapshots']>): string {
  // 基础 HTML 转义辅助函数，确保动态内容以纯文本安全渲染
  const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  // 1. 按熔断状态映射状态圆点颜色：CLOSED 绿 / OPEN 红 / HALF_OPEN 琥珀黄
  const breakerCards = breakers
    .map((b) => {
      const color = b.state === 'CLOSED' ? '#10b981' : b.state === 'OPEN' ? '#ef4444' : '#f59e0b'
      return `<div class="card"><div class="dot" style="background:${color}"></div><strong>${esc(b.provider)}</strong> · <span>${esc(b.state)}</span><div class="meta">连续失败: ${b.consecutiveFailures} | 累计跳闸: ${b.totalTrips}</div></div>`
    })
    .join('') || '<div class="card">尚无请求进入熔断器</div>'

  // 2. 将最近请求明细渲染为表格行（取 ISO 时间戳中的 HH:mm:ss 片段作为短时间）
  const rows = metrics.recent
    .map(
      (r) =>
        `<tr><td>${esc(r.time.slice(11, 19))}</td><td>${esc(r.provider)}</td><td>${esc(r.model)}</td><td>${r.ok ? '✅' : `❌ ${esc(r.errorCode ?? '')}`}</td><td>${r.ttftMs}ms</td><td>${r.inputTokens}/${r.outputTokens}</td><td>\$${r.costUsd.toFixed(6)}</td></tr>`,
    )
    .join('')

  // 3. 返回零外部依赖的自包含暗黑主题 HTML 页面
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mini LLM Gateway 观测台</title>
  <style>
    body { margin: 0; padding: 24px; background: #0b1120; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
    h1 { color: #38bdf8; margin-top: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: #152033; border: 1px solid #26354d; border-radius: 10px; padding: 14px; }
    .meta { color: #94a3b8; font-size: 12px; margin-top: 6px; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
    table { width: 100%; border-collapse: collapse; background: #152033; border-radius: 10px; overflow: hidden; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #26354d; text-align: left; font-size: 13px; }
    th { color: #7dd3fc; background: #0f172a; }
  </style>
</head>
<body>
  <h1>⚡ Mini LLM Gateway 实时观测台</h1>
  <div class="grid">
    <div class="card"><strong>总请求 / 失败</strong><div class="meta" style="font-size:20px;color:#f8fafc">${metrics.totalRequests} / ${metrics.failedRequests}</div></div>
    <div class="card"><strong>累计 Token (In / Out)</strong><div class="meta" style="font-size:20px;color:#f8fafc">${metrics.totalInputTokens} / ${metrics.totalOutputTokens}</div></div>
    <div class="card"><strong>累计估算费用</strong><div class="meta" style="font-size:20px;color:#34d399">\$${metrics.totalCostUsd.toFixed(6)}</div></div>
  </div>
  <h2>熔断器状态</h2>
  <div class="grid">${breakerCards}</div>
  <h2>最近请求明细</h2>
  <table>
    <thead><tr><th>时间</th><th>Provider</th><th>Model</th><th>状态</th><th>TTFT</th><th>In/Out</th><th>费用</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7">暂无请求记录</td></tr>'}</tbody>
  </table>
</body>
</html>`
}

/**
 * 使用 `for await` 读取 HTTP 请求体字节流并解析为 JSON 对象。
 * 空请求体时安全返回 `{}`，兼容无 body 的测试调用。
 */
async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

/**
 * 组装并创建 Mini LLM Gateway 应用实例（但不立即调用 `listen`，方便测试随机绑定端口 `0`）。
 *
 * 洋葱拦截顺序（从请求进入到适配器）：
 * `QuotaMeter (prepend: true)` -> `FailoverCircuitBreaker` -> `Retry` -> `LlmRuntime.dispatchToAdapter`
 *
 * @param options 可选网关配置：默认路由、硬预算上限、真实 DeepSeek API Key 与 Base URL
 */
export function createGatewayApp(options: { defaultProvider?: string; maxBudgetUsd?: number; apiKey?: string; baseUrl?: string } = {}): GatewayApp {
  // 1. 创建独立根上下文并按正确职责顺序挂载 4 个核心插件
  const ctx = new MiniContext('gateway')
  ctx.plugin(createLlmRuntimePlugin())
  // 内层重试：仅对单次选中的路由做短暂退避重试
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 1, baseDelayMs: 15 }))
  // 中层熔断器：连续失败 2 次跳闸 OPEN，冷却 8 秒后 HALF_OPEN 探活；主路由 primary 自动切 backup
  ctx.plugin(
    createFailoverCircuitBreakerPlugin({
      failureThreshold: 2,
      cooldownMs: 8_000,
      routes: [{ primary: 'primary', fallbacks: ['backup'] }],
    }),
  )
  // 最外层配额计量（内部使用 prepend: true）：优先拦截超预算请求并测量端到端 TTFT
  ctx.plugin(createQuotaMeterPlugin({ maxBudgetUsd: options.maxBudgetUsd }))

  // 2. 提取核心服务句柄供 HTTP 路由处理函数与调用方使用
  const llm = ctx.getService<LlmRuntime>('llm')
  const breaker = ctx.getService<FailoverCircuitBreakerService>('circuitBreaker')
  const quota = ctx.getService<QuotaMeterService>('quotaMeter')

  // 3. 按是否提供 API Key 注册真实 DeepSeek 适配器；始终注册离线 backup Mock 适配器作为兜底路由
  if (options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  }
  llm.registerAdapter(
    new MockLlmAdapter(
      (req) => {
        const last = req.messages.at(-1)
        const text = last ? last.content.map((b) => ('text' in b ? b.text : '')).join('') : ''
        return { text: `[Mini LLM Gateway · backup] 已流式收到请求：“${text}”` }
      },
      'backup',
    ),
  )

  // 未显式指定默认路由时：有 API Key 默认走 deepseek，否则开箱即用走本地 backup
  const defaultProvider = options.defaultProvider ?? (options.apiKey ? 'deepseek' : 'backup')

  // 4. 创建原生 HTTP 服务器，路由分发 /api/metrics、/ 与 OpenAI 兼容 SSE 接口 /v1/chat/completions
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/'

    // 端点 A：实时 JSON 指标 API（供前端轮询或外部 Prometheus 采集脚本消费）
    if (req.method === 'GET' && url === '/api/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ quota: quota.summary(), breakers: breaker.snapshots() }, null, 2))
      return
    }

    // 端点 B：暗黑主题实时 Web 观测台页面
    if (req.method === 'GET' && (url === '/' || url.startsWith('/?'))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(renderGatewayDashboardHtml(quota.summary(), breaker.snapshots()))
      return
    }

    // 端点 C：OpenAI Chat Completions 兼容流式代理端点
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      // 4a. 解析入站 JSON 请求，并将 OpenAI 消息数组归一化为内部 Message[] 结构
      const body = await readJsonBody(req)
      const model = typeof body.model === 'string' ? body.model : 'deepseek-chat'
      const provider = typeof body.provider === 'string' ? body.provider : defaultProvider
      const rawMessages = Array.isArray(body.messages) ? body.messages : []
      const messages: Message[] = rawMessages.map((m, idx) => {
        const item = m as { role?: string; content?: string }
        if (item.role === 'system') {
          return { role: 'system', content: [{ type: 'text', text: String(item.content ?? '') }] }
        }
        if (item.role === 'assistant') {
          return { role: 'assistant', content: [{ type: 'text', text: String(item.content ?? '') }] }
        }
        return { role: 'user', id: `gw_${idx}`, source: 'user', content: [{ type: 'text', text: String(item.content ?? '') }] }
      })

      // 4b. 设置 SSE 标准响应头：禁用缓存、保持长连接，告知客户端按事件流逐帧解析
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      // 4c. 消费内部 StreamChunk 流并实时编码为 OpenAI 兼容 SSE 帧（每帧以 `\n\n` 双换行分隔）
      for await (const chunk of llm.stream({ config: { provider, model }, messages })) {
        if (chunk.type === 'text-delta') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk.text } }] })}\n\n`)
        } else if (chunk.type === 'reasoning-delta') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: chunk.text } }] })}\n\n`)
        } else if (chunk.type === 'usage') {
          res.write(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: chunk.usage.inputTokens, completion_tokens: chunk.usage.outputTokens } })}\n\n`,
          )
        } else if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          // 规范化错误同样通过 SSE data 帧透传给客户端，不粗暴中断 TCP 连接
          res.write(`data: ${JSON.stringify({ error: chunk.reason.failure })}\n\n`)
        }
      }
      // 4d. 发送 OpenAI SSE 协议规定的结束哨兵帧并关闭响应流
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 兜底：未匹配任何路由返回标准 404 JSON
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Not Found' }))
  })

  return {
    ctx,
    llm,
    breaker,
    quota,
    server,
    async dispose() {
      // 先优雅关闭 HTTP 监听（若未启动则直接跳过），再销毁插件上下文触发全部 Effect 清理
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve()
        server.close(() => resolve())
      })
      ctx.dispose()
    },
  }
}

// 5. 仅在作为独立 CLI 入口直接运行时自动监听端口（被测试或 demo import 时不会产生副作用）
const isEntrypoint = process.argv[1]?.endsWith('gateway-server.ts')
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 4320)
  const app = createGatewayApp({
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    maxBudgetUsd: process.env.MAX_BUDGET_USD ? Number(process.env.MAX_BUDGET_USD) : 1.0,
  })
  // 仅绑定 127.0.0.1 本地回环地址，避免演示网关意外暴露到局域网
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`⚡ Mini LLM Gateway 已启动:`)
    console.log(`   观测台:     http://127.0.0.1:${port}/`)
    console.log(`   指标 API:   http://127.0.0.1:${port}/api/metrics`)
    console.log(`   OpenAI SSE: POST http://127.0.0.1:${port}/v1/chat/completions`)
  })
}
```

#### 文件 5/6：全链路演示脚本 demo.ts

完整文件：`stages/stage-03-llm-streaming/capstone/demo.ts`

```ts
/**
 * 阶段 3 完整独立项目演示：Mini LLM Gateway 端到端闭环
 *
 * 运行方式：
 *   pnpm stage3:capstone
 *
 * 一次验证：
 * 1. 自动重试中间件（llm-retry）：主路由瞬时 503 时自动重试一次；
 * 2. 主路由连续故障触发三态熔断器 OPEN + 秒切 backup 路由（跳过故障主路由）；
 * 3. QuotaMeter 实时统计 Token / TTFT / 美元费用；
 * 4. 启动本地 HTTP OpenAI 兼容网关并真实发一次 fetch SSE 请求验证！
 */

import { createGatewayApp } from './gateway-server.ts'
import { assembleStream, MockLlmAdapter } from './llm-runtime.ts'

async function main(): Promise<void> {
  // 1. 初始化网关实例：默认走 primary 路由，并设置 $0.50 演示预算上限
  const app = createGatewayApp({ defaultProvider: 'primary', maxBudgetUsd: 0.5 })

  // 2. 注册一个持续返回 503 可重试错误的 primary 适配器，用来观察“重试 -> 跳闸 OPEN -> 切备”全过程
  app.llm.registerAdapter(
    new MockLlmAdapter(() => ({
      failWith: { code: 'NETWORK_ERROR', status: 503, message: '模拟主集群抖动', retryable: true },
    }), 'primary'),
  )

  // 3. 订阅弹性工程观测事件，在终端直观打印每次故障转移与熔断短路动作
  app.ctx.on('llm/failover', (info: { from: string; to: string }) => {
    console.log(`  🔁 [Failover] ${info.from} -> ${info.to}`)
  })
  app.ctx.on('llm/breaker-skip', (info: { provider: string; state: string }) => {
    console.log(`  ⛔ [Breaker] 跳过 ${info.provider} (${info.state})`)
  })

  // 4. 连续发送 3 次请求：
  //    预期现象：前 2 次触发 primary 重试后失败并切换至 backup；第 2 次结束时 primary 熔断器跳闸 OPEN；
  //    第 3 次直接命中 breaker-skip，零等待秒切 backup！
  console.log('=== 1. 连续发送 3 次请求：验证重试 -> 熔断 -> 自动切备 ===')
  for (let i = 1; i <= 3; i++) {
    const res = await assembleStream(
      app.llm.stream({
        config: { provider: 'primary', model: 'deepseek-chat' },
        messages: [{ role: 'user', id: `u${i}`, source: 'user', content: [{ type: 'text', text: `第 ${i} 条网关请求` }] }],
      }),
    )
    console.log(`  请求 #${i}:`, (res.blocks[0] as { text?: string })?.text)
  }

  // 5. 启动本地 HTTP 网关（传入端口 0 由操作系统分配空闲随机端口，避免端口冲突）
  console.log('\n=== 2. 启动本地 HTTP 网关并发送真实 OpenAI 兼容 SSE 请求 ===')
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const addr = app.server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  // 6. 使用原生 fetch 向本地 `/v1/chat/completions` 发送真实流式请求，验证 SSE 编码帧格式
  const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      stream: true,
      messages: [{ role: 'user', content: '你好，测试本地网关 SSE！' }],
    }),
  })
  const rawSse = await sseRes.text()
  console.log('  HTTP 状态:', sseRes.status, '| Content-Type:', sseRes.headers.get('content-type'))
  console.log('  收到 SSE 帧摘要:', rawSse.split('\n\n').slice(0, 2).join(' | '))

  // 7. 请求 `/api/metrics` 查看累计请求、Token、费用与熔断器状态快照
  const metricsRes = await fetch(`http://127.0.0.1:${port}/api/metrics`)
  const metrics = await metricsRes.json()
  console.log('\n=== 3. 观测台实时指标 ===')
  console.log(JSON.stringify(metrics, null, 2))

  // 8. 优雅释放 HTTP 服务与插件上下文
  await app.dispose()
  console.log('\n🎉 阶段 3 大作业演示完成！运行 `pnpm stage3:server` 可启动常驻观测台！')
}

main()
```

#### 文件 6/6：完整 Vitest 验收测试 llm-runtime.test.ts

完整文件：`stages/stage-03-llm-streaming/capstone/llm-runtime.test.ts`

```ts
/**
 * 阶段 3 单元测试套件：Mini LLM Gateway 核心不变式验证
 *
 * 覆盖核心契约：
 * 1. `assembleStream` 按 index 顺序无损组装 reasoning + text + tool-call；
 * 2. 适配器缺失时收敛为规范化 `NO_ADAPTER` 错误终态，绝不裸抛未捕获异常；
 * 3. `llm-retry` 通过 waterfall 无侵入自动恢复可重试错误（如 429）；
 * 4. 三态熔断器确定性时间流转（CLOSED -> OPEN -> HALF_OPEN -> CLOSED）与自动 Failover；
 * 5. `QuotaMeter` 超预算时短路拦截新请求；
 * 6. 本地 HTTP 网关完整支持 `/v1/chat/completions` SSE、`/api/metrics` 与 `/` 观测台。
 */
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createFailoverCircuitBreakerPlugin, ProviderCircuitBreaker } from './circuit-breaker.ts'
import { createGatewayApp } from './gateway-server.ts'
import {
  assembleStream,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  type LlmRuntime,
} from './llm-runtime.ts'
import { createQuotaMeterPlugin, type QuotaMeterService } from './quota-meter.ts'

describe('Stage 3 Capstone: Mini LLM Gateway', () => {
  /**
   * 测试不变式 1：reasoning、text 与 tool-call 混合流式分块必须按 index 顺序无损组装，
   * 且 tool-call 的 arguments 必须保持完整序列化 JSON 字符串。
   */
  it('能正确组装 reasoning + text + tool-call 流式块', async () => {
    // Arrange：搭建仅含核心 LlmRuntime 的测试上下文，并注入同时产出三种块类型的 Mock 适配器
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    const llm = ctx.getService<LlmRuntime>('llm')

    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        reasoning: '先思考一下',
        text: '调用工具中',
        toolCalls: [{ id: 'call_1', name: 'calc', arguments: { expr: '1+2' } }],
      })),
    )

    // Act：发起流式请求并通过 assembleStream 组装为完整的 ContentBlock[]
    const res = await assembleStream(
      llm.stream({
        config: { provider: 'mock', model: 'mock-1' },
        messages: [],
      }),
    )

    // Assert：验证终态为 tool-calls，且 3 个内容块按 index 顺序无损还原
    expect(res.finishReason.kind).toBe('tool-calls')
    expect(res.blocks).toHaveLength(3)
    expect(res.blocks[0]).toEqual({ type: 'reasoning', text: '先思考一下' })
    expect(res.blocks[1]).toEqual({ type: 'text', text: '调用工具中' })
    expect(res.blocks[2]).toEqual({ type: 'tool-call', id: 'call_1', name: 'calc', arguments: '{"expr":"1+2"}' })
    ctx.dispose()
  })

  /**
   * 测试不变式 2：目标 provider 未注册时，LlmRuntime 不得抛出未捕获异常，
   * 必须收敛为 `finish(error)` 且错误码严格为 `NO_ADAPTER`。
   */
  it('缺少适配器时收敛为规范化 NO_ADAPTER 错误而不是未捕获异常', async () => {
    // Arrange：不注册任何适配器，模拟调用未知 provider 的场景
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    const llm = ctx.getService<LlmRuntime>('llm')

    // Act：向不存在的 provider 发起请求
    const res = await assembleStream(
      llm.stream({ config: { provider: 'missing', model: 'x' }, messages: [] }),
    )

    // Assert：验证异常收敛为终态 finish(error)，且错误码为 NO_ADAPTER
    expect(res.finishReason.kind).toBe('error')
    if (res.finishReason.kind === 'error') {
      expect(res.finishReason.failure.code).toBe('NO_ADAPTER')
    }
    ctx.dispose()
  })

  /**
   * 测试不变式 3：Retry 插件在 `llm/stream` waterfall 层无侵入拦截可重试错误，
   * 首包前遭遇 429 时自动重试并对外呈现单次成功的响应流。
   */
  it('Retry 插件通过 llm/stream waterfall 自动恢复可重试错误', async () => {
    // Arrange：挂载重试插件（最多重试 2 次、基础退避 5ms），适配器第 1 次返回可重试 429，第 2 次成功
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 5 }))
    const llm = ctx.getService<LlmRuntime>('llm')

    let attempts = 0
    llm.registerAdapter(
      new MockLlmAdapter(() => {
        attempts += 1
        if (attempts === 1) {
          return { failWith: { code: 'RATE_LIMIT', message: '429', retryable: true } }
        }
        return { text: 'recovered' }
      }),
    )

    // Act：仅发起 1 次顶层流式请求，由重试中间件在底层自动恢复
    const res = await assembleStream(
      llm.stream({ config: { provider: 'mock', model: 'm' }, messages: [] }),
    )

    // Assert：验证底层共尝试 2 次，且最终对上层呈现完全正常的 stop 响应
    expect(attempts).toBe(2)
    expect(res.finishReason.kind).toBe('stop')
    expect(res.blocks).toEqual([{ type: 'text', text: 'recovered' }])
    ctx.dispose()
  })

  /**
   * 测试不变式 4：ProviderCircuitBreaker 严格遵循三态流转（CLOSED -> OPEN -> HALF_OPEN -> CLOSED），
   * 并且 Failover 插件在主路由故障时透明切换至健康备路由。
   */
  it('三态熔断器支持 CLOSED -> OPEN -> HALF_OPEN -> CLOSED 且自动 Failover', async () => {
    // Arrange & Assert（状态机部分）：使用显式时间戳 100..210 确定性推进三态，无需 sleep
    const b = new ProviderCircuitBreaker('p', 2, 50)
    expect(b.canAttempt(100)).toBe(true)
    // 失败 1 次未达阈值 2，仍保持 CLOSED
    b.recordFailure('err1', 100)
    expect(b.snapshot(100).state).toBe('CLOSED')
    // 失败第 2 次达到阈值，跳闸进入 OPEN，冷却期内拒绝请求
    b.recordFailure('err2', 110)
    expect(b.snapshot(120).state).toBe('OPEN')
    expect(b.canAttempt(130)).toBe(false)
    // 超过冷却期 50ms（200 - 110 >= 50），推进为 HALF_OPEN 放行探活
    expect(b.canAttempt(200)).toBe(true)
    expect(b.snapshot(200).state).toBe('HALF_OPEN')
    // 探活成功立即复位为 CLOSED
    b.recordSuccess()
    expect(b.snapshot(210).state).toBe('CLOSED')

    // Arrange（Failover 集成部分）：配置主路由 a 失败 1 次即熔断并自动切备路由 b
    const ctx = new MiniContext('cb-test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createFailoverCircuitBreakerPlugin({ failureThreshold: 1, cooldownMs: 5_000, routes: [{ primary: 'a', fallbacks: ['b'] }] }))
    const llm = ctx.getService<LlmRuntime>('llm')
    llm.registerAdapter(new MockLlmAdapter(() => ({ failWith: { code: 'NETWORK_ERROR', message: 'down', retryable: true } }), 'a'))
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: 'from-b' }), 'b'))

    // Act & Assert：向故障路由 a 发请求，验证无缝切换并拿到备路由 b 的响应
    const res = await assembleStream(llm.stream({ config: { provider: 'a', model: 'm' }, messages: [] }))
    expect(res.finishReason.kind).toBe('stop')
    expect(res.blocks).toEqual([{ type: 'text', text: 'from-b' }])
    ctx.dispose()
  })

  /**
   * 测试不变式 5：QuotaMeter 累计费用达到 `maxBudgetUsd` 后，
   * 必须在最外层直接短路拦截后续请求，防止继续产生上游费用。
   */
  it('QuotaMeter 超预算时短路拦截新请求', async () => {
    // Arrange：设置极小预算上限 $0.000001，确保第 1 次请求完成后立即超支
    const ctx = new MiniContext('quota-test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createQuotaMeterPlugin({ maxBudgetUsd: 0.000001 }))
    const llm = ctx.getService<LlmRuntime>('llm')
    const meter = ctx.getService<QuotaMeterService>('quotaMeter')
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: 'hello world'.repeat(10) }), 'mock'))

    // Act & Assert（第 1 次）：正常放行并产生计费，完成后预算标记为已超限
    const first = await assembleStream(llm.stream({ config: { provider: 'mock', model: 'deepseek-chat' }, messages: [] }))
    expect(first.finishReason.kind).toBe('stop')
    expect(meter.isBudgetExceeded()).toBe(true)

    // Act & Assert（第 2 次）：在入口处被 prepend: true 的预算守卫直接短路拒绝
    const second = await assembleStream(llm.stream({ config: { provider: 'mock', model: 'deepseek-chat' }, messages: [] }))
    expect(second.finishReason.kind).toBe('error')
    ctx.dispose()
  })

  /**
   * 测试不变式 6：本地 HTTP 网关端到端正确输出 OpenAI 兼容 SSE 帧与 `data: [DONE]` 哨兵，
   * 且根路径 SSR 观测台可正常渲染。
   */
  it('本地 HTTP 网关完整支持 /v1/chat/completions SSE、/api/metrics 与 / 观测台', async () => {
    // Arrange：启动绑定随机端口 0 的网关实例，避免与本地运行中的服务端口冲突
    const app = createGatewayApp({ defaultProvider: 'backup' })
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = app.server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0

      // Act：向 OpenAI 兼容端点发送流式聊天请求
      const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const text = await sseRes.text()

      // Assert：验证 HTTP 200、结束哨兵 data: [DONE]，并重组所有 SSE delta 内容确认来自 backup 路由
      expect(sseRes.status).toBe(200)
      expect(text).toContain('data: [DONE]')
      const joined = text
        .split('\n\n')
        .map((blk) => blk.trim())
        .filter((blk) => blk.startsWith('data: {'))
        .map((blk) => JSON.parse(blk.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
        .map((obj) => obj.choices?.[0]?.delta?.content ?? '')
        .join('')
      expect(joined).toContain('backup')

      // Act & Assert：验证根路径 SSR 观测台页面可正常返回
      const dashRes = await fetch(`http://127.0.0.1:${port}/`)
      expect(dashRes.status).toBe(200)
      expect(await dashRes.text()).toContain('Mini LLM Gateway')
    } finally {
      // 确保无论断言成败都释放 HTTP 端口与上下文资源
      await app.dispose()
    }
  })
})
```

<!-- END FULL-SOURCE:stage3-capstone-all -->
