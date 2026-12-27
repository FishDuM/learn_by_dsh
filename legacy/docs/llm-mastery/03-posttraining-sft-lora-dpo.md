# 第 3 章：从“续写机”到“好助手”——SFT、LoRA、QLoRA 与 DPO 偏好对齐

如果你直接和刚完成预训练的 **基座模型（Base Model）** 聊天，问它：“请帮我写一段 TypeScript 的快速排序。”它有很大概率不会给你写代码，而是兴致勃勃地续写：“请帮我写一段 Python 的冒泡排序。请帮我写一段 C++ 的二分查找。”

这不是模型笨，而是它只接受过一种训练：**在互联网文本里接着往下写**。它见过无数考试卷子、论坛帖子和教程，看到一个问题时，本能反应是“继续补全更多类似的问题”。

要把一台“超级续写机”变成真正听话、懂规矩、能对话的 AI 助手，就需要进入 **后训练（Post-Training）** 阶段。这一章我们逐一拆解四大工程主力：Assistant-Masked SFT、LoRA 低秩微调、QLoRA 极限省显存方案，以及直接偏好优化 DPO 和拒绝采样（Rejection Sampling）。

![后训练流程：Assistant-Masked SFT、LoRA、QLoRA 与 DPO](/images/llm-posttraining-sft-lora-dpo.svg)

## Assistant-Masked SFT：只给“回答”算分，不给“提问”算分

**监督微调（SFT, Supervised Fine-Tuning）** 的思路很朴素：我们收集一批高质量的“对话范本”，每条范本包含 `system`（系统设定）、`user`（用户提问）和 `assistant`（标准好回答），喂给基座模型照着学。

但是这里有一个新手最容易踩的坑：如果我们把整段对话的每个 token 都算进交叉熵损失里，会发生什么？**模型会花一半的力气去死记硬背“用户平时喜欢怎么提问”，而不是专注学习“收到提问后该怎么高质量回答”。**

解决方法非常干脆，叫做 **Assistant-Masked SFT（仅对助手回复计算损失）**。我们给序列里的每个 token 配一个掩码 `lossMask`，只有 `0` 和 `1` 两种取值：

- `system` 和 `user` 提示词部分：`lossMask = 0`（不计入损失，不产生梯度）
- `assistant` 目标回答部分（以及结束符）：`lossMask = 1`（计入损失，正常反向传播）

### 先用 6 个数字算一遍

假设一段对话有 6 个 token，前 3 个是用户的提问，后 3 个是助手的回答。模型在每个位置算出的单 token 交叉熵损失分别是 `[2.1, 1.8, 1.9, 0.4, 0.2, 0.3]`，对应的 `lossMask` 是 `[0, 0, 0, 1, 1, 1]`。

- **没加掩码（错）**：把 6 个数全加起来除以 6，损失是 `(2.1+1.8+1.9+0.4+0.2+0.3) / 6 = 1.1167`，提问部分的巨大噪音完全淹没了回答质量。
- **加了掩码（对）**：只保留 `mask === 1` 的后 3 个数，损失是 `(0.4 + 0.2 + 0.3) / 3 = 0.3000`！

写成公式就是：

$$\mathcal{L}_{\text{SFT}} = \frac{\sum_{t=1}^{T} m_t \cdot \mathcal{L}_{\text{CE}}(y_t \mid x_{<t})}{\sum_{t=1}^{T} m_t}, \qquad m_t \in \{0, 1\}$$

在 `stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts` 中，`computeAssistantMaskedSftLoss` 就是精确实现这条公式的。你可以想象一下，如果是多轮对话，每一轮里用户的提问依然是 `0`，助手的每一轮回复都是 `1`，一次前向传播就能把整段对话的助手回合全部训练完。

## LoRA：冻结庞然大物，只挂两张“便签纸”

全参数 SFT 效果好，但代价极其昂贵：如果基座模型有 70B 参数，除了存权重本身，优化器状态（如 AdamW 的一阶/二阶动量）和梯度还要再吃掉好几倍显存，动辄需要上百 GB 的多卡集群。普通开发者和实验室根本玩不起。

2021 年提出的 **LoRA（Low-Rank Adaptation，低秩自适应）** 带来了一个极其优雅的洞察：**微调时权重的变化量 $\Delta W$ 其实非常“简单”（低秩），根本不需要去改原矩阵里的每一个数字。**

打个比方：原模型权重 $W_0$ 就像一本印好的 1000 页厚词典，我们用胶水把它**彻底封死（冻结梯度，绝对不改）**；然后在旁边贴两张极瘦的便签纸——矩阵 $A$ 和矩阵 $B$：

$$y = W_0 x + \frac{\alpha}{r} B (A x)$$

其中：
- $W_0$ 的形状是 `[outDim, inDim]`（冻结！）
- $A$ 的形状是 `[rank, inDim]`（通常用小随机数初始化）
- $B$ 的形状是 `[outDim, rank]`（**默认全初始化为 0**，保证训练第 0 步时 $\Delta W = B A = 0$，模型输出与原基座严格一致，不会一上来就把好好的知识冲毁！）
- $\alpha / r$ 是缩放超参数，用来调节低秩分支的话语权。

### 用 3 个维度数字算一笔省参账本

假设某线性层输入维度 `inDim = 4096`，输出维度 `outDim = 4096`，低秩秩 `rank = 8`：

- 原始全参权重 $W_0$ 的参数量：`4096 × 4096 = 16,777,216`（约 1678 万）
- LoRA 两个小矩阵 $A$ 和 $B$ 的总参数量：`8 × (4096 + 4096) = 65,536`（约 6.5 万）
- **可训练参数直接砍掉了 `99.61%`！**

在我们的零依赖实验代码 `LoraLinearLayer` 里，我们还特意用 `Object.freeze` 把 `baseWeight` 深拷贝并锁死，哪怕你在代码里手滑想修改 `W_0`，JavaScript 引擎都会直接抛出异常提醒你。

更妙的是，训练结束后如果你想部署上线，可以把 $W_{\text{merged}} = W_0 + (\alpha/r) B A$ 直接加回原矩阵里——**推理阶段连额外的一毫秒延迟都没有！**

## QLoRA：把 65B 模型塞进单张 48GB 显卡的三板斧

LoRA 把可训练参数和梯度砍掉了 99%，可冻结的基座权重 $W_0$ 本身还是得蹲在显存里。如果想在一张消费级显卡（比如 24GB RTX 4090）上微调更大的模型，就要请出 **QLoRA（Quantized LoRA）**：

1. **NF4（4-bit NormalFloat）量化**：神经网络的权重分布通常接近正态分布（中间密、两头稀）。与其按等间距切分 16 个整数格子，NF4 直接按正态分布的分位数来设计这 16 个刻度，让信息熵最大化。这样把原本 16-bit 的基座权重压到 4-bit（体积缩到原来的 1/4），精度损失却微乎其微。
2. **双重量化（Double Quantization）**：量化时每 64 个权重需要存一个 FP32 缩放因子。QLoRA 连这些缩放因子本身也再量化一遍，平均每个参数又额外省出大约 0.37 bit 显存。
3. **分页优化器（Paged Optimizers）**：借助 GPU 统一内存机制，万一某一步遇到超长序列导致梯度检查点突然峰值爆显存，系统会自动把暂时用不到的优化器状态像操作系统虚拟内存一样临时换页到 CPU 内存里，等峰值过去再换回来，彻底告别动不动就 OOM（Out Of Memory）崩溃的噩梦。

在训练前向传播时，冻结的 $W_0$ 平时以 4-bit 省显存躺在那里，只在真正做矩阵乘法的瞬间反量化回 BF16，与高精度 BF16 的 LoRA 分支 $B(Ax)$ 一起计算输出。

## 人类偏好对齐：从繁琐的 4 模型 PPO-RLHF 到优雅的 DPO

SFT 之后的模型已经能回答问题了，但有时候它还是会“啰嗦、讨好用户、甚至一本正经地胡说八道”。因为 SFT 只告诉了模型“标准答案长什么样”，却没告诉它“**为什么回答 A 比回答 B 更好**”。

传统的做法是 **PPO-RLHF**，需要同时在显存里伺候 **4 个大模型**：
1. 策略模型（Policy Model，正在被训练的主角）
2. 参考模型（Reference Model，冻结的 SFT 模型，防止主角学歪）
3. 奖励模型（Reward Model，专门给回答打分的裁判）
4. 价值模型（Critic Model，估计每个状态期望回报的账房先生）

这 4 个模型不仅显存爆炸，超参数还极其娇贵，稍微没调好就会发生“奖励黑客（Reward Hacking）”——模型发现只要疯狂堆砌礼貌用语就能骗高分，实际内容却成了废话。

2023 年的 **DPO（Direct Preference Optimization，直接偏好优化）** 拍案而起：通过一番聪明的数学推导，直接把奖励模型和 PPO 循环**消元消掉了**！我们只需要准备成对的偏好数据 `(prompt, chosen好回答, rejected坏回答)`，同时在显存里保留 2 个模型（策略模型 $\pi_\theta$ + 冻结的参考模型 $\pi_{\text{ref}}$），直接优化一个极其简洁的二元对比损失。

### 先用 4 个数字算清 DPO 的隐式奖励

假设温度/KL（KL 散度：用来限制微调后模型别偏离原参考模型太远）约束系数 `β = 0.2`：
- 策略模型对好回答 `chosen` 的对数概率：`logP_w = -2.0`；参考模型：`-2.1`
  - 隐式好回答奖励：$r_w = 0.2 \times (-2.0 - (-2.1)) = +0.02$
- 策略模型对坏回答 `rejected` 的对数概率：`logP_l = -1.8`；参考模型：`-1.9`
  - 隐式坏回答奖励：$r_l = 0.2 \times (-1.8 - (-1.9)) = +0.02$
- **奖励间隔（Reward Margin）**：`margin = r_w - r_l = 0.00`
- 送进 DPO 损失函数：$L = -\ln(\sigma(0.00)) = -\ln(0.5) = 0.6931$

写成完整的 DPO 损失公式：

$$\mathcal{L}_{\text{DPO}} = -\ln \sigma\!\left(\beta \left[\left(\ln \pi_\theta(y_w|x) - \ln \pi_{\text{ref}}(y_w|x)\right) - \left(\ln \pi_\theta(y_l|x) - \ln \pi_{\text{ref}}(y_l|x)\right)\right]\right)$$

对它求导后会发现一个让人拍手称快的对称结构：梯度会**同时拉高好回答的对数概率、压低坏回答的对数概率**，而且当 `margin` 已经很大时，权重 $1 - \sigma(\text{margin})$ 会自动衰减到接近 0，防止模型把坏回答压得太死导致语言崩塌。

除了 DPO，工业界在 SFT 和 RL 之间还经常配合使用 **拒绝采样（Rejection Sampling）**：让当前模型对同一道题采样 `K` 条回答（比如 16 条），用裁判或单元测试挑出得分最高、最干净的那一条，再拿回来做新一轮高质量 SFT。这种方式极其稳定，也是 DeepSeek-R1 管线里不可或缺的桥梁。

## 动手实验与思考题

运行第 3 章配套的实验脚本：

```bash
pnpm llm:ex3
```

你会看到完全可复现的真实输出：

- **Assistant-Masked SFT**：损失数组 `[2.1, 1.8, 1.9, 0.4, 0.2, 0.3]` 配合掩码 `[0, 0, 0, 1, 1, 1]`，精确算出 `loss = 0.3000`（`参与 = 3 tokens`，`屏蔽 prompt = 3 tokens`）。
- **LoRA 微调（`rank=1, alpha=2`）**：在 `4 × 8` 线性层上可训练参数从 32 个缩减到 12 个，**节省 `62.5%`**；经过 21 步梯度下降，MSE 误差从 **`1.6958` 稳定降到 `0.0000`**，且冻结矩阵 `W0` 逐元素分毫不差。
- **DPO 一步更新**：初始 `loss = 0.6931`、`rewardMargin = 0.0000`，执行一步解析梯度下降后，`rewardMargin` 精准提升到 **`0.0200`**。

**思考题：**
1. 如果你在 `LoraLinearLayer` 初始化时，不把矩阵 `B` 初始化为全 0，而是和 `A` 一样填满随机数，第 0 步的模型输出会发生什么？这会对微调稳定性有什么影响？
2. 在 DPO 实验里，如果把 `beta` 从 `0.2` 增大到 `2.0`，模型是变得“更保守地贴近参考模型”，还是“更激进地拉开好坏回答差距”？
3. 为什么 SFT 阶段只靠模仿标准答案很难学会“自我纠错”？遇到数学证明或复杂编程题时，我们需要什么样的新训练信号？

<!-- BEGIN FULL-SOURCE:llm-ex3-posttrain -->

### 完整可运行源码（SFT 掩码、LoRA 低秩适应与 DPO）

#### 示例 LLM-3：助手掩码 SFT、LoRA 与 DPO

完整文件：`stages/llm-training-lab/examples/03-sft-lora-dpo.ts`

```ts
/**
 * 独立示例 3：Assistant-Masked SFT、LoRA 低秩微调与 DPO 偏好对齐
 * 运行方式：npx tsx stages/llm-training-lab/examples/03-sft-lora-dpo.ts
 */

import { runPosttrainLab } from '../capstone/demo.ts'

runPosttrainLab()
```

#### 配套核心模块：posttrain-sft-lora-dpo.ts

完整文件：`stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts`

```ts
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
```

<!-- END FULL-SOURCE:llm-ex3-posttrain -->

---

## 前沿拓展

DPO 虽然简单优雅，但它依赖预先收集好的静态离线偏好数据（Offline Data）。一旦模型自己学会了生成比数据集里更聪明的新解法，静态 DPO 就有点跟不上了。而且对于有明确客观对错的领域——比如数学题答案、代码能不能通过单元测试——我们其实根本不需要费劲让人去标注“A 比 B 好”，程序自己就能当 100% 客观公正的裁判！

这正是下一章的主角：**面向推理的强化学习（GRPO 与 RLVR）**。我们将一起见证 DeepSeekMath、DeepSeek-R1 乃至 DeepSeek-V3.2 如何彻底砍掉 Critic 网络，让模型在可验证奖励的驱动下，自己涌现出长链条思考、反思纠错和工具调用能力。
