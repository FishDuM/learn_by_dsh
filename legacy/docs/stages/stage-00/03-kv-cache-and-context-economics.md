# 0.3 KV Cache、Prefix Caching 与上下文经济学

> **本讲目标**：看懂 KV Cache 和 Prefix Caching 在显存里究竟复用了什么、算清每一次 Agent 多步调用的 TTFT 与美元成本、避开最容易击穿缓存的 5 个常见写法，并理解 `dsh` 为什么要把协议扩展字段严格放在 `messages` 之外。
>
> **配套实验**：`pnpm stage0:ex3`（源码位于 `stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts`）

---

## 1. 一行“贴心提示”，让月账单涨了 4 倍

某个团队上线了一个代码助手。单次试用感觉很顺，但跑了一个月拉账单时发现不对劲：日活不高，输入 Token 费用却高得离谱，而且多步工具循环越往后，首字等待时间（TTFT）越慢。

查到最后，问题出在构造 `System Prompt` 的一行代码上：

```ts
// 反模式：把秒级变化的时间戳放在 System Prompt 最开头
// 第 0 个 Block 只要变了 1 个字符，其后所有历史 Token 的 KV Cache 全部失效
const systemPrompt = `
当前系统时间：${new Date().toISOString()}
你是一位严谨的软件工程助手，请遵守以下 3000 字仓库规范……
`
```

改掉这一行之后，同样的调用量，输入成本掉下去一大截。为什么“在开头放个时间”会有这么大破坏力？答案在 Transformer 的 KV Cache 与推理引擎的块哈希机制里。

---

## 2. KV Cache 与 Prefix Caching 到底缓存了什么？

自回归生成每预测一个新 Token，都需要执行自注意力计算：新词要回头读取前面每一个历史词对应的 **Key（键向量）** 和 **Value（值向量）**。

如果把写长文打个比方：

- **没有 KV Cache**：写第 101 页下一个字时，把前 100 页重新通读一遍、重算一遍 K 和 V 笔记。每多吐一个字，工作量都跟着累加，根本没法做实时对话。
- **有单请求 KV Cache**：已经算过的历史 K/V 暂存在显存里，每次 Decode 只需要算新生成的这 1 个 Token 自己的 K/V，然后去读缓存的笔记。

**Prefix Caching（跨请求前缀缓存）** 则是把这件事往前再推了一步：如果两次不同的 HTTP 请求“从第 0 个 Token 开始连续完全一致”，推理集群可以直接复用上一轮（甚至其他用户）算完的 KV 矩阵，跳过整段前缀的 Prefill 计算。

以常见的参考计价为例（真实价格以各家官网为准）：

| 计费项（USD / 1M Tokens） | `deepseek-chat` | `deepseek-reasoner` | 对比基准 |
| :--- | ---: | ---: | :---: |
| 未命中缓存输入（Cache Miss） | \$0.27 | \$0.55 | 1.0x |
| 命中前缀缓存输入（Cache Hit） | \$0.07 | \$0.14 | 约 0.26x |
| 输出（Output） | \$1.10 | \$2.19 | — |

省下的不只是钱。对多步循环的 Agent 来说，跳过几万 Token 的 Prefill 重算，**TTFT** 会从几秒降到几百毫秒，交互体感差异非常明显。

![阶段 0：推理两阶段时间轴、KV Cache 前缀复用与 DSH 协议外置](/images/stage0-prefill-decode-timeline.svg)

---

## 3. 块对齐与链式哈希：为什么“开头改一个字”会雪崩？

现代推理引擎（如 vLLM、SGLang 等 PagedAttention 系实现）不会按单个 Token 去管显存碎片，而是把 Token 序列切成固定大小的块（**Block / Page**，常见如 `64 tokens / 块`），并对前缀做链式哈希：

```text
Block 0 [tokens 0..63]    -> Hash(block0)
Block 1 [tokens 64..127]  -> Hash(block0 + block1)
Block 2 [tokens 128..191] -> Hash(block0 + block1 + block2)
```

由于 Causal Attention 中后面的每个 Token 都依赖前面的全部历史：

- 只要 **Block 0**（比如 System Prompt 开头）改了 1 个标点，`Hash(block0)` 改变，紧接着 `Hash(block1)`、`Hash(block2)` 全部跟着改变——后面几万 Token 的缓存瞬间归零。
- 反过来，如果变化发生在**最末尾**（追加了一条新的用户消息或工具结果），前面所有完整块哈希都纹丝不动，只有尾巴上几十个新 Token 需要重新做 Prefill。

这也是阶段 0 `cost-analyzer.ts` 里专门模拟 `blockSize = 64` 向下取整的原因：

```ts
// 1. 计算两轮规范化消息串的最长公共前缀字符数（LCP）
const lcpChars = longestCommonPrefixLength(prevSerialized, currSerialized)
// 2. 估算公共前缀对应的 Token 数，并钳制在当前总输入 Token 上限内
const rawCached = estimateTokens(currSerialized.slice(0, lcpChars))
const capped = Math.min(rawCached, totalInputTokens)
// 3. 模拟 PagedAttention 64-token 块对齐粒度（不足一整块的尾部无法复用）
const alignedCached = blockSize > 1 ? Math.floor(capped / blockSize) * blockSize : capped
```

---

## 4. 击穿 Prefix Cache 的 5 个常见反模式

开发 Agent 时，只要踩到下面任意一条，命中率就很容易从 80%+ 跌到 0%～20%：

| # | 反模式 | 为什么失效 | 更稳妥的写法 |
| :---: | :--- | :--- | :--- |
| 1 | 把时间、随机数、用户名写进 System Prompt 开头 | Block 0 每轮都在变，后面全失配 | 静态规范放开头；时间、cwd 等动态信息追加到末尾 |
| 2 | 每轮打乱 `tools` 顺序或频繁增删工具定义 | 很多后端把 `tools` schema 序列化在前缀最前端 | 按工具名稳定排序，尽量保持会话内工具表稳定 |
| 3 | 原地覆盖历史里旧的 TODO 或状态消息 | 改了中间位置，该位置之后全部失配 | 用追加新快照替代原地修改旧消息 |
| 4 | 滑动窗口每轮删掉最早 1 条旧消息 | 每次删头都让整条前缀前移，几乎每轮 0% 命中 | 积累到高水位后做一次批量 Compaction，保住中间轮次的命中率 |
| 5 | 把键顺序不稳定的 `JSON.stringify(obj)` 直接拼进提示词 | `{a:1,b:2}` 与 `{b:2,a:1}` 字节序列不同 | 序列化前固定键顺序或使用稳定模板 |

关于第 4 条，值得多说一句。很多人直觉上觉得“每轮丢掉最早一条消息”最省 Token。但在有 Prefix Caching 的今天，滑窗删头往往是赔本买卖：你少传了 5% 的历史，却被迫为剩下 95% 的历史按全价（Miss）重算一遍。反倒是平时只管追加、等接近窗口水位再批量压缩一次，多数轮次都能吃到 ~2.6 折的命中价。

---

## 5. `dsh` 怎么在全链路保护前缀缓存？

贯穿整套 `dsh` 架构，你会反复看到三条保护 KV Cache 前缀的纪律：

1. **协议扩展彻底外置**：`dsh_plugin_packages`、`dsh_session_log` 以及 `x-deepseek-harness-session-id`、`x-deepseek-harness-compact`、`x-deepseek-harness-session-type` 这些 Harness 自身需要的元数据，**绝不塞进 `messages`、系统提示词或工具 schema**。它们既不会增加模型输入 Token，也绝不会因为插件清单变了或日志上传水位前移而弄脏 KV Cache 前缀。
2. **静态段与动态段分离**：`system-prompt` 模块把稳定的 `PromptSection` 与动态的 `PromptContext` 拆开管理；提示词变化时优先追加增量，而不是随手覆写第 0 号消息。
3. **每个核心模块都交代缓存影响**：从会话投影到工具装配，缓存成本始终是贯穿全书的一等架构约束。

---

## 6. 动手实验与思考题

运行对比实验脚本：

```bash
pnpm stage0:ex3
```

同一段 6 轮代码审查对话，方案 A 把时间戳塞在 System Prompt 开头，命中率停在 `0.0%`；方案 B 把静态 System 放最前、动态时间追加到末尾，从第 2 轮起命中率迅速抬升，累计输入费用明显下降。

**思考题：**
1. 跑完 `pnpm stage0:ex3`，记下方案 A 与方案 B 的总输入 Token、命中 Token 与费用差值。
2. 在 `dsh-chat-cli` 里执行 `/system <新内容>` 后，为什么程序要专门提示 `[缓存击穿]`？
3. 设计一个多租户客服系统时，10,000 个用户共用一份 4,000 Token 的产品手册，同时每个人有不同的 `user_id` 和会员等级。你会把这两部分内容分别放在请求的哪里？为什么？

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

## 7. 前沿拓展与延伸阅读

1. **Context Engineering（上下文工程）**：比起单纯琢磨措辞技巧，生产级 Agent 更接近在管理内存和 CPU 缓存——需要统筹 System 前缀、工具定义顺序、RAG 召回、历史压缩和溢写句柄的放置位置、生命周期与缓存命中率。
2. **动手挑战**：给 `stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts` 再加一个 **方案 C（每轮滑窗删除最早一条对话）**，跑出实际数据看看滑窗为什么往往比“只管追加 + 高水位批量压缩”更贵。
3. **下一讲**：[0.4 从聊天到行动：JSON Schema、Structured Outputs 与 Function Calling](/stages/stage-00/04-structured-output-and-function-calling)。
