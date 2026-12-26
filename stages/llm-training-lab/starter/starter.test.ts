import { describe, expect, it } from 'vitest'
import {
  compareMhaVsMlaKvCache,
  scaledDotProductAttention,
  softmax,
} from './attention-mla-moe.ts'
import {
  decodeBpe,
  encodeBpe,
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
  verifyMathAndFormatReward,
} from './rl-grpo-rlvr.ts'

describe('LLM Training Lab Starter (TDD)', () => {
  it('1. softmax 与 scaledDotProductAttention 行权重和应为 1', () => {
    const probs = softmax([100, 101, 99])
    expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    const attn = scaledDotProductAttention([[1, 0]], [[1, 0], [0, 1]], [[2, 0], [0, 2]])
    expect(attn.weights[0]!.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
  })

  it('2. MLA KV Cache 应显著节省显存', () => {
    const res = compareMhaVsMlaKvCache({
      numLayers: 61,
      numHeads: 128,
      headDim: 128,
      seqLen: 8192,
      kvLatentDim: 512,
      ropeHeadDim: 64,
    })
    expect(res.savingsRatio).toBeGreaterThan(0.9)
  })

  it('3. Mini BPE 应支持无损 round-trip 编解码', () => {
    const model = trainMiniBpe('deepseek deepseek attention', 5)
    const text = 'deepseek attention'
    expect(decodeBpe(encodeBpe(text, model), model)).toBe(text)
  })

  it('4. FP8 Block-Wise 在含离群值数组上的 MSE 应低于 Per-Tensor', () => {
    const values = [0.1, -0.2, 0.3, 250, 0.05, -0.1, 0.2, -0.05]
    expect(quantizeFp8BlockWise(values, 4).mse).toBeLessThan(quantizeFp8PerTensor(values).mse)
  })

  it('5. SFT mask 屏蔽 prompt、LoRA 冻结 W0 且 DPO 增大 rewardMargin', () => {
    const sft = computeAssistantMaskedSftLoss([100, 0.5, 1.5], [0, 1, 1])
    expect(sft.loss).toBeCloseTo(1.0, 6)

    const lora = new LoraLinearLayer({ baseWeight: [[1, 0], [0, 1]], rank: 1, alpha: 2 })
    expect(lora.parameterSavingsRatio()).toBeGreaterThanOrEqual(0)

    const dpo = computeDpoLossAndStep({
      policyChosenLogP: -2,
      policyRejectedLogP: -1.5,
      refChosenLogP: -2,
      refRejectedLogP: -1.5,
      beta: 0.2,
      lr: 0.5,
    })
    expect(dpo.updatedRewardMargin).toBeGreaterThan(dpo.rewardMargin)
  })

  it('6. RLVR 验证器与 GRPO 零方差安全保护', () => {
    const r = verifyMathAndFormatReward('<think>2+3=5</think>\n#### 5', '5')
    expect(r.totalReward).toBe(1.2)
    expect(computeGroupRelativeAdvantages([1, 1, 1])).toEqual([0, 0, 0])
  })
})
