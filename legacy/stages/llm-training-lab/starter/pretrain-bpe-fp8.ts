/**
 * Starter：Mini BPE 分词 / 交叉熵 & MTP / FP8 量化 / Chinchilla 算力
 * 请按本阶段教程逐步完成每个标注 TODO 的函数。
 */

export interface BpeMergeRule {
  left: number
  right: number
  mergedId: number
  mergedText: string
}

export interface MiniBpeModel {
  idToToken: string[]
  charToId: Record<string, number>
  merges: BpeMergeRule[]
}

export function trainMiniBpe(_corpus: string, _numMerges: number): MiniBpeModel {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function encodeBpe(_text: string, _model: MiniBpeModel): number[] {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function decodeBpe(_ids: readonly number[], _model: MiniBpeModel): string {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function crossEntropyLoss(_logits: readonly number[], _targetIndex: number): number {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function perplexity(_loss: number): number {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function computeMtpLoss(
  _nextTokenLoss: number,
  _futureTokenLosses: readonly number[],
  _lambdaWeight: number,
): number {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface Fp8QuantResult {
  quantized: number[]
  dequantized: number[]
  scales: number[]
  mse: number
  maxAbsError: number
}

export function quantizeFp8PerTensor(_values: readonly number[]): Fp8QuantResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export function quantizeFp8BlockWise(_values: readonly number[], _blockSize = 128): Fp8QuantResult {
  throw new Error('TODO: 请按本阶段教程完成实现')
}

export interface TrainingComputeInput {
  totalParamsB: number
  activeParamsB: number
  tokensT: number
}

export interface TrainingComputeComparison {
  denseFlops: number
  moeActiveFlops: number
  computeSavingsRatio: number
  speedupFactor: number
  tokensPerActiveParam: number
}

export function estimateTrainingCompute(_params: TrainingComputeInput): TrainingComputeComparison {
  throw new Error('TODO: 请按本阶段教程完成实现')
}
