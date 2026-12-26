/**
 * Starter：RLVR 规则验证器 / GRPO 组内相对优势 / 无 Critic 训练闭环 / R1 蒸馏迁移
 * 请按本阶段教程逐步完成每个标注 TODO 的函数。
 */

export interface VerifierResult {
  formatReward: number
  accuracyReward: number
  totalReward: number
  extractedAnswer: string | null
}

export function verifyMathAndFormatReward(_output: string, _expectedAnswer: string): VerifierResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function computeGroupRelativeAdvantages(_rewards: readonly number[], _eps = 1e-8): number[] {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface GrpoStepInput {
  policyLogProbs: readonly number[]
  oldLogProbs: readonly number[]
  refLogProbs: readonly number[]
  rewards: readonly number[]
  clipEps?: number
  klBeta?: number
  lr?: number
}

export interface GrpoStepResult {
  advantages: number[]
  ratios: number[]
  surrogateObjective: number
  meanKl: number
  loss: number
  updatedPolicyLogProbs: number[]
}

export function grpoPolicyStep(_input: GrpoStepInput): GrpoStepResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface GrpoExperimentOptions {
  steps: number
  groupSize: number
  seed?: number
  lr?: number
  klBeta?: number
}

export interface GrpoExperimentLog {
  step: number
  accuracy: number
  meanReward: number
  meanKl: number
}

export interface GrpoExperimentResult {
  history: GrpoExperimentLog[]
  initialAccuracy: number
  finalAccuracy: number
  initialMeanReward: number
  finalMeanReward: number
}

export function runGrpoMiniExperiment(_options: GrpoExperimentOptions): GrpoExperimentResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface DistillationOptions {
  teacherProbs: readonly number[]
  studentInitLogits: readonly number[]
  steps: number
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

export function simulateDistillationTransfer(_options: DistillationOptions): DistillationResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}
