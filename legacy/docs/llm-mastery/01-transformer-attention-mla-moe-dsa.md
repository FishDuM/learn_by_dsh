# 第 1 章：掀开大模型黑盒——注意力机制、MLA、DeepSeekMoE 与稀疏注意力

在上一部分（TypeScript 零基础入门的最后一章）里，你已经能看懂类型定义、异步生成器、模块化代码和单元测试了。在下一部真正动手给大模型装上 `dsh`（DeepSeek Harness）这套“眼睛、耳朵、双手和记忆”之前，我们不妨先停下来一小时，掀开大模型这个神秘黑盒的盖子，看一眼它里面到底是怎么算、又为什么动不动就爆显存的。

你不需要先修过线性代数和微积分。这一章的每一条公式，我们都会先用一个只有 **3 个数字** 的高中算数例子带你手算一遍，再用零依赖的 TypeScript 代码把它跑起来。你会发现，哪怕是参数量高达 671B（6710 亿）的 DeepSeek-V3，它的底层核心思想也惊人地朴素。

![Transformer 注意力、MLA、MoE 与 DSA 架构图](/images/llm-transformer-mla-moe-dsa.svg)

## 从查字典到自注意力：为什么模型能“看懂上下文”

想象你在读一句话：“小猫追着老鼠跑，**它**摔了一跤。”你一眼就知道“它”指的是小猫而不是老鼠，因为你在大脑里把“它”和前面的每个词都快速核对了一遍，发现“小猫”最相关。

早期神经网络读书是“看完一个词往小本本上抄一个摘要，然后把前面翻过去”，句子一长，前面的细节就糊成一团。2017 年的 Transformer 彻底换了思路：**不靠死记硬背的摘要，而是让当前词直接回头“查字典”，给前面每一个词打相关性分数，再按分数把有用的信息加权捞回来。**

这就是 **自注意力（Self-Attention）**。在这个“查字典”的游戏里，每个词都会被投影成三个短向量：

- **Q（Query，查询）**：我现在想找什么信息？好比你进图书馆时手里写的“索书关键词”。
- **K（Key，键）**：每个词对外贴的标签是什么？好比书脊上贴的“分类标签”。
- **V（Value，值）**：这个词真正装的内容是什么？好比书翻开后的“正文”。

### 先用手算 3 个数字，再看公式

假设这句话里只有 3 个候选词（K 和 V 的长度都是 3），向量维度是 `d_k = 4`。我们站在当前词 Q 的角度，先分别计算它和 3 个词的标签 K 的 **点积**（对应位置相乘再相加）：

- 与第 1 个词的点积：`2.0`
- 与第 2 个词的点积：`0.0`
- 与第 3 个词的点积：`1.0`

接下来要做两件事：第一，为了防止向量维度很大时点积爆得太大，我们先除以 `sqrt(4) = 2`，得分变成 `[1.0, 0.0, 0.5]`。第二，把这三个实数放进 **Softmax** 函数（先求指数 `e^x`，再各自除以总和），让它们变成总和恰好等于 1 的概率权重：

- `e^1.0 ≈ 2.718`
- `e^0.0 = 1.000`
- `e^0.5 ≈ 1.649`
- 总和 `≈ 5.367`
- 归一化后的权重：`[2.718/5.367, 1.000/5.367, 1.649/5.367] ≈ [0.506, 0.186, 0.307]`

最后，假设三个词的正文内容 V 分别是 `[10, 0]`、`[0, 10]`、`[5, 5]`，我们就按刚才算出的权重做一次“加权平均”：

$$\text{output} = 0.506 \times [10, 0] + 0.186 \times [0, 10] + 0.307 \times [5, 5] \approx [6.60, 3.40]$$

看，你刚刚亲手算完了一次完整的注意力前向传播！写成标准矩阵形式，就是大名鼎鼎的 **缩放点积注意力（Scaled Dot-Product Attention）**：

$$\operatorname{Attention}(Q, K, V) = \operatorname{softmax}\!\left(\frac{Q K^\top}{\sqrt{d_k}}\right) V$$

顺带一提一个工程上的小坑：如果某一行得分是 `[1000, 1001, 999]`，直接算 `Math.exp(1000)` 在 JavaScript 和 GPU 上都会直接溢出成 `Infinity`，最后除出来变成 `NaN`。解决方法非常巧妙——**先把整行都减去最大值 `maxVal`**，变成 `[-1, 0, -2]`。因为分子和分母同时乘了同一个常数 `e^(-maxVal)`，最终算出来的概率分布一模一样，但最大指数永远是 `e^0 = 1`，绝对不会溢出。

在 `stages/llm-training-lab/capstone/attention-mla-moe.ts` 里，`softmax` 和 `scaledDotProductAttention` 就是按这个数值稳定版实现的：

```ts
export function softmax(scores: readonly number[]): number[] {
  if (scores.length === 0) return []
  let maxVal = -Infinity
  for (let i = 0; i < scores.length; i++) {
    const v = scores[i]!
    if (v > maxVal) maxVal = v
  }
  const exps: number[] = []
  let sumExp = 0
  for (let i = 0; i < scores.length; i++) {
    const e = Math.exp(scores[i]! - maxVal)
    exps.push(e)
    sumExp += e
  }
  return exps.map((e) => e / sumExp)
}
```

## MHA 的显存灾难与 DeepSeek MLA 低秩潜在压缩

只靠一组注意力“眼神”去看一句话还不够全面，有的头擅长找主谓宾，有的头擅长找指代，有的头擅长看括号配对。于是 Transformer 同时开了几十上百个头并行计算，这叫 **多头注意力（MHA, Multi-Head Attention）**。

训练时大家并行一起算，倒还好；可到了 **推理（生成文本）** 阶段，大模型是一个字一个字往外吐的。每生成第 `t` 个新词，都要回头查前 `t-1` 个词的 K 和 V。如果每次都从头重算，计算量就会爆炸。所以工程师发明了 **KV Cache（键值缓存）**：把过去算过的每个词的 K 和 V 都留在显卡显存里，下次直接拿来用。

问题来了：KV Cache 到底有多吃显存？还是先拿 3 个数字来感受一下。假设一个模型有 `61` 层，每层 `128` 个头，每个头维度 `128`，用 `BF16`（每个数字占 2 字节）存储。

对于**传统 MHA**，每个词在每一层都要存一份完整的 K 和一份完整的 V：

- 每层每个 token 需要存的元素数：`2 × 128 × 128 = 32,768` 个数字
- 乘上 2 字节就是 `65,536` 字节（64 KB）
- 再乘上 61 层，**仅仅 1 个 token 就要占掉大约 4 MB 显存！**
- 如果上下文长度拉到 `32,768`（32K），**单单一条对话** 的 KV Cache 就会吃掉 `131.00 GB` 显存——一张 80GB 的 A100/H100 显卡根本连一条请求都塞不下！

DeepSeek-V2（`arXiv:2405.04434`）和 DeepSeek-V3（`arXiv:2412.19437`）用一招极其漂亮的数学手术刀解决了这个瓶颈，叫做 **MLA（Multi-Head Latent Attention，多头潜在注意力）**。

你可以把 MLA 想象成“存压缩包，而不是存高清原图”。各注意头的 K 和 V 之间其实高度冗余，与其把 128 个头的 K 和 V 傻乎乎地全存下来，不如在进入缓存之前，先用一个“降维矩阵” $W^{DKV}$ 把它们压扁成一根极短的**低秩潜在向量（Latent Vector）** $c_t^{KV}$：

$$c_t^{KV} = W^{DKV} h_t$$

等到真正要算注意力的时候，再把这根短向量用上投影矩阵 $W^{UK}$ 和 $W^{UV}$ 展开（而且在工程实现里，通过矩阵乘法结合律，甚至可以先把 $W^{UK}$ 直接吸收进 Query 侧的权重矩阵里，连显式展开都不需要）：

$$k_t^C = W^{UK} c_t^{KV}, \qquad v_t^C = W^{UV} c_t^{KV}$$

这里还有一个只有真正做过工程的人才懂的巧妙细节：**旋转位置编码（RoPE）**。RoPE 依赖 token 的绝对/相对位置信息，如果直接把带 RoPE 的 Key 也混进低秩压缩包里，上投影矩阵 $W^{UK}$ 就没办法在矩阵乘法里被 Query 侧吸收。于是 DeepSeek 干脆做了 **解耦 RoPE（Decoupled RoPE）**：单独留出一小段不参加低秩压缩、专门用来装位置信息的键向量 $k_t^R$（维度只有 64），和潜向量 $c_t^{KV}$（维度 512）并排存进 KV Cache。

我们来算一笔总账：

- 传统 MHA 每层每个 token 存：`2 × 128 × 128 = 32,768` 个数
- DeepSeek MLA 每层每个 token 只存：`512 + 64 = 576` 个数
- 压缩比：`32,768 / 576 = 56.89x`
- 同样是 61 层、32K 上下文、BF16 精度，KV Cache 显存直接从 **`131.00 GB` 暴降到 `2.30 GB`，节省了 `98.24%` 的显存！**

这正是为什么 DeepSeek 的长上下文 API 价格能比同级别 Dense 模型便宜一个数量级的核心硬件原因——显存省下来了，同一张显卡同时能服务的并发用户数（Batch Size）就翻了几十倍。

## DeepSeekMoE：共享专家 + 细粒度路由 + 无辅助损失负载均衡

除了显存，第二个拦路虎是 **算力**。如果一个 671B 参数的大模型，每吐出 1 个词都要让 671B 参数全部做一次乘法，那推理速度和训练电费都会让人怀疑人生。

人类大脑就不是这么干的：你在写 TypeScript 代码时，不会同时调动“跳高”和“烤面包”的神经元。**MoE（Mixture of Experts，混合专家）** 借鉴的就是这个分工思路：模型里有很多个“专家子网络”（FFN，前馈神经网络，负责对单个词向量做独立变换），每个词进来时，先经过一个轻量的 **路由器（Router）**，只挑最相关的几个专家干活，其余专家全部休息。

DeepSeekMoE 在这个框架上做了两个非常接地气的工程改进：

1. **共享专家（Shared Experts）+ 细粒度路由专家（Fine-Grained Routed Experts）**
   传统 MoE 只有几名“大块头专家”（比如 8 个），每个 token 选 2 个。问题在于“标点符号、常见介词、基础语法”这些通用知识，每个专家都得重复学一遍，白白浪费参数。DeepSeek 的做法是把专家切得更细、数量更多（比如 DeepSeek-V3 有 256 个细粒度路由专家，每个 token 激活 8 个），同时专门划出 **1 个共享专家**——不管什么 token 进来，都必须经过共享专家处理通用知识，这样剩下的路由专家就能安心把精力花在专精领域（代码、数学、诗歌、法律）上。

2. **无辅助损失动态偏置负载均衡（Auxiliary-Loss-Free Load Balancing）**
   路由最怕发生“旱的旱死，涝的涝死”（Routing Collapse）：如果所有 token 都爱往专家 0 挤，其他专家永远吃不饱饭，显卡并行流水线就会卡在专家 0 身上。
   过去大家的办法是在训练总损失函数里硬塞一个惩罚项（Auxiliary Loss）：

   $$\mathcal{L}_{\text{total}} = \mathcal{L}_{\text{LM}} + \alpha \mathcal{L}_{\text{aux}}$$

   但这会带来一个很烦的副作用：**均衡目标和语言建模目标在互相打架**。为了凑够均衡，模型不得不把一些本来该交给“数学专家”的 token 硬塞给“写诗专家”，模型效果就变差了。

   DeepSeek-V3 在论文（`arXiv:2412.19437`）里给出了一套四两拨千斤的解法——**彻底删掉辅助损失，改为在 Loss 之外给每个专家维护一个动态偏置 $b_i$**。先用 3 个专家的例子感受一下：

   - 理想情况下，这一步 3 个专家每人应该分到 `20` 个 token。
   - 结果统计下来：专家 0 挤爆了（`35` 个），专家 1 刚好吃饱（`20` 个），专家 2 饿肚子了（`5` 个）。
   - 于是我们在这一步结束时，只做一次最简单的符号微调（步长比如 `γ = 0.05`）：
     - 过载的专家 0：`b_0 ← b_0 - γ`（稍微拉低一点竞争力，让它下一步少接单）
     - 欠载的专家 2：`b_2 ← b_2 + γ`（稍微抬高一点竞争力，让它下一步多接单）

   最关键的是下面这条规则：

   $$g_{i,t}' = \begin{cases} s_{i,t}, & \text{if } s_{i,t} + b_i \in \operatorname{TopK}\!\left(\{s_{j,t} + b_j\}, K\right) \\ 0, & \text{otherwise} \end{cases}$$

   看清楚了吗？**$b_i$ 只负责决定“选谁”，而不掺和进最终的加权系数 $s_{i,t}$！** 这样前向传播的梯度完全不会被均衡惩罚项污染，专家负载又能自动收敛到平衡。在 `stages/llm-training-lab/capstone/attention-mla-moe.ts` 的 `DeepSeekMoERouter.stepBatchAndUpdateBias` 里，我们还额外做了一次零均值中心化（给所有专家的 bias 减去平均值），防止偏置在几万步训练后无限漂移。

## 动手实验与思考题

现在直接打开终端，运行第 1 章配套的零依赖实验脚本：

```bash
pnpm llm:ex1
```

你会看到完全可复现的真实输出：

- Scaled Dot-Product Attention 的两行权重分别是 `[0.441, 0.275, 0.284]` 和 `[0.249, 0.431, 0.320]`，行和严格等于 `1.0000`。
- 61 层 / 32K 上下文 / BF16 场景下，标准 MHA 占 **`131.00 GB`**，DeepSeek MLA 只占 **`2.30 GB`**，压缩比 **`56.89x`**，节省 **`98.24%`**。
- 低秩重建演示把 4 维向量压到 2 维 latent，重建均方误差 `MSE = 0.0126`。
- Lightning Indexer Top-2 从 6 个候选键里精准挑出下标 `[1, 3]`，跳过 `66.7%` 的计算。
- 无辅助损失 MoE 路由器面对严重偏科的输入 batch 时，Step 1 所有 80 个 token 全挤进专家 0（负载 `[80, 0, 0, 0]`，标准差 `34.64`，最大均值比 `4.00`）；经过 15 步动态 bias 更新后，专家 0 的 bias 被压低，部分流量开始分流到专家 2（负载变为 `[72, 0, 8, 0]`，标准差降到 `30.20`，最大均值比降到 `3.60`）。

**思考题：**
1. 如果你把 `attention-mla-moe.ts` 里的 `softmax` 改成直接算 `Math.exp(scores[i])`，在传入 `[1000, 1001, 999]` 时会发生什么？为什么减去最大值不会改变输出概率分布？
2. 在 `DeepSeekMoERouter` 的实验中，如果把 `biasUpdateRate` 从 `0.15` 调大到 `0.5`，或者把迭代步数从 `16` 增加到 `60`，四个专家的负载会怎样变化？会不会出现震荡？
3. 为什么 DeepSeek MLA 要把带 RoPE 的 `k_t^R` 单独解耦出来，而不是一起塞进 `c_t^{KV}` 里压扁？

<!-- BEGIN FULL-SOURCE:llm-ex1-attention -->

### 完整可运行源码（注意力、MLA、DSA 与无辅助损失 MoE）

#### 示例 LLM-1：Attention、MLA KV 压缩、DSA 与 DeepSeekMoE

完整文件：`stages/llm-training-lab/examples/01-attention-mla-moe.ts`

```ts
/**
 * 独立示例 1：Attention、MLA 低秩 KV 压缩、Lightning Indexer Top-K 与无辅助损失 MoE
 * 运行方式：npx tsx stages/llm-training-lab/examples/01-attention-mla-moe.ts
 */

import { runAttentionLab } from '../capstone/demo.ts'

runAttentionLab()
```

#### 配套核心模块：attention-mla-moe.ts

完整文件：`stages/llm-training-lab/capstone/attention-mla-moe.ts`

```ts
/**
 * 注意力机制、DeepSeek MLA 低秩 KV 压缩、闪电索引器 (DSA/NSA) 与无辅助损失 MoE 路由
 *
 * 本模块用零依赖的纯 TypeScript 数值计算，帮助大一新生亲手看懂现代大模型的四个核心零件：
 * 1. Scaled Dot-Product Attention（缩放点积注意力）：Q、K、V 矩阵如何算出注意力权重和输出。
 * 2. MHA vs MLA（多头潜在注意力）：为什么 DeepSeek-V2/V3 能把 KV Cache 显存压掉 90% 以上。
 * 3. Lightning Indexer Top-K（稀疏注意力索引器）：如何在超长上下文里只挑选最相关的 K 个 token。
 * 4. DeepSeekMoERouter（共享专家 + 细粒度路由专家 + 无辅助损失动态偏置负载均衡）：
 *    不往 Loss 里塞额外的均衡惩罚项，只在 Loss 之外根据每个专家本步的负载微调 bias，
 *    让各专家流量自然收敛到均衡。
 */

// ==================== 基础向量与注意力 ====================

/**
 * 计算两个等长向量的点积（Dot Product）：sum(a[i] * b[i])
 * 直觉：衡量两个向量在方向上有多“相似”。
 */
export function dotProduct(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error(`向量维度不一致：a(${a.length}) vs b(${b.length})`)
  }
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!
    const bi = b[i]!
    sum += ai * bi
  }
  return sum
}

/**
 * 数值稳定的 Softmax：把任意实数打分数组变成总和为 1 的概率分布。
 * 为什么要先减去最大值 maxVal？
 * 因为 e^1000 会直接溢出成 Infinity；减去最大值后最大指数是 e^0 = 1，概率分布完全不变。
 */
export function softmax(scores: readonly number[]): number[] {
  if (scores.length === 0) {
    return []
  }
  let maxVal = -Infinity
  for (let i = 0; i < scores.length; i++) {
    const v = scores[i]!
    if (v > maxVal) maxVal = v
  }
  const exps: number[] = []
  let sumExp = 0
  for (let i = 0; i < scores.length; i++) {
    const e = Math.exp(scores[i]! - maxVal)
    exps.push(e)
    sumExp += e
  }
  return exps.map((e) => e / sumExp)
}

export interface AttentionResult {
  /** 注意力权重矩阵：形状 [seqQ][seqK]，每一行和为 1 */
  weights: number[][]
  /** 注意力输出矩阵：形状 [seqQ][dV] */
  output: number[][]
}

/**
 * 缩放点积注意力：Attention(Q, K, V) = softmax((Q @ K^T) / sqrt(d_k)) @ V
 * 为什么要除以 sqrt(d_k)？
 * 当向量维度 d_k 很大时，点积方差会随 d_k 线性放大，导致 softmax 进入极度饱和区（梯度趋近 0）。
 */
export function scaledDotProductAttention(
  q: readonly (readonly number[])[],
  k: readonly (readonly number[])[],
  v: readonly (readonly number[])[],
): AttentionResult {
  if (q.length === 0 || k.length === 0 || v.length === 0) {
    throw new Error('Q、K、V 矩阵均不能为空')
  }
  if (k.length !== v.length) {
    throw new Error(`K 的序列长度(${k.length})必须等于 V 的序列长度(${v.length})`)
  }
  const dK = q[0]!.length
  const dV = v[0]!.length
  const scale = Math.sqrt(dK)

  const weights: number[][] = []
  const output: number[][] = []

  for (let i = 0; i < q.length; i++) {
    const qi = q[i]!
    // 1. 计算当前 query 对所有 key 的缩放相关性得分
    const rowScores: number[] = []
    for (let j = 0; j < k.length; j++) {
      rowScores.push(dotProduct(qi, k[j]!) / scale)
    }
    // 2. 通过 softmax 得到概率权重
    const rowWeights = softmax(rowScores)
    weights.push(rowWeights)

    // 3. 用权重对所有 value 做加权求和，得到融合了上下文的表示向量
    const outVec = new Array<number>(dV).fill(0)
    for (let j = 0; j < v.length; j++) {
      const w = rowWeights[j]!
      const vj = v[j]!
      for (let d = 0; d < dV; d++) {
        outVec[d] = outVec[d]! + w * vj[d]!
      }
    }
    output.push(outVec)
  }

  return { weights, output }
}

// ==================== MHA vs DeepSeek MLA KV Cache ====================

export interface MlaCacheConfig {
  /** 层数（例如 DeepSeek-V3 为 61） */
  numLayers: number
  /** 注意力头数（例如 128） */
  numHeads: number
  /** 每个头的维度 d_h（例如 128） */
  headDim: number
  /** 序列长度（例如 32768 或 131072） */
  seqLen: number
  /** MLA 低秩潜在压缩向量 c_t^KV 的维度（例如 512） */
  kvLatentDim: number
  /** MLA 解耦 RoPE 位置键向量 k_t^R 的维度（例如 64） */
  ropeHeadDim: number
  /** 每个元素占用的字节数（BF16=2, FP8=1） */
  bytesPerElement?: number
}

export interface MlaCacheComparison {
  /** 标准 MHA 每个 token 单层需要缓存的元素个数：2 * n_h * d_h */
  mhaElementsPerTokenPerLayer: number
  /** MLA 每个 token 单层需要缓存的元素个数：d_c + d_R */
  mlaElementsPerTokenPerLayer: number
  /** 标准 MHA 总字节数 */
  mhaBytes: number
  /** MLA 总字节数 */
  mlaBytes: number
  /** 压缩比：mhaBytes / mlaBytes（越大越省显存） */
  compressionRatio: number
  /** 节省比例：0 ~ 1（例如 0.93 表示节省 93% 显存） */
  savingsRatio: number
}

/**
 * 精确对比标准 MHA 与 DeepSeek MLA 的 KV Cache 显存占用。
 *
 * 传统 MHA：每一层每个 token 都要存完整的 K 和 V，共 2 * numHeads * headDim 个数。
 * DeepSeek MLA：先把 KV 投影到低秩潜空间 c_t^KV（维度 kvLatentDim），再单独存一小段
 * 解耦 RoPE 位置信息 k_t^R（维度 ropeHeadDim），显存占用只剩 (kvLatentDim + ropeHeadDim)。
 */
export function compareMhaVsMlaKvCache(config: MlaCacheConfig): MlaCacheComparison {
  const bytesPerElement = config.bytesPerElement ?? 2
  const mhaElementsPerTokenPerLayer = 2 * config.numHeads * config.headDim
  const mlaElementsPerTokenPerLayer = config.kvLatentDim + config.ropeHeadDim

  const totalTokensLayers = config.numLayers * config.seqLen
  const mhaBytes = totalTokensLayers * mhaElementsPerTokenPerLayer * bytesPerElement
  const mlaBytes = totalTokensLayers * mlaElementsPerTokenPerLayer * bytesPerElement

  const compressionRatio = mhaBytes / mlaBytes
  const savingsRatio = 1 - mlaBytes / mhaBytes

  return {
    mhaElementsPerTokenPerLayer,
    mlaElementsPerTokenPerLayer,
    mhaBytes,
    mlaBytes,
    compressionRatio,
    savingsRatio,
  }
}

export interface KvReconstructionResult {
  /** 压缩后的低秩潜在向量 c_t^KV */
  latent: number[]
  /** 通过上投影矩阵重建出的 KV 向量 */
  reconstructed: number[]
  /** 维度压缩比：原维度 / 潜空间维度 */
  compressionRatio: number
  /** 重建均方误差 MSE */
  reconstructionMse: number
}

/**
 * 低秩 KV 压缩与重建的数值演示：
 *   c_t^KV = W_down @ x_t
 *   x_hat  = W_up   @ c_t^KV
 * 这里 W_down 形状为 [latentDim][origDim]，W_up 形状为 [origDim][latentDim]。
 * 在实际推理时，显卡只需要把极短的 latent 塞进 KV Cache，需要算注意力时再按需展开。
 */
export function compressAndReconstructKv(
  kvVector: readonly number[],
  downProj: readonly (readonly number[])[],
  upProj: readonly (readonly number[])[],
): KvReconstructionResult {
  const latent = downProj.map((row) => dotProduct(row, kvVector))
  const reconstructed = upProj.map((row) => dotProduct(row, latent))

  let mseSum = 0
  for (let i = 0; i < kvVector.length; i++) {
    const diff = kvVector[i]! - reconstructed[i]!
    mseSum += diff * diff
  }
  const reconstructionMse = mseSum / Math.max(1, kvVector.length)

  return {
    latent,
    reconstructed,
    compressionRatio: kvVector.length / Math.max(1, latent.length),
    reconstructionMse,
  }
}

// ==================== Lightning Indexer Top-K (DSA/NSA) ====================

export interface LightningIndexerResult {
  /** 选出的 top-k token 下标（按得分从高到低排列） */
  selectedIndices: number[]
  /** 对应选出下标的相关性得分 */
  scores: number[]
  /** 全部候选 token 的得分，方便调试观察 */
  allScores: number[]
  /** 跳过的 token 占比：1 - selectedCount / totalKeys */
  savingsRatio: number
}

/**
 * 模拟 DeepSeek-V3.2 的闪电索引器（Lightning Indexer）：
 * 在超长上下文中，先用极轻量的 ReLU(q · k) 打分挑出最相关的 top-k 个 token，
 * 后续昂贵的完整注意力只对这 k 个 token 计算，大幅降低长文本计算量。
 */
export function lightningIndexerTopK(
  query: readonly number[],
  keys: readonly (readonly number[])[],
  k: number,
): LightningIndexerResult {
  if (keys.length === 0) {
    return { selectedIndices: [], scores: [], allScores: [], savingsRatio: 0 }
  }
  const clampedK = Math.max(0, Math.min(k, keys.length))
  const allScores = keys.map((key) => Math.max(0, dotProduct(query, key)))

  const ranked = allScores
    .map((score, index) => ({ index, score }))
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const top = ranked.slice(0, clampedK)
  return {
    selectedIndices: top.map((item) => item.index),
    scores: top.map((item) => item.score),
    allScores,
    savingsRatio: 1 - clampedK / keys.length,
  }
}

// ==================== DeepSeek MoE 无辅助损失负载均衡路由器 ====================

export interface MoERouterConfig {
  /** 路由专家总数（如 DeepSeek-V3 为 256，本实验可设 8 或 16） */
  numRoutedExperts: number
  /** 共享专家数量（所有 token 无条件经过，负责通用知识） */
  numSharedExperts: number
  /** 每个 token 激活几个路由专家 */
  topK: number
  /** 无辅助损失动态偏置更新步长 gamma（越小越平滑） */
  biasUpdateRate?: number
}

export interface MoEStepStats {
  /** 这一步每个路由专家实际被选中的 token 数 */
  expertCounts: number[]
  /** 理想平均负载：totalAssignments / numRoutedExperts */
  targetLoad: number
  /** 负载标准差（越小越均衡） */
  loadStd: number
  /** 最大负载与平均负载的比值（1.0 为完美均衡） */
  maxToMeanRatio: number
  /** 更新后的各专家动态偏置 bias */
  biases: number[]
}

/**
 * 确定性伪随机数生成器（LCG 算法），确保实验与单元测试每次运行结果完全可复现。
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x100000000
  }
}

/**
 * DeepSeekMoERouter：
 * - 共享专家（Shared Experts）：永远被激活，捕获跨任务的共性知识。
 * - 细粒度路由专家（Routed Experts）：每个 token 只选 top-k 个。
 * - 无辅助损失负载均衡（Auxiliary-Loss-Free Load Balancing）：
 *   传统 MoE 会往总 Loss 里加一个辅助损失项，结果“均衡”和“语言建模效果”会互相打架。
 *   DeepSeek-V3 直接在 Loss 之外给每个专家维护一个动态 bias：
 *     - 本步过载（count > target） -> 降低该专家 bias，让它下一步少被选中；
 *     - 本步欠载（count < target） -> 提高该专家 bias，让它下一步多被选中。
 *   路由选择时比较 `affinityScore + bias`，真正加权输出时仍使用原始 `affinityScore`。
 */
export class DeepSeekMoERouter {
  readonly numRoutedExperts: number
  readonly numSharedExperts: number
  readonly topK: number
  readonly biasUpdateRate: number
  private biases: number[]

  constructor(config: MoERouterConfig) {
    if (config.numRoutedExperts <= 0) {
      throw new Error('路由专家数量必须大于 0')
    }
    if (config.topK <= 0 || config.topK > config.numRoutedExperts) {
      throw new Error('topK 必须在 1 到 numRoutedExperts 之间')
    }
    this.numRoutedExperts = config.numRoutedExperts
    this.numSharedExperts = config.numSharedExperts
    this.topK = config.topK
    this.biasUpdateRate = config.biasUpdateRate ?? 0.05
    this.biases = new Array<number>(config.numRoutedExperts).fill(0)
  }

  /** 返回当前所有专家的偏置副本 */
  getBiases(): number[] {
    return [...this.biases]
  }

  /**
   * 对单个 token 的路由亲和力得分执行路由：
   * 返回共享专家索引、选中的路由专家索引、以及归一化后的原始权重。
   */
  routeToken(affinityScores: readonly number[]): {
    sharedExpertIds: number[]
    selectedExpertIds: number[]
    routingWeights: number[]
  } {
    if (affinityScores.length !== this.numRoutedExperts) {
      throw new Error(`得分长度(${affinityScores.length})必须等于路由专家数(${this.numRoutedExperts})`)
    }

    // 1. 选专家时加上动态偏置 bias（只影响“选谁”）
    const ranked = affinityScores
      .map((score, id) => ({ id, rawScore: score, biasedScore: score + this.biases[id]! }))
      .sort((a, b) => b.biasedScore - a.biasedScore || a.id - b.id)

    const chosen = ranked.slice(0, this.topK)
    // 2. 计算加权系数时只用原始 affinityScore，不掺入 bias，避免污染前向输出
    const rawWeights = softmax(chosen.map((c) => c.rawScore))
    const sharedExpertIds = Array.from({ length: this.numSharedExperts }, (_, i) => i)

    return {
      sharedExpertIds,
      selectedExpertIds: chosen.map((c) => c.id),
      routingWeights: rawWeights,
    }
  }

  /**
   * 处理一个 batch 的 token，统计每个路由专家的负载，并在 Loss 之外更新动态 bias。
   */
  stepBatchAndUpdateBias(batchAffinityScores: readonly (readonly number[])[]): MoEStepStats {
    const expertCounts = new Array<number>(this.numRoutedExperts).fill(0)

    for (const scores of batchAffinityScores) {
      const { selectedExpertIds } = this.routeToken(scores)
      for (const id of selectedExpertIds) {
        expertCounts[id] = expertCounts[id]! + 1
      }
    }

    const totalAssignments = batchAffinityScores.length * this.topK
    const targetLoad = totalAssignments / this.numRoutedExperts

    // 计算当前负载标准差与最大/平均比
    let varianceSum = 0
    let maxCount = 0
    for (let i = 0; i < this.numRoutedExperts; i++) {
      const c = expertCounts[i]!
      const diff = c - targetLoad
      varianceSum += diff * diff
      if (c > maxCount) maxCount = c
    }
    const loadStd = Math.sqrt(varianceSum / this.numRoutedExperts)
    const maxToMeanRatio = targetLoad > 0 ? maxCount / targetLoad : 1

    // 核心公式：Auxiliary-Loss-Free Bias Update（符号更新）
    // 过载 -> 减 bias；欠载 -> 加 bias
    for (let i = 0; i < this.numRoutedExperts; i++) {
      const loadError = expertCounts[i]! - targetLoad
      if (loadError > 0) {
        this.biases[i] = this.biases[i]! - this.biasUpdateRate
      } else if (loadError < 0) {
        this.biases[i] = this.biases[i]! + this.biasUpdateRate
      }
    }

    // 零均值中心化：对所有专家减去同一个常数不改变路由排序，但能防止 bias 随步数无限漂移
    const biasMean = this.biases.reduce((acc, b) => acc + b, 0) / this.numRoutedExperts
    for (let i = 0; i < this.numRoutedExperts; i++) {
      this.biases[i] = this.biases[i]! - biasMean
    }

    return {
      expertCounts,
      targetLoad,
      loadStd,
      maxToMeanRatio,
      biases: this.getBiases(),
    }
  }
}
```

<!-- END FULL-SOURCE:llm-ex1-attention -->

---

## 前沿拓展

当上下文长度从 32K 一路推向 128K 甚至 1M 时，哪怕有了 MLA 把显存压掉 98%，标准注意力的计算量依然随序列长度 $L$ 呈平方级（$O(L^2)$）增长。

为此，DeepSeek 团队在 2025 年连续发布了两篇代表性工作：

- **NSA（Native Sparse Attention，`arXiv:2502.11089`）**：从预训练阶段就原生引入硬件友好的块级稀疏注意力，把注意力拆成压缩分支、选择分支和滑动窗口分支三条通路，让 GPU Tensor Core 在 64K 长文本上依然能跑满算力。
- **DeepSeek-V3.2（`arXiv:2512.02556`）的 DSA（DeepSeek Sparse Attention）**：引入了一个极轻量的 **闪电索引器（Lightning Indexer）**。每个 query 先用低精度 ReLU 打分：

  $$I_{t,s} = \sum_{j=1}^{H^I} w_{t,j}^I \cdot \operatorname{ReLU}\!\left(q_{t,j}^I \cdot k_s^I\right)$$

  瞬间给前面所有历史 token 排出名次，只挑出得分最高的 `top-k` 个 token 送进昂贵的 MLA 主注意力计算，把长上下文的核心计算复杂度从 $O(L^2)$ 压降到接近 $O(L \cdot k)$。我们在 `attention-mla-moe.ts` 中提供的 `lightningIndexerTopK` 函数，就是这个思想的最小可运行教学原型。

下一章，我们将走进大模型工厂的“熔炉车间”，亲手拆解 **预训练**：从 BPE 分词、交叉熵与多词元预测（MTP），到 DeepSeek-V3 在 2048 张 H800 上跑出极限性价比的 **FP8 细粒度量化** 与 **DualPipe 双向流水线**。
