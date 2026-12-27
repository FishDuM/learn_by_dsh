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
