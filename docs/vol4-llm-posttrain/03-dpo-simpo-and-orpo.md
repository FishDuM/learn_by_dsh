# 03 偏好对齐算法：从 DPO 闭式推导到 SimPO 与 ORPO

完成 SFT 之后，模型已经能够按照 ChatML 格式流畅回答问题、正确调用结束符。但 SFT 本质上只告诉模型“标准答案长什么样”，从来没有直接告诉它“哪一种回答虽然语法通顺，却是不该生成的”。在实际产品里，两个语法同样完美的回答往往差距悬殊：一个严谨克制、承认不确定性；另一个却喜欢编造引用、堆砌空洞废话，或者在用户诱导下越过安全边界。

这就是偏好对齐（Preference Alignment）登场的环节。它不再依赖单一的目标文本，而是使用成对的比较数据 $(x, y_w, y_l)$：给定同一个提示词 $x$，$y_w$ 是被偏好的回答（chosen），$y_l$ 是被拒绝的回答（rejected）。经典方案 RLHF（基于 PPO）需要同时在显存里维护策略模型、参考模型、奖励模型和价值模型四个大模型，超参敏感且训练极易崩溃。这一章我们完整走通三条更轻、更稳、在开源与工业界广泛落地的直接对齐路线：**DPO**、**SimPO** 与 **ORPO**，把每一步的数学动机和数值直觉讲透，并用 PyTorch 写出可直接复用的 `alignment.py`。

---

## 偏好对数据与 Reward Hacking 的本质

在进入任何公式之前，我们先看一个在真实对齐工程里反复出现的现象——**奖励黑客（Reward Hacking）**。

假设你用人类偏好对数据训练了一个奖励模型（Reward Model）$r_\phi(x, y)$，希望它给“有用、准确、详细”的回答打高分。随后你用强化学习算法（如 PPO）不断最大化 $\mathbb{E}[r_\phi(x, y)]$。

但任何通过有限样本拟合出来的打分器 $r_\phi$ 都存在盲区（例如它无意中发现“带分点列表且字数超过 400 字的回答通常得分更高”）。一旦策略模型 $\pi_\theta$ 找到了这个漏洞，它就会拼命往高分方向漂移：把原本两句话能讲清的事实硬凑成十条废话，甚至开始胡说八道只要语气足够自信。这就是 Reward Hacking——**当优化目标偏离真实人类偏好时，代理指标越涨，真实体验越差。**

为了拴住策略模型不让它跑偏太远，RLHF 在奖励目标里强行加上了一项相对于初始 SFT 模型 $\pi_{\text{ref}}$ 的 KL 散度惩罚：

$$\max_{\pi_\theta} \; \mathbb{E}_{x \sim \mathcal{D},\, y \sim \pi_\theta(\cdot \mid x)}\big[r(x, y)\big] - \beta \, \mathbb{D}_{\text{KL}}\big[\pi_\theta(\cdot \mid x) \,\|\, \pi_{\text{ref}}(\cdot \mid x)\big]$$

先用三个具体数字直观理解 $\beta$ 的刹车作用：假设某个回答让奖励 $r$ 提高了 `0.5`，但同时它偏离参考模型的 KL 散度增大了 `2.0`。当 $\beta = 0.1$ 时，净收益是 $0.5 - 0.1 \times 2.0 = +0.3$，优化器允许模型往这个方向走；当 $\beta = 0.5$ 时，净收益变成 $0.5 - 0.5 \times 2.0 = -0.5$，优化器会立刻把这个偏离太远的动作拉回来。

---

## 从 Bradley-Terry 到 DPO 闭式推导

经典 RLHF 先训练一个独立 Reward Model，再跑在线 PPO 去解上面那个带 KL 约束的优化问题。2023 年提出的 DPO（Direct Preference Optimization）做了一件非常漂亮的代数代换：它证明了**不需要单独训练 Reward Model，也不需要跑 PPO，上面那个优化问题的最优解存在闭式表达。**

### 第一步：用三组数字理解 Bradley-Terry 偏好模型

假设在某个提示词 $x$ 下，我们有三条候选回答的潜在真实得分：$r(y_1) = 1.0$，$r(y_2) = 2.0$，$r(y_3) = 4.0$。Bradley-Terry 模型定义“$y_w$ 胜过 $y_l$ 的概率”只取决于两者的分数差经过 sigmoid 映射：

- $y_2$ 胜过 $y_1$ 的概率：$\sigma(2.0 - 1.0) = \sigma(1.0) \approx 0.731$
- $y_3$ 胜过 $y_2$ 的概率：$\sigma(4.0 - 2.0) = \sigma(2.0) \approx 0.881$
- $y_3$ 胜过 $y_1$ 的概率：$\sigma(4.0 - 1.0) = \sigma(3.0) \approx 0.953$

写成通用公式就是：

$$P(y_w \succ y_l \mid x) = \sigma\big(r(x, y_w) - r(x, y_l)\big) = \frac{1}{1 + \exp\big(-(r(x, y_w) - r(x, y_l))\big)}$$

### 第二步：KL 约束优化的闭式解

对前面带 KL 惩罚的 RLHF 目标关于 $\pi_\theta(y \mid x)$ 求变分最优，可以得到唯一的解析最优策略（其中 $Z(x)$ 是只依赖 prompt $x$ 的配分归一化常数）：

$$\pi^*(y \mid x) = \frac{1}{Z(x)} \pi_{\text{ref}}(y \mid x) \exp\!\left(\frac{1}{\beta} r(x, y)\right)$$

把两边同时取对数并解出奖励函数 $r(x, y)$：

$$r(x, y) = \beta \log \frac{\pi^*(y \mid x)}{\pi_{\text{ref}}(y \mid x)} + \beta \log Z(x)$$

最关键的一步来了：**把上式代回 Bradley-Terry 模型计算差值 $r(x, y_w) - r(x, y_l)$ 时，那个原本极难计算的配分函数 $\beta \log Z(x)$ 恰好一正一负彻底抵消了！**

用当前可训练的策略 $\pi_\theta$ 参数化 $\pi^*$，DPO 的损失函数就退化成一个极其简洁的二元对数损失：

$$\mathcal{L}_{\text{DPO}}(\theta; \pi_{\text{ref}}) = -\mathbb{E}_{(x, y_w, y_l)} \left[ \log \sigma\!\left( \beta \log \frac{\pi_\theta(y_w \mid x)}{\pi_{\text{ref}}(y_w \mid x)} - \beta \log \frac{\pi_\theta(y_l \mid x)}{\pi_{\text{ref}}(y_l \mid x)} \right) \right]$$

![RLHF (PPO) 四模型流水线与 DPO 闭式直接优化对比](/images/v4-dpo-vs-rlhf.svg)

我们再代入三个具体数字手算一次 DPO 损失，检查直觉：设 $\beta = 0.1$，某条偏好对上：

- 正样本对数概率比 $\log \frac{\pi_\theta(y_w|x)}{\pi_{\text{ref}}(y_w|x)} = +1.5$（模型比参考模型更喜欢正样本）
- 负样本对数概率比 $\log \frac{\pi_\theta(y_l|x)}{\pi_{\text{ref}}(y_l|x)} = -0.5$（模型比参考模型更排斥负样本）
- 隐式奖励差 $\Delta r = 0.1 \times (1.5 - (-0.5)) = +0.2$
- 损失 $\mathcal{L}_{\text{DPO}} = -\log \sigma(0.2) = \log(1 + e^{-0.2}) \approx 0.598$

随着训练推进，正样本的隐式奖励 $r_w = \beta \log \frac{\pi_\theta(y_w|x)}{\pi_{\text{ref}}(y_w|x)}$ 和负样本隐式奖励 $r_l$ 被越拉越开，$\Delta r$ 增大，损失平滑下降到接近 `0`。

### DPO 在工程里的三个真实副作用

DPO 把四模型 PPO 简化成了单阶段监督训练，但它并非没有缺点。在真实项目里最常见的三个坑是：

1. **必须常驻或预计算 $\pi_{\text{ref}}$**：如果直接加载两份 7B 模型，显存翻倍。省显存的工程技巧是在训练前先用冻结的 SFT 模型把所有偏好对的 $\log \pi_{\text{ref}}(y_w|x)$ 和 $\log \pi_{\text{ref}}(y_l|x)$ 离线跑一遍，把两个标量浮点数存进数据集缓存里，训练时显存占用立刻退回和单模型 SFT 相同。
2. **Chosen 和 Rejected 概率同时下降（Likelihood Displacement）**：DPO 只约束两者的差值 $r_w - r_l$ 变大。在梯度更新过程中，有时模型会走一条“偷懒的捷径”——把正样本和负样本的绝对对数概率**同时往下压**，只要负样本掉得比正样本更快，DPO 损失依然下降。最终表现就是模型整体输出变怪、容易复读。常见的缓解手段是加一个小权重的 NLL 正则项（如 `RPO / DPO + 0.1 * SFT_loss`）拉住正样本概率。
3. **长度偏置（Length Bias）**：因为序列总对数概率 $\log \pi(y|x) = \sum_{t=1}^{|y|} \log \pi(y_t | x, y_{<t})$ 是把每个 token 的负数相加，长度不同的两个回答天然处于不同的量纲。

---

## SimPO：无参考模型与长度归一化间隔

2024 年提出的 SimPO（Simple Preference Optimization）正面击中了 DPO 的两个痛点：**去掉了对参考模型 $\pi_{\text{ref}}$ 的依赖**，并且**直接用长度归一化后的平均对数概率作为隐式奖励**，与推理时解码器的打分口径保持一致。

先看一个三个数字的例子，感受长度归一化为什么重要。假设模型生成每个 token 的平均置信度在好回答上更高（平均对数概率 `-0.2`），坏回答更低（平均对数概率 `-0.5`）：

- 好回答 $y_w$ 写得比较详细，长度 `|y_w| = 100`，总对数概率是 $100 \times (-0.2) = -20.0$。
- 坏回答 $y_l$ 敷衍了两句，长度 `|y_l| = 20`，总对数概率是 $20 \times (-0.5) = -10.0$。
- 如果不做长度归一化，直接比总和，竟然会出现 $-20.0 < -10.0$，系统会误判“坏回答概率更高”！而除以各自长度后，$-0.2 > -0.5$，排序立刻恢复正确。

![SimPO 长度归一化间隔与 ORPO 单阶段赔率比对齐示意图](/images/v4-simpo-orpo-margin.svg)

因此 SimPO 定义隐式奖励为：

$$r_{\text{SimPO}}(x, y) = \frac{\beta}{|y|} \sum_{t=1}^{|y|} \log \pi_\theta(y_t \mid x, y_{<t})$$

同时为了防止模型刚把正负样本拉开 `0.01` 的微小差距就停止优化，SimPO 引入了一个正的目标间隔（Target Margin）$\gamma > 0$：

$$\mathcal{L}_{\text{SimPO}}(\theta) = -\mathbb{E}_{(x, y_w, y_l)} \left[ \log \sigma\!\left( \frac{\beta}{|y_w|} \log \pi_\theta(y_w \mid x) - \frac{\beta}{|y_l|} \log \pi_\theta(y_l \mid x) - \gamma \right) \right]$$

实践中 SimPO 的 $\beta$ 通常比 DPO 大一个数量级（常见 `2.0` 到 `2.5`），因为对数概率除以长度 $|y|$ 后数值被缩小了几十倍；目标间隔 $\gamma$ 常见取值在 `0.5` 到 `1.6` 之间（或设定比值 $\gamma / \beta \approx 0.5$）。

---

## ORPO：单阶段 SFT 与赔率比惩罚

DPO 和 SimPO 都有一个前置条件：你必须先用 SFT 数据把基座模型训成对话模型，再开启第二个对齐阶段。ORPO（Odds Ratio Preference Optimization）思考了一个更直接的问题：**能不能只用一次训练、一个模型、一个阶段，同时完成指令遵循学习与负样本拉斥？**

ORPO 引入了统计学里的**赔率（Odds）**概念。如果模型生成某个序列的平均几何概率为 $P(y \mid x) = \exp\!\left(\frac{1}{|y|} \sum_{t=1}^{|y|} \log \pi_\theta(y_t \mid x, y_{<t})\right)$，它的赔率定义为：

$$\text{odds}_\theta(y \mid x) = \frac{P_\theta(y \mid x)}{1 - P_\theta(y \mid x)}$$

同样先用三个数字建立直觉：

- 当正样本平均概率 $P_w = 0.8$ 时，$\text{odds}_w = 0.8 / 0.2 = 4.0$。
- 当负样本平均概率 $P_l = 0.2$ 时，$\text{odds}_l = 0.2 / 0.8 = 0.25$。
- 两者的赔率比（Odds Ratio）是 $\frac{\text{odds}_w}{\text{odds}_l} = \frac{4.0}{0.25} = 16.0$，取对数 $\log(16.0) \approx 2.77$。

与单纯比较概率差 $P_w - P_l$ 相比，赔率比在概率接近 `0` 或 `1` 的区间对变化极其敏感，既能在负样本还比较高概率时给出温和推力，又能在正样本已经被压得很低时产生强烈的纠偏梯度。ORPO 把标准 SFT 交叉熵损失与赔率比对比损失直接相加：

$$\mathcal{L}_{\text{ORPO}}(\theta) = \underbrace{-\frac{1}{|y_w|} \sum_{t=1}^{|y_w|} \log \pi_\theta(y_{w,t} \mid x, y_{w,<t})}_{\mathcal{L}_{\text{SFT}} \text{（确保正样本概率稳步上升）}} + \lambda \underbrace{\left( -\log \sigma\!\left( \log \frac{\text{odds}_\theta(y_w \mid x)}{\text{odds}_\theta(y_l \mid x)} \right) \right)}_{\mathcal{L}_{\text{OR}} \text{（拉斥负样本赔率）}}$$

因为自带 $\mathcal{L}_{\text{SFT}}$ 项，ORPO 天然免疫了 DPO 中“正负样本概率同时往下掉”的 Likelihood Displacement 现象，也不需要参考模型 $\pi_{\text{ref}}$。常见超参 $\lambda$ 取 `0.1` 到 `0.5`。

---

## 用 PyTorch 实现 DPO、SimPO 与 ORPO 损失模块

下面的 `alignment.py` 实现了一个干净、数值稳定的纯 PyTorch 对齐损失工具库，包含：

1. 按 Assistant 掩码精准提取每条回复的**总对数概率**与**平均对数概率**（支持 `sum` 与 `mean` 两种归约）；
2. `dpo_loss`（支持标准 DPO 与可选的 NLL 正则系数 `nll_weight`，并返回隐式奖励与偏好准确率供监控）；
3. `simpo_loss`（无参考模型、长度归一化、带目标间隔 `gamma`）；
4. `orpo_loss`（单阶段 `L_SFT + lambda * L_OR`，并在 `1 - P` 处做了严格的数值裁剪防除零与 `log(0)`）。

```python
# llm-from-scratch/src/llm_scratch/alignment.py
from __future__ import annotations

import torch
import torch.nn.functional as F


IGNORE_INDEX = -100


def sequence_logprobs(
    logits: torch.Tensor,
    labels: torch.Tensor,
    average_log_prob: bool = False,
) -> tuple[torch.Tensor, torch.Tensor]:
    """
    计算每个样本在有效标签区间（label != -100）上的对数概率之和或均值。
    返回: (logprob[B], valid_lengths[B])
    """
    shift_logits = logits[:, :-1, :].float()
    shift_labels = labels[:, 1:]

    loss_mask = shift_labels != IGNORE_INDEX
    # 把 IGNORE_INDEX 临时替换成 0，避免 gather 索引越界
    safe_labels = shift_labels.clamp(min=0)

    log_probs_all = F.log_softmax(shift_logits, dim=-1)
    per_token_logps = torch.gather(
        log_probs_all,
        dim=-1,
        index=safe_labels.unsqueeze(-1),
    ).squeeze(-1)

    masked_logps = per_token_logps * loss_mask.float()
    sum_logps = masked_logps.sum(dim=-1)
    lengths = loss_mask.sum(dim=-1).clamp_min(1).float()

    if average_log_prob:
        return sum_logps / lengths, lengths
    return sum_logps, lengths


def dpo_loss(
    policy_chosen_logps: torch.Tensor,
    policy_rejected_logps: torch.Tensor,
    ref_chosen_logps: torch.Tensor,
    ref_rejected_logps: torch.Tensor,
    beta: float = 0.1,
    nll_weight: float = 0.0,
    chosen_lengths: torch.Tensor | None = None,
) -> tuple[torch.Tensor, dict[str, float]]:
    """
    标准 DPO 损失（可选附加 NLL/SFT 正则防止 Likelihood Displacement）。
    """
    chosen_logratios = policy_chosen_logps - ref_chosen_logps
    rejected_logratios = policy_rejected_logps - ref_rejected_logps
    logits = beta * (chosen_logratios - rejected_logratios)

    loss = -F.logsigmoid(logits).mean()

    if nll_weight > 0.0:
        if chosen_lengths is None:
            raise ValueError("启用 nll_weight > 0 时必须传入 chosen_lengths")
        nll = -(policy_chosen_logps / chosen_lengths.clamp_min(1.0)).mean()
        loss = loss + nll_weight * nll

    with torch.no_grad():
        chosen_rewards = beta * chosen_logratios
        rejected_rewards = beta * rejected_logratios
        margins = chosen_rewards - rejected_rewards
        acc = (margins > 0).float().mean()

    metrics = {
        "loss": float(loss.item()),
        "reward_chosen": float(chosen_rewards.mean().item()),
        "reward_rejected": float(rejected_rewards.mean().item()),
        "reward_margin": float(margins.mean().item()),
        "reward_acc": float(acc.item()),
    }
    return loss, metrics


def simpo_loss(
    policy_chosen_avg_logps: torch.Tensor,
    policy_rejected_avg_logps: torch.Tensor,
    beta: float = 2.0,
    gamma: float = 1.0,
) -> tuple[torch.Tensor, dict[str, float]]:
    """
    SimPO 损失：无需参考模型，使用长度归一化平均对数概率 + 目标间隔 gamma。
    """
    pi_logratios = policy_chosen_avg_logps - policy_rejected_avg_logps
    logits = beta * pi_logratios - gamma
    loss = -F.logsigmoid(logits).mean()

    with torch.no_grad():
        chosen_rewards = beta * policy_chosen_avg_logps
        rejected_rewards = beta * policy_rejected_avg_logps
        margins = chosen_rewards - rejected_rewards
        acc = (margins > 0).float().mean()

    metrics = {
        "loss": float(loss.item()),
        "reward_chosen": float(chosen_rewards.mean().item()),
        "reward_rejected": float(rejected_rewards.mean().item()),
        "reward_margin": float(margins.mean().item()),
        "reward_acc": float(acc.item()),
    }
    return loss, metrics


def orpo_loss(
    policy_chosen_avg_logps: torch.Tensor,
    policy_rejected_avg_logps: torch.Tensor,
    lam: float = 0.1,
    eps: float = 1e-7,
) -> tuple[torch.Tensor, dict[str, float]]:
    """
    ORPO 单阶段损失：L_SFT(chosen) + lam * L_OR(odds_chosen / odds_rejected)。
    在 log(1 - exp(avg_logp)) 处使用 eps 防护避免数值下溢/NaN。
    """
    sft_loss = -policy_chosen_avg_logps.mean()

    # log(odds) = log(P) - log(1 - P)，其中 log(P) = avg_logp
    log_p_w = policy_chosen_avg_logps.clamp(max=-eps)
    log_p_l = policy_rejected_avg_logps.clamp(max=-eps)

    log_odds_w = log_p_w - torch.log((1.0 - torch.exp(log_p_w)).clamp_min(eps))
    log_odds_l = log_p_l - torch.log((1.0 - torch.exp(log_p_l)).clamp_min(eps))

    log_odds_ratio = log_odds_w - log_odds_l
    or_loss = -F.logsigmoid(log_odds_ratio).mean()
    total_loss = sft_loss + lam * or_loss

    with torch.no_grad():
        acc = (log_odds_ratio > 0).float().mean()

    metrics = {
        "loss": float(total_loss.item()),
        "sft_loss": float(sft_loss.item()),
        "or_loss": float(or_loss.item()),
        "odds_acc": float(acc.item()),
    }
    return total_loss, metrics
```

### 监控偏好训练时的健康仪表盘

跑 DPO、SimPO 或 ORPO 时，千万不要只盯着 `loss` 看，下面三个信号比总损失更能提前预警训练事故：

- `reward_acc`（偏好准确率）应该从 `0.50` 附近稳步升到 `0.75–0.90`。如果 20 步之内就飙到 `0.99`，说明学习率过高或数据过拟合严重。
- 在 DPO 中同时观察 `reward_chosen` 和 `reward_rejected`：健康曲线是前者稳中有升、后者显著下降；如果两者**同时一路跌成深负数**，就是典型的 Likelihood Displacement，应当减小学习率或开启 `nll_weight=0.1`。
- 留意验证集回复的**平均长度**：如果 `mean_len` 在对齐后突然暴增一倍，说明你的偏好数据里存在“长回复偏置”（标注者偏爱啰嗦的回答），需要做长度均衡或切换到 SimPO。

---

## 动手练习

1. **手算核对 DPO**：用 `dpo_loss` 代入本文的三组数字：`policy_chosen=-10.0, ref_chosen=-11.5, policy_rejected=-12.5, ref_rejected=-12.0, beta=0.1`，确认打印出的 `loss` 是否约等于 `0.598`、`reward_margin` 是否等于 `0.200`。
2. **观察长度偏置**：模拟 `chosen_avg=-0.2, len=100` 与 `rejected_avg=-0.5, len=20`，分别计算它们在未归一化（总对数概率）和 `simpo_loss`（平均对数概率）下的 `reward_margin` 符号变化。
3. **验证 ORPO 数值稳定性**：测试极端边界值 `policy_chosen_avg_logps = torch.tensor([-1e-9, -15.0])` 与 `policy_rejected_avg_logps = torch.tensor([-20.0, -1e-6])`，确认 `orpo_loss` 不会产出 `NaN` 或 `inf`，并且能正常执行 `.backward()`。
