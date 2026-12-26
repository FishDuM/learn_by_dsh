/**
 * Starter：Attention / MLA KV 压缩 / Lightning Indexer / 无辅助损失 MoE 路由
 * 请按本阶段教程逐步完成每个标注 TODO 的函数与方法。
 */

export function dotProduct(_a: readonly number[], _b: readonly number[]): number {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function softmax(_scores: readonly number[]): number[] {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface AttentionResult {
  weights: number[][]
  output: number[][]
}

export function scaledDotProductAttention(
  _q: readonly (readonly number[])[],
  _k: readonly (readonly number[])[],
  _v: readonly (readonly number[])[],
): AttentionResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface MlaCacheConfig {
  numLayers: number
  numHeads: number
  headDim: number
  seqLen: number
  kvLatentDim: number
  ropeHeadDim: number
  bytesPerElement?: number
}

export interface MlaCacheComparison {
  mhaElementsPerTokenPerLayer: number
  mlaElementsPerTokenPerLayer: number
  mhaBytes: number
  mlaBytes: number
  compressionRatio: number
  savingsRatio: number
}

export function compareMhaVsMlaKvCache(_config: MlaCacheConfig): MlaCacheComparison {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface KvReconstructionResult {
  latent: number[]
  reconstructed: number[]
  compressionRatio: number
  reconstructionMse: number
}

export function compressAndReconstructKv(
  _kvVector: readonly number[],
  _downProj: readonly (readonly number[])[],
  _upProj: readonly (readonly number[])[],
): KvReconstructionResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface LightningIndexerResult {
  selectedIndices: number[]
  scores: number[]
  allScores: number[]
  savingsRatio: number
}

export function lightningIndexerTopK(
  _query: readonly number[],
  _keys: readonly (readonly number[])[],
  _k: number,
): LightningIndexerResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface MoERouterConfig {
  numRoutedExperts: number
  numSharedExperts: number
  topK: number
  biasUpdateRate?: number
}

export interface MoEStepStats {
  expertCounts: number[]
  targetLoad: number
  loadStd: number
  maxToMeanRatio: number
  biases: number[]
}

export class DeepSeekMoERouter {
  readonly numRoutedExperts: number
  readonly numSharedExperts: number
  readonly topK: number
  readonly biasUpdateRate: number

  constructor(config: MoERouterConfig) {
    this.numRoutedExperts = config.numRoutedExperts
    this.numSharedExperts = config.numSharedExperts
    this.topK = config.topK
    this.biasUpdateRate = config.biasUpdateRate ?? 0.05
  }

  getBiases(): number[] {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }

  routeToken(_affinityScores: readonly number[]): {
    sharedExpertIds: number[]
    selectedExpertIds: number[]
    routingWeights: number[]
  } {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }

  stepBatchAndUpdateBias(_batchAffinityScores: readonly (readonly number[])[]): MoEStepStats {
    throw new Error('TODO: 请按本阶段教程完成实现')
  }
}
