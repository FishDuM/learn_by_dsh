# 0.3 2026 Agent 工程第一课：KV Cache、Prefix Caching 与上下文经济学

> **本讲目标**：用第一性原理彻底搞懂 **KV Cache** 和 **Prefix Caching（前缀缓存）**，学会算清每一次 Agent 调用的真实延迟（TTFT）与美元账单，识别并消灭 **击穿缓存的 5 大致命反模式**。你将会明白：为什么 `deepseek-harness` 要花那么大精力把提示词拆成“静态段落”与“动态运行时上下文”。
>
> **配套实验**：`pnpm stage0:ex3`（源码位于 `stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts`）

---

## 1. 一个真实故事：改了一行代码，月账单暴涨 4 倍

某团队上线了一个基于 ReAct 循环的代码助手。刚上线时大家觉得体验不错，可月底一看账单吓了一跳：每天才几百次用户提问，Token 费用却贵得离谱，而且多步工具循环越到后面首字延迟（TTFT）越慢。

排查了半天，罪魁祸首竟然只是他们在构造 `System Prompt` 时写的一句“贴心提示”：

```ts
// ❌ 价值数万美元的一行 bug：每一秒都在击穿整个前缀缓存！
// 第 0 个 Block 的哈希只要变了 1 个字符，其后所有历史 Token 的 KV Cache 都会连锁失效
const systemPrompt = `
当前系统时间：${new Date().toISOString()}
你是一位严谨的软件工程助手，请遵守以下 3000 字仓库规范……
`
```

为什么仅仅在开头放了一个每秒变化的时间戳，就能让成本暴涨 4 倍、延迟翻倍？答案就藏在 Transformer 的 **KV Cache** 物理机制里。

---

## 2. 通俗图解：KV Cache 到底缓存了什么？

在上一讲中我们知道，模型每次预测新 Token 都要执行 **自注意力（Self-Attention）** 计算——当前新词要回头“看”前面所有历史词，需要用到每一个历史词对应的 **Key（键向量）** 和 **Value（值向量）**。

请想象你正在写一本 100 页的小说（自回归生成）：
- **没有 KV Cache**：每当你准备写第 101 页的下一个字时，你把前 100 页从第 1 个字开始**重新精读一遍、重新做一遍笔记（K 和 V 矩阵）**。写 100 个字要做 $1+2+3+\dots+100 = 5050$ 次阅读，慢到无法忍受！
- **有 KV Cache（单次请求内）**：GPU 把已经算过的每个历史 Token 的 K 和 V 矩阵暂存在显存里；写下一个字时，只需算这 1 个新字自己的 K 和 V，再直接翻看之前的笔记即可！

而 **Prefix Caching（跨请求前缀缓存 / Prompt Caching）** 更进一步：
> **只要两次不同的 HTTP 请求，“从第 0 个 Token 开始连续完全一致”，推理集群就能把上一轮（甚至其他用户）已经算完的那一整段前缀的 KV 矩阵直接从内存/显存里复用来跳过 Prefill 计算！**

看看这带来的巨大红利（以常见 2026 参考计价为例，具体以各官网实时价格为准）：

| 计费项（USD / 1M Tokens） | `deepseek-chat` | `deepseek-reasoner` | 折扣幅度 |
| :--- | ---: | ---: | :---: |
| 未命中缓存输入（Cache Miss） | \$0.27 | \$0.55 | 基准 |
| **命中前缀缓存输入（Cache Hit）** | **\$0.07** | **\$0.14** | **直降 ~74%！** |
| 输出（Output） | \$1.10 | \$2.19 | — |

不仅省钱，而且因为**直接跳过了大段前缀的 Prefill 算力**，你的 **TTFT（Time To First Token，首字响应延迟）** 会从几秒骤降到几百毫秒——对多步循环的 AI Agent 来说，这是**体验和成本的双重质变！**

---

## 3. 为什么 Prefix Caching 如此“娇气”？—— 块对齐与雪崩失效

真实 GPU 推理引擎（如 vLLM、SGLang 以及各大云厂商后台）为了高效管理显存，通常把 Token 序列切成一个个固定大小的块（**Block / Page**，常见如 **64 tokens / 块**，即 PagedAttention）：

```text
Block 0 [tokens 0..63]   -> Hash(block0)
Block 1 [tokens 64..127] -> Hash(block0 + block1)
Block 2 [tokens 128..191]-> Hash(block0 + block1 + block2)
```

请注意这个**链式哈希**！因为每个位置的注意力向量不仅取决于它自己，还**因果依赖它前面出现过的所有 Token**（Causal Attention）：

- **第 0 块（System Prompt 开头）变了 1 个标点符号**：`Hash(block0)` 改变 → `Hash(block1)` 改变 → `Hash(block2)` 改变 → **后面的 50,000 个历史 Token 缓存全部雪崩失效！命中率 = 0%！**
- **变化发生在最末尾（追加了一条新用户消息）**：前面 49,500 个 Token 的所有完整 Block 哈希完全不变 → **49,472 tokens 直接命中缓存，只需要为末尾几十个新 Token 做 Prefill！**

这就是我们在阶段 0 的 `stages/stage-00-llm-foundations/capstone/cost-analyzer.ts` 中专门模拟 `blockSize = 64` 向下取整的原因：

```ts
// 1. 计算两轮规范化消息串的最长公共前缀字符数（LCP）
const lcpChars = longestCommonPrefixLength(prevSerialized, currSerialized)
// 2. 估算公共前缀对应的 Token 数，并钳制在当前总输入 Token 上限内
const rawCached = estimateTokens(currSerialized.slice(0, lcpChars))
const capped = Math.min(rawCached, totalInputTokens)
// 3. 模拟真实 GPU 推理引擎的 PagedAttention 64-token 块对齐粒度（不足一整块的尾部无法复用）
const alignedCached = blockSize > 1 ? Math.floor(capped / blockSize) * blockSize : capped
```

---

## 4. 击穿 Prefix Cache 的 5 大致命反模式（自查清单）

在开发 AI Agent 时，只要踩中以下任意一条，你的缓存命中率就会从 85% 暴跌到 0%～20%：

| # | 致命反模式 | 为什么击穿缓存 | 正确工程姿势 |
| :---: | :--- | :--- | :--- |
| 1 | **把动态时间/随机数/用户名写进 System Prompt 开头** | 第 0 个 Block 每秒都在变，后续全军覆没 | 静态规范放开头；时间、目录、环境变量放**最末尾**作为动态上下文追加 |
| 2 | **每次请求动态打乱 `tools` 数组顺序或增删工具定义** | 很多后端把 `tools` Schema 序列化在最前面（System 区域） | 严格按名称字典序排序工具；宁可保留稳定的工具定义，也别每轮反复增删 |
| 3 | **每一轮都把历史里旧的 `TODO` 或旧状态就地覆盖修改** | 修改了历史中间位置，该位置之后全部失配 | 用“**追加新快照**”替代“原地修改旧消息”，直到触发压缩才一次性替换 |
| 4 | **无节制地做滑动窗口截断（每轮删掉最早 1 条）** | 每轮第 1 条一删，整个前缀整体前移一位 → **每轮 0% 命中！** | 宁可积累到高水位（如 80% 窗口）一次性做批量 **Compaction 压缩**，保住中间数十轮的高命中率！ |
| 5 | **把 `JSON.stringify(obj)` 的非确定性键顺序直接拼入提示词** | `{a:1, b:2}` 与 `{b:2, a:1}` 字符串不同 | 序列化前固定字段顺序或使用稳定规范化模板 |

> [!IMPORTANT]
> **请特别记住第 4 条！**
> 很多人以为“滑动窗口（每轮丢掉最早一条旧消息）”最省 Token。**在有 Prefix Caching 的 2026 年，这是彻头彻尾的反直觉错误！**
> 滑动窗口每轮都在改变前缀起点，导致你为剩下的 95% 历史每一轮都按**全价（Cache Miss）**付费；而批量压缩策略在 90% 的轮次里都享受**2.5 折（Cache Hit）**，实际总账单反而便宜得多！

---

## 5. 亲眼看看实验数据：方案 A vs 方案 B

立刻运行本讲实验脚本：

```bash
pnpm stage0:ex3
```

你会看到完全相同的 6 轮 Agent 对话，仅仅因为动态时间放的位置不同：
- **方案 A（动态时间在 System Prompt 开头）**：6 轮缓存命中率 **0.0%**，每一轮都要重新为庞大的 System 规范和历史全价买单。
- **方案 B（静态 System 放最前，动态时间放末尾）**：从第 2 轮起命中率一路飙升至 **80%+**，总输入费用断崖式下降！

---

## 6. 对照 `deepseek-harness` 官方源码看极致 KV Cache 意识

打开 `reference/deepseek-harness/packages/core/agent-loop/README.zh.md`，你会看到专门有一个小节叫 **`KV Cache 影响`**！每一份 `dsh` 核心包的 README 末尾都强制要求说明自己的设计对 KV Cache 的影响：
- `system-prompt` 包把稳定的 `PromptSection` 与动态的 `PromptContext` 严格拆开；
- 提示词段落发生变化时，默认采取**追加 `system/message` 增量**的方式保留此前消息位置，而不是粗暴改写第 0 号头节点；
- 工具集合在历史中途变化时，通过 `developer/message` 记录增量添加/移除，而不是把整个请求头改得面目全非！

**这就是顶级开源框架与普通玩具项目的分水岭：每一处架构抽象，都对齐了底层硬件的真实算力与金钱成本。**

---

## 7. 动手实验与思考题

1. 运行 `pnpm stage0:ex3`，记录方案 A 和方案 B 的总输入费用和命中率差异。
2. 思考：为什么在 `dsh-chat-cli` 的 `/system <新内容>` 命令里，修改一次 System Prompt 会特意在终端里给你弹出红色的 `[⚠️ 缓存击穿]` 警告？
3. 假设你正在设计一个多租户 AI 客服产品，10,000 个用户共用一份 4,000 token 的公司产品手册知识库，同时每个用户有自己的 `user_id` 和会员等级。你会把“产品手册”和“用户信息”分别放在请求的什么位置？为什么？

---

<!-- BEGIN FULL-SOURCE:stage0-ex3 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 0-3：Prefix Cache 命中 vs 击穿对比实验

完整文件：`stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts`

```ts
/**
 * 示例 0-3：KV Cache / Prefix Caching 经济学对比实验
 *
 * 运行：pnpm stage0:ex3
 *
 * 实验目的：
 * 对比两种看起来几乎一样的写法在 6 轮 Agent 对话中的真实缓存命中率与账单差异：
 * - 方案 A（反模式）：把每秒变化的当前时间写进 System Prompt 开头 -> 每轮第 0 块哈希改变，命中率 0.0%；
 * - 方案 B（正确姿势）：静态 System 固定在最前，动态时间附加到末尾用户消息 -> 从第 2 轮起命中率飙升，费用大幅下降。
 */

import { analyzePrefixCache, getPricing } from '../capstone/cost-analyzer.ts'
import type { ChatMessage } from '../capstone/types.ts'

// 使用 deepseek-chat 参考计价（Cache Miss $0.27/M vs Cache Hit $0.07/M，相差近 4 倍）
const pricing = getPricing('deepseek-chat')
// 重复 24 次模拟真实生产环境中动辄上千 Token 的静态规则/工具规范前缀
const longSystemRules =
  '你是严谨的代码工程助手。遵循最小改动原则，先阅读上下文再给出修改方案，所有命令必须确保安全且可回滚。'.repeat(24)

// 模拟一段 6 步连续的代码审查 Agent 工作流
const turns = [
  '第一步：帮我分析项目目录结构',
  '第二步：定位 SSE 解析器的核心函数',
  '第三步：检查中文 UTF-8 跨包处理是否安全',
  '第四步：给 analyzePrefixCache 补充块对齐说明',
  '第五步：汇总本轮审查发现的风险点',
  '第六步：输出最终改进清单',
]

/**
 * 跑完一轮 6 步对话并打印逐轮输入 Token、64-token 块对齐命中数、命中率与累计节省金额。
 *
 * @param label 实验场景标题
 * @param dynamicInSystemHeader 为 `true` 时模拟把动态时间塞进 System Prompt 开头的反模式
 */
function runScenario(label: string, dynamicInSystemHeader: boolean): void {
  // prev 保存上一轮发出的消息快照，用于跨轮 LCP 前缀对比
  let prev: ChatMessage[] = []
  let totalIn = 0
  let totalHit = 0
  let totalCost = 0
  let totalSaved = 0

  console.log(`\n=== ${label} ===`)
  console.log('轮次 | 输入Token | 命中Token | 命中率 | 本轮输入费 | 累计节省')
  console.log('-----|-----------|-----------|--------|------------|----------')

  const history: ChatMessage[] = []
  for (let i = 0; i < turns.length; i++) {
    // 1. 构造本轮动态时间戳：根据开关决定它落在前缀起点（毁缓存）还是消息末尾（保缓存）
    const fakeTime = `2026-12-26 21:00:0${i}`
    const systemText = dynamicInSystemHeader ? `[时间: ${fakeTime}] ${longSystemRules}` : longSystemRules
    const userText = dynamicInSystemHeader ? turns[i]! : `${turns[i]!}\n<runtime-time>${fakeTime}</runtime-time>`

    if (history.length === 0) {
      history.push({ role: 'system', content: systemText })
    } else if (dynamicInSystemHeader) {
      // 反模式：每轮都在开头改时间，导致第 0 个 64-token block 哈希变化，整段历史缓存雪崩！
      history[0] = { role: 'system', content: systemText }
    }
    history.push({ role: 'user', content: userText })

    // 2. 分析本轮相对上一轮的缓存命中情况，并浅拷贝当前请求作为下一轮基准
    const res = analyzePrefixCache(prev, history, pricing)
    prev = history.map((m) => ({ ...m }))

    // 3. 模拟模型回复并追加到历史（下一轮将连同这段回复一起被纳入前缀）
    history.push({ role: 'assistant', content: `已完成：${turns[i]}。相关分析结论已记录。`.repeat(3) })

    // 4. 累加全周期统计并打印当前轮次表格行
    totalIn += res.totalInputTokens
    totalHit += res.cachedTokens
    totalCost += res.inputCostWithCache
    totalSaved += res.savedUsd

    console.log(
      `  ${i + 1}  | ${String(res.totalInputTokens).padStart(9)} | ${String(res.cachedTokens).padStart(9)} | ${(res.cacheHitRate * 100).toFixed(1).padStart(5)}% | \$${res.inputCostWithCache.toFixed(6)} | \$${totalSaved.toFixed(6)}`,
    )
  }

  console.log(`合计: 输入=${totalIn} | 命中=${totalHit} (${((totalHit / totalIn) * 100).toFixed(1)}%) | 总费用=\$${totalCost.toFixed(6)} | 省下=\$${totalSaved.toFixed(6)}`)
}

// 执行两组对照实验：预期方案 A 总命中率 0.0%，方案 B 显著节省输入费用
runScenario('❌ 方案 A（反模式：把动态时间写进 System Prompt 开头）', true)
runScenario('✅ 方案 B（正确姿势：静态 System 放最前，动态时间放末尾）', false)
```

#### 配套核心模块：cost-analyzer.ts（Token 估算 + 64-token 块对齐 LCP 缓存分析器）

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

<!-- END FULL-SOURCE:stage0-ex3 -->

---

## 8. 2026 前沿拓展实验室

1. **Context Engineering（上下文工程）**：2025～2026 年，工程界最核心的范式已经从单纯的 Prompt Engineering（措辞技巧）升级为 **Context Engineering**——如何像操作系统管理内存和 CPU 缓存一样，精细规划 System 前缀、工具定义、RAG 召回、历史压缩与溢写句柄的位置、生命周期与命中率！
2. **动手挑战**：修改 `stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts`，再加入一个 **方案 C（每轮滑窗删除最早一条对话）**，用真实数据验证“滑窗为什么比追加+批量压缩更贵”！
3. **下一讲预告**：**[0.4 从聊天到行动：JSON Schema、Structured Outputs 与 Function Calling](/stages/stage-00/04-structured-output-and-function-calling)**——打通大模型与真实软件世界交互的最后一公里！
