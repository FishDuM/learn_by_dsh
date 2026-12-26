# 第 2 章：大模型是怎么炼成的——BPE、MTP、FP8 量化与 DualPipe 预训练

上一章我们掀开了大模型黑盒，看清了它在单次前向推理里怎么用 MLA 省显存、用 MoE 省算力。但是刚初始化出来的神经网络就像一块白板，里面的几千亿个浮点数全是随机噪音。**预训练（Pre-training）** 要做的事，就是喂给它十几万亿个词（token），让它通过“不断猜下一个词”，自己从人类积累的文本里压缩出语言规律、代码结构和世界知识。

这一章我们沿着真实工程流水线，拆解预训练最核心的五个模块：BPE 分词、交叉熵与困惑度、MTP 多词元预测、FP8 块级混合精度量化，以及在 2048 张 H800 显卡上跑完 14.8T tokens 的 DualPipe 双向流水线与 Chinchilla 算力账本。

![预训练全景：BPE、FP8 块级量化、DualPipe 与 MTP](/images/llm-pretraining-dualpipe-fp8-mtp.svg)

## 把人类语言变成数字：BPE 分词器从零推导

计算机不认识汉字和英文单词，它只认识整数 ID。最粗暴的办法是按“单个字符”切分，但一句话会变得巨长，注意力计算量爆炸；另一个极端是按“整个单词”切分，但词表会无限膨胀，稍微遇到个拼写错误或新造词（比如 `deepseek`）就变成了未知词 `<UNK>`。

现代大模型普遍采用 **BPE（Byte Pair Encoding，字节对编码）**，它是压缩算法出身，思路非常直观：**从基础字符开始，每次找出语料里最常肩并肩出现的相邻两个片段，把它们粘成一个新词。**

### 先用手算 3 步 BPE 合并

假设我们的语料只有 `ababa ab` 这几个字母（先不看空格），初始字符表是 `{a: 0, b: 1}`，序列是 `[0, 1, 0, 1, 0, 0, 1]`：

1. **数相邻 pair 频次**：`(a, b)` 出现了 3 次，`(b, a)` 出现了 2 次，`(a, a)` 出现了 1 次。
2. **合并最高频 pair**：把最常见的 `(a, b)` 合并成新 token `ab`，分配新 ID `2`。
3. **重写序列**：原序列瞬间从 7 个字符缩成 `[2, 2, 0, 2]`，只剩 4 个 token！

真实工业级分词器（如 DeepSeek 约 128K 大小的词表）就是把这个简单循环跑了十几万轮，最终把高频英文词根、常见中文双字词、代码缩进都压成了单个 token，既不会爆词表，也不会把句子切得过碎。

在 `stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts` 中，`trainMiniBpe`、`encodeBpe`、`decodeBpe` 完整实现了训练、按序重放合并规则编码、以及无损还原解码（Round-Trip Decode）。编码时有一条铁律：**必须严格按照训练时记录的合并顺序依次重放规则**，否则同一句话可能会被切成不同的 ID 序列，模型就懵了。

## 衡量模型有多懵：交叉熵损失、困惑度与 MTP

切好 token 之后，预训练的任务朴素到让人发笑：把前 `t` 个词喂给模型，让模型输出词表里每一个候选词的原始打分（logits），经过 Softmax 变成概率分布，然后**看正确答案被分到了多少概率**。

### 先用 3 个数字算清交叉熵和困惑度

假设词表只有 4 个词 `["猫", "狗", "鱼", "车"]`，当前正确答案是第 0 个词“猫”（下标 `0`）。

- **情况 A（瞎猜）**：模型给 4 个词的概率都是 `[0.25, 0.25, 0.25, 0.25]`。取自然对数再加负号：
  - 交叉熵损失：$L = -\ln(0.25) \approx 1.3863$
  - 困惑度（Perplexity）：$\text{PPL} = e^{1.3863} = 4.0$ —— 直观含义是：**模型平均在 4 个同样靠谱的词里拿不定主意！**
- **情况 B（学聪明了）**：模型给的概率是 `[0.80, 0.10, 0.05, 0.05]`。
  - 交叉熵损失：$L = -\ln(0.80) \approx 0.2231$
  - 困惑度：$\text{PPL} = e^{0.2231} \approx 1.25$ —— 犹豫度从 4 降到了 1.25！

写成标准公式，单步交叉熵损失与困惑度就是：

$$\mathcal{L}_{\text{CE}} = -\ln p(y_t \mid x_{<t}), \qquad \operatorname{PPL} = \exp(\mathcal{L}_{\text{CE}})$$

DeepSeek-V3 在预训练目标上更进一步，引入了 **MTP（Multi-Token Prediction，多词元预测）**。传统模型每一步只盯着紧挨着的下一个词（Next-Token Prediction），而 MTP 在主干网络顶上多挂了轻量级的预测头，要求模型同时预测未来第 2 个、第 3 个词：

$$\mathcal{L}_{\text{total}} = \mathcal{L}_{\text{next}} + \lambda \cdot \frac{1}{D} \sum_{k=1}^{D} \mathcal{L}_{\text{future}, k}$$

这么做一举两得：第一，强迫模型在当前位置就提前做更长远的语义规划，显著提升了预训练的数据利用效率；第二，训练好的 MTP 预测头在推理阶段还能直接客串“投机解码（Speculative Decoding）”的草稿器，一次并行吐出多个候选词再批量校验，让生成速度大幅提升。

## 把显存和算力榨干：FP8 细粒度块级量化

在 2048 张 H800 显卡上训练 671B 参数的模型，如果全用 `BF16`（16 位浮点数）做矩阵乘法，算力和显存带宽根本扛不住。DeepSeek-V3 成为业界最早在大规模开源旗舰模型上跑通 **FP8 混合精度训练** 的里程碑之一——`FP8 E4M3`（1 位符号、4 位指数、3 位尾数）只占 1 个字节，理论算力直接翻倍，显存占用减半。

但 FP8 有一个致命弱点：**它的动态范围小、精度粗糙（最大可表示正数是 `448`）**。一旦激活值里出现几个极端的“离群值（Outlier）”，就会把普通小数全部压成 0。

### 用 3 个数字看懂为什么 Per-Tensor 会翻车

假设一条激活向量里有 3 个数：`[0.10, -0.08, 280.0]`。

- 如果做 **整张量量化（Per-Tensor Scaling）**，为了把 `280.0` 塞进 `[-448, 448]`，我们必须把缩放因子定为 `scale = 280 / 448 = 0.625`。
- 接下来计算量化前的缩放值：`0.10 / 0.625 = 0.16`，`-0.08 / 0.625 = -0.128`。在粗糙的 FP8 格点里，这些微小信号很容易被大幅舍入甚至直接吞没！
- 换成 DeepSeek-V3 的 **细粒度块级量化（Block-Wise / Tile-Wise Scaling）**：把激活值按 **`1 × 128` tile** 切块、把权重按 **`128 × 128` block** 切块，每一小块单独计算自己的 `scale`，离群值就被关进了自己的“隔离间”里，绝不会污染隔壁块里的正常小数。

此外，FP8 硬件累加器（Tensor Core）在连续做几千次乘法累加时仍会产生精度漂移，所以 DeepSeek-V3 采用 **WGRAD / 累加回高精度**：先在 Tensor Core 里用 FP8 快速做一批小步累加（例如每隔 `N_C = 128` 项），就立刻搬回 **FP32 CUDA Core** 里做高精度累加。用微小的调度开销，换取了和 BF16 几乎一模一样的训练 Loss 曲线。

在 `stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts` 中，`quantizeFp8PerTensor` 与 `quantizeFp8BlockWise` 用 E4M3 非均匀 3-bit 尾数舍入模拟了这一机制，你可以亲手把离群值和块大小改来改去，观察误差变化。

## 2048 张 H800 上的交响乐：DualPipe、Chinchilla 与 YaRN

当模型大到单张显卡根本装不下时，就必须把模型切到两千多张显卡上并行训练。这时候最大的敌人不再是计算慢，而是 **流水线气泡（Pipeline Bubble）**——某张卡算完了，却得干等着跨机房通信把下一批激活值或梯度传过来。

DeepSeek-V3 设计了 **DualPipe 双向流水线并行算法**：

- **双向同时进料**：不再只从第 0 层往第 60 层单向推进，而是同时从流水线的两端注入微批次（micro-batch），让前向计算和反向传播的通信窗口**完全重叠**在一起。
- **算力与通信几乎零气泡**：前向计算（Forward）和反向传播（Backward）中的通信耗时，几乎全部藏在了隔壁微批次的矩阵乘法背后，让 2048 张 H800 GPU 跑出了惊人的集群利用率。
- **官方实测成本**：DeepSeek-V3 在 2048 张 H800 上吃完了 **14.8T（14.8 万亿）tokens** 的预训练语料，总耗时仅 **2.788M（278.8 万）GPU hours**，训练过程零次无法恢复的 Loss Spike，零次大规模回滚。

再来看 **Chinchilla 缩放定律（Scaling Law）** 的直觉公式：对于一个有 $N$ 个参数的大模型，吃下 $D$ 个 token，前向传播大约需要 $2ND$ 次浮点运算，反向传播大约需要 $4ND$ 次，总训练算力近似为：

$$C \approx 6 N D$$

经典 Chinchilla 研究指出，对于全参 Dense 模型，算力最划算的比例大约是 **每个参数分配 20 个 token**（$D \approx 20N$）。但对 MoE 模型来说，决定每步 FLOPs 的是 **激活参数量 $N_{\text{active}}$**，而不是总参数量 $N_{\text{total}}$！我们来算 DeepSeek-V3 的账本：

- 如果按 `671B` 全参 Dense 模型硬训 `14.8T` tokens：`6 × 671e9 × 14.8e12 ≈ 5.96e25 FLOPs`（100% 算力）。
- 按 DeepSeekMoE 实际 `37B` 激活参数训练：`6 × 37e9 × 14.8e12 ≈ 3.29e24 FLOPs`，**只花了全参 Dense 的 `5.51%` 算力**，省下了超过 94% 的训练算力！

最后，预训练阶段通常先在 `4K` 长度上高速狂奔，快收尾时再用 **YaRN（Yet another RoPE extensioN）** 把上下文长度从 `4K` 一路拉长到 `32K` 再到 `128K`。YaRN 的直觉很像调整时钟指针：高频维度（负责看相邻几个词的细节）保持原速不拉伸，低频维度（负责看几万字前的远距离关系）按比例放慢旋转速度，这样模型不需要重头训练，就能平稳适应超长文档。

## 动手实验与思考题

运行第 2 章配套的实验脚本：

```bash
pnpm llm:ex2
```

你会看到以下真实结果：

- **Mini BPE**：对 `"deepseek attention"`（18 个原始字符）执行 10 轮合并后，编码长度压缩到了 **`8` 个 token**，且 `decodeBpe` 100% 无损还原为原文（`匹配=true`）。
- **Cross-Entropy / PPL / MTP**：预测 logits `[2.5, 0.3, -0.8, 0.1]` 且目标为下标 `0` 时，`Cross-Entropy = 0.2138`、`PPL = 1.238`，加入两个未来词损失并按 `λ = 0.3` 加权后，`MTP 加权总损失 = 0.2924`。
- **FP8 E4M3 量化对比**：在含 `280` 与 `-240` 离群值的 256 维激活向量上，Per-Tensor（1 个缩放因子）的最大误差为 `0.0195`，而 Block-Wise（`block=64`，4 个独立缩放因子）的最大误差降到了 `0.0189`。
- **Chinchilla 算力对比**：14.8T tokens 下，`671B` Dense 估算 **`5.96e+25` FLOPs**，而 `37B` 激活参数的 DeepSeek MoE 仅需 **`3.29e+24` FLOPs**（占 Dense 的 **`5.51%`**）。

**思考题：**
1. 如果你把 `02-bpe-pretrain-fp8-mtp.ts` 里的 `activations` 中正常小数缩小 100 倍（改成 `0.004` 量级），同时保留 `280` 的离群值，Per-Tensor 与 Block-Wise 的 MSE 差距会怎么变化？为什么？
2. 为什么 MTP 在推理阶段还能加速解码？如果预测头猜错了一个未来词，系统应该怎么保证输出分布和原模型严格一致？
3. 用 Chinchilla 公式 $C \approx 6ND$ 算一算：为什么在 DeepSeek-V3 里，“训练总 token 与激活参数比”高达 `400`（远大于经典的 `20`）依然非常划算？

<!-- BEGIN FULL-SOURCE:llm-ex2-pretrain -->

### 完整可运行源码（BPE、交叉熵、MTP 与 FP8 分块量化）

#### 示例 LLM-2：BPE 分词、FP8 分块量化与 MTP 损失

完整文件：`stages/llm-training-lab/examples/02-bpe-pretrain-fp8-mtp.ts`

```ts
/**
 * 独立示例 2：Mini BPE 分词、交叉熵 / PPL / MTP、FP8 块级量化与 Chinchilla 算力
 * 运行方式：npx tsx stages/llm-training-lab/examples/02-bpe-pretrain-fp8-mtp.ts
 */

import { runPretrainLab } from '../capstone/demo.ts'

runPretrainLab()
```

#### 配套核心模块：pretrain-bpe-fp8.ts

完整文件：`stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts`

```ts
/**
 * 预训练核心实验室：Mini BPE 分词器、交叉熵 / 困惑度 / MTP 多词元预测、
 * FP8 细粒度块级量化、以及 Chinchilla 算力缩放定律（Dense vs MoE）
 *
 * 全部采用零依赖纯 TypeScript 实现，数值直观、可复现，适合大一新生逐行调试。
 */

import { softmax } from './attention-mla-moe.ts'

// ==================== Mini BPE 分词器 ====================

export interface BpeMergeRule {
  /** 被合并的左 token id */
  left: number
  /** 被合并的右 token id */
  right: number
  /** 合并后生成的新 token id */
  mergedId: number
  /** 合并后的可读字符串（仅用于教学打印） */
  mergedText: string
}

export interface MiniBpeModel {
  /** 词表：id -> 字符串片段 */
  idToToken: string[]
  /** 反向映射：单字符 -> 基础 id */
  charToId: Record<string, number>
  /** 按训练顺序排列的合并规则（编码时必须严格按顺序重放） */
  merges: BpeMergeRule[]
}

/**
 * 统计当前 token 序列中所有相邻 pair 的出现频次
 */
function countPairs(ids: readonly number[]): Map<string, { left: number; right: number; count: number }> {
  const counts = new Map<string, { left: number; right: number; count: number }>()
  for (let i = 0; i < ids.length - 1; i++) {
    const left = ids[i]!
    const right = ids[i + 1]!
    const key = `${left},${right}`
    const existing = counts.get(key)
    if (existing) {
      existing.count += 1
    } else {
      counts.set(key, { left, right, count: 1 })
    }
  }
  return counts
}

/**
 * 在 token 序列中把所有不重叠的 (left, right) 替换为 mergedId
 */
function applyMergeRule(ids: readonly number[], left: number, right: number, mergedId: number): number[] {
  const out: number[] = []
  let i = 0
  while (i < ids.length) {
    if (i < ids.length - 1 && ids[i] === left && ids[i + 1] === right) {
      out.push(mergedId)
      i += 2
    } else {
      out.push(ids[i]!)
      i += 1
    }
  }
  return out
}

/**
 * 训练一个迷你版 BPE（Byte Pair Encoding）分词器：
 * 1. 先把语料中出现的每个唯一字符加入基础词表；
 * 2. 重复 numMerges 轮：找当前最频繁出现的相邻 pair，合并为一个新 token 并记录规则。
 */
export function trainMiniBpe(corpus: string, numMerges: number): MiniBpeModel {
  const idToToken: string[] = []
  const charToId: Record<string, number> = {}

  const chars = Array.from(corpus)
  for (const ch of chars) {
    if (charToId[ch] === undefined) {
      charToId[ch] = idToToken.length
      idToToken.push(ch)
    }
  }

  let ids = chars.map((ch) => charToId[ch]!)
  const merges: BpeMergeRule[] = []

  for (let step = 0; step < numMerges; step++) {
    const counts = countPairs(ids)
    let best: { left: number; right: number; count: number } | undefined
    for (const candidate of counts.values()) {
      if (candidate.count < 2) continue
      if (
        !best ||
        candidate.count > best.count ||
        (candidate.count === best.count &&
          (candidate.left < best.left || (candidate.left === best.left && candidate.right < best.right)))
      ) {
        best = candidate
      }
    }
    // 没有出现次数 >= 2 的 pair，提前结束合并
    if (!best) break

    const mergedId = idToToken.length
    const mergedText = `${idToToken[best.left]!}${idToToken[best.right]!}`
    idToToken.push(mergedText)
    merges.push({ left: best.left, right: best.right, mergedId, mergedText })
    ids = applyMergeRule(ids, best.left, best.right, mergedId)
  }

  return { idToToken, charToId, merges }
}

/**
 * 使用训练好的 BPE 模型把文本编码为 token ID 列表。
 * 如果遇到词表中未见过的字符，会动态抛错或按教学约定提示用户。
 */
export function encodeBpe(text: string, model: MiniBpeModel): number[] {
  const chars = Array.from(text)
  let ids = chars.map((ch) => {
    const id = model.charToId[ch]
    if (id === undefined) {
      throw new Error(`遇到训练语料中未出现的字符: "${ch}"`)
    }
    return id
  })

  for (const rule of model.merges) {
    ids = applyMergeRule(ids, rule.left, rule.right, rule.mergedId)
  }
  return ids
}

/**
 * 将 token ID 列表无损还原为原始字符串（Round-Trip Decode）。
 */
export function decodeBpe(ids: readonly number[], model: MiniBpeModel): string {
  return ids
    .map((id) => {
      const tok = model.idToToken[id]
      if (tok === undefined) {
        throw new Error(`无效的 token id: ${id}`)
      }
      return tok
    })
    .join('')
}

// ==================== 交叉熵损失、困惑度与 MTP ====================

/**
 * 单步交叉熵损失：L = -ln(softmax(logits)[targetIndex])
 * 越确定正确答案，概率越接近 1，Loss 越接近 0。
 */
export function crossEntropyLoss(logits: readonly number[], targetIndex: number): number {
  if (targetIndex < 0 || targetIndex >= logits.length) {
    throw new Error(`目标下标 targetIndex(${targetIndex}) 越界`)
  }
  const probs = softmax(logits)
  const p = Math.max(probs[targetIndex]!, 1e-12)
  return -Math.log(p)
}

/**
 * 困惑度（Perplexity）：PPL = exp(loss)
 * 直觉：模型在每个位置平均在“几个等概率候选词”之间犹豫。
 */
export function perplexity(loss: number): number {
  return Math.exp(loss)
}

/**
 * Multi-Token Prediction (MTP) 多词元预测加权损失（DeepSeek-V3 核心预训练目标之一）：
 *   L_total = L_next + lambdaWeight * mean(L_future_1, L_future_2, ...)
 * 通过强迫模型同时预测未来第 2、3 个 token，让表征规划能力更强，并可用于投机解码加速。
 */
export function computeMtpLoss(
  nextTokenLoss: number,
  futureTokenLosses: readonly number[],
  lambdaWeight: number,
): number {
  if (futureTokenLosses.length === 0) {
    return nextTokenLoss
  }
  const futureMean = futureTokenLosses.reduce((acc, v) => acc + v, 0) / futureTokenLosses.length
  return nextTokenLoss + lambdaWeight * futureMean
}

// ==================== FP8 E4M3 量化仿真 ====================

/** FP8 E4M3 格式最大可表示正数 */
const FP8_E4M3_MAX = 448

export interface Fp8QuantResult {
  /** 量化后的整数格点值（模拟 E4M3 有限精度） */
  quantized: number[]
  /** 反量化回来的近似浮点数 */
  dequantized: number[]
  /** 每个元素所属缩放因子（Per-Tensor 只有 1 个，Block-Wise 每块 1 个） */
  scales: number[]
  /** 量化均方误差 MSE（越低说明精度保留越好） */
  mse: number
  /** 最大绝对误差 */
  maxAbsError: number
}

/**
 * 模拟 E4M3 的非均匀 3-bit 尾数近似舍入：
 * 给定缩放后落入 [-448, 448] 的数值，按其指数区间把尾数量化到 8 个离散刻度。
 */
function roundToFp8E4M3(val: number): number {
  if (val === 0) return 0
  const sign = val < 0 ? -1 : 1
  const abs = Math.min(Math.abs(val), FP8_E4M3_MAX)
  // 用二进制指数分段，3-bit 尾数意味着步长是 2^(exp - 3)
  const exp = Math.floor(Math.log2(abs))
  const clampedExp = Math.max(-6, Math.min(8, exp))
  const step = Math.pow(2, clampedExp - 3)
  const rounded = Math.round(abs / step) * step
  return sign * Math.min(rounded, FP8_E4M3_MAX)
}

function summarizeQuantError(original: readonly number[], dequantized: readonly number[]): {
  mse: number
  maxAbsError: number
} {
  if (original.length === 0) return { mse: 0, maxAbsError: 0 }
  let sqErr = 0
  let maxErr = 0
  for (let i = 0; i < original.length; i++) {
    const err = Math.abs(original[i]! - dequantized[i]!)
    sqErr += err * err
    if (err > maxErr) maxErr = err
  }
  return { mse: sqErr / original.length, maxAbsError: maxErr }
}

/**
 * 整张量 FP8 量化（Per-Tensor Scaling）：
 * 缺点：只要数组里有一个超大离群值（outlier，例如 300.0），
 * 整张量的缩放因子就会被拉大，其他普通小数（例如 0.05）全部被压扁成 0。
 */
export function quantizeFp8PerTensor(values: readonly number[]): Fp8QuantResult {
  if (values.length === 0) {
    return { quantized: [], dequantized: [], scales: [], mse: 0, maxAbsError: 0 }
  }
  let maxAbs = 0
  for (const v of values) {
    const a = Math.abs(v)
    if (a > maxAbs) maxAbs = a
  }
  const scale = maxAbs === 0 ? 1 : maxAbs / FP8_E4M3_MAX

  const quantized = values.map((v) => roundToFp8E4M3(v / scale))
  const dequantized = quantized.map((q) => q * scale)
  const { mse, maxAbsError } = summarizeQuantError(values, dequantized)

  return { quantized, dequantized, scales: [scale], mse, maxAbsError }
}

/**
 * 分块 FP8 量化（Block-Wise / Tile-Wise Scaling，DeepSeek-V3 默认 blockSize = 128）：
 * 把张量切成一个个小块，每块独立计算缩放因子。
 * 这样就算第 0 块里藏着一个超大离群值，也不会拖累第 1、2、3 块里的正常小数。
 */
export function quantizeFp8BlockWise(values: readonly number[], blockSize = 128): Fp8QuantResult {
  if (blockSize <= 0) {
    throw new Error('blockSize 必须大于 0')
  }
  if (values.length === 0) {
    return { quantized: [], dequantized: [], scales: [], mse: 0, maxAbsError: 0 }
  }
  const quantized: number[] = []
  const dequantized: number[] = []
  const scales: number[] = []

  for (let start = 0; start < values.length; start += blockSize) {
    const end = Math.min(start + blockSize, values.length)
    let blockMaxAbs = 0
    for (let i = start; i < end; i++) {
      const a = Math.abs(values[i]!)
      if (a > blockMaxAbs) blockMaxAbs = a
    }
    const scale = blockMaxAbs === 0 ? 1 : blockMaxAbs / FP8_E4M3_MAX
    scales.push(scale)

    for (let i = start; i < end; i++) {
      const q = roundToFp8E4M3(values[i]! / scale)
      quantized.push(q)
      dequantized.push(q * scale)
    }
  }

  const { mse, maxAbsError } = summarizeQuantError(values, dequantized)
  return { quantized, dequantized, scales, mse, maxAbsError }
}

// ==================== Chinchilla 算力缩放定律 ====================

export interface TrainingComputeInput {
  /** 总参数量（单位：B = 十亿，例如 DeepSeek-V3 为 671） */
  totalParamsB: number
  /** 每个 token 实际激活的参数量（Dense 等于总参数，MoE 远小于总参数，例如 37B） */
  activeParamsB: number
  /** 训练总 token 数（单位：T = 万亿，例如 14.8） */
  tokensT: number
}

export interface TrainingComputeComparison {
  /** 如果按全参 Dense 训练，近似 FLOPs：6 * totalParams * tokens */
  denseFlops: number
  /** 按 MoE 激活参数训练，近似 FLOPs：6 * activeParams * tokens */
  moeActiveFlops: number
  /** MoE 相对同规模 Dense 节省的算力比例 */
  computeSavingsRatio: number
  /** 相比全参 Dense 的加速倍数 */
  speedupFactor: number
  /** 训练 token 与激活参数比（Chinchilla 经典最优比约为 20） */
  tokensPerActiveParam: number
}

/**
 * 估算大模型预训练算力：Chinchilla 公式 C ≈ 6 * N * D
 * 其中前向传播约 2ND，反向传播约 4ND，合计 6ND FLOPs。
 * 对 MoE 模型来说，决定每步 FLOPs 的是 activeParams（激活参数），而非 totalParams（总参数）。
 */
export function estimateTrainingCompute(params: TrainingComputeInput): TrainingComputeComparison {
  const totalParams = params.totalParamsB * 1e9
  const activeParams = params.activeParamsB * 1e9
  const totalTokens = params.tokensT * 1e12

  const denseFlops = 6 * totalParams * totalTokens
  const moeActiveFlops = 6 * activeParams * totalTokens
  const computeSavingsRatio = denseFlops > 0 ? 1 - moeActiveFlops / denseFlops : 0
  const speedupFactor = moeActiveFlops > 0 ? denseFlops / moeActiveFlops : 1
  const tokensPerActiveParam = activeParams > 0 ? totalTokens / activeParams : 0

  return {
    denseFlops,
    moeActiveFlops,
    computeSavingsRatio,
    speedupFactor,
    tokensPerActiveParam,
  }
}
```

<!-- END FULL-SOURCE:llm-ex2-pretrain -->

---

## 前沿拓展

在 DeepSeek-V3 的论文里，除了 FP8 块级量化和 DualPipe，还有一个极易被忽视却决定训练成败的细节：**跨节点通信与计算核函数的深度协同（PTX 级定制）**。为了不让通信吃掉太多 SM（流式多处理器），团队精准分配了 20 个 SM 专门负责跨节点的 All-to-All 专家分发与合并，其余 112 个 SM 全力跑 FP8 矩阵乘法，实现了几乎完美的异步重叠。

同时，预训练的数据配比本身也在从“拼数量”转向“拼质量与合成密度”。数学公式、代码仓库、推理教材和高质量网页的比例会直接影响下一阶段（后训练和强化学习）的上限。

不过，哪怕预训练做得再完美，刚出厂的 **基座模型（Base Model）** 依然只是个“超级续写机”——你问它“法国首都是哪里？”，它很可能会接着续写“美国首都是哪里？日本首都是哪里？”。下一章我们就进入 **后训练（Post-Training）**，教这台续写机学会听懂指令、遵守格式，并对齐人类偏好。
