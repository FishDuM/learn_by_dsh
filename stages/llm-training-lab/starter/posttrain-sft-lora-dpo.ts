/**
 * Starter：Assistant-Masked SFT / LoRA 低秩微调 / DPO 偏好优化
 * 请按本阶段教程逐步完成每个标注 TODO 的函数与方法。
 */

export interface MaskedSftResult {
  loss: number
  activeTokenCount: number
  maskedTokenCount: number
}

export function computeAssistantMaskedSftLoss(
  _tokenLosses: readonly number[],
  _lossMask: readonly (0 | 1)[],
): MaskedSftResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface LoraConfig {
  baseWeight: readonly (readonly number[])[]
  rank: number
  alpha: number
  initA?: number[][]
  initB?: number[][]
}

export class LoraLinearLayer {
  readonly baseWeight: readonly (readonly number[])[]
  readonly rank: number
  readonly alpha: number
  matrixA: number[][]
  matrixB: number[][]

  constructor(config: LoraConfig) {
    this.baseWeight = Object.freeze(config.baseWeight.map((row) => Object.freeze([...row])))
    this.rank = config.rank
    this.alpha = config.alpha
    this.matrixA = config.initA ?? []
    this.matrixB = config.initB ?? []
  }

  forward(_x: readonly number[]): number[] {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }

  parameterSavingsRatio(): number {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }

  stepGradient(_x: readonly number[], _target: readonly number[], _lr: number): number {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }
}

export interface DpoInput {
  policyChosenLogP: number
  policyRejectedLogP: number
  refChosenLogP: number
  refRejectedLogP: number
  beta: number
  lr: number
}

export interface DpoStepResult {
  loss: number
  chosenReward: number
  rejectedReward: number
  rewardMargin: number
  updatedPolicyChosenLogP: number
  updatedPolicyRejectedLogP: number
  updatedRewardMargin: number
}

export function computeDpoLossAndStep(_input: DpoInput): DpoStepResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}
