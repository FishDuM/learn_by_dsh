# 第 5 章：综合实战大作业——从零构建 LLM 训练与推理全景实验室

恭喜你读完第三部的前四章！到这一刻，你已经亲眼看懂了现代大模型的四个核心零件是怎么严丝合缝咬合在一起的：

- **架构层**：Scaled Dot-Product Attention、DeepSeek MLA 低秩潜在 KV 压缩、Lightning Indexer Top-K 稀疏索引器、无辅助损失 DeepSeekMoE 路由器；
- **预训练层**：Mini BPE 分词器、交叉熵损失与困惑度、MTP 多词元预测、FP8 E4M3 块级量化、Chinchilla 算力缩放账本；
- **后训练层**：Assistant-Masked SFT、冻结 `W0` 的 LoRA 低秩线性层、DPO 直接偏好优化；
- **强化学习层**：RLVR 确定性格式与答案验证器、GRPO 组内相对优势与 Schulman 非负 KL、零 Critic 训练闭环、R1 蒸馏迁移。

这一章是第三部的 **Capstone 综合实战大作业**：我们不靠空谈概念，也不依赖任何沉重的 Python / PyTorch 显卡环境，而是直接用你已经掌握的 **零依赖纯 TypeScript**，在 `stages/llm-training-lab/` 里把整套 LLM 训练与推理核心算法跑成可测试、可复现、可交互的 CLI 实验室！

## 需求与架构设计

这个全景实验室的设计目标只有一句话：**让任何一台刚装好 Node.js 的大一新生笔记本，都能在 1 秒之内把 DeepSeek 核心训练与推理原理亲手算出来、改参数实验出来、用自动化测试验收出来。**

整个目录遵循全书统一的“学习脚手架 → 示例演示 → 完整参考实现”三层结构：

- **`stages/llm-training-lab/starter/`**：留给你自己动手的 TDD（测试驱动开发：先跑红灯测试再填空实现）练习目录，配套 `starter.test.ts` 六组核心验收测试。你可以边对照前四章的 3-number 手算例子，边亲手补全关键函数。
- **`stages/llm-training-lab/examples/`**：4 个独立可运行的章节实验脚本（`01-attention-mla-moe.ts` 到 `04-grpo-rlvr-distill.ts`），分别对应本部分的第 1～4 章。
- **`stages/llm-training-lab/capstone/`**：零省略、带完整中文教学注释与 15 项严格单元测试的参考实现，并提供统一演示入口 `demo.ts` 与命令行选择器 `cli.ts`。

模块依赖关系非常干净，只有一条清晰的向前推进主线：

1. `attention-mla-moe.ts` 提供最底层的 `dotProduct`、`softmax`、`createSeededRng` 数值工具，以及 Attention / MLA / Lightning Indexer / DeepSeekMoERouter 四大核心组件。
2. `pretrain-bpe-fp8.ts` 复用 `softmax`，实现 Mini BPE、交叉熵、困惑度、MTP、FP8 整张量 vs 块级量化、Chinchilla 算力估算。
3. `posttrain-sft-lora-dpo.ts` 复用 `dotProduct`，实现 Assistant-Masked SFT、带 `Object.freeze` 语言级不可变保护的 `LoraLinearLayer`、以及 DPO 解析梯度更新。
4. `rl-grpo-rlvr.ts` 复用 `createSeededRng`，实现 RLVR 确定性验证器、GRPO 组内相对优势（含零方差安全保护）、Schulman KL 与 PPO-Clip 单步更新、25 步无 Critic 闭环实验、以及 R1 软分布蒸馏迁移。

## 分步里程碑：V1 → V2 → V3 渐进式实现

如果你打算从 `starter/` 亲手敲一遍代码（强烈推荐！只有自己写过一次数值稳定性保护和反向梯度，公式才会真正长进脑子里），可以按照下面三个清晰的里程碑逐步推进。每完成一个里程碑，都运行一次 starter 测试来获得即时正反馈：

```bash
pnpm test:starter stages/llm-training-lab/starter
```

### 里程碑 V1：打通前向注意力、MLA 压缩与无辅助损失路由

在 `stages/llm-training-lab/starter/attention-mla-moe.ts` 中，优先攻克以下 4 个关键点：

1. **`softmax` 数值稳定化**：一定要先遍历数组找到 `maxVal`，再算 `Math.exp(v - maxVal)`，确保传入 `[100, 101, 99]` 或 `[1000, 1001, 999]` 时不会出现 `Infinity` 或 `NaN`，且所有输出之和严格等于 `1`。
2. **`scaledDotProductAttention` 缩放点积注意力**：除以 `Math.sqrt(dK)` 后调用 `softmax`，再对 `V` 矩阵按行加权求和，保证每一行注意力权重之和为 `1`。
3. **`compareMhaVsMlaKvCache` 显存账本**：精确实现 MHA 的 `2 * numHeads * headDim` 与 MLA 的 `kvLatentDim + ropeHeadDim`，验证在 DeepSeek-V3（61 层、128 头、128 维、`kvLatentDim=512`、`ropeHeadDim=64`）规格下显存节省比例超过 `95%`。
4. **`DeepSeekMoERouter` 动态偏置均衡**：牢记“选谁看 `rawScore + bias`，加权输出只用 `rawScore`”，并在每个 batch 结束时执行符号更新 + 零均值中心化，防止 bias 无限漂移。

### 里程碑 V2：打通预训练分词、FP8 量化与后训练微调

接下来完成 `pretrain-bpe-fp8.ts` 与 `posttrain-sft-lora-dpo.ts`：

1. **`trainMiniBpe` / `encodeBpe` / `decodeBpe`**：训练阶段循环找频次 `>= 2` 的最高频相邻 pair 并记录合并规则；编码阶段严格按记录顺序重放规则；确保任意包含训练字符的文本都能 100% 无损 round-trip 还原。
2. **`quantizeFp8BlockWise` vs `quantizeFp8PerTensor`**：用 `FP8_E4M3_MAX = 448` 和 3-bit 尾数分段舍入模拟 E4M3 量化。在含大离群值 `250` 的数组上验证分块量化把离群值隔离在局部块内，MSE 显著低于整张量量化。
3. **`computeAssistantMaskedSftLoss`**：严格跳过 `lossMask[i] === 0` 的 prompt token，只对 `lossMask[i] === 1` 的助手回复 token 求平均。
4. **`LoraLinearLayer`**：构造函数内对 `baseWeight` 做深拷贝并 `Object.freeze`，`matrixB` 默认初始化为全 `0`（保证第 0 步增量 $\Delta W = 0$）。反向传播 `stepGradient` 时务必**先算完 `dH`，再修改 `matrixB`**，避免用更新后的权重污染梯度计算。
5. **`computeDpoLossAndStep`**：精确实现 `chosenReward`、`rejectedReward`、`rewardMargin` 与解析梯度，验证单步更新后好回答概率上升、坏回答概率下降、`rewardMargin` 严格增大。

### 里程碑 V3：打通 RLVR 验证器、GRPO 闭环与 R1 蒸馏迁移

最后完成 `rl-grpo-rlvr.ts`，把整座大厦封顶：

1. **`verifyMathAndFormatReward`**：正则提取 `<think>...</think>` 内部非空推理过程，加上标签后非空回复判定 `formatReward = 0.2`；再按 `<answer>`、`####` 或最后一行数值的优先级提取答案，规范化后比对标准答案判定 `accuracyReward = 1.0`。
2. **`computeGroupRelativeAdvantages`**：计算均值与标准差；**当 `std === 0` 时直接返回全 `0` 数组**，这是防止训练 NaN 崩溃的生命线。
3. **`computeSchulmanKl` 与 `grpoPolicyStep`**：实现恒非负估计器 $\exp(\text{ref} - \text{policy}) - (\text{ref} - \text{policy}) - 1$，并配合 PPO-Clip 完成单步策略更新。
4. **`runGrpoMiniExperiment` 与 `simulateDistillationTransfer`**：跑通 25 步无 Critic 闭环实验和 20 步 KL 蒸馏实验，亲眼见证准确率从 `33.3%` 跃升至 `91.7%`、学生模型 KL 散度从 `0.4044` 骤降至 `0.0023`。

## 完整项目源码清单

下面列出 `stages/llm-training-lab/` 下的全部真实源文件与职责分工（字节级完整源码可通过 `pnpm docs:sync-code` 同步校验）：

| 文件路径 | 核心职责与导出符号 |
| --- | --- |
| `stages/llm-training-lab/capstone/attention-mla-moe.ts` | `dotProduct`、`softmax`、`scaledDotProductAttention`、`compareMhaVsMlaKvCache`、`compressAndReconstructKv`、`lightningIndexerTopK`、`createSeededRng`、`DeepSeekMoERouter` |
| `stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts` | `trainMiniBpe`、`encodeBpe`、`decodeBpe`、`crossEntropyLoss`、`perplexity`、`computeMtpLoss`、`quantizeFp8PerTensor`、`quantizeFp8BlockWise`、`estimateTrainingCompute` |
| `stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts` | `computeAssistantMaskedSftLoss`、`LoraLinearLayer`、`computeDpoLossAndStep` |
| `stages/llm-training-lab/capstone/rl-grpo-rlvr.ts` | `verifyMathAndFormatReward`、`computeGroupRelativeAdvantages`、`computeSchulmanKl`、`grpoPolicyStep`、`runGrpoMiniExperiment`、`simulateDistillationTransfer` |
| `stages/llm-training-lab/capstone/demo.ts` | 导出 `runAttentionLab`、`runPretrainLab`、`runPosttrainLab`、`runGrpoLab` 与 `runAllLabs` 四个可视化实验入口 |
| `stages/llm-training-lab/capstone/cli.ts` | 支持 `--lab attention\|pretrain\|posttrain\|grpo\|all` 的命令行调度器 |
| `stages/llm-training-lab/capstone/llm-training-lab.test.ts` | 覆盖全部 4 大模块、边界保护与数值收敛性质的 15 项 Vitest 自动化测试 |
| `stages/llm-training-lab/examples/01-attention-mla-moe.ts` | 第 1 章配套独立运行脚本（`pnpm llm:ex1`） |
| `stages/llm-training-lab/examples/02-bpe-pretrain-fp8-mtp.ts` | 第 2 章配套独立运行脚本（`pnpm llm:ex2`） |
| `stages/llm-training-lab/examples/03-sft-lora-dpo.ts` | 第 3 章配套独立运行脚本（`pnpm llm:ex3`） |
| `stages/llm-training-lab/examples/04-grpo-rlvr-distill.ts` | 第 4 章配套独立运行脚本（`pnpm llm:ex4`） |
| `stages/llm-training-lab/starter/*.ts` | 面向读者的 TDD 练习骨架与 `starter.test.ts` 验收用例 |

## 验收清单

在进入下一部之前，请依次执行下面 4 条命令，确认每一项都绿灯通过：

```bash
# 1. 运行 capstone 全量 15 项单元测试
pnpm vitest run stages/llm-training-lab/capstone/llm-training-lab.test.ts

# 2. 一键运行全部 4 个核心实验总览
pnpm llm:capstone

# 3. 通过 CLI 单独运行任意一个实验模块（例如强化学习实验）
pnpm llm:cli -- --lab grpo

# 4. 如果你动手完成了 starter 练习，运行 TDD 验收测试
pnpm test:starter stages/llm-training-lab/starter
```

当你亲眼确认以下关键验收指标全部达成时，就可以给自己鼓掌了：

- [ ] **15/15** Capstone 单元测试全部通过，零报错、零 `NaN`；
- [ ] **MLA 显存压缩**：61 层 / 32K 上下文 / BF16 场景下，KV Cache 从 `131.00 GB` 降至 `2.30 GB`（压缩比 `56.89x`，节省 `98.24%`）；
- [ ] **无辅助损失 MoE 路由**：过载专家 `0` 的 bias 被自动压为负数，负载标准差显著下降；
- [ ] **Mini BPE**：无损 round-trip 编解码成功，`18` 字符压至 `8` 个 token；
- [ ] **Chinchilla 算力**：`671B` 总参 / `37B` 激活参数在 `14.8T` tokens 下只占 Dense 算力的 `5.51%`；
- [ ] **LoRA 微调**：`baseWeight` 严格冻结不可变，修改尝试会直接抛错，MSE 从 `1.6958` 降至 `0.0000`；
- [ ] **DPO 对齐**：单步更新后 `rewardMargin` 严格从 `0.0000` 增至 `0.0200`；
- [ ] **GRPO + RLVR 闭环**：零 Critic 条件下，25 步后准确率从 `33.3%` 提升到 `91.7%`，R1 蒸馏 KL 散度下降超过 `99%`。

## 下一站：给这颗超级大脑装上完整的身体

现在你已经彻底懂了大脑是怎么造出来、怎么省显存、怎么学会说话，又怎么在可验证奖励里训练出自主思考能力的。

但是别忘了第 4 章末尾我们看到的那句话：**单靠一颗被关在玻璃罩里的超级大脑，它既看不到你硬盘里的代码，也跑不了你的终端命令，更记不住跨会话的长周期任务。**

从下一部——**阶段 0：大模型与协议地基（[阶段 0.1：从零看懂大语言模型](/stages/stage-00/01-how-llm-works)）**开始，我们将亲手给这颗超级大脑接上眼睛、耳朵、双手和记忆：从解析原始 HTTP SSE 流、测量真实的 KV Cache 延迟与 Token 计费开始，一步一个脚印、零黑盒地打造出完整的生产级 **DeepSeek Harness（`dsh`）**！

---

<!-- BEGIN FULL-SOURCE:llm-capstone-all -->

## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）

> 下面附带 **`LLM Training Lab`** 的全部 **7 个完整源文件**，没有任何省略。

#### 文件 1/7：attention-mla-moe.ts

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

#### 文件 2/7：pretrain-bpe-fp8.ts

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

#### 文件 3/7：posttrain-sft-lora-dpo.ts

完整文件：`stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts`

```ts
/**
 * 后训练核心实验室：Assistant-Masked SFT、LoRA 低秩微调、以及 DPO 直接偏好优化
 *
 * 三大关键问题：
 * 1. SFT 时为什么要把 System/User Prompt 的 loss_mask 设为 0？
 *    因为我们想让模型学会“怎么回答”，而不是死记硬背“用户怎么提问”。
 * 2. LoRA 为什么能省 90%+ 显存？
 *    冻结原本庞大的 W0（绝对不改！），只在旁边挂一对极瘦的低秩矩阵 A、B，
 *    前向公式为 y = W0 * x + (alpha / rank) * B * (A * x)。
 * 3. DPO 怎么不用奖励模型也能学会人类偏好？
 *    直接把好回答（chosen）与坏回答（rejected）的相对概率差塞进 sigmoid 对数损失里优化。
 */

import { dotProduct } from './attention-mla-moe.ts'

// ==================== Assistant-Masked SFT Loss ====================

export interface MaskedSftResult {
  /** 只对 assistant 回复 token 求平均后的 SFT 损失 */
  loss: number
  /** 参与计算损失的 token 数量（mask === 1） */
  activeTokenCount: number
  /** 被屏蔽掉的 prompt/system token 数量（mask === 0） */
  maskedTokenCount: number
}

/**
 * 计算带掩码的监督微调（SFT）损失：
 *   lossMask[i] = 0 -> system / user 提示词 token，不计入梯度
 *   lossMask[i] = 1 -> assistant 目标回答 token，计入梯度
 */
export function computeAssistantMaskedSftLoss(
  tokenLosses: readonly number[],
  lossMask: readonly (0 | 1)[],
): MaskedSftResult {
  if (tokenLosses.length !== lossMask.length) {
    throw new Error(`tokenLosses(${tokenLosses.length}) 与 lossMask(${lossMask.length}) 长度必须一致`)
  }
  let lossSum = 0
  let activeTokenCount = 0
  let maskedTokenCount = 0

  for (let i = 0; i < tokenLosses.length; i++) {
    if (lossMask[i] === 1) {
      lossSum += tokenLosses[i]!
      activeTokenCount += 1
    } else {
      maskedTokenCount += 1
    }
  }

  return {
    loss: activeTokenCount > 0 ? lossSum / activeTokenCount : 0,
    activeTokenCount,
    maskedTokenCount,
  }
}

// ==================== LoRA 低秩微调线性层 ====================

export interface LoraConfig {
  /** 冻结的基座权重矩阵 W0，形状 [outDim][inDim] */
  baseWeight: readonly (readonly number[])[]
  /** 低秩维度 r（通常远小于 inDim / outDim，如 2, 4, 8, 16） */
  rank: number
  /** 缩放超参数 alpha，实际缩放系数为 alpha / rank */
  alpha: number
  /** 可选：自定义初始化矩阵 A，形状 [rank][inDim] */
  initA?: number[][]
  /** 可选：自定义初始化矩阵 B，形状 [outDim][rank]（默认全 0，保证初始输出等于基座） */
  initB?: number[][]
}

/**
 * 教学版 LoRA 线性层：
 *   y = W0 * x + (alpha / rank) * B * (A * x)
 *
 * 注意：baseWeight 在构造时做了深拷贝并 Object.freeze，
 * 任何训练步骤 stepGradient() 都只会更新 matrixA 和 matrixB，绝对不会碰 W0。
 */
export class LoraLinearLayer {
  readonly baseWeight: readonly (readonly number[])[]
  readonly outDim: number
  readonly inDim: number
  readonly rank: number
  readonly alpha: number
  matrixA: number[][]
  matrixB: number[][]

  constructor(config: LoraConfig) {
    if (config.baseWeight.length === 0 || config.baseWeight[0]!.length === 0) {
      throw new Error('baseWeight 不能为空')
    }
    this.outDim = config.baseWeight.length
    this.inDim = config.baseWeight[0]!.length
    this.rank = config.rank
    this.alpha = config.alpha

    // 深拷贝并冻结 W0，从语言机制上保证基座权重不可变
    this.baseWeight = Object.freeze(
      config.baseWeight.map((row) => Object.freeze([...row])),
    )

    // A 用确定性小随机数初始化，B 默认全 0（标准 LoRA 惯例：训练第 0 步 ΔW = B*A = 0）
    this.matrixA =
      config.initA?.map((row) => [...row]) ??
      Array.from({ length: this.rank }, (_, r) =>
        Array.from({ length: this.inDim }, (_, c) => 0.1 * Math.sin((r + 1) * (c + 2))),
      )
    this.matrixB =
      config.initB?.map((row) => [...row]) ??
      Array.from({ length: this.outDim }, () => new Array<number>(this.rank).fill(0))
  }

  /** 前向传播：y = W0 * x + (alpha / rank) * B * (A * x) */
  forward(x: readonly number[]): number[] {
    if (x.length !== this.inDim) {
      throw new Error(`输入维度(${x.length})与 inDim(${this.inDim}) 不匹配`)
    }
    const scale = this.alpha / this.rank
    // 1. 低秩瓶颈向量 h = A * x，长度仅为 rank
    const h = this.matrixA.map((row) => dotProduct(row, x))
    // 2. 输出 = 基座输出 W0 * x + 缩放后的低秩增量 scale * (B * h)
    const out: number[] = []
    for (let i = 0; i < this.outDim; i++) {
      const baseVal = dotProduct(this.baseWeight[i]!, x)
      const loraVal = dotProduct(this.matrixB[i]!, h)
      out.push(baseVal + scale * loraVal)
    }
    return out
  }

  /**
   * 参数节省比例：1 - (trainableParams / baseParams)
   * 其中 baseParams = outDim * inDim，trainableParams = rank * (inDim + outDim)。
   */
  parameterSavingsRatio(): number {
    const baseParams = this.outDim * this.inDim
    const trainableParams = this.rank * (this.inDim + this.outDim)
    return 1 - trainableParams / baseParams
  }

  /**
   * 执行一步 MSE 梯度下降，只更新 matrixA 和 matrixB，保持 W0 严格不变。
   * 返回更新前的均方误差损失（MSE）。
   */
  stepGradient(x: readonly number[], target: readonly number[], lr: number): number {
    if (target.length !== this.outDim) {
      throw new Error(`target 维度(${target.length})与 outDim(${this.outDim}) 不匹配`)
    }
    const scale = this.alpha / this.rank
    const h = this.matrixA.map((row) => dotProduct(row, x))
    const pred = this.forward(x)

    // 计算 MSE 损失及对输出 pred 的梯度 dL/dpred = 2 * (pred - target) / outDim
    let lossSum = 0
    const dPred: number[] = []
    for (let i = 0; i < this.outDim; i++) {
      const err = pred[i]! - target[i]!
      lossSum += err * err
      dPred.push((2 * err) / this.outDim)
    }
    const mseLoss = lossSum / this.outDim

    // 反向传播到 B 和 h（必须先算完 dH 再修改 matrixB！）
    const dH = new Array<number>(this.rank).fill(0)
    const gradB: number[][] = Array.from({ length: this.outDim }, () =>
      new Array<number>(this.rank).fill(0),
    )

    for (let i = 0; i < this.outDim; i++) {
      const gOut = scale * dPred[i]!
      for (let r = 0; r < this.rank; r++) {
        gradB[i]![r] = gOut * h[r]!
        dH[r] = dH[r]! + gOut * this.matrixB[i]![r]!
      }
    }

    // 同时更新 matrixB 和 matrixA
    for (let i = 0; i < this.outDim; i++) {
      for (let r = 0; r < this.rank; r++) {
        this.matrixB[i]![r] = this.matrixB[i]![r]! - lr * gradB[i]![r]!
      }
    }
    for (let r = 0; r < this.rank; r++) {
      for (let j = 0; j < this.inDim; j++) {
        this.matrixA[r]![j] = this.matrixA[r]![j]! - lr * (dH[r]! * x[j]!)
      }
    }

    return mseLoss
  }
}

// ==================== DPO 直接偏好优化 ====================

export interface DpoInput {
  /** 当前策略模型对“好回答 chosen”的对数概率 log P_pi(y_w | x) */
  policyChosenLogP: number
  /** 当前策略模型对“坏回答 rejected”的对数概率 log P_pi(y_l | x) */
  policyRejectedLogP: number
  /** 参考模型（冻结的 SFT 基座）对“好回答”的对数概率 */
  refChosenLogP: number
  /** 参考模型对“坏回答”的对数概率 */
  refRejectedLogP: number
  /** 温度/KL 约束强度 beta（常见 0.1 ~ 0.5） */
  beta: number
  /** 学习率 */
  lr: number
}

export interface DpoStepResult {
  /** DPO 损失：-log(sigmoid(beta * margin)) */
  loss: number
  /** 隐式好回答奖励：beta * (logP_w - logRef_w) */
  chosenReward: number
  /** 隐式坏回答奖励：beta * (logP_l - logRef_l) */
  rejectedReward: number
  /** 奖励间隔：chosenReward - rejectedReward（越大说明越能区分好坏） */
  rewardMargin: number
  /** 梯度下降一步后更新的 policyChosenLogP */
  updatedPolicyChosenLogP: number
  /** 梯度下降一步后更新的 policyRejectedLogP */
  updatedPolicyRejectedLogP: number
  /** 更新后的奖励间隔（严格高于更新前） */
  updatedRewardMargin: number
}

/** 数值稳定的 log(sigmoid(z)) 计算 */
function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z)
    return 1 / (1 + ez)
  }
  const ez = Math.exp(z)
  return ez / (1 + ez)
}

/**
 * DPO 精确损失与一步梯度更新：
 *   r_w    = beta * (logP_w - logRef_w)
 *   r_l    = beta * (logP_l - logRef_l)
 *   margin = r_w - r_l
 *   loss   = -log(sigmoid(margin))
 *
 * 反向梯度非常优雅：
 *   d(loss) / d(logP_w) = -beta * (1 - sigmoid(margin))
 *   d(loss) / d(logP_l) = +beta * (1 - sigmoid(margin))
 * 也就是：同时拉高好回答的对数概率，压低坏回答的对数概率！
 */
export function computeDpoLossAndStep(input: DpoInput): DpoStepResult {
  const chosenReward = input.beta * (input.policyChosenLogP - input.refChosenLogP)
  const rejectedReward = input.beta * (input.policyRejectedLogP - input.refRejectedLogP)
  const rewardMargin = chosenReward - rejectedReward

  const prob = sigmoid(rewardMargin)
  const loss = -Math.log(Math.max(prob, 1e-12))

  // 解析梯度
  const commonCoeff = input.beta * (1 - prob)
  const gradChosen = -commonCoeff
  const gradRejected = commonCoeff

  const updatedPolicyChosenLogP = input.policyChosenLogP - input.lr * gradChosen
  const updatedPolicyRejectedLogP = input.policyRejectedLogP - input.lr * gradRejected

  const updatedChosenReward = input.beta * (updatedPolicyChosenLogP - input.refChosenLogP)
  const updatedRejectedReward = input.beta * (updatedPolicyRejectedLogP - input.refRejectedLogP)
  const updatedRewardMargin = updatedChosenReward - updatedRejectedReward

  return {
    loss,
    chosenReward,
    rejectedReward,
    rewardMargin,
    updatedPolicyChosenLogP,
    updatedPolicyRejectedLogP,
    updatedRewardMargin,
  }
}
```

#### 文件 4/7：rl-grpo-rlvr.ts

完整文件：`stages/llm-training-lab/capstone/rl-grpo-rlvr.ts`

```ts
/**
 * 强化学习与蒸馏实验室：RLVR 规则验证器、GRPO 组内相对优势、
 * PPO-Clip + Schulman 非负 KL 惩罚、无 Critic 小型 RLVR 训练闭环、以及 R1 蒸馏迁移。
 *
 * DeepSeek-R1 最震撼的工程突破在于：
 * 砍掉了臃肿且难调的 Critic 价值网络，只靠同题采样 G 条轨迹的“组内平均分”做 baseline，
 * 再加上可验证奖励（RLVR，如数学答案比对），就能稳定涌现出长链条推理能力。
 */

import { createSeededRng } from './attention-mla-moe.ts'

// ==================== RLVR 确定性格式与答案验证器 ====================

export interface VerifierResult {
  /** 格式奖励：包含合法的 <think>...</think> 且其后有最终回答则为 0.2，否则为 0 */
  formatReward: number
  /** 正确性奖励：提取出的最终答案与标准答案一致则为 1.0，否则为 0 */
  accuracyReward: number
  /** 总奖励：formatReward + accuracyReward */
  totalReward: number
  /** 从模型输出中提取出的最终答案文本（未找到则为 null） */
  extractedAnswer: string | null
}

/**
 * 规范化答案字符串，忽略首尾空白、千分位逗号和常见的 "#### " / "答案：" 前缀
 */
function normalizeAnswer(raw: string): string {
  return raw
    .trim()
    .replace(/,/g, '')
    .replace(/\.$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/**
 * 确定性 RLVR（Reinforcement Learning with Verifiable Rewards）验证器：
 * 1. 检查输出是否遵循 `<think>推理过程</think>` + 最终答案的格式；
 * 2. 提取 `#### <answer>`、`<answer>...</answer>` 或 `</think>` 之后的最后一段数字/答案；
 * 3. 与 `expectedAnswer` 精确对比，给出客观、防作弊的奖励信号。
 */
export function verifyMathAndFormatReward(output: string, expectedAnswer: string): VerifierResult {
  const thinkMatch = /<think>([\s\S]*?)<\/think>/i.exec(output)
  const hasThinkTags = thinkMatch !== null && thinkMatch[1]!.trim().length > 0
  const afterThink = thinkMatch
    ? output.slice(thinkMatch.index + thinkMatch[0].length).trim()
    : output.trim()

  const formatReward = hasThinkTags && afterThink.length > 0 ? 0.2 : 0

  let extractedAnswer: string | null = null
  const answerTagMatch = /<answer>([\s\S]*?)<\/answer>/i.exec(afterThink)
  const hashMatch = /####\s*([^\n]+)/.exec(afterThink)

  if (answerTagMatch) {
    extractedAnswer = answerTagMatch[1]!.trim()
  } else if (hashMatch) {
    extractedAnswer = hashMatch[1]!.trim()
  } else if (afterThink.length > 0) {
    // 回退：取最后一行中的最后一个数值，若无数值则取最后一行文本
    const lines = afterThink.split('\n').map((l) => l.trim()).filter(Boolean)
    const lastLine = lines.at(-1) ?? ''
    const numMatches = lastLine.match(/-?\d+(?:\.\d+)?/g)
    extractedAnswer = numMatches ? numMatches.at(-1)! : lastLine
  }

  const expectedNorm = normalizeAnswer(expectedAnswer)
  const extractedNorm = extractedAnswer === null ? '' : normalizeAnswer(extractedAnswer)
  const accuracyReward = extractedNorm.length > 0 && extractedNorm === expectedNorm ? 1.0 : 0

  return {
    formatReward,
    accuracyReward,
    totalReward: Number((formatReward + accuracyReward).toFixed(4)),
    extractedAnswer,
  }
}

// ==================== GRPO 组内相对优势 ====================

/**
 * 计算 GRPO 的组内相对优势（Group Relative Advantage）：
 *   A_i = (r_i - mean(r)) / (std(r) + eps)
 *
 * 边界安全：如果一组里所有回答得分完全一样（std === 0），直接返回全 0 向量，
 * 避免除零或产生 NaN，此时这组样本对策略更新的信号为零。
 */
export function computeGroupRelativeAdvantages(rewards: readonly number[], eps = 1e-8): number[] {
  if (rewards.length === 0) return []
  const mean = rewards.reduce((acc, r) => acc + r, 0) / rewards.length
  let varSum = 0
  for (const r of rewards) {
    const diff = r - mean
    varSum += diff * diff
  }
  const std = Math.sqrt(varSum / rewards.length)
  if (std === 0) {
    return new Array<number>(rewards.length).fill(0)
  }
  return rewards.map((r) => (r - mean) / (std + eps))
}

// ==================== GRPO 单步策略更新（PPO-Clip + Schulman KL） ====================

export interface GrpoStepInput {
  /** 当前策略对组内各轨迹的对数概率 */
  policyLogProbs: readonly number[]
  /** 采样时旧策略对组内各轨迹的对数概率 */
  oldLogProbs: readonly number[]
  /** 冻结参考模型对组内各轨迹的对数概率 */
  refLogProbs: readonly number[]
  /** 组内各轨迹获得的奖励 */
  rewards: readonly number[]
  /** PPO 裁剪阈值 epsilon（常见 0.2） */
  clipEps?: number
  /** KL 惩罚系数 beta（常见 0.01 ~ 0.04） */
  klBeta?: number
  /** 策略更新学习率 */
  lr?: number
}

export interface GrpoStepResult {
  /** 组内相对优势 A_i */
  advantages: number[]
  /** 重要性采样比率 rho_i = exp(policy - old) */
  ratios: number[]
  /** 裁剪后的代理目标（越高越好） */
  surrogateObjective: number
  /** Schulman 无偏非负 KL 估计值的组内均值 */
  meanKl: number
  /** GRPO 总目标损失：-(surrogateObjective - klBeta * meanKl) */
  loss: number
  /** 梯度下降一步后更新的 policyLogProbs */
  updatedPolicyLogProbs: number[]
}

/**
 * 计算 Schulman (2020) 无偏非负 KL 散度估计器（DeepSeekMath / DeepSeek-R1 同款）：
 *   kl = exp(ref - policy) - (ref - policy) - 1
 * 因为 e^x - x - 1 >= 0 对所有实数 x 恒成立，数值非常稳定。
 */
export function computeSchulmanKl(refLogProb: number, policyLogProb: number): number {
  const diff = refLogProb - policyLogProb
  return Math.exp(diff) - diff - 1
}

/**
 * 执行一步 GRPO 策略更新（无需 Critic 网络）。
 */
export function grpoPolicyStep(input: GrpoStepInput): GrpoStepResult {
  const n = input.policyLogProbs.length
  if (
    input.oldLogProbs.length !== n ||
    input.refLogProbs.length !== n ||
    input.rewards.length !== n
  ) {
    throw new Error('policyLogProbs、oldLogProbs、refLogProbs、rewards 长度必须一致')
  }
  const clipEps = input.clipEps ?? 0.2
  const klBeta = input.klBeta ?? 0.04
  const lr = input.lr ?? 0.1

  const advantages = computeGroupRelativeAdvantages(input.rewards)
  const ratios: number[] = []
  const updatedPolicyLogProbs: number[] = []

  let surrogateSum = 0
  let klSum = 0

  for (let i = 0; i < n; i++) {
    const logP = input.policyLogProbs[i]!
    const oldLogP = input.oldLogProbs[i]!
    const refLogP = input.refLogProbs[i]!
    const adv = advantages[i]!

    const ratio = Math.exp(logP - oldLogP)
    ratios.push(ratio)

    const clippedRatio = Math.max(1 - clipEps, Math.min(1 + clipEps, ratio))
    const unclippedObj = ratio * adv
    const clippedObj = clippedRatio * adv
    const chosenObj = Math.min(unclippedObj, clippedObj)
    surrogateSum += chosenObj

    const kl = computeSchulmanKl(refLogP, logP)
    klSum += kl

    // 当未处于裁剪截断区时，对 surrogate 求导 d(ratio * adv)/d(logP) = ratio * adv
    const isClipped =
      (adv > 0 && ratio > 1 + clipEps) || (adv < 0 && ratio < 1 - clipEps)
    const surrGrad = isClipped ? 0 : (ratio * adv) / n
    // d(kl)/d(logP) = 1 - exp(ref - logP)
    const klGrad = (1 - Math.exp(refLogP - logP)) / n

    // 目标是最大化 (surrogate - klBeta * kl)，即最小化 loss = -(surrogate - klBeta * kl)
    const lossGrad = -surrGrad + klBeta * klGrad
    updatedPolicyLogProbs.push(logP - lr * lossGrad)
  }

  const surrogateObjective = n > 0 ? surrogateSum / n : 0
  const meanKl = n > 0 ? klSum / n : 0
  const loss = -(surrogateObjective - klBeta * meanKl)

  return {
    advantages,
    ratios,
    surrogateObjective,
    meanKl,
    loss,
    updatedPolicyLogProbs,
  }
}

// ==================== 多步 GRPO / RLVR 小型训练闭环 ====================

export interface GrpoExperimentOptions {
  /** 训练步数 */
  steps: number
  /** 每步同题采样的轨迹条数 G */
  groupSize: number
  /** 随机种子（保证实验可复现） */
  seed?: number
  /** 学习率 */
  lr?: number
  /** KL 惩罚系数 */
  klBeta?: number
}

export interface GrpoExperimentLog {
  step: number
  /** 当前策略生成合法 <think>...</think> 且答对的概率 */
  accuracy: number
  /** 本步 G 条轨迹的平均总奖励 */
  meanReward: number
  /** 与参考策略的平均 KL 散度 */
  meanKl: number
}

export interface GrpoExperimentResult {
  history: GrpoExperimentLog[]
  initialAccuracy: number
  finalAccuracy: number
  initialMeanReward: number
  finalMeanReward: number
}

/**
 * 模拟一个可复现的 GRPO + RLVR 多步训练闭环（零 Critic）：
 * 策略只维护一个标量 logit（表示模型走“认真推理并给出正确格式”的概率），
 * 每步按当前概率采样 G 条回答，用真实的 `verifyMathAndFormatReward` 打分，
 * 再用组内相对优势 A_i 更新 logit，观察平均奖励与准确率稳步攀升。
 */
export function runGrpoMiniExperiment(options: GrpoExperimentOptions): GrpoExperimentResult {
  const rng = createSeededRng(options.seed ?? 42)
  const lr = options.lr ?? 0.25
  const klBeta = options.klBeta ?? 0.02

  // 初始策略偏弱：答对概率约 sigmoid(-1.2) ≈ 23%
  let policyLogit = -1.2
  const refLogit = -1.2
  const history: GrpoExperimentLog[] = []

  const sigmoid = (z: number) => 1 / (1 + Math.exp(-z))

  for (let step = 1; step <= options.steps; step++) {
    const pCorrect = sigmoid(policyLogit)
    const pRefCorrect = sigmoid(refLogit)

    const outputs: string[] = []
    const rewards: number[] = []
    const actions: number[] = []

    for (let g = 0; g < options.groupSize; g++) {
      const isGood = rng() < pCorrect
      actions.push(isGood ? 1 : 0)
      const output = isGood
        ? '<think>先算 12 * 12 = 144，再加 1 = 145。</think>\n#### 145'
        : '我觉得大概是 140 吧。'
      outputs.push(output)
      rewards.push(verifyMathAndFormatReward(output, '145').totalReward)
    }

    const advantages = computeGroupRelativeAdvantages(rewards)
    const meanReward = rewards.reduce((a, b) => a + b, 0) / rewards.length
    const accuracy =
      outputs.filter((o) => verifyMathAndFormatReward(o, '145').accuracyReward === 1).length /
      outputs.length

    // 组内策略梯度：d log p(a) / d logit = a - pCorrect
    let gradSum = 0
    for (let g = 0; g < options.groupSize; g++) {
      const dLogP = actions[g]! - pCorrect
      gradSum += advantages[g]! * dLogP
    }
    const meanKl =
      pCorrect * Math.log((pCorrect + 1e-12) / (pRefCorrect + 1e-12)) +
      (1 - pCorrect) * Math.log((1 - pCorrect + 1e-12) / (1 - pRefCorrect + 1e-12))

    const klGrad = pCorrect - pRefCorrect
    policyLogit += lr * (gradSum / options.groupSize - klBeta * klGrad)

    history.push({ step, accuracy, meanReward, meanKl: Math.max(0, meanKl) })
  }

  return {
    history,
    initialAccuracy: history[0]?.accuracy ?? 0,
    finalAccuracy: history.at(-1)?.accuracy ?? 0,
    initialMeanReward: history[0]?.meanReward ?? 0,
    finalMeanReward: history.at(-1)?.meanReward ?? 0,
  }
}

// ==================== R1 推理蒸馏迁移模拟 ====================

export interface DistillationOptions {
  /** 教师模型（如 DeepSeek-R1）在各推理词元上的目标概率分布 */
  teacherProbs: readonly number[]
  /** 学生小模型的初始 logits */
  studentInitLogits: readonly number[]
  /** 蒸馏迭代步数 */
  steps: number
  /** 学习率 */
  lr?: number
}

export interface DistillationResult {
  initialKl: number
  finalKl: number
  initialCeLoss: number
  finalCeLoss: number
  studentFinalProbs: number[]
  klHistory: number[]
}

function softmaxLocal(logits: readonly number[]): number[] {
  let maxVal = -Infinity
  for (const v of logits) {
    if (v > maxVal) maxVal = v
  }
  const exps = logits.map((v) => Math.exp(v - maxVal))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map((e) => e / sum)
}

function klDivergence(p: readonly number[], q: readonly number[]): number {
  let kl = 0
  for (let i = 0; i < p.length; i++) {
    if (p[i]! > 0) {
      kl += p[i]! * Math.log(p[i]! / Math.max(q[i]!, 1e-12))
    }
  }
  return kl
}

function crossEntropySoft(p: readonly number[], q: readonly number[]): number {
  let ce = 0
  for (let i = 0; i < p.length; i++) {
    if (p[i]! > 0) {
      ce -= p[i]! * Math.log(Math.max(q[i]!, 1e-12))
    }
  }
  return ce
}

/**
 * 模拟把大模型（Teacher，如 R1）的软分布通过 KL / 交叉熵蒸馏迁移给小模型（Student）：
 * 对 logits 的梯度极其简洁：d(CE(P_t || P_s)) / d(logits_s) = P_s - P_t。
 */
export function simulateDistillationTransfer(options: DistillationOptions): DistillationResult {
  const lr = options.lr ?? 0.5
  const logits = [...options.studentInitLogits]
  const teacher = options.teacherProbs
  const klHistory: number[] = []

  const initProbs = softmaxLocal(logits)
  const initialKl = klDivergence(teacher, initProbs)
  const initialCeLoss = crossEntropySoft(teacher, initProbs)

  for (let step = 0; step < options.steps; step++) {
    const studentProbs = softmaxLocal(logits)
    klHistory.push(klDivergence(teacher, studentProbs))
    for (let i = 0; i < logits.length; i++) {
      logits[i] = logits[i]! - lr * (studentProbs[i]! - teacher[i]!)
    }
  }

  const studentFinalProbs = softmaxLocal(logits)
  const finalKl = klDivergence(teacher, studentFinalProbs)
  const finalCeLoss = crossEntropySoft(teacher, studentFinalProbs)

  return {
    initialKl,
    finalKl,
    initialCeLoss,
    finalCeLoss,
    studentFinalProbs,
    klHistory,
  }
}
```

#### 文件 5/7：cli.ts

完整文件：`stages/llm-training-lab/capstone/cli.ts`

```ts
/**
 * LLM 训练实验室 CLI 入口
 * 用法：npx tsx stages/llm-training-lab/capstone/cli.ts --lab attention|pretrain|posttrain|grpo|all
 */

import {
  runAllLabs,
  runAttentionLab,
  runGrpoLab,
  runPosttrainLab,
  runPretrainLab,
} from './demo.ts'

function parseLabArg(argv: readonly string[]): string {
  const flagIndex = argv.indexOf('--lab')
  if (flagIndex >= 0 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1]!.toLowerCase()
  }
  const eqArg = argv.find((arg) => arg.startsWith('--lab='))
  if (eqArg) {
    return eqArg.slice('--lab='.length).toLowerCase()
  }
  return 'all'
}

const lab = parseLabArg(process.argv.slice(2))

switch (lab) {
  case 'attention':
    runAttentionLab()
    break
  case 'pretrain':
    runPretrainLab()
    break
  case 'posttrain':
    runPosttrainLab()
    break
  case 'grpo':
    runGrpoLab()
    break
  case 'all':
    runAllLabs()
    break
  default:
    console.error(`未知实验名称: "${lab}"。可选值: attention | pretrain | posttrain | grpo | all`)
    process.exitCode = 1
}
```

#### 文件 6/7：demo.ts

完整文件：`stages/llm-training-lab/capstone/demo.ts`

```ts
/**
 * LLM 训练全景实验室总览演示（Capstone Demo）
 * 一键运行四大实验：
 * 1. 注意力、MLA 低秩 KV 压缩、Lightning Indexer Top-K 与无辅助损失 MoE 路由
 * 2. Mini BPE 分词、交叉熵 / PPL / MTP、FP8 块级量化与 Chinchilla 算力对比
 * 3. Assistant-Masked SFT、LoRA 低秩微调与 DPO 偏好对齐
 * 4. RLVR 规则验证器、GRPO 组内相对优势闭环与 R1 蒸馏迁移
 */

import {
  DeepSeekMoERouter,
  compareMhaVsMlaKvCache,
  compressAndReconstructKv,
  createSeededRng,
  lightningIndexerTopK,
  scaledDotProductAttention,
} from './attention-mla-moe.ts'
import {
  computeMtpLoss,
  crossEntropyLoss,
  decodeBpe,
  encodeBpe,
  estimateTrainingCompute,
  perplexity,
  quantizeFp8BlockWise,
  quantizeFp8PerTensor,
  trainMiniBpe,
} from './pretrain-bpe-fp8.ts'
import {
  LoraLinearLayer,
  computeAssistantMaskedSftLoss,
  computeDpoLossAndStep,
} from './posttrain-sft-lora-dpo.ts'
import {
  computeGroupRelativeAdvantages,
  grpoPolicyStep,
  runGrpoMiniExperiment,
  simulateDistillationTransfer,
  verifyMathAndFormatReward,
} from './rl-grpo-rlvr.ts'

export function runAttentionLab(): void {
  console.log('\n================================================================')
  console.log('实验 1：Attention / MLA KV 压缩 / Lightning Indexer / 无辅助损失 MoE')
  console.log('================================================================')

  const q = [
    [1.0, 0.2, 0.0, 0.5],
    [0.0, 1.0, 0.5, 0.0],
  ]
  const k = [
    [1.0, 0.1, 0.0, 0.4],
    [0.1, 0.9, 0.6, 0.0],
    [0.2, 0.2, 0.8, 0.2],
  ]
  const v = [
    [10, 0],
    [0, 10],
    [5, 5],
  ]
  const attn = scaledDotProductAttention(q, k, v)
  console.log('1) Scaled Dot-Product Attention 权重行和验证：')
  attn.weights.forEach((row, i) => {
    const sum = row.reduce((a, b) => a + b, 0)
    console.log(`   Query[${i}] weights = [${row.map((x) => x.toFixed(3)).join(', ')}] (sum=${sum.toFixed(4)})`)
  })

  const kvCache = compareMhaVsMlaKvCache({
    numLayers: 61,
    numHeads: 128,
    headDim: 128,
    seqLen: 32768,
    kvLatentDim: 512,
    ropeHeadDim: 64,
    bytesPerElement: 2,
  })
  console.log('\n2) MHA vs DeepSeek MLA KV Cache（61层 / 32K上下文 / BF16）：')
  console.table([
    { 方案: '标准 MHA', 每层每Token元素: kvCache.mhaElementsPerTokenPerLayer, 总显存_GB: (kvCache.mhaBytes / 1e9).toFixed(2) },
    { 方案: 'DeepSeek MLA', 每层每Token元素: kvCache.mlaElementsPerTokenPerLayer, 总显存_GB: (kvCache.mlaBytes / 1e9).toFixed(2) },
  ])
  console.log(`   压缩比: ${kvCache.compressionRatio.toFixed(2)}x | 节省显存: ${(kvCache.savingsRatio * 100).toFixed(2)}%`)

  const kvDemo = compressAndReconstructKv(
    [1.2, 0.8, -0.5, 0.3],
    [
      [0.7, 0.5, 0.0, 0.1],
      [0.0, 0.1, -0.8, 0.5],
    ],
    [
      [0.9, 0.0],
      [0.6, 0.1],
      [0.0, -0.9],
      [0.1, 0.6],
    ],
  )
  console.log(`   低秩重建演示: 4维 -> ${kvDemo.latent.length}维 latent, MSE=${kvDemo.reconstructionMse.toFixed(4)}`)

  const idx = lightningIndexerTopK(
    [1, 0, 0],
    [
      [0.1, 0.9, 0],
      [0.95, 0.05, 0],
      [-0.5, 0.2, 0.1],
      [0.8, 0.1, 0],
      [0.0, 0.0, 1.0],
      [0.6, 0.2, 0.1],
    ],
    2,
  )
  console.log(`\n3) Lightning Indexer Top-2：选中下标 [${idx.selectedIndices.join(', ')}], 节省 ${(idx.savingsRatio * 100).toFixed(1)}% 计算`)

  const rng = createSeededRng(7)
  const router = new DeepSeekMoERouter({ numRoutedExperts: 4, numSharedExperts: 1, topK: 1, biasUpdateRate: 0.15 })
  const batch: number[][] = Array.from({ length: 80 }, () => [
    0.9 + rng() * 0.2,
    0.4 + rng() * 0.2,
    0.2 + rng() * 0.2,
    0.1 + rng() * 0.2,
  ])
  const step0 = router.stepBatchAndUpdateBias(batch)
  let last = step0
  for (let i = 0; i < 15; i++) last = router.stepBatchAndUpdateBias(batch)
  console.log('\n4) DeepSeek MoE 无辅助损失动态偏置负载均衡：')
  console.table([
    { 阶段: 'Step 1 (初始)', 专家负载: `[${step0.expertCounts.join(', ')}]`, 标准差: step0.loadStd.toFixed(2), 最大均值比: step0.maxToMeanRatio.toFixed(2) },
    { 阶段: 'Step 16 (收敛)', 专家负载: `[${last.expertCounts.join(', ')}]`, 标准差: last.loadStd.toFixed(2), 最大均值比: last.maxToMeanRatio.toFixed(2) },
  ])
}

export function runPretrainLab(): void {
  console.log('\n================================================================')
  console.log('实验 2：BPE 分词 / 交叉熵 & MTP / FP8 块级量化 / Chinchilla 算力')
  console.log('================================================================')

  const corpus = 'deepseek deepseek attention transformer attention deep learning'
  const bpe = trainMiniBpe(corpus, 10)
  const sample = 'deepseek attention'
  const encoded = encodeBpe(sample, bpe)
  const decoded = decodeBpe(encoded, bpe)
  console.log(`1) Mini BPE: 原始字符=${sample.length} -> 编码长度=${encoded.length} | 无损还原="${decoded}" (匹配=${decoded === sample})`)

  const ce = crossEntropyLoss([2.5, 0.3, -0.8, 0.1], 0)
  const ppl = perplexity(ce)
  const mtp = computeMtpLoss(ce, [ce * 1.15, ce * 1.3], 0.3)
  console.log(`2) Cross-Entropy=${ce.toFixed(4)} | PPL=${ppl.toFixed(3)} | MTP 加权总损失=${mtp.toFixed(4)}`)

  const rng = createSeededRng(123)
  const activations = Array.from({ length: 256 }, () => (rng() - 0.5) * 0.8)
  activations[10] = 280.0
  activations[12] = -240.0
  const fp8Tensor = quantizeFp8PerTensor(activations)
  const fp8Block = quantizeFp8BlockWise(activations, 64)
  console.log('\n3) FP8 E4M3 量化对比（含离群值 280 / -240）：')
  console.table([
    { 策略: 'Per-Tensor（整张量）', 缩放因子数: fp8Tensor.scales.length, MSE: fp8Tensor.mse.toFixed(6), 最大误差: fp8Tensor.maxAbsError.toFixed(4) },
    { 策略: 'Block-Wise（block=64）', 缩放因子数: fp8Block.scales.length, MSE: fp8Block.mse.toFixed(6), 最大误差: fp8Block.maxAbsError.toFixed(4) },
  ])

  const compute = estimateTrainingCompute({ totalParamsB: 671, activeParamsB: 37, tokensT: 14.8 })
  console.log('\n4) Chinchilla 算力缩放对比（671B 总参 vs 37B 激活，14.8T tokens）：')
  console.table([
    { 架构: '全参 Dense (671B)', 估算FLOPs: compute.denseFlops.toExponential(2), 相对算力: '100.0%' },
    { 架构: 'DeepSeek MoE (37B 激活)', 估算FLOPs: compute.moeActiveFlops.toExponential(2), 相对算力: `${((1 - compute.computeSavingsRatio) * 100).toFixed(2)}%` },
  ])
}

export function runPosttrainLab(): void {
  console.log('\n================================================================')
  console.log('实验 3：Assistant-Masked SFT / LoRA 微调 / DPO 直接偏好优化')
  console.log('================================================================')

  const sft = computeAssistantMaskedSftLoss([2.1, 1.8, 1.9, 0.4, 0.2, 0.3], [0, 0, 0, 1, 1, 1])
  console.log(`1) SFT 掩码损失: loss=${sft.loss.toFixed(4)} (参与=${sft.activeTokenCount} tokens, 屏蔽 prompt=${sft.maskedTokenCount} tokens)`)

  const baseWeight = [
    [0.5, -0.2, 0.1, 0.3, 0.0, 0.2, -0.1, 0.4],
    [0.2, 0.4, -0.3, 0.1, 0.5, -0.2, 0.3, 0.0],
    [-0.1, 0.3, 0.6, -0.2, 0.1, 0.4, 0.2, -0.3],
    [0.3, -0.1, 0.2, 0.5, -0.3, 0.1, 0.4, 0.2],
  ]
  const lora = new LoraLinearLayer({ baseWeight, rank: 1, alpha: 2 })
  const x = [1, 0.5, -0.5, 0.2, 0.8, -0.3, 0.4, 0.1]
  const target = [1.5, -0.5, 1.2, 0.9]
  const loss0 = lora.stepGradient(x, target, 0.2)
  let lossLast = loss0
  for (let i = 0; i < 20; i++) lossLast = lora.stepGradient(x, target, 0.2)
  console.log(`2) LoRA (rank=1, alpha=2): 参数节省=${(lora.parameterSavingsRatio() * 100).toFixed(1)}% | MSE ${loss0.toFixed(4)} -> ${lossLast.toFixed(4)} (W0 严格冻结)`)

  const dpo = computeDpoLossAndStep({
    policyChosenLogP: -2.0,
    policyRejectedLogP: -1.8,
    refChosenLogP: -2.1,
    refRejectedLogP: -1.9,
    beta: 0.2,
    lr: 0.5,
  })
  console.log(`3) DPO 一步更新: loss=${dpo.loss.toFixed(4)} | rewardMargin ${dpo.rewardMargin.toFixed(4)} -> ${dpo.updatedRewardMargin.toFixed(4)}`)
}

export function runGrpoLab(): void {
  console.log('\n================================================================')
  console.log('实验 4：RLVR 验证器 / GRPO 无 Critic 训练闭环 / R1 蒸馏迁移')
  console.log('================================================================')

  const ok = verifyMathAndFormatReward('<think>6 * 7 = 42</think>\n#### 42', '42')
  const bad = verifyMathAndFormatReward('大概是 40 吧', '42')
  console.log(`1) RLVR 验证器: 正确样本总分=${ok.totalReward} | 错误样本总分=${bad.totalReward}`)

  const adv = computeGroupRelativeAdvantages([1.2, 0.0, 0.2, 1.2])
  console.log(`2) GRPO 组内相对优势 A_i = [${adv.map((a) => a.toFixed(2)).join(', ')}]`)

  const step = grpoPolicyStep({
    policyLogProbs: [-1.0, -1.2, -1.1, -0.9],
    oldLogProbs: [-1.0, -1.2, -1.1, -0.9],
    refLogProbs: [-1.1, -1.1, -1.1, -1.1],
    rewards: [1.2, 0.0, 0.2, 1.2],
  })
  console.log(`   GRPO 单步: surrogate=${step.surrogateObjective.toFixed(4)} | meanKL=${step.meanKl.toFixed(5)}`)

  const exp = runGrpoMiniExperiment({ steps: 25, groupSize: 12, seed: 42, lr: 0.35 })
  console.log(`3) GRPO+RLVR 闭环 (25步): 准确率 ${(exp.initialAccuracy * 100).toFixed(1)}% -> ${(exp.finalAccuracy * 100).toFixed(1)}% | 平均奖励 ${exp.initialMeanReward.toFixed(2)} -> ${exp.finalMeanReward.toFixed(2)}`)

  const distill = simulateDistillationTransfer({
    teacherProbs: [0.65, 0.2, 0.1, 0.05],
    studentInitLogits: [0, 0, 0, 0],
    steps: 20,
    lr: 0.8,
  })
  console.log(`4) R1 蒸馏迁移: KL ${distill.initialKl.toFixed(4)} -> ${distill.finalKl.toFixed(4)} | CE ${distill.initialCeLoss.toFixed(4)} -> ${distill.finalCeLoss.toFixed(4)}`)
}

export function runAllLabs(): void {
  runAttentionLab()
  runPretrainLab()
  runPosttrainLab()
  runGrpoLab()
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runAllLabs()
}
```

#### 文件 7/7：llm-training-lab.test.ts

完整文件：`stages/llm-training-lab/capstone/llm-training-lab.test.ts`

```ts
import { describe, expect, it } from 'vitest'
import {
  DeepSeekMoERouter,
  compareMhaVsMlaKvCache,
  compressAndReconstructKv,
  createSeededRng,
  dotProduct,
  lightningIndexerTopK,
  scaledDotProductAttention,
  softmax,
} from './attention-mla-moe.ts'
import {
  computeMtpLoss,
  crossEntropyLoss,
  decodeBpe,
  encodeBpe,
  estimateTrainingCompute,
  perplexity,
  quantizeFp8BlockWise,
  quantizeFp8PerTensor,
  trainMiniBpe,
} from './pretrain-bpe-fp8.ts'
import {
  LoraLinearLayer,
  computeAssistantMaskedSftLoss,
  computeDpoLossAndStep,
} from './posttrain-sft-lora-dpo.ts'
import {
  computeGroupRelativeAdvantages,
  computeSchulmanKl,
  grpoPolicyStep,
  runGrpoMiniExperiment,
  simulateDistillationTransfer,
  verifyMathAndFormatReward,
} from './rl-grpo-rlvr.ts'

describe('LLM Training Lab Capstone', () => {
  it('1. softmax 与 scaledDotProductAttention 每一行权重之和必须为 1', () => {
    const probs = softmax([1000, 1001, 999])
    expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    expect(probs.every((p) => Number.isFinite(p) && p > 0)).toBe(true)

    const attn = scaledDotProductAttention(
      [
        [1, 0, 0],
        [0, 1, 0],
      ],
      [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      [
        [10, 0],
        [0, 10],
        [5, 5],
      ],
    )
    expect(attn.weights).toHaveLength(2)
    expect(attn.output).toHaveLength(2)
    for (const row of attn.weights) {
      expect(row.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    }
    expect(dotProduct([1, 2, 3], [4, 5, 6])).toBe(32)
  })

  it('2. DeepSeek MLA KV Cache 压缩比应显著高于 10x，且低秩重建可正常运行', () => {
    const cmp = compareMhaVsMlaKvCache({
      numLayers: 61,
      numHeads: 128,
      headDim: 128,
      seqLen: 32768,
      kvLatentDim: 512,
      ropeHeadDim: 64,
      bytesPerElement: 2,
    })
    expect(cmp.compressionRatio).toBeGreaterThan(50)
    expect(cmp.savingsRatio).toBeGreaterThan(0.95)
    expect(cmp.mlaBytes).toBeLessThan(cmp.mhaBytes)

    const recon = compressAndReconstructKv(
      [1, 2, 3, 4],
      [
        [0.5, 0.5, 0, 0],
        [0, 0, 0.5, 0.5],
      ],
      [
        [1, 0],
        [1, 0],
        [0, 1],
        [0, 1],
      ],
    )
    expect(recon.latent).toHaveLength(2)
    expect(recon.reconstructed).toHaveLength(4)
    expect(recon.compressionRatio).toBe(2)
    expect(recon.reconstructionMse).toBeCloseTo(0.25, 6)
  })

  it('3. Lightning Indexer Top-K 应精准挑出相关性最高的 token 并返回节省比例', () => {
    const res = lightningIndexerTopK(
      [1, 0, 0],
      [
        [0.0, 1.0, 0.0],
        [0.9, 0.1, 0.0],
        [-1.0, 0.0, 0.0],
        [0.7, 0.0, 0.0],
      ],
      2,
    )
    expect(res.selectedIndices).toEqual([1, 3])
    expect(res.savingsRatio).toBeCloseTo(0.5, 6)
  })

  it('4. DeepSeekMoERouter 无辅助损失动态偏置应让负载标准差显著下降', () => {
    const rng = createSeededRng(42)
    const router = new DeepSeekMoERouter({
      numRoutedExperts: 4,
      numSharedExperts: 1,
      topK: 1,
      biasUpdateRate: 0.12,
    })
    // 人为构造严重偏科的亲和力得分：专家 0 始终最受欢迎
    const batch = Array.from({ length: 80 }, () => [
      1.0 + rng() * 0.1,
      0.5 + rng() * 0.1,
      0.3 + rng() * 0.1,
      0.1 + rng() * 0.1,
    ])
    const first = router.stepBatchAndUpdateBias(batch)
    let latest = first
    for (let i = 0; i < 20; i++) {
      latest = router.stepBatchAndUpdateBias(batch)
    }
    expect(latest.loadStd).toBeLessThan(first.loadStd)
    expect(latest.maxToMeanRatio).toBeLessThan(first.maxToMeanRatio)
    // 过载专家 0 的 bias 应该被压成负数
    expect(latest.biases[0]!).toBeLessThan(0)
  })

  it('5. Mini BPE 应真实压缩 token 数并保证 100% 无损 round-trip 编解码', () => {
    const corpus = 'ababa ababa deepseek deepseek attention attention'
    const model = trainMiniBpe(corpus, 12)
    expect(model.merges.length).toBeGreaterThan(0)

    const text = 'deepseek attention ababa'
    const ids = encodeBpe(text, model)
    expect(ids.length).toBeLessThan(text.length)
    expect(decodeBpe(ids, model)).toBe(text)
  })

  it('6. crossEntropyLoss、perplexity 与 computeMtpLoss 应符合数学定义', () => {
    const uniformLoss = crossEntropyLoss([1, 1, 1, 1], 2)
    expect(uniformLoss).toBeCloseTo(Math.log(4), 6)
    expect(perplexity(uniformLoss)).toBeCloseTo(4, 6)

    const mtp = computeMtpLoss(1.0, [2.0, 4.0], 0.3)
    expect(mtp).toBeCloseTo(1.0 + 0.3 * 3.0, 6)
  })

  it('7. FP8 Block-Wise 量化的 MSE 在含离群值数组上应远低于 Per-Tensor 量化', () => {
    const rng = createSeededRng(99)
    const values = Array.from({ length: 256 }, () => (rng() - 0.5) * 0.4)
    values[5] = 320.0
    values[9] = -290.0

    const perTensor = quantizeFp8PerTensor(values)
    const blockWise = quantizeFp8BlockWise(values, 32)
    expect(blockWise.mse).toBeLessThan(perTensor.mse)
    expect(blockWise.scales.length).toBe(8)
    expect(perTensor.scales.length).toBe(1)
  })

  it('8. estimateTrainingCompute 应准确对比 Dense 与 MoE 激活参数算力', () => {
    const cmp = estimateTrainingCompute({ totalParamsB: 671, activeParamsB: 37, tokensT: 14.8 })
    expect(cmp.speedupFactor).toBeCloseTo(671 / 37, 4)
    expect(cmp.computeSavingsRatio).toBeGreaterThan(0.9)
    expect(cmp.moeActiveFlops).toBeLessThan(cmp.denseFlops)
  })

  it('9. computeAssistantMaskedSftLoss 应完全忽略 mask=0 的 prompt token', () => {
    const res = computeAssistantMaskedSftLoss([999, 888, 0.5, 1.5], [0, 0, 1, 1])
    expect(res.activeTokenCount).toBe(2)
    expect(res.maskedTokenCount).toBe(2)
    expect(res.loss).toBeCloseTo(1.0, 6)
  })

  it('10. LoraLinearLayer 应严格保持 W0 不可变、节省参数且 MSE 下降', () => {
    const baseWeight = [
      [0.4, -0.1, 0.2, 0.3, 0.1, -0.2],
      [-0.2, 0.5, 0.1, 0.0, 0.3, 0.2],
      [0.1, 0.2, -0.4, 0.5, -0.1, 0.3],
      [0.3, -0.2, 0.3, -0.1, 0.4, 0.0],
    ]
    const snapshot = baseWeight.map((r) => [...r])
    const layer = new LoraLinearLayer({ baseWeight, rank: 1, alpha: 2 })
    expect(layer.parameterSavingsRatio()).toBeCloseTo(1 - 10 / 24, 6)

    const x = [1, 0.2, -0.5, 0.8, 0.3, -0.4]
    const target = [1.2, 0.1, -0.6, 0.9]
    const firstLoss = layer.stepGradient(x, target, 0.2)
    let finalLoss = firstLoss
    for (let i = 0; i < 15; i++) {
      finalLoss = layer.stepGradient(x, target, 0.2)
    }

    expect(finalLoss).toBeLessThan(firstLoss)
    expect(layer.baseWeight).toEqual(snapshot)
    expect(() => {
      ;(layer.baseWeight[0] as number[])[0] = 999
    }).toThrow()
  })

  it('11. DPO 单步更新后 rewardMargin 应增大（拉高好回答、压低坏回答）', () => {
    const res = computeDpoLossAndStep({
      policyChosenLogP: -2.0,
      policyRejectedLogP: -1.5,
      refChosenLogP: -2.0,
      refRejectedLogP: -1.5,
      beta: 0.2,
      lr: 0.5,
    })
    expect(res.loss).toBeGreaterThan(0)
    expect(res.updatedPolicyChosenLogP).toBeGreaterThan(-2.0)
    expect(res.updatedPolicyRejectedLogP).toBeLessThan(-1.5)
    expect(res.updatedRewardMargin).toBeGreaterThan(res.rewardMargin)
  })

  it('12. RLVR 验证器应正确区分合法推理格式、正确答案与错误答案', () => {
    const good = verifyMathAndFormatReward('<think>6 * 7 = 42</think>\n#### 42', '42')
    expect(good.formatReward).toBe(0.2)
    expect(good.accuracyReward).toBe(1.0)
    expect(good.totalReward).toBe(1.2)
    expect(good.extractedAnswer).toBe('42')

    const formatOnly = verifyMathAndFormatReward('<think>算错了</think>\n#### 41', '42')
    expect(formatOnly.formatReward).toBe(0.2)
    expect(formatOnly.accuracyReward).toBe(0)

    const wrong = verifyMathAndFormatReward('我猜 99', '42')
    expect(wrong.totalReward).toBe(0)
  })

  it('13. GRPO 组内相对优势在 std===0 时应安全返回全 0，且 Schulman KL 恒非负', () => {
    expect(computeGroupRelativeAdvantages([1, 1, 1, 1])).toEqual([0, 0, 0, 0])
    const adv = computeGroupRelativeAdvantages([0, 1, 0, 1])
    expect(adv.reduce((a, b) => a + b, 0)).toBeCloseTo(0, 6)

    expect(computeSchulmanKl(-1.0, -1.0)).toBeCloseTo(0, 8)
    expect(computeSchulmanKl(-1.5, -0.8)).toBeGreaterThan(0)
    expect(computeSchulmanKl(-0.5, -1.9)).toBeGreaterThan(0)

    const step = grpoPolicyStep({
      policyLogProbs: [-1.0, -1.1, -1.0, -0.9],
      oldLogProbs: [-1.0, -1.1, -1.0, -0.9],
      refLogProbs: [-1.2, -1.2, -1.2, -1.2],
      rewards: [1.2, 0.0, 0.2, 1.2],
    })
    expect(step.meanKl).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(step.loss)).toBe(true)
  })

  it('14. GRPO 多步 RLVR 实验应证明无 Critic 条件下奖励与准确率提升', () => {
    const exp = runGrpoMiniExperiment({ steps: 25, groupSize: 12, seed: 42, lr: 0.35 })
    expect(exp.finalAccuracy).toBeGreaterThan(exp.initialAccuracy)
    expect(exp.finalMeanReward).toBeGreaterThan(exp.initialMeanReward)
  })

  it('15. R1 蒸馏迁移应显著降低学生与教师之间的 KL 散度', () => {
    const distill = simulateDistillationTransfer({
      teacherProbs: [0.7, 0.15, 0.1, 0.05],
      studentInitLogits: [0, 0, 0, 0],
      steps: 20,
      lr: 0.8,
    })
    expect(distill.finalKl).toBeLessThan(distill.initialKl * 0.1)
    expect(distill.finalCeLoss).toBeLessThan(distill.initialCeLoss)
  })
})
```

<!-- END FULL-SOURCE:llm-capstone-all -->
