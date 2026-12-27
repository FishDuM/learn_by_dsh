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
