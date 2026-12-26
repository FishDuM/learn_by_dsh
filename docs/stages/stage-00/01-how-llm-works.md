# 0.1 从零看懂大语言模型：Token、自回归、采样与推理模型

> **本讲目标**：彻底破除对大语言模型（LLM）的“魔法感”和黑盒恐惧。读完这一讲，你应该能在脑海里清晰画出一次 API 调用背后到底发生了什么——为什么大模型不会自己“记住”上一句话？为什么中英文和代码花钱不一样？为什么推理模型会先输出一段灰色的思考过程？这些底层规律直接决定了你后面写出的 Agent 是稳定省钱，还是又贵又笨。
>
> **配套实验**：`pnpm stage0:ex1`（源码位于 `stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts`）

---

## 1. 先打碎一个最大误解：大模型既不是“人”，也不是“数据库”

很多刚接触 AI Agent 的开发者，在脑海里会不自觉地把大模型当成一个**坐在云端的聪明同事**——觉得你告诉他“我的项目用 TypeScript 5.7”，他就记在脑子里了；觉得你问他“再改一下刚才那个函数”，他自然知道你指的是哪一段代码。

**这是写 Agent 最容易栽跟头的第一认知陷阱。**

从计算机工程的第一性原理出发，一个通过 HTTP API 调用的 LLM（无论是 DeepSeek、GPT 还是 Claude），本质上只有一句话：

> **LLM 是一个无状态（stateless）的“条件概率续写函数”。**

用 TypeScript 签名表达，它朴素得令人惊讶：

```ts
// 伪代码：大模型的真正本质——无状态条件概率续写函数
type NextTokenPredictor = (
  // 完整输入（系统提示词 + 工具定义 + 历史对话 + 本轮提问）转换成的整数 Token ID 序列
  promptTokens: number[],
  // 采样超参数：控制从概率分布中抽样的随机性与单次输出硬上限
  samplingConfig: { temperature: number; topP: number; maxTokens: number },
) => number // 每次自回归迭代只吐出 1 个下一个 Token 的词表编号！
```

请注意这里面隐藏着三个惊人但无比关键的事实：

1. **完全无记忆（Stateless）**：每次请求之间，服务端**绝对不会**替你保存上一段对话的上下文状态。所谓的“多轮对话”，其实是**你的程序（客户端 / Agent）每一轮都把历史对话重新打包成一个完整数组 `messages[]`，一遍遍全量重发给模型**！
2. **输入不是字符串，而是整数数组（Token IDs）**：模型根本不认识“你好”或 `function`，它只认识词表里的数字编号（比如 `[19526, 25410]`）。
3. **输出不是整篇文章，而是一个接一个蹦出来的 Token**：生成 500 个 Token，本质上是模型内部跑了 **500 次**“预测下一个数字 → 拼回输入末尾 → 再预测下一个数字”的自回归循环。

![阶段 0：Prefill vs Decode、SSE 字节流与 KV-Cache 前缀命中原理](/images/stage0-llm-sse-kvcache.svg)

---

## 2. 第一层真相：Tokenizer（分词器）与 Token 经济学

### 2.1 为什么不按“单个字母”或“整个单词”切分？

假设我们设计一门输入格式给神经网络：
- **如果按单个字符切分**：序列会极其冗长。一句话 `architecture` 变成 12 个位置，注意力的计算开销随长度平方级暴涨，而且模型很难学到完整语义。
- **如果按完整单词切分**：词表会大到爆炸，而且遇到新造词、变量名（如 `getUserProfileByIdV2`）、拼写错误、代码混排时直接报“未知词（UNK）”。

现代 LLM 几乎清一色采用 **BPE（Byte Pair Encoding，字节对编码）** 及其变体（如 Byte-level BPE）。它的核心思想非常朴素：**从单个 UTF-8 字节出发，统计大规模语料里最常相邻出现的字节对，不断把高频组合并成一个新的“词块（Token）”**，直到词表达到预设大小（常见为 64K ～ 128K）。

结果就是：
- 高频英文单词如 `the`、`function`、`return` 往往就是 **1 个 Token**；
- 生僻英文单词会被拆成 2～4 个子词（如 `tokenization` → `token` + `ization`）；
- **中文汉字**：常用双字词可能被合并成 1 个 Token，单个常见汉字约占 0.6～1 个 Token，生僻字可能被拆成 2 个以上的 UTF-8 字节 Token；
- **代码与 JSON**：缩进空格、括号 `{}`、引号 `""`、逗号 `,`、冒号 `:` 非常密集！一段看起来没几个字的格式化 JSON，Token 数量常常比你直觉高出 **2 倍以上**。

> [!WARNING]
> **新手高频误区**：用 `text.length`（字符数）直接估算 Token 预算！
> 例如 1,000 个字符的英文散文大约只有 220～260 个 Token，但 1,000 个字符的密集 JSON 或正则代码可能高达 450～600 个 Token，而 1,000 个字符的中文大约在 600～800 个 Token 左右。在真正计算上下文窗口阈值时，区分字符类别远比简单除 4 靠谱得多。

### 2.2 为什么 `deepseek-harness` 单独有 `token-meter` 子系统？

如果你现在打开 `reference/deepseek-harness/docs/subsystems/token-meter.zh.md`，你会看到专门的 **Token 计量服务 `ctx.tokenMeter`**。为什么工程上不能等服务端返回 `usage` 了再知道 Token 有多少？
- **请求发出前**，你必须预判“这一步会不会爆掉上下文窗口（Context Window）？要不要提前触发压缩（Compaction）？”
- **工具刚读完一个超大文件时**，你必须在它进入下一轮历史前估算它有多大，决定要不要溢写（Spill）到磁盘只留预览。

我们在阶段 0 的 `stages/stage-00-llm-foundations/capstone/cost-analyzer.ts` 中实现了一个轻量的教学级启发式估算器，不需要下载几十 MB 的词表文件就能获得足够贴近现实的量级感知：

```ts
/**
 * 教学级启发式 Token 估算器：按“CJK 汉字 / 代码符号 / 其他 ASCII”三类加权估算。
 */
export function estimateTokens(text: string): number {
  // 空文本不消耗任何 Token
  if (!text) return 0

  let cjkChars = 0
  let symbolChars = 0
  let otherAsciiChars = 0

  // 用 for...of 按 Unicode 码点遍历，避免 4 字节 Emoji 代理对被误拆成两半
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    // 1. CJK 统一表意文字及常见全角标点（平均约 0.65 token / 字）
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1
    } else if (/[{}[\]().,;:!?<>+\-*/=\\|`~@#$%^&"']/.test(ch)) {
      // 2. 代码与 JSON 密集符号：BPE 通常难以将它们与相邻词合并，单独占比高
      symbolChars += 1
    } else {
      // 3. 普通英文字母、数字与空白（经验近似约 4 字符 / token）
      otherAsciiChars += 1
    }
  }

  // 加权求和后向上取整，且非空文本至少计为 1 token
  const total = cjkChars * 0.65 + symbolChars * 0.55 + otherAsciiChars / 4
  return Math.max(1, Math.ceil(total))
}
```

> [!TIP]
> 注意 `estimateMessagesTokens(messages)` 里还额外加上了协议开销（`+4` tokens/条消息，`+3` 整段收尾）。因为 Chat Completions API 背后其实是用特殊控制符把角色和正文拼接成一长串模板的（类似 `<|im_start|>user\n...<|im_end|>`），**哪怕你发一条空消息，它依然消耗 Token！**

---

## 3. 第二层真相：自回归解码、Context Window 与两个物理瓶颈

### 3.1 Context Window（上下文窗口）是什么？

你可以把 **Context Window**（比如 `128K` tokens）类比成计算机的 **工作内存（RAM）**——但更准确地说，它是**单次推理中“输入 Token 总数 + 本次输出 Token 总数”共享的一块固定大小工作台**。

```text
[================ Context Window: 128,000 tokens ================]
| System Prompt | 工具 Schema | 历史对话 & 工具结果 |   预留给本次输出   |
|<-------------- 已消耗的 Input Tokens -------------->|<- max_tokens ->|
```

在真实的 Agent 开发中，最容易忽视的一个公式是：

$$\text{有效可用输入空间} = \text{Context Window} - \text{预留最大输出 (max\_tokens)}$$

假设一个模型标称窗口是 `128,000`，而你把 `max_tokens` 设置为 `8,192`。那么一旦你的输入历史涨到了 `122,000`，即使看起来“还没到 128K”，模型也会因为装不下预留输出空间而报 **上下文溢出（Context Overflow）**，或者被迫强行把输出截断在 `6,000` token 以内！

事实上，如果你去看 `reference/deepseek-harness/docs/subsystems/compaction.zh.md`，里面专门提到了一项精妙的容错设计：`LlmRuntime` 会把请求的输出上限临时调低到其输入留下的空间之内；如果最终回复因为被调低上限而以 `max-tokens` 截断结束，压缩插件就会自动触发一次上下文压缩并原地重试请求。**懂了底层窗口算术，你才能真正看懂工业级框架为什么要写那段代码！**

### 3.2 为什么“生成”总比“阅读”贵得多？

几乎所有大模型厂商的定价表上，**输出 Token 单价都是输入 Token 单价的 3～5 倍**（甚至缓存命中时能差到 **15～30 倍**！）。这并不是厂商随意定价，而是由 GPU 硬件物理结构决定的：

- **Prefill（预填充 / 阅读输入）**：当你发送 10,000 个输入 Token 时，这 10,000 个 Token **同时都在你手里**。GPU 可以把它们组成一个巨大的矩阵做高度并行的矩阵乘法（Compute-bound，算力利用率极高，非常划算）。
- **Decode（自回归解码 / 吐出输出）**：生成第 1 个字之前，模型根本不知道第 2 个字是什么！因此 GPU 必须把整个模型权重（几十上百 GB）从显存里**搬运一整遍**，算出来的却仅仅只有 **1 个新 Token**（Memory-bandwidth-bound，显存带宽严重受限，吞吐率极低）。

**这直接导出了 Agent 提示词工程的两条黄金法则：**
1. 不要让模型在不需要的时候“复述一整段你刚喂给它的文件内容”——复述输出极慢且极贵；
2. 尽量用结构化、简短的动作（例如输出精准的工具调用参数或局部 Diff），而不是吐出一整份几千行的新文件。

---

## 4. 第三层真相：采样参数（Temperature / Top-P）与确定性误区

模型在每次 Decode 的最后一步，输出的并不是一个确定的词，而是对整个词表（比如 128,000 个候选词）算出来的 **概率分布（Logits → Softmax）**：

```text
候选 Token     原始概率
"北京"          0.62
"上海"          0.21
"杭州"          0.11
"火星"          0.0001
...
```

采样参数控制的就是“怎么从这张概率表里抽一个词”：

| 参数 | 作用机制 | Agent 实战建议 |
| :--- | :--- | :--- |
| **`temperature`** | 缩放概率分布的尖锐程度。`0` 表示几乎每次选概率最高的那一个（贪婪解码）；越接近 `1.5` 分布越平坦，越容易冒出新奇词汇但也更容易胡言乱语。 | 调工具/写代码/结构化 JSON 抽取：**`0.0 ~ 0.3`**；头脑风暴/创意文案：**`0.8 ~ 1.2`**。 |
| **`top_p`**（核采样） | 只保留累积概率达到 `p`（例如 `0.9`）的头部候选池，彻底剪掉“火星”这类长尾离谱词。 | 通常与 `temperature` **二选一调整**；默认保持 `0.95` 或 `1.0` 即可。 |
| **`max_tokens`** | 单次输出硬上限。注意它包含推理模型的**思考 Token（reasoning tokens）**！ | 推理模型**绝不能**把 `max_tokens` 设得太小（比如 500），否则思考到一半就被掐断，正文一个字都出不来！ |
| **`stop`** | 遇到指定停止字符串时立刻中止生成。 | 现代原生 Function Calling 场景下已极少需要手工配置 `stop`。 |

> [!WARNING]
> **常见踩坑**：在调用 `deepseek-reasoner` 等推理模型时，很多新手照抄旧教程传 `temperature: 0` 并设 `max_tokens: 512`。结果一是部分推理模型会直接忽略或拒绝采样参数，二是 **512 个 Token 全被思考过程用光了**，返回的 `content` 是一片空白！

---

## 5. 第四层真相：2026 主流范式 —— 推理模型（Reasoning Models）

如果说 2023 年的 GPT-3.5 / GPT-4 是“直觉快思考模型”，那么 2025～2026 年的 Agent 工程已经全面迈入 **原生推理模型（Reasoning Models）** 时代（如 DeepSeek R1 / `deepseek-reasoner` 系列、o-series、带 Extended Thinking 的模型）。

### 5.1 快思考 vs 慢思考（Test-time Compute）

- **普通对话模型（`deepseek-chat`）**：收到问题立刻开始吐最终答案，适合简单问答、快速翻译、明确指令的工具派发。
- **推理模型（`deepseek-reasoner`）**：在真正吐出可见正文 `content` 之前，会先进入一段内部草稿纸阶段（输出在 API 的 **`reasoning_content`** 字段中），在里面自己做：
  - 拆解需求边界与隐藏约束；
  - 假设方案 A → 发现漏洞 → 推翻重想方案 B；
  - 检查代码边界条件与数据类型。

### 5.2 写 Agent 时处理 `reasoning_content` 的两条铁律

1. **展示与导出要保留，UI 上可折叠**：用户很喜欢看灰色小字滚动的“思考过程”，能极大提升对 Agent 决策的信任度；导出 Markdown 时放进 `<details>` 折叠块。
2. **多轮回传时要严格遵循提供方规则**：在标准的 OpenAI 兼容多轮对话中，把上一轮普通 `assistant.reasoning` 当成正文拼回 `content` 会严重污染上下文并浪费大量昂贵 Token！**只有在同一个工具调用回合内且特定厂商协议明确要求回传思考签名/加密思考状态时，才保留协议私有回放字段**（`deepseek-harness` 为此在 `AssistantProviderMetadata` 里专门设计了不透明的 `replayState` 字段——阶段 3 我们会再次见到它）。

---

## 6. 反面踩坑对比：一段“写错但看起来能跑”的代码

```ts
// ❌ 新手写法：把推理内容和正文混在一起存，下一轮全量回传给模型，且不区分角色开销
history.push({
  role: 'assistant',
  content: `<think>${reasoning}</think>\n${answer}`, // 浪费几千输入 Token，还诱发模型模仿错误格式！
})
```

```ts
// ✅ 正确写法（见 stages/stage-00-llm-foundations/capstone/cli.ts）：
// 1. 存储层保留 reasoning 用于 UI 展示和导出 Markdown 折叠块；
this.messages.push({
  role: 'assistant',
  content: answerText,
  ...(reasoningText ? { reasoning: reasoningText } : {}),
  createdAt: Date.now(),
})

// 2. 组装下一轮 HTTP 请求时做白名单投影，剥离 reasoning 与 createdAt，只发送规范协议字段！
const requestMessages = this.messages.map((m) => ({
  role: m.role,
  content: m.content,
  ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
  ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
}))
```

---

## 7. 对照 `deepseek-harness` 官方源码看工业级设计

打开 `reference/deepseek-harness/docs/subsystems/llm-streaming.zh.md`，你会惊奇地发现刚才讲的每一条原则都已经固化在 `dsh` 的核心类型里：
- `ContentBlockMap` 中 **`'reasoning'`** 和 **`'text'`** 是两个完全独立的块类型，绝不混成一个字符串；
- `AssistantProviderMetadata.replayState` 专门把厂商私有的回放状态隔离成不透明对象，只有**同一适配器实例**接管历史时才允许透传，避免把 DeepSeek 的内部状态泄漏给 OpenAI 或 Anthropic！
- `Session` 在记录 `assistant/message` 时把 `usage?: TokenUsage` 与消息绑在一起，绝不会发生消息和计费脱节。

---

## 8. 动手实验与思考题

运行本讲配套实验脚本：

```bash
pnpm stage0:ex1
```

你将看到英文散文、中文说明、TypeScript 代码、格式化 JSON 四种文本的 Token 密度对比，以及 `128K` 上下文窗口随读取文件膨胀的 ASCII 占用条和单轮无缓存成本。

**思考题（写 Agent 前先想明白）：**
1. 为什么在多轮对话中，第 10 轮用户只问了 5 个字“继续”，账单却可能比第 1 轮贵 10 倍？（提示：回想“无状态全量重传”）
2. 假设一个工具返回了 15,000 行构建日志，直接塞进下一轮 `messages` 会发生哪两个灾难性后果？（提示：Token 成本 + 注意力稀释“大海捞针”）
3. 如果你把推理模型的 `max_tokens` 设置成 `200`，可能会发生什么诡异现象？

---

<!-- BEGIN FULL-SOURCE:stage0-ex1 -->

### 完整可运行源码（从零复现本讲实验）

如果你在空白目录跟着从头搭建，只需先准备好最简 `package.json`（含 `tsx`）与 `tsconfig.json`（`"type": "module"`、`"allowImportingTsExtensions": true`），然后创建以下文件并执行 `npx tsx 01-tokenizer-and-cost.ts`（本仓库内直接运行 `pnpm stage0:ex1`）：

#### 示例 0-1：Token 密度与 128K 上下文窗口实验

完整文件：`stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts`

```ts
/**
 * 示例 0-1：Token 分词密度、上下文窗口占用与费用估算
 *
 * 运行：pnpm stage0:ex1
 *
 * 实验目的：
 * 1. 观察英文散文、中文说明、TypeScript 代码、格式化 JSON 的“字符/Token”比率差异，
 *    破除“直接用 text.length / 4 估算预算”的新手误区；
 * 2. 直观建立“上下文窗口（128K）是有限且按轮全量重传的昂贵工作台 RAM”的直觉。
 */

import { computeOutputCost, estimateTokens, getPricing, renderContextBar } from '../capstone/cost-analyzer.ts'

// 1. 构造 4 类典型 Agent 输入文本，用于横向比较 BPE 分词器的切分密度
const samples = [
  // 高频英文词汇合并效率最高，通常接近 4 字符/token
  { label: '英文散文', text: 'Large language models predict one token at a time using autoregressive decoding.' },
  // 常见汉字平均约 0.65 token/字，因此“字符/token”明显低于英文
  { label: '中文说明', text: '大语言模型通过自回归解码机制，每次基于完整上下文预测下一个 Token。' },
  // 代码中含有大量括号、冒号、分号与等号，密集符号会拉高 Token 消耗
  {
    label: 'TypeScript 代码',
    text: `export function add(a: number, b: number): number { return a + b; }`,
  },
  // 格式化 JSON 叠加缩进、引号、逗号与花括号，实际 Token 往往远超肉眼直觉
  {
    label: '工具返回的 JSON',
    text: JSON.stringify({ status: 'ok', items: [{ id: 1, name: 'README.md' }, { id: 2, name: 'package.json' }] }, null, 2),
  },
]

// 2. 实验一：打印每类样本的字符数、估算 Token 与密度指标（值越小代表单位字符越贵）
console.log('=== 1. 不同文本类型的 Token 估算对比 ===\n')
for (const s of samples) {
  const tokens = estimateTokens(s.text)
  const charsPerToken = (s.text.length / tokens).toFixed(2)
  console.log(`  [${s.label}] 字符数=${s.text.length} | 估算 Token=${tokens} | 平均 ${charsPerToken} 字符/token`)
}

// 3. 实验二：模拟 Agent 不断读文件使上下文膨胀到 1.5K -> 16K -> 64K -> 112K，
//    输出同时包含 128K 窗口占用条与“无前缀缓存”时的单轮成本（假设每轮输出 1,200 tokens）
console.log('\n=== 2. 128K 上下文窗口占用可视化（模拟 Agent 不断读文件）===')
const pricing = getPricing('deepseek-chat')
for (const used of [1_500, 16_000, 64_000, 112_000]) {
  // 无缓存时每一轮都要为全部历史输入按 Cache Miss 单价买单
  const inputCost = (used / 1_000_000) * pricing.inputMissPerMillion
  // 输出单价显著高于输入（Decode 阶段受显存带宽瓶颈限制）
  const outputCost = computeOutputCost(1_200, pricing)
  console.log(
    `  ${String(used).padStart(7)} tokens ${renderContextBar(used, pricing.contextWindow)} | 单轮无缓存≈\$${(inputCost + outputCost).toFixed(5)}`,
  )
}
```

<!-- END FULL-SOURCE:stage0-ex1 -->

---

## 9. 2026 前沿拓展实验室

1. **Reasoning Effort / Thinking Budget 弹性推理**：2026 年主流 API 普遍支持类似 `reasoning_effort: "low" | "medium" | "high"` 的旋钮——在 Agent 循环中，“判断要不要调 `read_file`”这种简单步骤用 `low` 甚至非推理路由，而“定位复杂并发死锁”才切到 `high`，可以兼顾速度、成本与智商上限！
2. **动手挑战**：修改 `stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts`，把你当前项目里某个真实文件（例如 `package.json` 或一篇 Markdown 文档）读入并打印它的 Token 估算值与 `deepseek-chat` vs `deepseek-reasoner` 两种模型的单次 Prefill 成本对比。
3. **延伸阅读**：下一讲 **[0.2 原生 HTTP、SSE 字节流与优雅取消](/stages/stage-00/02-http-sse-and-streaming)**，我们将撕掉所有第三方 SDK 包装纸，亲手写出抗 TCP 任意拆包和中文跨包乱码的工业级 SSE 解析器！
