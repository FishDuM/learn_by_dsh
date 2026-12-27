# 第 4 章：教会大模型“自己思考”——PPO、GRPO、RLVR、DeepSeek-R1 与 Agentic RL

在上一章末尾我们留了一个悬念：监督微调（SFT）能教会模型模仿人类写好的答案，但它像背题库的学生一样，一旦遇到没见过的难题就容易卡壳；静态 DPO 虽能学会人类偏好，却受限于提前收集好的离线数据。

真正让大模型跨过“背书匠”门槛、涌现出**自主推理、自我检查、推翻重来（Aha Moment）**能力的钥匙，是在线强化学习（Online RL）。这一章我们将循着 DeepSeek 团队的四篇核心论文——**DeepSeekMath**（`arXiv:2402.03300`）、**DeepSeek-R1**（`arXiv:2501.12948`）、**DeepSeekMath-V2**（`arXiv:2510.18234`）与 **DeepSeek-V3.2**（`arXiv:2512.02556`）——把强化学习从 PPO 到 GRPO、RLVR、R1 完整训练管线，一直串联到今天我们为什么必须打造 Agent Harness（`dsh`）。

![强化学习对比：PPO vs GRPO 与 DeepSeek-R1 推理训练管线](/images/llm-rl-ppo-vs-grpo-r1-pipeline.svg)

## 从 PPO 到 GRPO：狠心砍掉臃肿的 Critic 价值网络

在强化学习里，大模型就是 **策略（Policy）**：它看一眼题目，逐个生成 token 拼成一条解题轨迹（Trajectory），最后拿到一个总分 **奖励（Reward）**。核心难题是：**这一整条回答里可能有好几百个词，怎么知道这次拿高分到底是比平时表现“超常发挥”还是“正常水平”？**

经典 **PPO（Proximal Policy Optimization）** 的做法是再养一个跟策略模型一样大的 **Critic 价值网络（Value Model）**，让它时刻预测“从当前位置往下写，平均能拿多少分”。然后用实际得分减去预测分，得到 **优势值（Advantage）**：高于预期就鼓励，低于预期就压制。

问题在于，大模型领域的 Critic 网络实在是太费钱、太难伺候了：
- 显存直接翻倍：光 Policy + Critic + Reference + Reward 四个大模型同时跑，集群成本直线上升。
- 信号极其稀疏：数学题往往只在最后一个词才知道对错，让 Critic 准确预测中间第 50 个词的价值非常困难，训练动不动就发散。

2024 年 **DeepSeekMath**（`arXiv:2402.03300`）提出了 **GRPO（Group Relative Policy Optimization，组相对策略优化）**，思路简单到拍案叫绝：**干脆把 Critic 网络整个砍掉！**

既然我们想知道某个回答算不算“超常发挥”，何必养一个专门的算命先生？**同一道题，让模型自己一口气做 `G` 遍（比如 `G = 16` 条回答），拿这组回答自己的平均分当参照线，不就行了吗！**

### 先用 4 个数字手算一遍 GRPO 组内相对优势

假设同一道数学题，模型采样了 `G = 4` 条回答，验证器打出的总分是 `[1.2, 0.0, 0.2, 1.2]`：

1. **组内平均分（Mean）**：`(1.2 + 0.0 + 0.2 + 1.2) / 4 = 0.65`
2. **组内标准差（Std）**：`sqrt(((0.55)^2 + (-0.65)^2 + (-0.45)^2 + (0.55)^2) / 4) ≈ 0.5545`
3. **相对优势（Advantage）**：每个人减去平均分，再除以标准差（分母加一个极小常数 $\epsilon = 10^{-8}$ 防除零）：
   - 得分 `1.2`（格式对 + 答对）：`(1.2 - 0.65) / 0.5545 ≈ +0.99`（**狠狠表扬！**）
   - 得分 `0.0`（格式错 + 答错）：`(0.0 - 0.65) / 0.5545 ≈ -1.17`（**狠狠压制！**）
   - 得分 `0.2`（格式对 + 答错）：`(0.2 - 0.65) / 0.5545 ≈ -0.81`（**适度压制**）
   - 得分 `1.2`（格式对 + 答对）：`≈ +0.99`（**狠狠表扬！**）

写成公式就是：

$$A_i = \frac{r_i - \operatorname{mean}(\{r_1, \dots, r_G\})}{\operatorname{std}(\{r_1, \dots, r_G\}) + \epsilon}$$

注意一个极其重要的工程边界保护：如果这一组回答全对（比如 `[1.2, 1.2, 1.2, 1.2]`）或者全错（`[0, 0, 0, 0]`），**标准差 `std === 0`**。此时代码必须直接返回全 `0` 优势向量，安全跳过这组样本的梯度更新，绝不能让除零产生 `NaN` 毒死整个训练。

为了防止策略一步迈得太大把语言能力学崩，GRPO 沿用了 PPO 的 **Clip 裁剪机制**（把新旧策略概率比 $\rho_i = \exp(\ln \pi_\theta - \ln \pi_{\text{old}})$ 限制在 $[1-\varepsilon, 1+\varepsilon]$ 内），同时使用 **Schulman (2020) 无偏非负 KL 散度估计器** 锚定冻结的参考模型：

$$\hat{D}_{\text{KL}}(\pi_\theta \,\|\, \pi_{\text{ref}}) = \exp(\ln \pi_{\text{ref}} - \ln \pi_\theta) - (\ln \pi_{\text{ref}} - \ln \pi_\theta) - 1 \ge 0$$

利用初等微积分不等式 $e^x - x - 1 \ge 0$ 对所有实数恒成立，这个 KL 惩罚永远非负、方差极小，在 `stages/llm-training-lab/capstone/rl-grpo-rlvr.ts` 的 `computeSchulmanKl` 与 `grpoPolicyStep` 里可以逐行验证。

## RLVR 确定性验证器：用客观规则彻底干掉“拍马屁作弊”

过去做 RLHF 最头疼的是神经网络奖励模型（RM）很容易被模型钻空子——只要把回答写得又长又客气，哪怕算错了也能骗到高分。

DeepSeek-R1（`arXiv:2501.12948`）在推理任务上果断采用 **RLVR（Reinforcement Learning with Verifiable Rewards，基于可验证奖励的强化学习）**。验证器不再是玄学神经网络，而是冷酷无情的确定性程序：

- **格式奖励（Format Reward）**：检查输出是否严格遵循 `<think>推理过程</think>` 标签包裹思考过程，且标签后有非空最终回答。合规给 **`0.2`** 分，不合规给 `0` 分。
- **正确性奖励（Accuracy Reward）**：用正则从最终回答里提取数值或答案，去掉千分位逗号和多余空格，与标准答案精确比对。算对给 **`1.0`** 分，算错给 `0` 分。
- **代码题同理**：直接扔进沙盒跑单元测试，全部通过就给满分，编译报错就给零分。

这套奖励几乎**不可能被欺骗**。无论模型在 `<think>` 里写得再花里胡哨，最终答案错了一位小数就是 `0` 分；只要能稳定推导出正确答案并遵守格式，就稳拿 `1.2` 分。

## DeepSeek-R1 完整训练管线：从顿悟到 600K 蒸馏普惠

DeepSeek-R1 最震撼世界的实验，不是一开始就喂给模型一堆人类写的解题步骤，而是做了两步极其大胆的探索，最终形成了经典的 **多阶段推理训练管线**：

1. **DeepSeek-R1-Zero（纯 RL 涌现）**：跳过 SFT，直接拿基座模型 DeepSeek-V3-Base 跑大规模 GRPO + RLVR。令人震惊的是，模型自己就学会了**延长思考链、主动检查中间步骤、发现不对就推翻重算**（经典的“Wait, let me double check...”顿悟时刻）！只是纯 RL 产出的文字有时会中英混杂、可读性稍差。
2. **Cold-Start SFT（冷启动微调）**：为了解决可读性问题，团队精选了几千条结构清晰、带 `<think>` 范式的长链条思考数据先做轻量冷启动 SFT，给基座模型立好“表达规矩”。
3. **Reasoning RL（推理强化学习）**：在冷启动模型上继续跑大规模 GRPO + RLVR，同时加入语言一致性奖励，防止思考过程中突然切换语种。
4. **Rejection Sampling SFT（拒绝采样再微调）**：用练成的推理模型在海量题目上批量采样，配合验证器筛出约 **600K** 条高质量推理轨迹，再混入写作、角色扮演、安全等约 200K 通用数据，重新对基座模型做一轮高质量 SFT。
5. **All-Scenario RL（全场景对齐 RL）**：最后跑一轮覆盖数学/代码（规则奖励）+ 通用指令（偏好奖励）的全场景强化学习，让模型既能解奥数题，又能日常聊天。
6. **Distillation（蒸馏普惠）**：拿 R1 产出的这 **600K** 高质量长思考轨迹，直接用标准 SFT / KL 蒸馏去训练 `1.5B`、`7B`、`8B`、`14B`、`32B`、`70B` 等开源小尺寸 Dense 模型。结果惊人地好：很多蒸馏小模型在推理榜单上的表现，甚至远超同尺寸模型自己直接跑 RL 的上限！

## 动手实验与思考题

运行第 4 章配套的实验脚本：

```bash
pnpm llm:ex4
```

你会看到完全可复现的真实结果：

- **RLVR 验证器**：`"<think>6 * 7 = 42</think>\n#### 42"` 拿到 **`1.2`** 分（格式 `0.2` + 正确 `1.0`）；胡乱猜测的回答拿到 **`0`** 分。
- **GRPO 组内相对优势**：奖励 `[1.2, 0.0, 0.2, 1.2]` 精确算出 `A_i = [0.99, -1.17, -0.81, 0.99]`，且 4 个优势值之和严格为 `0`。
- **GRPO 单步更新**：`surrogate = 0.0000`、`meanKL = 0.00718`（严格非负）。
- **GRPO + RLVR 多步闭环（25 步，零 Critic，每步采样 `G=12` 条）**：准确率从 **`33.3%` 一路稳步攀升到 `91.7%`**，平均总奖励从 **`0.40` 提升到 `1.10`**！
- **R1 蒸馏迁移**：学生小模型用 20 步软分布梯度更新拟合教师分布 `[0.65, 0.2, 0.1, 0.05]`，KL 散度从 **`0.4044` 骤降到 `0.0023`**（下降超过 99%），交叉熵从 `1.3863` 降到 `0.9842`。

**思考题：**
1. 如果在 `grpoPolicyStep` 里不小心忘了写 `std === 0` 的保护判断，当同一组 12 条回答全部答对时，下一行代码会出现什么灾难性数值？
2. 为什么 DeepSeek-R1 论文发现：对于 `7B`、`14B` 这类中小模型，**直接蒸馏强推理模型 R1 的轨迹**，往往比小模型自己从头跑 RL 效果更好？
3. 在 RLVR 验证器里，为什么我们给格式奖励 `0.2` 分、正确性奖励 `1.0` 分，而不是反过来给格式 `1.0` 分、正确性 `0.2` 分？

<!-- BEGIN FULL-SOURCE:llm-ex4-grpo -->

### 完整可运行源码（RLVR、GRPO 策略更新与 R1 蒸馏）

#### 示例 LLM-4：GRPO + RLVR 无 Critic 训练与蒸馏

完整文件：`stages/llm-training-lab/examples/04-grpo-rlvr-distill.ts`

```ts
/**
 * 独立示例 4：RLVR 规则验证器、GRPO 无 Critic 训练闭环与 R1 蒸馏迁移
 * 运行方式：npx tsx stages/llm-training-lab/examples/04-grpo-rlvr-distill.ts
 */

import { runGrpoLab } from '../capstone/demo.ts'

runGrpoLab()
```

#### 配套核心模块：rl-grpo-rlvr.ts

完整文件：`stages/llm-training-lab/capstone/rl-grpo-rlvr.ts`

```ts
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
```

<!-- END FULL-SOURCE:llm-ex4-grpo -->

---

## 前沿拓展：DeepSeekMath-V2 与 DeepSeek-V3.2 的 Agentic RL

强化学习的边界并没有停在单轮解题上。2025 年下半年，两条极其令人兴奋的新路线浮出水面：

- **DeepSeekMath-V2（`arXiv:2510.18234`）——可自我验证的数学证明**：过去 RLVR 只能验证“填空题的最终数字对不对”，但奥数级证明题没有简单数字可比对。DeepSeekMath-V2 训练了一个高可靠的 **证明验证器（Verifier）** 与 **自我验证生成器（Generator）** 协同演化，让模型在生成每一步定理推导时主动挑自己的刺、修正逻辑漏洞，把 RL 推向了没有标准数字答案的开放式推理高峰。
- **DeepSeek-V3.2（`arXiv:2512.02556`）——Thinking in Tool Use 与大规模 Agentic 任务合成**：它打破了“思考归思考、调工具归调工具”的割裂，允许模型在多轮工具调用的间隙**保留完整的思考链（Thinking in Tool Use）**，边看终端报错边调整计划。为了练出这种能力，团队构建了一套 **大规模 Agentic 任务合成管线**（在真实容器环境里合成海量代码、命令行、搜索和协作任务，自动校验执行结果并回流做 RL）。

看到这里，你应该恍然大悟了：**再聪明的推理模型，如果没有一个可靠的容器环境、工具管道、上下文压缩、权限审批和会话日志（也就是 Agent Harness，`dsh`），它也只能把想法锁在对话框里，连一个文件都改不了！**

这正是我们接下来要亲手搭建的工程世界。不过在进入阶段 0 之前，先去完成下一章的 **综合实战大作业（Capstone）**——用你的双手把前面 4 章的所有公式，全部在 `stages/llm-training-lab/` 里跑通测试！
