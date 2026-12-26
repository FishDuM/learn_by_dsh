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
