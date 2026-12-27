# 0.5 阶段 0 大作业实战：从零手敲 `dsh-chat-cli`

> **项目定位**：本教程的第一个独立、完整 CLI 工具——不依赖任何第三方 LLM SDK，只用原生 `fetch`、Web Streams API 和 Node.js `readline` 搭出来。
>
> **参考实现目录**：`stages/stage-00-llm-foundations/capstone/`
> **快速运行**：`pnpm stage0:capstone`（非交互演示） | `pnpm stage0:cli`（交互式终端）
>
> 如果你在看接口设计、可辨识联合或异步生成器时想顺手查语法，可以参考 [现代 JS 与 TS 速查：0.1 基础语法](/guide/ts-primer/01-modern-js-and-ts-basics)。

---

## 1. 产品需求规格

动笔之前先把 **`dsh-chat-cli`** 的边界列清楚，避免做到一半范围失控：

| 模块 | 核心能力 | 对应章节 |
| :--- | :--- | :---: |
| 多轮流式对话 | 零依赖对接 `deepseek-chat` 与 `deepseek-reasoner`；无 API Key 时自动切换高保真离线流式模拟器 | 0.1 / 0.2 |
| 思考过程折叠展示 | 灰色流式打印 `reasoning_content`，支持 `/reasoning on\|off` 实时开关，下一轮请求自动剥离思考文本 | 0.1 |
| 抗拆包 SSE 引擎 | 处理 TCP 任意切片、UTF-8 多字节汉字跨包、CRLF 行尾、心跳注释与 `AbortSignal` 取消 | 0.2 |
| KV-Cache 成本分析器 | 每轮结束打印 `TTFT \| In/Out Tokens \| KV Cache 命中率 \| 估算费用`；改写 System Prompt 时提示 `[缓存击穿]` | 0.3 |
| 内置实验命令 | `/cache-demo` 现场跑前缀命中 vs 开头加时间戳击穿对比；`/stats` 打印 128K 窗口进度条与累计账单 | 0.3 |
| 持久化与报告导出 | `/save` / `/load` 读写 JSON 会话快照；`/export` 导出带 `<details>` 思考折叠块与成本表格的 Markdown 报告 | 工程实战 |
| 自动化测试 | Vitest 覆盖 SSE 碎片解析、LCP 缓存分析、模拟流取消与 JSON/Markdown 存取闭环 | 质量门禁 |

---

## 2. 项目架构与文件分工

打开 `stages/stage-00-llm-foundations/capstone/`，7 个文件各自职责单一：

```text
stages/stage-00-llm-foundations/capstone/
├── types.ts              # 1. 数据契约：消息、流事件、计价、缓存分析、快照
├── cost-analyzer.ts      # 2. Token 启发式估算、LCP 公共前缀对齐、上下文进度条
├── sse-client.ts         # 3. parseSseStream + DeepSeekHttpClient + OfflineSimulatorClient
├── session-markdown.ts   # 4. JSON 快照读写 + Markdown 审阅报告导出器
├── cli.ts                # 5. DshChatSession 状态机 + 交互终端 REPL
├── demo.ts               # 6. 非交互端到端演示脚本
└── dsh-chat-cli.test.ts  # 7. 全量 Vitest 验收测试套件
```

这里刻意把 `DshChatSession`（业务逻辑）和 `main()`（终端 I/O）拆开。这样 `demo.ts` 和 `dsh-chat-cli.test.ts` 都可以直接 `import { DshChatSession }` 做自动化断言，不用去模拟敲键盘。这种“状态机与 I/O 载体解耦”的做法，会一直延续到后面基于 `deepseek-harness` 的每一章。

---

## 3. 分 6 步从零实现复盘

如果你想真正练出肌肉记忆，建议在空白目录里按下面 6 步自己敲一遍，卡壳时再翻后面的完整源码清单。

### Step 1：先锁定数据契约（`types.ts`）

先定好**流式事件联合类型** `ChatStreamEvent` 和**单轮指标快照** `TurnMetrics`：

```ts
// 可辨识联合（Discriminated Union）：通过 event.type 精确收窄每个分支的载荷字段
export type ChatStreamEvent =
  | { readonly type: 'reasoning'; readonly text: string } // 思考过程增量（与正文分离便于折叠）
  | { readonly type: 'text'; readonly text: string } // 可见回复正文增量
  | { readonly type: 'usage'; readonly usage: TokenUsage } // 服务端计费统计与缓存命中数
  | { readonly type: 'done'; readonly finishReason: string } // 流正常结束及停止原因
  | { readonly type: 'error'; readonly message: string; readonly status?: number } // 网络/HTTP/取消错误事件
```

用了可辨识联合之后，在 `if (event.type === 'usage')` 分支里 TypeScript 会自动确认 `event.usage` 存在，少了很多防御性的空值猜测。

### Step 2：实现 Token 估算与 64-Token 块对齐的 Prefix Cache 分析器（`cost-analyzer.ts`）

核心是 `analyzePrefixCache(previousMessages, currentMessages, pricing, blockSize = 64)`：

1. 检查 `system` 消息相对上一轮是否被改写（`systemPromptChanged`）；
2. 用 `serializePromptPrefix()` 把两轮**真正会发给模型的内容**序列化成规范字符串（刻意跳过 `reasoning` 与 `createdAt`）；
3. 用 `longestCommonPrefixLength()` 算出公共前缀长度；
4. 按 `blockSize = 64` 向下取整得到对齐后的 `cachedTokens`，分别用命中价和未命中价算 `savedUsd`。

### Step 3：实现 SSE 引擎与双实现客户端（`sse-client.ts`）

真实 API 客户端和离线模拟器实现了同一个 `ChatStreamClient` 接口：

```ts
// 统一流式客户端接口（能力 Seam）：上层会话与真实 API / 离线模拟器解耦
export interface ChatStreamClient {
  readonly provider: 'deepseek' | 'offline-simulator'
  streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent>
}
```

上层 `DshChatSession` 只依赖这个接口，完全不关心对面是 `api.deepseek.com` 还是本地模拟器。到了阶段 1，我们会把这种做法正式称为 **能力 Seam**。

### Step 4：实现快照存取与 Markdown 导出（`session-markdown.ts`）

导出的报告分为三块：顶部会话元数据与累计缓存命中率、每轮对话正文（思考过程包在原生 HTML `<details><summary>...</summary></details>` 里，GitHub 和 VitePress 都能直接折叠），以及末尾的成本统计 Markdown 表格。

### Step 5：组装 `DshChatSession` 与交互终端（`cli.ts`）

`send()` 方法里最容易写错的一个顺序细节是投影时机：

```ts
// 先投影出不含 reasoning 的 requestMessages 发给模型，
// 再把包含 reasoning 的回复存进 this.messages，最后把 requestMessages 记为 this.lastSentMessages。
// 这样上一轮 LCP 对比的就是实际发上线的字节序列，不存在误差。
const requestMessages = this.messages.map((m) => ({
  role: m.role,
  content: m.content,
  ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
  ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
}))
```

文件末尾也保留了入口保护，避免 `demo.ts` 或 Vitest 导入 `DshChatSession` 时误启动 `readline` 把进程挂住：

```ts
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

### Step 6：运行验收演示与自动化测试

```bash
# 1. 非交互式端到端演示（多轮命中 + 修改 System 触发击穿 + Markdown 预览）
pnpm stage0:capstone

# 2. 运行阶段 0 全套单元测试
pnpm test stages/stage-00-llm-foundations

# 3. 启动交互式终端亲自把玩（尝试输入 /cache-demo、/system 你是海盗、/export）
pnpm stage0:cli
```

如果手头有 DeepSeek API Key，也可以直接连真实模型：

```bash
DEEPSEEK_API_KEY=sk-你的密钥 pnpm stage0:cli
```

---

## 4. 验收自检清单

- [ ] `pnpm stage0:ex1` ～ `pnpm stage0:ex4` 全部跑通并看懂输出
- [ ] `pnpm test stages/stage-00-llm-foundations` 显示 `4 passed (4)`
- [ ] 在 `pnpm stage0:cli` 中连续提问 2 轮，第 2 轮出现大于 `0%` 的 KV 命中率
- [ ] 在 `pnpm stage0:cli` 中执行 `/system 你是海盗` 后再提问，终端弹出 `[⚠️ 缓存击穿]` 且命中率归零
- [ ] 执行 `/export` 生成一份 Markdown 报告并确认 `<details>` 与成本表格正常渲染

---

## 5. 常见报错排雷

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 连接真实 API 报 `HTTP 401` | `DEEPSEEK_API_KEY` 填错或未导出到当前终端环境 | 用 `echo $DEEPSEEK_API_KEY` 确认（注意不要提交进 Git） |
| 真实 API 连接超时 | 网络无法直连目标端点或需要代理 | 确认 `DEEPSEEK_BASE_URL` 正确，或先用零 Key 离线模式完成学习 |
| 测试 `OfflineSimulatorClient` 时没拿到块 | `prefillDelayMs + chunkDelayMs` 大于取消定时器延迟 | 调整模拟器延迟或测试超时时间，确保先收到至少 1 个 chunk 再触发 `abort()` |

---

## 6. 渐进式手敲三里程碑（V1 最小核心 → V2 核心不变量 → V3 完整实现）

不要一上来就试图一次敲完 7 个文件。按下面三个里程碑推进，每完成一步就用 `starter/` 红绿测试套件验证当前契约：

- **V1 最小核心（跑通单轮字节流）**：先完成 `estimateTokens()` 三分类加权估算与基础 `parseSseStream()`，能够按空行边界切分 `data:` 事件、过滤 `: keep-alive` 注释并在 `data: [DONE]` 时正常收尾。
- **V2 核心不变量（扛住拆包、取消与缓存失配）**：补齐 `TextDecoder(..., { stream: true })` 跨包 UTF-8 解码、CRLF 行尾归一化、流结尾残留帧抢救、`AbortSignal` 与 `finally` 释放锁，以及 64-token 块对齐的 `analyzePrefixCache()`；同时守住“发送前剥离 `reasoning` 与 `createdAt`”的白名单投影约束。
- **V3 完整实现（多轮 CLI 与报告闭环）**：接入 `OfflineSimulatorClient` / `DeepSeekHttpClient` 双实现 Seam、`DshChatSession` 状态机、JSON 快照 `/save` `/load` 以及带 `<details>` 思考折叠块的 `/export` Markdown 报告。

**`starter/` 红绿测试实操命令**：

```bash
# 1. 初次运行查看红灯用例清单（按里程碑逐个点亮）
pnpm test:starter stages/stage-00-llm-foundations/starter

# 2. 每完成一个里程碑，重跑该命令直到对应测试由红转绿
# 3. 全部变绿后，再跑完整验收测试与端到端演示
pnpm test stages/stage-00-llm-foundations && pnpm stage0:capstone
```

---

## 7. 进阶拓展挑战

1. **接入本地 Ollama / LM Studio**：设置 `DEEPSEEK_BASE_URL=http://localhost:11434/v1` 和任意非空 `DEEPSEEK_API_KEY=ollama`，即可把客户端接到本机开源模型上。
2. **加一个 `/title` 命令**：对话满 2 轮后用 `deepseek-chat` 发一次短请求生成简短标题，作为 `/export` 的默认文件名。
3. **支持 `Ctrl+C` 只中断当前生成**：监听 `readline` 的 `SIGINT` 事件触发 `AbortController.abort()`，保留已经流出的半截回复并标记 `aborted: true`。

完成阶段 0 后，你已经把 LLM API 底层协议、SSE 字节流、KV Cache 经济学和 `tool_call_id` 配对全部亲手摸过一遍。下一站进入 **[阶段 1.1 为什么 DeepSeek Harness 选择“万物皆插件”](/stages/stage-01/01-why-everything-is-a-plugin)**，开始搭建真正的插件微内核。

---

<!-- BEGIN FULL-SOURCE:stage0-capstone-all -->

## 7. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 `dsh-chat-cli` 的全部 **7 个完整源文件**，没有任何省略号。你可以从空白文件夹逐一创建并运行 `pnpm stage0:capstone`、`pnpm stage0:cli` 和 `pnpm test stages/stage-00-llm-foundations`！

#### 文件 1/7：核心数据契约 types.ts

完整文件：`stages/stage-00-llm-foundations/capstone/types.ts`

```ts
/**
 * 阶段 0 大作业：dsh-chat-cli 核心数据模型
 *
 * 设计原则：
 * 1. 零第三方 SDK 依赖：直接按 OpenAI/DeepSeek Chat Completions 原始 HTTP 协议建模，
 *    让读者看清一次 LLM 流式对话到底由哪些字段和约束构成。
 * 2. 全局使用 `readonly`：这些对象代表协议载荷、历史快照或指标记录，
 *    在 TypeScript 编译期阻止上层逻辑就地篡改历史消息（篡改历史不仅难排查，还会击穿 KV Cache）。
 */

/**
 * 对话消息的角色枚举（OpenAI 兼容协议的四元集合）：
 * - `system`：全局指令与规则边界，通常固定在消息数组最前面以最大化前缀缓存命中；
 * - `user`：终端用户或宿主注入的输入内容；
 * - `assistant`：大模型生成的回复，既可以是自然语言，也可以包含 `tool_calls` 请求；
 * - `tool`：宿主执行完本地函数后回填的结果，必须通过 `tool_call_id` 精确配对。
 */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

/**
 * 单个工具调用请求规格（对应响应体 `assistant.tool_calls[]` 元素）。
 * 该结构只描述“模型希望宿主执行什么函数”，模型本身不会直接执行任何代码。
 */
export interface ToolCallSpec {
  /** 本次工具调用的唯一配对 ID（例如 `call_wx_001`），后续 `role: 'tool'` 消息必须原样回填 */
  readonly id: string
  /** 当前 Chat Completions 协议固定为字面量 `'function'` */
  readonly type: 'function'
  /** 目标函数名与序列化参数 */
  readonly function: {
    /** 需与请求 `tools[].function.name` 中注册的名称完全一致 */
    readonly name: string
    /**
     * 协议层始终传递原始 JSON 字符串而非对象。
     * 原因：SSE 流式传输中参数按 Token 逐段到达，结束前并非合法 JSON；
     * 保留原始字符串也能在模型输出损坏 JSON 时无损留存审计现场。
     */
    readonly arguments: string
  }
}

/**
 * 一条对话消息的统一内部表示。
 * 注意区分“本地展示/持久化字段”（`reasoning`、`createdAt`）和“真正发往模型 API 的协议字段”。
 */
export interface ChatMessage {
  /** 消息角色，决定服务端如何套用 Chat Template 特殊分隔符 */
  readonly role: ChatRole
  /**
   * 文本正文。允许为 `null` 是因为当 `assistant` 仅发起工具调用、不输出自然语言时，
   * 兼容协议会返回 `content: null`。
   */
  readonly content: string | null
  /**
   * DeepSeek Reasoner 等推理模型的思考过程（对应流式响应 `delta.reasoning_content`）。
   * 不变式：仅用于终端展示和 Markdown 导出，组装下一轮请求时必须剥离，避免污染上下文和浪费输入 Token。
   */
  readonly reasoning?: string
  /** 仅 `role === 'assistant'` 发起工具调用时携带；使用 `readonly` 数组防止误 push 破坏快照 */
  readonly tool_calls?: readonly ToolCallSpec[]
  /**
   * 仅 `role === 'tool'` 时携带，必须精确匹配前一条 `assistant.tool_calls[].id`。
   * 若缺失或不匹配，服务端会以 HTTP 400 拒绝整次请求。
   */
  readonly tool_call_id?: string
  /** 可选：Unix 毫秒时间戳，仅用于本地回放与导出，不参与模型输入序列化和 LCP 缓存计算 */
  readonly createdAt?: number
}

/**
 * 单轮对话的 Token 用量统计。
 * `cachedInputTokens` 为可选字段，因为并非所有兼容网关都会在 `usage` 中返回缓存命中细节。
 */
export interface TokenUsage {
  /** 本轮输入总 Token 数（对应协议字段 `prompt_tokens`），包含未命中与命中缓存两部分 */
  readonly inputTokens: number
  /** 本轮输出总 Token 数（对应协议字段 `completion_tokens`），推理模型通常包含思考 Token */
  readonly outputTokens: number
  /** 由大模型服务端返回的真实前缀缓存命中 Token 数（对应 `prompt_cache_hit_tokens`） */
  readonly cachedInputTokens?: number
}

/**
 * 统一流式增量帧（可辨识联合类型 Discriminated Union）。
 * 上层消费者通过 `event.type` 收窄分支，避免手动判空；
 * Stage 3 将在此基础上升级为包含工具调用增量的完整 `StreamChunk` 协议。
 */
export type ChatStreamEvent =
  /** 推理模型的思考过程增量片段，与正文分离以便 UI 折叠展示 */
  | { readonly type: 'reasoning'; readonly text: string }
  /** 可见回复正文增量片段 */
  | { readonly type: 'text'; readonly text: string }
  /** 服务端随流末尾发回的 Token 计费统计（需开启 `stream_options.include_usage`） */
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  /** 流正常结束信号，携带 `finish_reason`（如 `stop`、`length`、`tool_calls`） */
  | { readonly type: 'done'; readonly finishReason: string }
  /** 网络异常、HTTP 非 2xx 或用户取消等终态事件；以数据事件而非未捕获异常向上传递 */
  | { readonly type: 'error'; readonly message: string; readonly status?: number }

/**
 * 单个模型的计价与窗口约束配置。
 * 统一使用“美元 / 百万 Token（USD / 1M tokens）”作为计价单位，与主流 LLM 官方账单一致。
 */
export interface ModelPricing {
  /** 模型标识（如 `deepseek-chat`、`deepseek-reasoner`） */
  readonly model: string
  /** 未命中缓存（Cache Miss）的输入单价，单位：USD / 1M tokens */
  readonly inputMissPerMillion: number
  /** 命中 KV Cache（Cache Hit）的输入单价，单位：USD / 1M tokens，通常远低于 Miss 单价 */
  readonly inputHitPerMillion: number
  /** 输出单价（USD / 1M tokens）；受限于 Decode 阶段显存带宽瓶颈，通常显著高于输入 */
  readonly outputPerMillion: number
  /** 模型上下文窗口上限（输入 + 输出共享的 Token 总预算） */
  readonly contextWindow: number
}

/**
 * 一轮请求相对上一轮的前缀缓存（Prefix Caching）分析结果。
 * 所有金额单位均为美元（USD），比例字段范围固定在 [0, 1]。
 */
export interface PrefixCacheAnalysis {
  /** 当前请求估算的总输入 Token 数 */
  readonly totalInputTokens: number
  /** 按推理引擎块大小（默认 64 tokens）向下对齐后可复用的缓存 Token 数 */
  readonly cachedTokens: number
  /** 未命中缓存、必须重新执行 Prefill 计算并按全价计费的输入 Token 数 */
  readonly uncachedInputTokens: number
  /** 前缀缓存命中率（`cachedTokens / totalInputTokens`，范围 0 ~ 1） */
  readonly cacheHitRate: number
  /** 与上一轮规范化前缀文本的最长公共前缀字符数（LCP） */
  readonly lcpChars: number
  /** 假设完全没有 KV Cache（全部按 Miss 单价）时的输入成本（USD） */
  readonly inputCostWithoutCache: number
  /** 启用 KV Cache（命中部分按 Hit 单价、其余按 Miss 单价）后的实际输入成本（USD） */
  readonly inputCostWithCache: number
  /** 本轮通过前缀缓存节省的美元金额，恒 >= 0 */
  readonly savedUsd: number
  /** 相对上一轮是否发生 System Prompt 内容变更（通常会引发第 0 块哈希变化与缓存雪崩） */
  readonly systemPromptChanged: boolean
}

/**
 * 持久化到会话统计与 Markdown 成本表中的单轮实测指标。
 */
export interface TurnMetrics {
  /** 从 1 开始递增的轮次序号 */
  readonly turnIndex: number
  /** 本轮实际调用的模型标识（支持会话中途切换模型） */
  readonly model: string
  /** 首字延迟 Time To First Token（毫秒），收到首个 reasoning 或 text 分块时记录 */
  readonly ttftMs: number
  /** 本轮请求从发出到流结束的总耗时（毫秒） */
  readonly totalMs: number
  /** 本轮输入总 Token 数（优先采信服务端 `usage`，否则回退本地估算） */
  readonly inputTokens: number
  /** 本轮输出总 Token 数（优先采信服务端 `usage`，否则回退本地估算） */
  readonly outputTokens: number
  /** 本轮命中 KV Cache 的输入 Token 数 */
  readonly cachedTokens: number
  /** 本轮缓存命中率（0 ~ 1） */
  readonly cacheHitRate: number
  /** 本轮总费用（实际输入费用 + 输出费用，单位 USD） */
  readonly costUsd: number
  /** 本轮相对无缓存基准节省的输入费用（USD） */
  readonly savedUsd: number
  /** 本轮是否检测到 System Prompt 变更导致的缓存击穿 */
  readonly systemPromptChanged: boolean
  /** 本轮是否因错误或 `AbortSignal` 取消而提前终止 */
  readonly aborted: boolean
}

/**
 * 可落盘为 JSON 文件的会话完整快照。
 * 携带 `version: 1` 字面量用于加载时的结构校验，便于未来演进格式时安全迁移。
 */
export interface SessionSnapshot {
  /** 快照 Schema 版本号，当前固定为 1 */
  readonly version: 1
  /** 会话唯一标识 */
  readonly id: string
  /** 创建时间（ISO 8601 字符串） */
  readonly createdAt: string
  /** 最近一次保存/导出时间（ISO 8601 字符串） */
  readonly updatedAt: string
  /** 生成该会话所使用的客户端提供方标识 */
  readonly provider: 'deepseek' | 'offline-simulator'
  /** 当前激活的模型标识 */
  readonly model: string
  /** 按时间顺序排列的完整对话消息（包含供展示/导出的 `reasoning`） */
  readonly messages: ChatMessage[]
  /** 与对话轮次一一对应的延迟、Token 与成本指标记录 */
  readonly metrics: TurnMetrics[]
}

/**
 * 发起一次流式对话所需的请求参数对象。
 * 与具体 HTTP 实现解耦，可同时被真实 DeepSeek 客户端与离线模拟器消费。
 */
export interface ChatRequest {
  /** 目标模型标识 */
  readonly model: string
  /** 发送给模型的消息数组（调用方应已剥离 `reasoning` 等纯 UI 字段） */
  readonly messages: readonly ChatMessage[]
  /** 可选采样温度，越低输出越确定；推理模型场景下通常省略 */
  readonly temperature?: number
  /** 可选输出 Token 硬上限（注意：对推理模型而言此预算同时覆盖思考与正文） */
  readonly maxTokens?: number
  /** 可选取消信号，触发后底层必须中止 HTTP 请求或定时器并释放流资源 */
  readonly signal?: AbortSignal
}

/**
 * 统一的流式对话客户端接口（面向接口编程的最小能力 Seam）。
 * 上层 `DshChatSession` 仅依赖该契约，因此无需 API Key 即可无缝切换到离线模拟器。
 */
export interface ChatStreamClient {
  /** 实现来源标识，用于在终端横幅与导出的会话快照中标记真实 API 或离线模拟 */
  readonly provider: 'deepseek' | 'offline-simulator'
  /** 发起一次流式补全并返回异步事件流，支持上层 `for await` 背压消费与随时中断 */
  streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent>
}
```

#### 文件 2/7：Token 估算与 KV-Cache 成本分析器 cost-analyzer.ts

完整文件：`stages/stage-00-llm-foundations/capstone/cost-analyzer.ts`

```ts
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
```

#### 文件 3/7：零依赖 SSE 解析器 + DeepSeek 客户端 + 离线模拟器 sse-client.ts

完整文件：`stages/stage-00-llm-foundations/capstone/sse-client.ts`

```ts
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
```

#### 文件 4/7：JSON 快照与 Markdown 审阅报告导出 session-markdown.ts

完整文件：`stages/stage-00-llm-foundations/capstone/session-markdown.ts`

```ts
/**
 * 阶段 0 大作业：会话 JSON 存取 与 Markdown 成本审阅报告导出
 *
 * 职责分离：本模块只负责序列化与本地文件系统读写，不依赖任何 LLM 客户端或终端 I/O。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SessionSnapshot } from './types.ts'

/**
 * 将会话快照序列化为带 2 空格缩进的可读 JSON 文件。
 * 会自动解析为绝对路径并递归创建缺失的父目录（如 `.mini-dsh-data/`）。
 *
 * @param filePath 目标文件路径（支持相对路径）
 * @param snapshot 待保存的会话快照
 */
export function saveSessionJson(filePath: string, snapshot: SessionSnapshot): void {
  // 1. 归一化为绝对路径，避免不同工作目录下写入位置不可预期
  const resolved = path.resolve(filePath)
  // 2. 递归创建父目录（equivalent to mkdir -p），防止首次保存时报 ENOENT
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  // 3. 以 UTF-8 编码落盘，保留中文可读性方便直接用编辑器审阅 diff
  fs.writeFileSync(resolved, JSON.stringify(snapshot, null, 2), 'utf8')
}

/**
 * 从磁盘读取并校验会话快照 JSON 文件。
 *
 * @param filePath 快照文件路径
 * @returns 通过基础结构校验的 `SessionSnapshot`
 * @throws 当版本号不为 1 或 `messages` 不是数组时抛出明确错误
 */
export function loadSessionJson(filePath: string): SessionSnapshot {
  const resolved = path.resolve(filePath)
  const raw = fs.readFileSync(resolved, 'utf8')
  const parsed = JSON.parse(raw) as SessionSnapshot
  // 运行时校验格式不变式：TypeScript 类型断言不会在运行时保护损坏或旧版本的 JSON 文件
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) {
    throw new Error(`无效的会话快照文件: ${resolved}`)
  }
  return parsed
}

/**
 * 导出带思考过程折叠块与 KV-Cache 成本分析表的完整 Markdown 报告。
 * 使用原生 HTML `<details>`/`<summary>` 标签包裹推理过程，在 GitHub 与 VitePress 中均可交互展开。
 *
 * @param snapshot 待导出的会话快照
 * @returns 完整的 Markdown 文本内容
 */
export function exportSessionMarkdown(snapshot: SessionSnapshot): string {
  const lines: string[] = []
  // 1. 汇总整场会话的输入、输出、缓存命中与费用总额，便于在报告顶部一眼看清 ROI
  const totalInput = snapshot.metrics.reduce((acc, m) => acc + m.inputTokens, 0)
  const totalOutput = snapshot.metrics.reduce((acc, m) => acc + m.outputTokens, 0)
  const totalCached = snapshot.metrics.reduce((acc, m) => acc + m.cachedTokens, 0)
  const totalCost = snapshot.metrics.reduce((acc, m) => acc + m.costUsd, 0)
  const totalSaved = snapshot.metrics.reduce((acc, m) => acc + m.savedUsd, 0)
  // 防除零：空会话或 0 输入时展示为 0.0% 而非 NaN%
  const overallHit = totalInput > 0 ? ((totalCached / totalInput) * 100).toFixed(1) : '0.0'

  // 2. 写入报告标题与元数据摘要清单
  lines.push(`# dsh-chat-cli 会话审阅报告`)
  lines.push('')
  lines.push(`- **会话 ID**：\`${snapshot.id}\``)
  lines.push(`- **提供方 / 模型**：\`${snapshot.provider} / ${snapshot.model}\``)
  lines.push(`- **创建时间**：${snapshot.createdAt}`)
  lines.push(`- **更新时间**：${snapshot.updatedAt}`)
  lines.push(`- **累计输入 / 输出 Token**：${totalInput} / ${totalOutput}`)
  lines.push(`- **累计 KV Cache 命中率**：**${overallHit}%**（命中 ${totalCached} tokens）`)
  lines.push(`- **估算总费用**：\$${totalCost.toFixed(6)}（缓存节省 \$${totalSaved.toFixed(6)}）`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 对话正文')
  lines.push('')

  // 3. 按消息角色渲染对话正文；注意 `system` 用引用块区分，`assistant.reasoning` 放入折叠块
  for (const msg of snapshot.messages) {
    if (msg.role === 'system') {
      lines.push(`### System Prompt`)
      lines.push('')
      // 将多行 System Prompt 每一行前都补上 `> `，保证完整留在 Markdown 引用块内
      lines.push('> ' + (msg.content ?? '').replace(/\n/g, '\n> '))
      lines.push('')
    } else if (msg.role === 'user') {
      lines.push(`### 👤 用户`)
      lines.push('')
      lines.push(msg.content ?? '')
      lines.push('')
    } else if (msg.role === 'assistant') {
      lines.push(`### 🤖 助手`)
      lines.push('')
      // 仅当存在非空思考过程时输出折叠块，避免为非推理模型生成空的 `<details>`
      if (msg.reasoning && msg.reasoning.trim().length > 0) {
        lines.push('<details>')
        lines.push('<summary>💭 展开查看推理思考过程 (Reasoning)</summary>')
        lines.push('')
        lines.push(msg.reasoning.trim())
        lines.push('')
        lines.push('</details>')
        lines.push('')
      }
      lines.push(msg.content ?? '')
      lines.push('')
    }
  }

  // 4. 若已有指标记录，追加逐轮延迟、命中率与费用明细表（备注按“中断 > 击穿 > 冷启动 > 正常”优先级标注）
  if (snapshot.metrics.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push('## 每轮 Token、延迟与 KV-Cache 成本统计')
    lines.push('')
    lines.push('| 轮次 | 模型 | TTFT | 总耗时 | 输入 Token | 缓存命中 | 命中率 | 输出 Token | 估算费用 | 备注 |')
    lines.push('| :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |')
    for (const m of snapshot.metrics) {
      const note = m.aborted
        ? '已中断'
        : m.systemPromptChanged
          ? '⚠️ System 变更击穿'
          : m.turnIndex === 1
            ? '冷启动'
            : '正常'
      lines.push(
        `| ${m.turnIndex} | \`${m.model}\` | ${m.ttftMs}ms | ${m.totalMs}ms | ${m.inputTokens} | ${m.cachedTokens} | ${(m.cacheHitRate * 100).toFixed(1)}% | ${m.outputTokens} | \$${m.costUsd.toFixed(6)} | ${note} |`,
      )
    }
    lines.push('')
  }

  return lines.join('\n')
}
```

#### 文件 5/7：会话状态机与彩色交互终端 cli.ts

完整文件：`stages/stage-00-llm-foundations/capstone/cli.ts`

```ts
/**
 * 阶段 0 完整独立项目：dsh-chat-cli
 * DeepSeek 流式终端助手 + KV-Cache 前缀缓存成本分析器 + Markdown 报告导出
 *
 * 架构亮点：将核心会话状态机（`DshChatSession`）与终端交互外壳（`main()`）彻底解耦，
 * 使得 `demo.ts` 与 Vitest 验收测试都可以直接复用状态机而无需模拟标准输入。
 *
 * 运行方式：
 *   pnpm stage0:cli                          # 零 API Key 自动进入离线高保真模拟器
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage0:cli  # 自动直连真实 DeepSeek API
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import {
  analyzePrefixCache,
  computeOutputCost,
  estimateTokens,
  getPricing,
  renderContextBar,
} from './cost-analyzer.ts'
import { exportSessionMarkdown, loadSessionJson, saveSessionJson } from './session-markdown.ts'
import { DeepSeekHttpClient, OfflineSimulatorClient } from './sse-client.ts'
import type { ChatMessage, ChatStreamClient, SessionSnapshot, TurnMetrics } from './types.ts'

/** 默认的静态 System Prompt；刻意不包含时间/随机数等易变信息以保护第 0 块前缀缓存 */
const DEFAULT_SYSTEM_PROMPT =
  '你是一名专业、耐心的 AI 工程导师，擅长用清晰的结构、准确的技术细节和可运行的例子解答问题。'

/**
 * 单场对话的纯状态机与指标记录器（不直接读写 stdin/stdout 或磁盘）。
 * 负责维护消息历史、剥离 `reasoning` 构造规范请求、消费流事件并计算每轮缓存命中率与费用。
 */
export class DshChatSession {
  /** 本场会话的唯一短 ID（基于当前时间戳 36 进制编码，用于默认导出文件名） */
  readonly id: string
  /** 会话创建时间（ISO 8601 字符串） */
  readonly createdAt: string
  /** 注入的流式客户端能力实现（真实 DeepSeek API 或离线模拟器） */
  readonly client: ChatStreamClient
  /** 当前使用的模型标识，支持会话中途通过 `/model` 切换 */
  model: string
  /** 是否将推理模型的 `reasoning` 增量转发给 UI 回调（不影响内部留存供 Markdown 导出） */
  showReasoning = true
  /** 完整历史消息列表（包含 `system` 角色首条消息与本地展示用 `reasoning`） */
  messages: ChatMessage[]
  /** 已完成各轮次的延迟、Token 与成本指标记录 */
  metrics: TurnMetrics[] = []
  /** 上一轮真实发给模型的规范化消息副本（已剥离 `reasoning`/`createdAt`），用于精确计算 LCP 缓存 */
  private lastSentMessages: ChatMessage[] = []

  /**
   * 初始化一场新会话并写入首条静态 `system` 消息。
   *
   * @param client 流式对话客户端实现
   * @param model 默认模型标识
   * @param systemPrompt 可选自定义系统提示词
   */
  constructor(client: ChatStreamClient, model: string, systemPrompt = DEFAULT_SYSTEM_PROMPT) {
    this.id = `chat_${Date.now().toString(36)}`
    this.createdAt = new Date().toISOString()
    this.client = client
    this.model = model
    this.messages = [{ role: 'system', content: systemPrompt, createdAt: Date.now() }]
  }

  /**
   * 替换会话顶部的 System Prompt，同时保留后续全部用户/助手历史。
   * 注意：修改第 0 条消息会改变 Prefix Cache 第 0 块哈希，下一轮请求将主动触发缓存击穿演示。
   *
   * @param text 新的系统提示词正文
   */
  setSystemPrompt(text: string): void {
    const rest = this.messages.filter((m) => m.role !== 'system')
    this.messages = [{ role: 'system', content: text, createdAt: Date.now() }, ...rest]
  }

  /**
   * 清空对话历史与指标，同时保留当前 `system` 提示词并重置缓存基准记录。
   */
  resetConversation(): void {
    const sys = this.messages.find((m) => m.role === 'system')?.content ?? DEFAULT_SYSTEM_PROMPT
    this.messages = [{ role: 'system', content: sys, createdAt: Date.now() }]
    this.metrics = []
    this.lastSentMessages = []
  }

  /**
   * 导出当前会话的浅拷贝快照对象，供 JSON 持久化或 Markdown 报告生成使用。
   *
   * @returns 版本号为 1 的 `SessionSnapshot`
   */
  toSnapshot(): SessionSnapshot {
    return {
      version: 1,
      id: this.id,
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      provider: this.client.provider,
      model: this.model,
      messages: [...this.messages],
      metrics: [...this.metrics],
    }
  }

  /**
   * 从磁盘加载的快照恢复会话状态，并同步 `lastSentMessages` 基准。
   *
   * @param snap 已校验结构的 `SessionSnapshot`
   */
  loadSnapshot(snap: SessionSnapshot): void {
    this.model = snap.model
    this.messages = [...snap.messages]
    this.metrics = [...snap.metrics]
    this.lastSentMessages = [...snap.messages]
  }

  /**
   * 发送一轮用户提问、流式消费模型输出并记录完整的 KV-Cache 与成本指标。
   *
   * 不变式：
   * - 发往模型的 `requestMessages` 绝不携带 `reasoning` 或 `createdAt`，避免污染上下文并虚增 Token；
   * - `lastSentMessages` 保存的正是本轮真实发出的 `requestMessages`，使下一轮 LCP 对比零误差。
   *
   * @param userText 本轮用户输入文本
   * @param callbacks 可选的增量渲染回调与 `AbortSignal` 取消信号
   * @returns 本轮汇总生成的 `TurnMetrics`
   */
  async send(
    userText: string,
    callbacks: {
      onReasoning?: (delta: string) => void
      onText?: (delta: string) => void
      signal?: AbortSignal
    } = {},
  ): Promise<TurnMetrics> {
    // 1. 追加用户消息并基于上一轮基准预估本轮 Prefix Cache 命中情况（同时检测 System 变更）
    this.messages.push({ role: 'user', content: userText, createdAt: Date.now() })
    const pricing = getPricing(this.model)
    const cache = analyzePrefixCache(this.lastSentMessages, this.messages, pricing)
    const startedAt = Date.now()
    let ttftMs = 0
    let reasoningText = ''
    let answerText = ''
    let reportedInput = 0
    let reportedOutput = 0
    let reportedCached: number | undefined
    let aborted = false

    // 2. 构造纯协议载荷副本：剥离仅用于展示/导出的 reasoning 与 createdAt
    const requestMessages = this.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    }))

    // 3. 逐帧消费流式事件：首字到达即锁定 TTFT，推理流与正文流分开累积与渲染
    for await (const event of this.client.streamChat({
      model: this.model,
      messages: requestMessages,
      signal: callbacks.signal,
    })) {
      if (event.type === 'reasoning') {
        if (ttftMs === 0) ttftMs = Date.now() - startedAt
        reasoningText += event.text
        if (this.showReasoning) callbacks.onReasoning?.(event.text)
      } else if (event.type === 'text') {
        if (ttftMs === 0) ttftMs = Date.now() - startedAt
        answerText += event.text
        callbacks.onText?.(event.text)
      } else if (event.type === 'usage') {
        // 服务端在开启 stream_options.include_usage 后发回的真实计费数据
        reportedInput = event.usage.inputTokens
        reportedOutput = event.usage.outputTokens
        reportedCached = event.usage.cachedInputTokens
      } else if (event.type === 'error') {
        // 统一将错误帧追加提示给回调并标记本轮异常终止
        callbacks.onText?.(`\n[错误] ${event.message}`)
        aborted = true
      }
    }

    // 4. 若外部 AbortSignal 已触发，即使流悄然结束也需正确记录为已中断
    if (callbacks.signal?.aborted) {
      aborted = true
    }

    // 5. 结算耗时与 Token：优先采信服务端返回的真实 usage，缺失时优雅回退本地启发式估算
    const totalMs = Date.now() - startedAt
    if (ttftMs === 0) ttftMs = totalMs

    const inputTokens = reportedInput > 0 ? reportedInput : cache.totalInputTokens
    const outputTokens =
      reportedOutput > 0 ? reportedOutput : estimateTokens(reasoningText) + estimateTokens(answerText)
    const cachedTokens = reportedCached !== undefined ? reportedCached : cache.cachedTokens
    const uncached = Math.max(0, inputTokens - cachedTokens)
    // 分别按命中价与未命中价核算实际输入成本，并与“全量 Miss 基准”比较得出节省金额
    const actualInputCost =
      (cachedTokens / 1_000_000) * pricing.inputHitPerMillion +
      (uncached / 1_000_000) * pricing.inputMissPerMillion
    const missOnlyCost = (inputTokens / 1_000_000) * pricing.inputMissPerMillion
    const outputCost = computeOutputCost(outputTokens, pricing)

    // 6. 保存 assistant 消息（保留思考过程用于展示和导出 Markdown，但下一轮请求时已自动剥离）
    this.messages.push({
      role: 'assistant',
      content: answerText,
      ...(reasoningText ? { reasoning: reasoningText } : {}),
      createdAt: Date.now(),
    })
    // 记录本轮真正发上线的请求消息，作为下一轮 LCP 前缀比对的唯一基准
    this.lastSentMessages = requestMessages

    // 7. 组装并归档本轮指标快照
    const turnMetrics: TurnMetrics = {
      turnIndex: this.metrics.length + 1,
      model: this.model,
      ttftMs,
      totalMs,
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheHitRate: inputTokens > 0 ? cachedTokens / inputTokens : 0,
      costUsd: actualInputCost + outputCost,
      savedUsd: Math.max(0, missOnlyCost - actualInputCost),
      systemPromptChanged: cache.systemPromptChanged,
      aborted,
    }
    this.metrics.push(turnMetrics)
    return turnMetrics
  }
}

/**
 * 在终端启动时打印 ANSI 彩色欢迎横幅与当前运行的提供方/模型标识。
 */
function printBanner(provider: string, model: string): void {
  console.log('\x1b[36m==============================================================\x1b[0m')
  console.log(`🚀 \x1b[1mdsh-chat-cli\x1b[0m  (${provider} / ${model})`)
  console.log('   阶段 0 完整大作业：原生 SSE 流式助手 + KV-Cache 成本分析器')
  console.log('   输入 /help 查看全部命令 | 输入 /quit 退出')
  console.log('\x1b[36m==============================================================\x1b[0m\n')
}

/**
 * 汇总并打印整场会话的轮次数、128K 上下文窗口进度条、累计命中率与总费用仪表盘。
 */
function printStats(session: DshChatSession): void {
  const pricing = getPricing(session.model)
  const totalIn = session.metrics.reduce((s, m) => s + m.inputTokens, 0)
  const totalOut = session.metrics.reduce((s, m) => s + m.outputTokens, 0)
  const totalHit = session.metrics.reduce((s, m) => s + m.cachedTokens, 0)
  const totalCost = session.metrics.reduce((s, m) => s + m.costUsd, 0)
  const totalSaved = session.metrics.reduce((s, m) => s + m.savedUsd, 0)
  // 上下文占用条取“最后一轮”输入 Token 数，因为它是当前单次请求实际占用的工作台大小
  const lastIn = session.metrics.at(-1)?.inputTokens ?? 0
  console.log('\n📊 会话统计仪表盘')
  console.log(`   轮次数: ${session.metrics.length} | 上下文占用: ${renderContextBar(lastIn, pricing.contextWindow)}`)
  console.log(`   累计 Token: 输入 ${totalIn} (缓存命中 ${totalHit}, ${totalIn > 0 ? ((totalHit / totalIn) * 100).toFixed(1) : '0.0'}%) | 输出 ${totalOut}`)
  console.log(`   累计费用: \$${totalCost.toFixed(6)} | KV Cache 已为你节省: \$${totalSaved.toFixed(6)}\n`)
}

/**
 * 运行 `/cache-demo` 内置对比实验：直观演示“动态时间放 System 开头”与“放最末尾”的命中率天壤之别。
 */
function runQuickCacheDemo(model: string): void {
  const pricing = getPricing(model)
  // 重复 18 次使前缀足够跨越多个 64-token 缓存块，凸显击穿与命中的差异
  const basePrompt = '你是一位经验丰富的系统架构师，请严格遵守安全规范、输出结构清晰的代码示例。'.repeat(18)
  // 反模式：每轮改动第 0 条 System Prompt 开头的秒级时间戳
  const badPrev: ChatMessage[] = [
    { role: 'system', content: `[当前时间 20:00:01] ${basePrompt}` },
    { role: 'user', content: '什么是 TCP 粘包？' },
    { role: 'assistant', content: 'TCP 是字节流协议，不保留消息边界。' },
  ]
  const badCurr: ChatMessage[] = [
    { role: 'system', content: `[当前时间 20:00:05] ${basePrompt}` },
    ...badPrev.slice(1),
    { role: 'user', content: '那 SSE 怎么处理粘包？' },
  ]
  // 正确姿势：静态 System 保持字节级稳定，动态时间仅追加在最新用户消息末尾
  const goodPrev: ChatMessage[] = [
    { role: 'system', content: basePrompt },
    { role: 'user', content: '什么是 TCP 粘包？' },
    { role: 'assistant', content: 'TCP 是字节流协议，不保留消息边界。' },
  ]
  const goodCurr: ChatMessage[] = [
    ...goodPrev,
    { role: 'user', content: '那 SSE 怎么处理粘包？\n[上下文时间: 20:00:05]' },
  ]
  const bad = analyzePrefixCache(badPrev, badCurr, pricing)
  const good = analyzePrefixCache(goodPrev, goodCurr, pricing)
  console.log('\n🔬 KV-Cache 实时对比实验：')
  console.log(`   ❌ 反模式（开头放动态时间）: 命中 ${bad.cachedTokens}/${bad.totalInputTokens} (${(bad.cacheHitRate * 100).toFixed(1)}%) | 输入费用 \$${bad.inputCostWithCache.toFixed(6)}`)
  console.log(`   ✅ 正确姿势（时间放最末尾）: 命中 ${good.cachedTokens}/${good.totalInputTokens} (${(good.cacheHitRate * 100).toFixed(1)}%) | 输入费用 \$${good.inputCostWithCache.toFixed(6)} | 节省 \$${good.savedUsd.toFixed(6)}\n`)
}

/**
 * 终端交互式 REPL 主循环：根据环境变量自动选择真实 DeepSeek 客户端或离线高保真模拟器。
 */
async function main(): Promise<void> {
  // 1. 检测 API Key 决定能力实现；无 Key 时自动无缝降级到离线模拟器
  const apiKey = process.env.DEEPSEEK_API_KEY
  const model = process.env.DEEPSEEK_MODEL ?? (apiKey ? 'deepseek-reasoner' : 'deepseek-reasoner')
  const client: ChatStreamClient = apiKey
    ? new DeepSeekHttpClient({ apiKey, baseUrl: process.env.DEEPSEEK_BASE_URL })
    : new OfflineSimulatorClient({ chunkDelayMs: 10, prefillDelayMs: 50 })

  const session = new DshChatSession(client, model)
  // 使用 Promise 版 readline 简化异步 REPL 交互，并在 finally 中确保关闭句柄
  const rl = readline.createInterface({ input, output })
  printBanner(client.provider, session.model)

  try {
    // 2. REPL 主循环：斜杠命令直接本地处理，普通文本发往当前会话进行流式对话
    while (true) {
      const line = (await rl.question('\x1b[32m你 > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      if (line === '/help') {
        console.log([
          '\n可用命令：',
          '  /stats              查看累计 Token、上下文窗口占用与缓存账单',
          '  /cache-demo         一键演示 Prefix Caching 命中 vs 击穿对比',
          '  /system <新内容>    修改 System Prompt（观察下一轮缓存击穿警告！）',
          '  /reasoning on|off   开启/关闭推理思考过程流式打印',
          '  /model <模型名>     切换 deepseek-chat / deepseek-reasoner',
          '  /export [路径]      导出带思考折叠和成本表的 Markdown 报告',
          '  /save [路径]        保存会话快照 JSON',
          '  /load [路径]        加载会话快照 JSON',
          '  /clear              清空历史重新开始',
          '  /quit               退出终端\n',
        ].join('\n'))
        continue
      }
      // 斜杠命令：/stats 输出累计 Token、上下文进度条与节省金额
      if (line === '/stats') {
        printStats(session)
        continue
      }
      // 斜杠命令：/cache-demo 运行离线对比实验，直观展示 Prefix Cache 命中与击穿
      if (line === '/cache-demo') {
        runQuickCacheDemo(session.model)
        continue
      }
      // 斜杠命令：/system 替换第 0 条系统提示词，下一轮必触发第 0 块缓存击穿告警
      if (line.startsWith('/system ')) {
        session.setSystemPrompt(line.slice(8).trim())
        console.log('⚠️ System Prompt 已更新，下一轮请求将触发 Prefix Cache 击穿！\n')
        continue
      }
      // 斜杠命令：/reasoning 控制是否在终端打印思考流（不影响保存到快照/导出 Markdown）
      if (line === '/reasoning on' || line === '/reasoning off') {
        session.showReasoning = line.endsWith('on')
        console.log(`思考过程显示已设为: ${session.showReasoning ? '开启' : '关闭'}\n`)
        continue
      }
      // 斜杠命令：/model 支持对话中途热切换 deepseek-chat 与 deepseek-reasoner
      if (line.startsWith('/model ')) {
        session.model = line.slice(7).trim()
        console.log(`模型已切换为: ${session.model}\n`)
        continue
      }
      // 斜杠命令：/export 生成带 `<details>` 思考折叠块与成本统计表的 Markdown 报告
      if (line.startsWith('/export')) {
        const target = line.slice(7).trim() || `.mini-dsh-data/${session.id}.md`
        fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true })
        fs.writeFileSync(path.resolve(target), exportSessionMarkdown(session.toSnapshot()), 'utf8')
        console.log(`✅ 已导出 Markdown 审阅报告: ${path.resolve(target)}\n`)
        continue
      }
      // 斜杠命令：/save 将完整消息与指标序列化为 version: 1 的 JSON 快照
      if (line.startsWith('/save')) {
        const target = line.slice(5).trim() || `.mini-dsh-data/${session.id}.json`
        saveSessionJson(target, session.toSnapshot())
        console.log(`✅ 已保存会话快照: ${path.resolve(target)}\n`)
        continue
      }
      // 斜杠命令：/load 从磁盘恢复快照并同步 lastSentMessages 缓存对比基准
      if (line.startsWith('/load ')) {
        session.loadSnapshot(loadSessionJson(line.slice(6).trim()))
        console.log(`✅ 已加载会话（${session.messages.length} 条消息）\n`)
        continue
      }
      // 斜杠命令：/clear 仅保留当前 system 消息，清空历史、指标与缓存基准
      if (line === '/clear') {
        session.resetConversation()
        console.log('🧹 已清空对话历史。\n')
        continue
      }

      // 3. 普通提问：灰色流式打印思考过程，切换到正文时自动换行并重置终端样式
      let wroteReasoning = false
      const m = await session.send(line, {
        onReasoning: (d) => {
          if (!wroteReasoning) {
            process.stdout.write('\x1b[90m💭 思考: ')
            wroteReasoning = true
          }
          process.stdout.write(d)
        },
        onText: (d) => {
          if (wroteReasoning) {
            process.stdout.write('\x1b[0m\n\x1b[1m🤖 助手 > \x1b[0m')
            wroteReasoning = false
          }
          process.stdout.write(d)
        },
      })
      process.stdout.write('\x1b[0m\n')
      // 4. 在每轮回复末尾输出单行遥测指标；若检测到 System Prompt 变更则亮红报警
      const hitStr = `${(m.cacheHitRate * 100).toFixed(1)}%`
      const warn = m.systemPromptChanged ? ' \x1b[31m[⚠️ 缓存击穿]\x1b[0m' : ''
      console.log(
        `\x1b[33m  ↳ [指标] TTFT=${m.ttftMs}ms | In=${m.inputTokens} Out=${m.outputTokens} | KV命中=${m.cachedTokens} (${hitStr}) | 费用=\$${m.costUsd.toFixed(6)}${warn}\x1b[0m\n`,
      )
    }
  } finally {
    // 无论正常退出还是抛异常，始终释放 readline 对 stdin 的监听
    rl.close()
  }
}

// 入口保护：只有直接执行 cli.ts 时才启动 REPL；被 demo.ts 或测试文件 import 时保持纯净无副作用
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 6/7：非交互式端到端演示 demo.ts

完整文件：`stages/stage-00-llm-foundations/capstone/demo.ts`

```ts
/**
 * 阶段 0 大作业端到端非交互演示：
 * 自动运行 3 轮对话 -> 修改 System Prompt 触发一次 KV Cache 击穿 -> 打印总统计 -> 生成 Markdown 报告预览
 *
 * 运行：pnpm stage0:capstone
 * 演示输出重点观察：
 * - 第 1 轮为冷启动（KV 命中 = 0%）；
 * - 第 2、3 轮随着稳定前缀累积，命中率逐步攀升且 TTFT 明显降低；
 * - 第 4 轮修改 System Prompt 后，`systemPromptChanged` 变为 `true`，命中率瞬间归零。
 */

import { DshChatSession } from './cli.ts'
import { exportSessionMarkdown } from './session-markdown.ts'
import { OfflineSimulatorClient } from './sse-client.ts'

/**
 * 编排并执行 4 轮端到端演示脚本，验证离线模拟器、会话状态机与 Markdown 导出闭环。
 */
async function main(): Promise<void> {
  // 1. 初始化离线模拟器（分块延迟设为 0 加快脚本结束，保留 40ms Prefill 基础延迟以体现缓存对 TTFT 的影响）
  const client = new OfflineSimulatorClient({ chunkDelayMs: 0, prefillDelayMs: 40 })
  const session = new DshChatSession(client, 'deepseek-reasoner')

  // 预置 3 轮递进提问，覆盖流式解码、前缀缓存原理与避坑总结
  const prompts = [
    '什么是 SSE 流式传输？为什么要用 TextDecoder？',
    '请进一步解释 KV Cache 前缀缓存为什么能省钱？',
    '再帮我总结刚才两轮里最容易踩的 2 个坑。',
  ]

  console.log('=== dsh-chat-cli 阶段 0 大作业端到端演示 ===\n')

  // 2. 连续发送 3 轮对话：实时用灰色字体打印 reasoning 思考流，并只摘要展示回答首行与单轮指标
  for (const p of prompts) {
    console.log(`👤 用户 > ${p}`)
    const m = await session.send(p, {
      onReasoning: (d) => process.stdout.write(`\x1b[90m${d}\x1b[0m`),
      // 演示脚本保持输出紧凑，正文从已落盘的 session.messages 中截取首行预览
      onText: () => {},
    })
    const lastReply = session.messages.at(-1)?.content ?? ''
    console.log(`\n🤖 助手 > ${lastReply.split('\n')[0]}...`)
    console.log(
      `   ↳ [指标] TTFT=${m.ttftMs}ms | In=${m.inputTokens} | KV命中=${m.cachedTokens} (${(m.cacheHitRate * 100).toFixed(1)}%) | 费用=\$${m.costUsd.toFixed(6)}\n`,
    )
  }

  // 3. 人为篡改第 0 条 System Prompt，直观复现“改开头一个字导致前缀缓存全军覆没”的雪崩效应
  console.log('⚠️ 现在刻意修改 System Prompt，演示第 4 轮缓存击穿现象：')
  session.setSystemPrompt('你是一位非常幽默的 AI 导师（已变更系统提示词）。')
  const broken = await session.send('能再讲讲缓存击穿吗？')
  console.log(
    `   ↳ [击穿后] systemPromptChanged=${broken.systemPromptChanged} | KV命中=${broken.cachedTokens} (${(broken.cacheHitRate * 100).toFixed(1)}%) | TTFT=${broken.ttftMs}ms\n`,
  )

  // 4. 将完整会话导出为 Markdown 报告并打印前 18 行（元数据头部与累计命中率）
  const md = exportSessionMarkdown(session.toSnapshot())
  console.log('=== 导出的 Markdown 报告前 18 行预览 ===')
  console.log(md.split('\n').slice(0, 18).join('\n'))
  console.log('\n🎉 演示完成！运行 `pnpm stage0:cli` 可进入完整交互式终端体验！')
}

main()
```

#### 文件 7/7：完整 Vitest 验收测试 dsh-chat-cli.test.ts

完整文件：`stages/stage-00-llm-foundations/capstone/dsh-chat-cli.test.ts`

```ts
/**
 * 阶段 0 大作业全量验收测试套件（Vitest）。
 *
 * 覆盖的核心不变式：
 * 1. SSE 字节流解析器在极端 2 字节切片下仍能无损还原中文 UTF-8、CRLF、多行 data、保活注释与 `[DONE]`；
 * 2. 前缀缓存分析器能准确区分“稳定前缀高命中”与“System Prompt 变更击穿”；
 * 3. 离线流式模拟器支持推理流输出与 `AbortSignal` 中途及时中止；
 * 4. `DshChatSession` 支持多轮指标累积、JSON 快照磁盘往返以及 Markdown 审阅报告导出。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DshChatSession } from './cli.ts'
import { analyzePrefixCache, estimateTokens, getPricing, longestCommonPrefixLength } from './cost-analyzer.ts'
import { exportSessionMarkdown, loadSessionJson, saveSessionJson } from './session-markdown.ts'
import { OfflineSimulatorClient, parseSseStream } from './sse-client.ts'
import type { ChatMessage } from './types.ts'

describe('Stage 0 Capstone: dsh-chat-cli & KV-Cache Analyzer', () => {
  it('parseSseStream 能抗 TCP 任意字节切片（中文 UTF-8 跨 chunk、CRLF、注释行与 [DONE]）', async () => {
    // Arrange：构造同时包含保活注释、单行中文、多行 data 拼接、`[DONE]` 哨兵及终止后脏数据的 CRLF 报文
    const encoder = new TextEncoder()
    const raw = [
      ': ping heartbeat',
      '',
      'data: {"text":"你好"}',
      '',
      'data: line1',
      'data: {"text":"世界！"}',
      '',
      'data: [DONE]',
      '',
      'data: {"text":"should-not-emit"}',
      '',
    ].join('\r\n')
    const bytes = encoder.encode(raw)

    // 每 2 字节强制切割，破坏每个中文汉字的 3 字节 UTF-8 边界，也破坏所有行边界
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 2) {
          controller.enqueue(bytes.slice(i, i + 2))
        }
        controller.close()
      },
    })

    // Act：通过异步生成器消费全部解析后的事件载荷
    const events: string[] = []
    for await (const payload of parseSseStream(stream)) {
      events.push(payload)
    }

    // Assert：
    // 1. `: ping heartbeat` 心跳注释行被静默忽略；
    // 2. 多行 `data:` 在空行边界用 `\n` 合并为同一载荷；
    // 3. 被 2 字节切片劈开的 3 字节中文字符被 `TextDecoder({ stream: true })` 无损还原；
    // 4. `[DONE]` 哨兵之后的帧 `should-not-emit` 不会被产出。
    expect(events).toEqual(['{"text":"你好"}', 'line1\n{"text":"世界！"}'])
  })

  it('analyzePrefixCache 准确区分稳定前缀命中与 System Prompt 修改击穿', () => {
    // Arrange：准备超过 64-token 块粒度的稳定 System Prompt，以及“追加新消息”与“改写开头”两组对照
    const pricing = getPricing('deepseek-chat')
    const stableSys = '你是资深系统架构师，请保持回答准确、简洁、可验证。'.repeat(12)

    const prev: ChatMessage[] = [
      { role: 'system', content: stableSys },
      { role: 'user', content: '什么是 SSE？' },
      { role: 'assistant', content: 'SSE 是基于 HTTP 长连接的单向流式事件协议。' },
    ]
    // 命中组：保留全部历史前缀，只在最末尾追加新问题
    const currHit: ChatMessage[] = [...prev, { role: 'user', content: '那如何防止中文乱码？' }]
    // 击穿组：仅在第 0 条 System Prompt 开头插入动态前缀，其余历史完全相同
    const currMiss: ChatMessage[] = [
      { role: 'system', content: `[修改时间] ${stableSys}` },
      ...prev.slice(1),
      { role: 'user', content: '那如何防止中文乱码？' },
    ]

    // Act：分别执行前缀缓存分析
    const hitRes = analyzePrefixCache(prev, currHit, pricing)
    const missRes = analyzePrefixCache(prev, currMiss, pricing)

    // Assert 1：稳定前缀应判定未变更，且按 64-token 块对齐后命中率 > 50% 并产生正额节省
    expect(hitRes.systemPromptChanged).toBe(false)
    expect(hitRes.cachedTokens).toBeGreaterThan(0)
    expect(hitRes.cacheHitRate).toBeGreaterThan(0.5)
    expect(hitRes.savedUsd).toBeGreaterThan(0)

    // Assert 2：开头修改后必须标记击穿、缓存归零（模拟 PagedAttention 链式哈希雪崩）
    expect(missRes.systemPromptChanged).toBe(true)
    expect(missRes.cachedTokens).toBe(0)
    expect(missRes.cacheHitRate).toBe(0)
    // Assert 3：基础辅助函数契约校验（LCP 在首个不等字符处终止，中文非空文本估算 > 0）
    expect(longestCommonPrefixLength('abcde', 'abxyz')).toBe(2)
    expect(estimateTokens('你好世界')).toBeGreaterThan(0)
  })

  it('OfflineSimulatorClient 支持思考流式输出与 AbortSignal 中途取消', async () => {
    // Arrange：配置较短 Prefill 延迟（5ms）与 12ms 分块延迟，确保取消前已产出至少 1 个分块
    const client = new OfflineSimulatorClient({ chunkDelayMs: 12, prefillDelayMs: 5 })
    const ac = new AbortController()
    let gotAny = false

    // Act：在 45ms 后模拟用户点击“停止生成”，触发 AbortSignal 中断流式读取
    setTimeout(() => ac.abort('user-stop'), 45)
    for await (const ev of client.streamChat({
      model: 'deepseek-reasoner',
      messages: [{ role: 'user', content: '详细解释一下 KV Cache 原理' }],
      signal: ac.signal,
    })) {
      if (ev.type === 'reasoning' || ev.type === 'text') gotAny = true
    }

    // Assert：确认取消信号已生效且中断前确实收到过流式输出（不是空流直接退出）
    expect(ac.signal.aborted).toBe(true)
    expect(gotAny).toBe(true)
  })

  it('DshChatSession 支持多轮指标累积、JSON 快照往返与 Markdown 报告导出', async () => {
    // Arrange：零延迟模拟器加快测试执行，选择 deepseek-reasoner 验证 `<details>` 思考折叠输出
    const client = new OfflineSimulatorClient({ chunkDelayMs: 0, prefillDelayMs: 0 })
    const session = new DshChatSession(client, 'deepseek-reasoner')

    // Act：连续完成 2 轮对话并生成快照与 Markdown 审阅报告
    await session.send('请介绍 SSE 流式协议')
    await session.send('那 KV Cache 是什么？')

    // Assert 1：连续两轮后 metrics 应恰好有 2 条记录
    expect(session.metrics).toHaveLength(2)
    const snap = session.toSnapshot()
    const md = exportSessionMarkdown(snap)
    // Assert 2：导出的 Markdown 必须包含标题、推理折叠标签 `<details>` 和成本明细表
    expect(md).toContain('# dsh-chat-cli 会话审阅报告')
    expect(md).toContain('<details>')
    expect(md).toContain('每轮 Token、延迟与 KV-Cache 成本统计')

    // Assert 3：使用隔离临时目录验证 JSON 快照落盘与反序列化往返无损，并在 finally 中清理现场
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chat-cli-test-'))
    try {
      const file = path.join(tmpDir, 'session.json')
      saveSessionJson(file, snap)
      const loaded = loadSessionJson(file)
      // 消息数组（含 system + 2 轮 user/assistant）与指标数组长度应完整保留
      expect(loaded.messages).toHaveLength(snap.messages.length)
      expect(loaded.metrics).toHaveLength(2)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
```

<!-- END FULL-SOURCE:stage0-capstone-all -->
