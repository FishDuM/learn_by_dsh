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
