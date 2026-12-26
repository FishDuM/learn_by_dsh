# 0.1 从零看懂大语言模型：Token、自回归、采样与推理模型

> **本讲目标**：看清一次 LLM API 调用背后到底发生了什么——模型为什么记不住上一句话、中英文与代码的 Token 密度差在哪里、Prefill 与 Decode 各自的硬件瓶颈是什么，以及推理模型为什么要把 `reasoning_content` 和 `content` 分开传输。
>
> **配套实验**：`pnpm stage0:ex1`（源码位于 `stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts`）
>
> 如果你平时主要用 Python 或 Go、对 TypeScript 的联合类型和异步生成器还不熟，可以先扫一眼 [现代 JS 与 TS 速查：0.1 基础语法](/guide/ts-primer/01-modern-js-and-ts-basics)，再回来读代码会顺畅很多。
>
> **前情衔接**：到这里，如果你已经理解了 DeepSeek-V3/R1 这颗“大脑”是如何经过预训练（Pre-training）、监督微调（SFT）、偏好对齐（DPO）与群体相对策略优化（GRPO）学会预测和推理的，那么从这一讲开始，我们就正式把这颗大脑接进真实世界——让它通过 HTTP、SSE 与文件协议和终端、网络及代码库协作。即使你是从这里直接出发，只要先抓住下面三个核心直觉（Token、无状态请求、流式返回），也完全能顺畅往下走。

---

## 1. 一条请求发出去，对面其实没有“会话”

假设你刚给模型发了一句：

```text
我们项目用 TypeScript 5.7，pnpm workspace，不要用默认导出。
```

三分钟后你又发了四个字：“继续刚才的。”模型居然真的照着 TypeScript 5.7 和命名导出往下写了。于是很多刚写 Agent 的开发者会顺理成章地以为，云端替你维护了一个“对话进程”或者“内存里的同事”。

但如果你用抓包工具拦一下第 2 轮发往 `/v1/chat/completions` 的 HTTP 请求，会发现你自己的客户端老老实实地把第 1 轮的那句话、模型第 1 轮的回复，连同第 2 轮这四个字，打包成了一个完整的 `messages` 数组重新发了过去。

服务端没有记住任何东西。通过 HTTP API 暴露出来的大语言模型，本质上就是一个**无状态的条件概率续写函数**：

```ts
// 概念签名：无状态条件概率续写函数
type NextTokenPredictor = (
  // 完整输入（系统提示词 + 工具定义 + 历史对话 + 本轮提问）转换成的整数 Token ID 序列
  promptTokens: number[],
  // 采样超参数：控制从概率分布中抽样的随机性与单次输出硬上限
  samplingConfig: { temperature: number; topP: number; maxTokens: number },
) => number // 每次自回归迭代只吐出 1 个下一个 Token 的词表编号
```

这个朴素的签名决定了三个在后面所有章节都会反复出现的工程约束：

1. **客户端才是记忆的唯一载体**：每次请求之间，推理服务不保留上文。所谓“多轮记忆”，是宿主程序把历史消息重新投影、拼装并全量重发的结果。只要你漏传了一条历史消息，模型就真的不知道它发生过；只要你改了一个前缀字符，服务端缓存就会跟着失配。
2. **模型看不见字符串，只看得见整数数组**：你发过去的 `"你好"` 或 `function`，进模型之前都会被 Tokenizer 切分成词表编号（Token IDs）。你按字符数估算预算时经常出错，根源就在这里。
3. **输出不是一次性算完的**：生成 500 个 Token，意味着模型内部执行了 500 次“预测下一个 ID → 拼回序列末尾 → 再预测下一个 ID”的自回归循环。这也是为什么“流式返回”天然契合模型的工作方式，而“生成长文本”永远比“读长文本”慢得多。

![阶段 0：Prefill vs Decode、SSE 字节流与 KV-Cache 前缀命中原理](/images/stage0-llm-sse-kvcache.svg)

---

## 2. Tokenizer 与 Token 经济学

### 2.1 为什么既不按字符切，也不按单词切？

如果按单个字符切分，一句 `architecture` 要占 12 个位置，注意力序列迅速拉长，模型也很难从单个字母里学到语义。反过来，如果按完整单词切分，词表会膨胀到失控，而且工程里到处都是 `getUserProfileByIdV2`、拼写错误、哈希串和代码标识符，一遇到新词就只能退化成未知词（UNK）。

主流模型几乎都采用 **BPE（Byte Pair Encoding，字节对编码）** 或 Byte-level BPE：从单字节 UTF-8 出发，反复把大规模语料里最常相邻出现的字节对合并成一个新词块，直到词表达到预设上限（常见 64K～128K）。

这种切分方式带来几个和直觉不太一样的现象：

- 高频英文单词如 `the`、`function`、`return` 通常只占 1 个 Token；
- 生僻英文词或驼峰命名会被拆成多个子词，比如 `tokenization` 往往拆成 `token` + `ization`；
- 中文常见双字词有时会被合并为 1 个 Token，单个常见汉字大致落在 0.6～1.0 个 Token 之间，生僻字可能退回 2 个以上的 UTF-8 字节 Token；
- 代码和格式化 JSON 比看起来贵得多：缩进空格、花括号 `{}`、引号 `""`、逗号 `,` 和冒号 `:` 很难与相邻内容合并，一段肉眼只有几百字符的 JSON，实际 Token 数常常是同等长度英文散文的 2 倍以上。

> [!WARNING]
> 不要直接用 `text.length / 4` 估算预算。1,000 个字符的英文散文大约 220～260 个 Token，但 1,000 个字符的密集 JSON 可能达到 450～600 个 Token，1,000 个字符的中文通常在 600～800 个 Token。做上下文窗口阈值判断时，至少要按字符类别分别加权。

### 2.2 为什么 `dsh` 需要独立的 `token-meter`？

在 `dsh` 的架构设计里，专门抽出了 `ctx.tokenMeter` 服务。不少人会疑惑：服务端响应末尾不是已经带了精确的 `usage` 吗？为什么本地还要再算一遍？

原因很实际——`usage` 是**事后账单**，而 Agent 在两个**事前节点**就必须知道大概占了多少空间：

- **请求发出前**：判断这一步是否会逼近上下文窗口上限，要不要先触发压缩（Compaction），或者把 `max_tokens` 往下调；
- **工具刚返回大输出时**：一个命令吐出 20,000 行日志，宿主不能等下一轮调用报 400 了再补救，必须在它进入历史之前决定是溢写（Spill）到磁盘只留摘要句柄，还是直接保留。

在阶段 0 的 `stages/stage-00-llm-foundations/capstone/cost-analyzer.ts` 中，我们没有引入几十 MB 的词表文件，而是写了一个轻量的三分类启发式估算器，用来建立数量级直觉：

```ts
/**
 * 教学级启发式 Token 估算器：按“CJK 汉字 / 代码符号 / 其他 ASCII”三类加权估算。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0

  let cjkChars = 0
  let symbolChars = 0
  let otherAsciiChars = 0

  // 用 for...of 按 Unicode 码点遍历，避免 4 字节 Emoji 代理对被误拆成两半
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1
    } else if (/[{}[\]().,;:!?<>+\-*/=\\|`~@#$%^&"']/.test(ch)) {
      symbolChars += 1
    } else {
      otherAsciiChars += 1
    }
  }

  const total = cjkChars * 0.65 + symbolChars * 0.55 + otherAsciiChars / 4
  return Math.max(1, Math.ceil(total))
}
```

另外，`estimateMessagesTokens(messages)` 在正文之外还给每条消息加了 `+4` tokens、整段收尾加了 `+3` tokens。因为在服务端内部，Chat Template 会用类似 `<|im_start|>user\n...<|im_end|>` 的控制 Token 包裹每条消息。就算你塞进一条 `content: ""` 的空消息，它照样要吃掉结构开销。

---

## 3. Prefill 与 Decode：两个完全不同的物理阶段

![阶段 0：推理两阶段时间轴、KV Cache 前缀复用与 DSH 协议外置](/images/stage0-prefill-decode-timeline.svg)

上面这张时间轴图，值得你把它刻在脑子里。一次看似简单的 LLM 请求，在 GPU 上其实被切成性质截然不同的两段：

### 3.1 Prefill（预填充）：算力密集，决定 TTFT（Time To First Token，首字延迟）

请求到达后，模型手头已经同时握着全部输入 Token（System Prompt + 工具 Schema + 历史消息 + 本轮提问）。GPU 可以把它们排成矩阵做大规模并行乘法，算力利用率很高，这个阶段叫 **Prefill**，属于 **Compute-bound（计算密集型）**。

用户感知到的 **TTFT（Time To First Token，首字延迟）**，主要就花在 Prefill 上——以及如果前缀命中了 KV Cache，跳过重算的那部分时间会直接省下来。

### 3.2 Decode（自回归解码）：显存带宽密集，决定 TPOT

从吐出第 1 个输出 Token 开始，情况就彻底变了。生成第 2 个 Token 之前，模型必须先拿到第 1 个 Token；每次迭代只能算 **1 个新位置**，却要把几十上百 GB 的模型权重从显存里搬运一遍。这个阶段叫 **Decode**，属于 **Memory-bandwidth-bound（显存带宽密集型）**。

衡量 Decode 体验的核心指标是 **TPOT（Time Per Output Token，相邻输出 Token 的平均间隔）**。也就是你肉眼看到的“打字机出字速度”。

这也解释了为什么几乎所有厂商定价表上，**输出单价都是输入单价的 3～5 倍**（与缓存命中输入相比甚至差到 15～30 倍）。落到 Agent 设计上，有两条很朴素的取舍：

1. 不要为了“看起来完整”让模型复述它刚读过的文件内容，输出复述既拖慢 TPOT 又烧钱；
2. 能输出紧凑的工具参数或局部补丁（Diff），就不要让模型重吐整份几千行源码。

### 3.3 Context Window 是输入和输出共享的工作台

标称 `128K` 的 Context Window，并不是“可以塞 128K 输入再加 128K 输出”。它是**输入 Token 与本次输出 Token 共享的总预算**：

```text
[================ Context Window: 128,000 tokens ================]
| System Prompt | 工具 Schema | 历史对话 & 工具结果 |   预留给本次输出   |
|<-------------- 已消耗的 Input Tokens -------------->|<- max_tokens ->|
```

可用输入空间的计算公式很直接：

$$\text{有效可用输入空间} = \text{Context Window} - \text{预留最大输出 (max\_tokens)}$$

假设窗口是 `128,000`，而你硬编码了 `max_tokens: 8,192`。当历史输入涨到 `122,000` 时，看起来离上限还有 6,000 的富余，实际上加上预留输出已经到了 `130,192`，请求要么直接报上下文溢出，要么把输出截断在 `6,000` 以内。在后续阶段构建的 `LlmRuntime` 与压缩插件中，运行时会先把输出上限临时钳制到剩余空间内，如果最终确实以 `max-tokens` 截断结束，压缩插件再触发一次压缩并原地重试——这是处理窗口边界最稳妥的工程折中。

---

## 4. 采样参数与推理模型的 `reasoning_content`

### 4.1 采样参数：别把 `max_tokens` 当成“正文长度”

Decode 的最后一步不是直接吐出一个词，而是给出整个词表的概率分布（Logits → Softmax）：

```text
候选 Token     概率
"北京"          0.62
"上海"          0.21
"杭州"          0.11
"火星"          0.0001
```

| 参数 | 机制 | 工程建议 |
| :--- | :--- | :--- |
| `temperature` | 缩放分布的尖锐度；`0` 接近贪婪解码，越大越随机 | 调工具、写代码、抽取 JSON 用 `0.0 ~ 0.3`；开放创意写作可用 `0.8 ~ 1.2` |
| `top_p` | 核采样：只从累积概率达到 `p` 的头部候选里抽样 | 通常与 `temperature` 二选一调，保持默认 `0.95` 或 `1.0` 即可 |
| `max_tokens` | 单次输出硬上限，**包含推理模型的思考 Token** | 调推理模型时别设太小（比如 512），否则思考过程就能把预算吃光 |
| `stop` | 命中指定停止串后中止生成 | 原生 Function Calling 普及后已经很少手工配置 |

一个常见踩坑是照搬旧教程去调 `deepseek-reasoner`：一边传 `temperature: 0`，一边把 `max_tokens` 设成 `512`。前者通常会被推理模型忽略或拒收，后者更糟——512 个 Token 全花在内部思考上，最终返回给用户的 `content` 是空的。

### 4.2 `reasoning_content` 与 `content` 为什么要严格分开？

推理模型（如 `deepseek-reasoner`）在输出最终答复前，会先在 `reasoning_content` 字段里走一段草稿纸：拆解约束、试探方案、自我纠错。而最终面向用户的答案放在 `content` 字段里。

处理这两个字段有两条实用原则：

1. **展示与归档时分开存、可折叠**：在终端用灰色小字实时打印思考流，导出 Markdown 时放进 `<details>` 折叠块，既不喧宾夺主，又能让用户排查模型为什么做了某个决定。
2. **回传下一轮时不要随意把思考拼回 `content`**：把上一轮的思考过程塞回普通 `assistant.content`，不仅白白消耗昂贵输入 Token，还会诱导模型在后续轮次里模仿错位格式。只有在特定厂商协议、同一工具调用回合明确要求回传加密或签名思考状态时，才保留协议私有回放字段。

在 `dsh` 的流式消息模型中，`ContentBlockMap` 把 `'reasoning'` 和 `'text'` 定义成两个独立的块类型；同时 `AssistantProviderMetadata.replayState` 把厂商私有回放状态包成不透明对象，限制只有同一适配器实例才允许透传，避免把 DeepSeek 的内部状态泄漏给其他提供方。

---

## 5. 反面与正面写法对比

最容易写出问题的写法，是图省事把思考过程拼成字符串存进 `content`：

```ts
// 反面写法：思考文本和正文混在一起，下一轮全量重传给模型
history.push({
  role: 'assistant',
  content: `<think>${reasoning}</think>\n${answer}`,
})
```

更稳妥的做法是在存储层保留 `reasoning` 供展示与导出，但在组装下一轮 HTTP 请求时做一次白名单投影（见 `stages/stage-00-llm-foundations/capstone/cli.ts`）：

```ts
// 存储层保留 reasoning 用于 UI 展示和 Markdown 导出
this.messages.push({
  role: 'assistant',
  content: answerText,
  ...(reasoningText ? { reasoning: reasoningText } : {}),
  createdAt: Date.now(),
})

// 组装下一轮 HTTP 请求时剥离 reasoning 与 createdAt，只发送规范协议字段
const requestMessages = this.messages.map((m) => ({
  role: m.role,
  content: m.content,
  ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
  ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
}))
```

这几行投影看起来平平无奇，却同时守住了两个边界：模型输入不被内部展示字段污染，本地历史和导出报告又没有丢失任何调试信息。

---

## 6. 动手实验与思考题

运行本讲配套实验：

```bash
pnpm stage0:ex1
```

观察英文散文、中文说明、TypeScript 代码和格式化 JSON 的字符/Token 密度差异，以及 `128K` 窗口随输入膨胀的占用条和无缓存单轮成本估算。

**思考题：**
1. 第 10 轮对话用户只发了 5 个字“继续”，为什么账单可能比第 1 轮贵一个量级？
2. 如果某个工具一次吐出 15,000 行构建日志，直接塞进 `messages` 会同时引发哪两个问题？
3. 把 `deepseek-reasoner` 的 `max_tokens` 设成 `200`，接口返回时最可能出现什么现象？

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

## 7. 前沿拓展与延伸阅读

1. **Reasoning Effort / Thinking Budget 弹性推理**：主流 API 普遍支持类似 `reasoning_effort: "low" | "medium" | "high"` 的旋钮。在 Agent 循环里，“判断要不要调 `read_file`”这类简单路由步骤用 `low` 甚至非推理模型，排查复杂并发问题时才切到 `high`，能在延迟、账单和准确率之间取得更好的平衡。
2. **动手挑战**：修改 `stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts`，读入仓库里某个真实文件（例如 `package.json` 或一篇长文档），打印它的 Token 估算值以及 `deepseek-chat` 和 `deepseek-reasoner` 的单次 Prefill 成本对比。
3. **下一讲**：[0.2 原生 HTTP、SSE 字节流与优雅取消](/stages/stage-00/02-http-sse-and-streaming)——不依赖第三方 SDK，亲手处理 TCP 任意拆包和 3 字节汉字跨包截断。
