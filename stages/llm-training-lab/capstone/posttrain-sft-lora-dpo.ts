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
