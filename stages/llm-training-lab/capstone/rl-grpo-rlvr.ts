/**
 * 强化学习与蒸馏实验室：RLVR 规则验证器、GRPO 组内相对优势、
 * PPO-Clip + Schulman 非负 KL 惩罚、无 Critic 小型 RLVR 训练闭环、以及 R1 蒸馏迁移。
 *
 * DeepSeek-R1 最震撼的工程突破在于：
 * 砍掉了臃肿且难调的 Critic 价值网络，只靠同题采样 G 条轨迹的“组内平均分”做 baseline，
 * 再加上可验证奖励（RLVR，如数学答案比对），就能稳定涌现出长链条推理能力。
 */

import { createSeededRng } from './attention-mla-moe.ts'

// ==================== RLVR 确定性格式与答案验证器 ====================

export interface VerifierResult {
  /** 格式奖励：包含合法的 <think>...</think> 且其后有最终回答则为 0.2，否则为 0 */
  formatReward: number
  /** 正确性奖励：提取出的最终答案与标准答案一致则为 1.0，否则为 0 */
  accuracyReward: number
  /** 总奖励：formatReward + accuracyReward */
  totalReward: number
  /** 从模型输出中提取出的最终答案文本（未找到则为 null） */
  extractedAnswer: string | null
}

/**
 * 规范化答案字符串，忽略首尾空白、千分位逗号和常见的 "#### " / "答案：" 前缀
 */
function normalizeAnswer(raw: string): string {
  return raw
    .trim()
    .replace(/,/g, '')
    .replace(/\.$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/**
 * 确定性 RLVR（Reinforcement Learning with Verifiable Rewards）验证器：
 * 1. 检查输出是否遵循 `<think>推理过程</think>` + 最终答案的格式；
 * 2. 提取 `#### <answer>`、`<answer>...</answer>` 或 `</think>` 之后的最后一段数字/答案；
 * 3. 与 `expectedAnswer` 精确对比，给出客观、防作弊的奖励信号。
 */
export function verifyMathAndFormatReward(output: string, expectedAnswer: string): VerifierResult {
  const thinkMatch = /<think>([\s\S]*?)<\/think>/i.exec(output)
  const hasThinkTags = thinkMatch !== null && thinkMatch[1]!.trim().length > 0
  const afterThink = thinkMatch
    ? output.slice(thinkMatch.index + thinkMatch[0].length).trim()
    : output.trim()

  const formatReward = hasThinkTags && afterThink.length > 0 ? 0.2 : 0

  let extractedAnswer: string | null = null
  const answerTagMatch = /<answer>([\s\S]*?)<\/answer>/i.exec(afterThink)
  const hashMatch = /####\s*([^\n]+)/.exec(afterThink)

  if (answerTagMatch) {
    extractedAnswer = answerTagMatch[1]!.trim()
  } else if (hashMatch) {
    extractedAnswer = hashMatch[1]!.trim()
  } else if (afterThink.length > 0) {
    // 回退：取最后一行中的最后一个数值，若无数值则取最后一行文本
    const lines = afterThink.split('\n').map((l) => l.trim()).filter(Boolean)
    const lastLine = lines.at(-1) ?? ''
    const numMatches = lastLine.match(/-?\d+(?:\.\d+)?/g)
    extractedAnswer = numMatches ? numMatches.at(-1)! : lastLine
  }

  const expectedNorm = normalizeAnswer(expectedAnswer)
  const extractedNorm = extractedAnswer === null ? '' : normalizeAnswer(extractedAnswer)
  const accuracyReward = extractedNorm.length > 0 && extractedNorm === expectedNorm ? 1.0 : 0

  return {
    formatReward,
    accuracyReward,
    totalReward: Number((formatReward + accuracyReward).toFixed(4)),
    extractedAnswer,
  }
}

// ==================== GRPO 组内相对优势 ====================

/**
 * 计算 GRPO 的组内相对优势（Group Relative Advantage）：
 *   A_i = (r_i - mean(r)) / (std(r) + eps)
 *
 * 边界安全：如果一组里所有回答得分完全一样（std === 0），直接返回全 0 向量，
 * 避免除零或产生 NaN，此时这组样本对策略更新的信号为零。
 */
export function computeGroupRelativeAdvantages(rewards: readonly number[], eps = 1e-8): number[] {
  if (rewards.length === 0) return []
  const mean = rewards.reduce((acc, r) => acc + r, 0) / rewards.length
  let varSum = 0
  for (const r of rewards) {
    const diff = r - mean
    varSum += diff * diff
  }
  const std = Math.sqrt(varSum / rewards.length)
  if (std === 0) {
    return new Array<number>(rewards.length).fill(0)
  }
  return rewards.map((r) => (r - mean) / (std + eps))
}

// ==================== GRPO 单步策略更新（PPO-Clip + Schulman KL） ====================

export interface GrpoStepInput {
  /** 当前策略对组内各轨迹的对数概率 */
  policyLogProbs: readonly number[]
  /** 采样时旧策略对组内各轨迹的对数概率 */
  oldLogProbs: readonly number[]
  /** 冻结参考模型对组内各轨迹的对数概率 */
  refLogProbs: readonly number[]
  /** 组内各轨迹获得的奖励 */
  rewards: readonly number[]
  /** PPO 裁剪阈值 epsilon（常见 0.2） */
  clipEps?: number
  /** KL 惩罚系数 beta（常见 0.01 ~ 0.04） */
  klBeta?: number
  /** 策略更新学习率 */
  lr?: number
}

export interface GrpoStepResult {
  /** 组内相对优势 A_i */
  advantages: number[]
  /** 重要性采样比率 rho_i = exp(policy - old) */
  ratios: number[]
  /** 裁剪后的代理目标（越高越好） */
  surrogateObjective: number
  /** Schulman 无偏非负 KL 估计值的组内均值 */
  meanKl: number
  /** GRPO 总目标损失：-(surrogateObjective - klBeta * meanKl) */
  loss: number
  /** 梯度下降一步后更新的 policyLogProbs */
  updatedPolicyLogProbs: number[]
}

/**
 * 计算 Schulman (2020) 无偏非负 KL 散度估计器（DeepSeekMath / DeepSeek-R1 同款）：
 *   kl = exp(ref - policy) - (ref - policy) - 1
 * 因为 e^x - x - 1 >= 0 对所有实数 x 恒成立，数值非常稳定。
 */
export function computeSchulmanKl(refLogProb: number, policyLogProb: number): number {
  const diff = refLogProb - policyLogProb
  return Math.exp(diff) - diff - 1
}

/**
 * 执行一步 GRPO 策略更新（无需 Critic 网络）。
 */
export function grpoPolicyStep(input: GrpoStepInput): GrpoStepResult {
  const n = input.policyLogProbs.length
  if (
    input.oldLogProbs.length !== n ||
    input.refLogProbs.length !== n ||
    input.rewards.length !== n
  ) {
    throw new Error('policyLogProbs、oldLogProbs、refLogProbs、rewards 长度必须一致')
  }
  const clipEps = input.clipEps ?? 0.2
  const klBeta = input.klBeta ?? 0.04
  const lr = input.lr ?? 0.1

  const advantages = computeGroupRelativeAdvantages(input.rewards)
  const ratios: number[] = []
  const updatedPolicyLogProbs: number[] = []

  let surrogateSum = 0
  let klSum = 0

  for (let i = 0; i < n; i++) {
    const logP = input.policyLogProbs[i]!
    const oldLogP = input.oldLogProbs[i]!
    const refLogP = input.refLogProbs[i]!
    const adv = advantages[i]!

    const ratio = Math.exp(logP - oldLogP)
    ratios.push(ratio)

    const clippedRatio = Math.max(1 - clipEps, Math.min(1 + clipEps, ratio))
    const unclippedObj = ratio * adv
    const clippedObj = clippedRatio * adv
    const chosenObj = Math.min(unclippedObj, clippedObj)
    surrogateSum += chosenObj

    const kl = computeSchulmanKl(refLogP, logP)
    klSum += kl

    // 当未处于裁剪截断区时，对 surrogate 求导 d(ratio * adv)/d(logP) = ratio * adv
    const isClipped =
      (adv > 0 && ratio > 1 + clipEps) || (adv < 0 && ratio < 1 - clipEps)
    const surrGrad = isClipped ? 0 : (ratio * adv) / n
    // d(kl)/d(logP) = 1 - exp(ref - logP)
    const klGrad = (1 - Math.exp(refLogP - logP)) / n

    // 目标是最大化 (surrogate - klBeta * kl)，即最小化 loss = -(surrogate - klBeta * kl)
    const lossGrad = -surrGrad + klBeta * klGrad
    updatedPolicyLogProbs.push(logP - lr * lossGrad)
  }

  const surrogateObjective = n > 0 ? surrogateSum / n : 0
  const meanKl = n > 0 ? klSum / n : 0
  const loss = -(surrogateObjective - klBeta * meanKl)

  return {
    advantages,
    ratios,
    surrogateObjective,
    meanKl,
    loss,
    updatedPolicyLogProbs,
  }
}

// ==================== 多步 GRPO / RLVR 小型训练闭环 ====================

export interface GrpoExperimentOptions {
  /** 训练步数 */
  steps: number
  /** 每步同题采样的轨迹条数 G */
  groupSize: number
  /** 随机种子（保证实验可复现） */
  seed?: number
  /** 学习率 */
  lr?: number
  /** KL 惩罚系数 */
  klBeta?: number
}

export interface GrpoExperimentLog {
  step: number
  /** 当前策略生成合法 <think>...</think> 且答对的概率 */
  accuracy: number
  /** 本步 G 条轨迹的平均总奖励 */
  meanReward: number
  /** 与参考策略的平均 KL 散度 */
  meanKl: number
}

export interface GrpoExperimentResult {
  history: GrpoExperimentLog[]
  initialAccuracy: number
  finalAccuracy: number
  initialMeanReward: number
  finalMeanReward: number
}

/**
 * 模拟一个可复现的 GRPO + RLVR 多步训练闭环（零 Critic）：
 * 策略只维护一个标量 logit（表示模型走“认真推理并给出正确格式”的概率），
 * 每步按当前概率采样 G 条回答，用真实的 `verifyMathAndFormatReward` 打分，
 * 再用组内相对优势 A_i 更新 logit，观察平均奖励与准确率稳步攀升。
 */
export function runGrpoMiniExperiment(options: GrpoExperimentOptions): GrpoExperimentResult {
  const rng = createSeededRng(options.seed ?? 42)
  const lr = options.lr ?? 0.25
  const klBeta = options.klBeta ?? 0.02

  // 初始策略偏弱：答对概率约 sigmoid(-1.2) ≈ 23%
  let policyLogit = -1.2
  const refLogit = -1.2
  const history: GrpoExperimentLog[] = []

  const sigmoid = (z: number) => 1 / (1 + Math.exp(-z))

  for (let step = 1; step <= options.steps; step++) {
    const pCorrect = sigmoid(policyLogit)
    const pRefCorrect = sigmoid(refLogit)

    const outputs: string[] = []
    const rewards: number[] = []
    const actions: number[] = []

    for (let g = 0; g < options.groupSize; g++) {
      const isGood = rng() < pCorrect
      actions.push(isGood ? 1 : 0)
      const output = isGood
        ? '<think>先算 12 * 12 = 144，再加 1 = 145。</think>\n#### 145'
        : '我觉得大概是 140 吧。'
      outputs.push(output)
      rewards.push(verifyMathAndFormatReward(output, '145').totalReward)
    }

    const advantages = computeGroupRelativeAdvantages(rewards)
    const meanReward = rewards.reduce((a, b) => a + b, 0) / rewards.length
    const accuracy =
      outputs.filter((o) => verifyMathAndFormatReward(o, '145').accuracyReward === 1).length /
      outputs.length

    // 组内策略梯度：d log p(a) / d logit = a - pCorrect
    let gradSum = 0
    for (let g = 0; g < options.groupSize; g++) {
      const dLogP = actions[g]! - pCorrect
      gradSum += advantages[g]! * dLogP
    }
    const meanKl =
      pCorrect * Math.log((pCorrect + 1e-12) / (pRefCorrect + 1e-12)) +
      (1 - pCorrect) * Math.log((1 - pCorrect + 1e-12) / (1 - pRefCorrect + 1e-12))

    const klGrad = pCorrect - pRefCorrect
    policyLogit += lr * (gradSum / options.groupSize - klBeta * klGrad)

    history.push({ step, accuracy, meanReward, meanKl: Math.max(0, meanKl) })
  }

  return {
    history,
    initialAccuracy: history[0]?.accuracy ?? 0,
    finalAccuracy: history.at(-1)?.accuracy ?? 0,
    initialMeanReward: history[0]?.meanReward ?? 0,
    finalMeanReward: history.at(-1)?.meanReward ?? 0,
  }
}

// ==================== R1 推理蒸馏迁移模拟 ====================

export interface DistillationOptions {
  /** 教师模型（如 DeepSeek-R1）在各推理词元上的目标概率分布 */
  teacherProbs: readonly number[]
  /** 学生小模型的初始 logits */
  studentInitLogits: readonly number[]
  /** 蒸馏迭代步数 */
  steps: number
  /** 学习率 */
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

function softmaxLocal(logits: readonly number[]): number[] {
  let maxVal = -Infinity
  for (const v of logits) {
    if (v > maxVal) maxVal = v
  }
  const exps = logits.map((v) => Math.exp(v - maxVal))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map((e) => e / sum)
}

function klDivergence(p: readonly number[], q: readonly number[]): number {
  let kl = 0
  for (let i = 0; i < p.length; i++) {
    if (p[i]! > 0) {
      kl += p[i]! * Math.log(p[i]! / Math.max(q[i]!, 1e-12))
    }
  }
  return kl
}

function crossEntropySoft(p: readonly number[], q: readonly number[]): number {
  let ce = 0
  for (let i = 0; i < p.length; i++) {
    if (p[i]! > 0) {
      ce -= p[i]! * Math.log(Math.max(q[i]!, 1e-12))
    }
  }
  return ce
}

/**
 * 模拟把大模型（Teacher，如 R1）的软分布通过 KL / 交叉熵蒸馏迁移给小模型（Student）：
 * 对 logits 的梯度极其简洁：d(CE(P_t || P_s)) / d(logits_s) = P_s - P_t。
 */
export function simulateDistillationTransfer(options: DistillationOptions): DistillationResult {
  const lr = options.lr ?? 0.5
  const logits = [...options.studentInitLogits]
  const teacher = options.teacherProbs
  const klHistory: number[] = []

  const initProbs = softmaxLocal(logits)
  const initialKl = klDivergence(teacher, initProbs)
  const initialCeLoss = crossEntropySoft(teacher, initProbs)

  for (let step = 0; step < options.steps; step++) {
    const studentProbs = softmaxLocal(logits)
    klHistory.push(klDivergence(teacher, studentProbs))
    for (let i = 0; i < logits.length; i++) {
      logits[i] = logits[i]! - lr * (studentProbs[i]! - teacher[i]!)
    }
  }

  const studentFinalProbs = softmaxLocal(logits)
  const finalKl = klDivergence(teacher, studentFinalProbs)
  const finalCeLoss = crossEntropySoft(teacher, studentFinalProbs)

  return {
    initialKl,
    finalKl,
    initialCeLoss,
    finalCeLoss,
    studentFinalProbs,
    klHistory,
  }
}
