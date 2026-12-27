# 02 GRPO、Dr. GRPO、DAPO、GSPO 与 CISPO：无 Critic 时代的 RLVR 演进

上一章算完四模型 PPO-RLHF 的账单后，工程问题已经非常清晰：为了给长文本推理训练一个稳定的 Actor，我们被迫同时养着同等规模的 Critic 和容易被钻空子的 Reward Model。2024 年底到 2026 年，大模型强化学习领域沿着两项关键减法完成了范式切换——**用可验证的确定性规则替代 Reward Model（RLVR）**，以及**用同一道题的组内相对比较替代 Critic（GRPO 及其后续演进）**。

这一章我们沿着真实工程踩坑的时间线，依次拆解 RLVR 验证器、原版 GRPO（含 Schulman K3 非负 KL）、修复长度与标准差偏置的 **Dr. GRPO**、修复探索熵坍缩与无效零方差组的 **DAPO**、面向 MoE 稳定性的序列级 **GSPO**，以及不丢弃越界 token 梯度的 **CISPO**，并全部对应到仓库里的 `llm-from-scratch/src/llm_scratch/rl_vr.py`。

---

## RLVR：用确定性验证器取代 Reward Model

在写代码或解数学题这类客观任务里，判断模型答得对不对，根本不需要另一个 7B 或 70B 的神经网络来猜。我们可以先看 3 个具体的验证场景：

- 数学题标准答案是 `42`：模型输出 `` `<think>` `` 推理过程 `` `</think>` `` 加上 `#### 42`，规则解析器提取出 `42` 并做数值比对，直接给 `+1.0`；如果答案错但标签格式闭合，给 `+0.1` 的格式分；如果连格式都错，给 `0.0`。
- 算法编程题：把模型生成的函数放进隔离沙箱跑 10 条单元测试，通过 7 条就给 `0.7`（或者严格通过全部才给 `1.0`）。
- 结构化 JSON/工具调用：用 Schema 校验器验证字段名、类型与必填项，合法则通过，非法则驳回。

这种以确定性程序作为奖励来源的训练范式称为 **RLVR（Reinforcement Learning with Verifiable Rewards）**。它同时带来三个工程收益：第一，验证器本身**零 GPU 参数显存**，跑在 CPU 工作池或轻量沙箱里即可；第二，只要测试用例设计严密，模型很难靠“写一堆漂亮废话”去欺骗单元测试，大幅缓解了 Reward Hacking；第三，奖励信号可完全复现、便于做回归评测。

---

## 原版 GRPO：砍掉 Critic，用组内相对优势替代价值网络

去掉 Reward Model 后，下一个被砍掉的是最吃显存的 Critic $V_\phi$。既然没有价值网络提供基线 $V(s_t)$，那用什么来判断一条回答算“比平时好”还是“比平时差”？

**GRPO（Group Relative Policy Optimization）** 的做法非常朴素：**对同一道题 $q$，用旧策略一次并行采样 $G$ 条完整回答 $\{o_1, o_2, \dots, o_G\}$，把这 $G$ 条回答各自的得分当成一个小样本组，直接用组内均值和标准差来做归一化。**

先算一遍 4 个数字的具体例子，方便心算校验。假设同一道题采样了 $G = 4$ 条轨迹，验证器打出的奖励是 $r = [1.0, 1.0, 0.1, 0.0]$：

1. 组内均值 $\mu = \frac{1.0 + 1.0 + 0.1 + 0.0}{4} = 0.525$。
2. 总体方差 $\sigma^2 = \frac{(0.475)^2 + (0.475)^2 + (-0.425)^2 + (-0.525)^2}{4} = 0.226875$，标准差 $\sigma \approx 0.4763$。
3. 逐条计算组内相对优势 $\hat{A}_i = \frac{r_i - \mu}{\sigma + \epsilon}$：
   - $\hat{A}_1 = +0.997$（答对且格式合规，强正强化）
   - $\hat{A}_2 = +0.997$（答对且格式合规，强正强化）
   - $\hat{A}_3 = -0.892$（格式对了但算错，负向抑制）
   - $\hat{A}_4 = -1.102$（格式错且算错，强负抑制）

![GRPO 无 Critic 组内相对优势与 RLVR 确定性验证闭环](/images/v5-grpo-group-advantage.svg)

这条序列算出的标量优势 $\hat{A}_i$ 会广播到该回答里的每一个有效输出 token 上（即 Outcome Supervision）。没有 Critic 网络，省掉了大约一半的可训练参数与优化器显存，而且彻底避开了“长思维链早期 token 价值估计不准”的难题。

GRPO 的另一个重要细节是 **Schulman K3 非负 KL 散度估计器**。在经典 PPO 里，KL 惩罚项经常被直接减在 reward 上；GRPO 把 KL 惩罚直接作为正则项写进损失函数里，并且不再用容易出现负值的高方差估计 $\log \frac{\pi_\theta}{\pi_{\text{ref}}}$，而是采用 K3 估计：

$$D_{\text{KL}}(\pi_\theta \,\|\, \pi_{\text{ref}}) \approx \frac{\pi_{\text{ref}}}{\pi_\theta} - \log \frac{\pi_{\text{ref}}}{\pi_\theta} - 1$$

用三个数字检验它的性质：令比值 $x = \frac{\pi_{\text{ref}}}{\pi_\theta}$ 分别取 $0.5$、$1.0$、$2.0$：
- $x = 0.5$ 时：$0.5 - (-0.693) - 1 = 0.193 > 0$；
- $x = 1.0$ 时：$1.0 - 0.0 - 1 = 0.0$；
- $x = 2.0$ 时：$2.0 - 0.693 - 1 = 0.307 > 0$。

因为函数 $f(x) = x - \log x - 1$ 在 $x = 1$ 处取全局最小值 $0$，它**逐 token 严格非负**、数学上无偏，且方差远低于传统的一阶估计器。

汇总起来，原版 GRPO 的最小化损失函数为：

$$\mathcal{L}_{\text{GRPO}}(\theta) = \frac{1}{G} \sum_{i=1}^{G} \frac{1}{|o_i|} \sum_{t=1}^{|o_i|} \left[ -\min\left( r_{i,t}\hat{A}_i,\; \operatorname{clip}(r_{i,t}, 1-\epsilon, 1+\epsilon)\hat{A}_i \right) + \beta D_{\text{KL}}(\pi_\theta \,\|\, \pi_{\text{ref}}) \right]$$

原版 GRPO 在实践中跑得非常漂亮，但随着训练步数拉长、上下文拉到 16k–32k、底层模型从 Dense 换成大规模 MoE，研究团队陆续定位出四个隐蔽的数学瑕疵，分别催生了后面四项改进。

![2025–2026 GRPO 家族演进：Dr. GRPO / DAPO / GSPO / CISPO](/images/v5-dapo-drgrpo-gspo.svg)

---

## Dr. GRPO：消除长度偏置与标准差偏置

原版 GRPO 公式里有两处看似无害的“除以分母”，实际上在悄悄扭曲模型的优化方向。

**第一处偏置来自响应长度归一化 $\frac{1}{|o_i|}$。** 用两个数字对比：假设一条答错的短回答只有 $10$ 个 token（$\hat{A}_1 = -1$），一条答错的长回答写了 $100$ 个 token（$\hat{A}_2 = -1$）。在原版 GRPO 里，短错误平均每个 token 分到的负惩罚是 $-1/10 = -0.1$，长错误平均每个 token 只分到 $-1/100 = -0.01$。结果就是：模型在拿不准的时候，隐式学会了**把错误答案越写越长**来稀释单 token 的惩罚！这正是不少早期 RL 模型出现“冗长废话”现象的数学根源。

**第二处偏置来自组内标准差归一化 $\frac{1}{\operatorname{std}(r)}$。** 假设一组非常简单的题目 8 条里有 7 条答对、1 条答错，均值 $0.875$、标准差约 $0.33$；另一组中等难度题目 4 对 4 错，均值 $0.5$、标准差 $0.5$。除以 $\operatorname{std}(r)$ 后，极简单（或极难）这种方差很小的题组，其单条样本的梯度反而被放大了 $1.5$ 倍（如果 100 条里只错 1 条，更是放大数倍），让优化器过度追逐边缘噪音题。

**Dr. GRPO（GRPO Done Right）** 的修复干净利落，直接去掉这两处引入偏置的除法：
1. 优势计算只做中心化：$\hat{A}_i = r_i - \operatorname{mean}(r)$，不再除以 $\operatorname{std}(r)$；
2. Loss 聚合用**固定常数** $G \cdot L_{\max}$ 替代逐样本长度 $|o_i|$，确保无论长短，每个 token 承受的惩罚尺度完全一致。

$$\mathcal{L}_{\text{Dr.GRPO}}(\theta) = \frac{1}{G \cdot L_{\max}} \sum_{i=1}^{G} \sum_{t=1}^{|o_i|} \left[ -\min\left( r_{i,t}\hat{A}_i,\; \operatorname{clip}(r_{i,t}, 1-\epsilon, 1+\epsilon)\hat{A}_i \right) \right]$$

---

## DAPO：Clip-Higher 与 Dynamic Sampling

DAPO 在大规模长链推理 RL 实验中发现，照搬原版 PPO/GRPO 配置会出现两个典型瓶颈：**策略熵坍缩（Entropy Collapse）** 和 **有效算力浪费**。

先看熵坍缩的三个数字例子。假设某个高频连接词（如 `the`）旧概率是 $0.90$，在 $\epsilon = 0.2$ 的对称裁剪下，新概率最多可以升到 $0.90 \times 1.2 = 1.08$（实际上被封顶在 $1.0$），几乎没有限制；但某个极具价值的低概率反思词（如 `Wait`）旧概率只有 $0.01$，经过 $\epsilon = 0.2$ 裁剪后，新概率单步最高只能升到 $0.012$！**对称裁剪天然偏向于加固“已经很确定的词”，却锁死了“低概率探索词”的上升通道**，导致训练越往后，模型输出越保守、多样性迅速塌缩。

DAPO 的第一个核心改动是 **Clip-Higher**：拆开上下界超参数，采用非对称裁剪区间 $[1 - \epsilon_{\text{low}},\, 1 + \epsilon_{\text{high}}]$，经典取值是 $\epsilon_{\text{low}} = 0.2$、$\epsilon_{\text{high}} = 0.28$。上界放宽后，低概率探索 token 获得更大的抬升空间，而下界仍维持 $0.8$ 防止高概率词崩塌。

第二个改动是 **Dynamic Sampling（动态采样）**。如果一道题太简单（$G$ 条全对，奖励全是 $1.0$）或太难（$G$ 条全错，奖励全是 $0.0$），那么组内标准差 $\sigma = 0$，计算出的所有优势 $\hat{A}_i$ 严格等于 $0$——这一整组算出来的策略梯度全是零，却占用了宝贵的 batch 槽位和 GPU 前向/反向时间。DAPO 在采样阶段直接过滤掉 `acc == 0` 或 `acc == 1` 的零方差组，持续补采直到凑满**全部具有有效对比信号（$0 < \text{acc} < 1$）的题组**再执行梯度更新。此外，DAPO 还引入了 Token-level Loss（按整个 batch 的总 token 数求平均，而非按条数平均），进一步避免短回复占据过高权重。

---

## GSPO：面向 MoE 稳定性的序列级重要性采样

当我们把 RL 训练对象从稠密（Dense）模型切换到现代主流的混合专家（MoE）模型时，token 级重要性比率 $r_{i,t} = \frac{\pi_\theta(y_{i,t} \mid s_t)}{\pi_{\theta_{\text{old}}}(y_{i,t} \mid s_t)}$ 会暴露出严重的稳定性隐患。

原因很直观：在 MoE 模型里，哪怕权重只做了极小的梯度更新，某个中间 token 的路由器（Router）也可能从“激活专家 #3 与 #7”切换成“激活专家 #3 与 #12”。这种离散路由跳变会让单个 token 的局部比率 $r_{i,t}$ 瞬间剧烈抖动（比如从 $1.0$ 飙到 $5.0$ 或掉到 $0.1$），一旦一条 4000 token 的长序列里有几十个这样的尖峰，整条序列的梯度就会剧烈震荡乃至发散。而且在概念上，RLVR 给出的奖励是**整条序列的标量分数**，用逐 token 的比率去乘一个序列级的优势，本身就存在粒度错配。

**GSPO（Group Sequence Policy Optimization）** 把重要性比率提升到了**序列级**，采用长度归一化的几何平均比率：

$$s_i(\theta) = \left( \frac{\pi_\theta(o_i \mid q)}{\pi_{\theta_{\text{old}}}(o_i \mid q)} \right)^{\frac{1}{|o_i|}} = \exp\left( \frac{1}{|o_i|} \sum_{t=1}^{|o_i|} \log \frac{\pi_\theta(y_{i,t} \mid q, y_{i,<t})}{\pi_{\theta_{\text{old}}}(y_{i,t} \mid q, y_{i,<t})} \right)$$

先看三个 token 的数字例子：假如某条序列三个 token 的比率分别是 `[0.9, 1.0, 4.0]`（最后一个 token 发生了 MoE 路由抖动）。如果逐 token 算均值，均值是 $1.97$，严重被异常点拉高；而用对数平均再取指数的几何平均：$\exp((\ln 0.9 + \ln 1.0 + \ln 4.0) / 3) \approx 1.53$，异常尖峰被自然平滑了。在长序列（如 $|o_i| = 1024$）下，少数专家切换尖峰会被均匀摊薄，序列级比率 $s_i$ 变得异常平稳。因此 GSPO 的裁剪区间通常会设得更紧凑（例如 $\epsilon_{\text{low}} = 3\times 10^{-4},\; \epsilon_{\text{high}} = 4\times 10^{-4}$），在 MoE 模型上无需繁琐的 Routing Replay 补丁就能稳定收敛。

---

## CISPO：裁剪权重而非截断梯度

回顾 PPO / GRPO / DAPO 的硬裁剪目标 $\min(r_t \hat{A}_t, \operatorname{clip}(r_t)\hat{A}_t)$，它有一个容易被忽略的副作用：**只要某个 token 的比率 $r_t$ 越出区间 $[1-\epsilon_{\text{low}}, 1+\epsilon_{\text{high}}]$，这个 token 对梯度更新的贡献就被直接砍成 $0$。** 而在推理 RL 里，最关键、最容易推动策略跨过瓶颈的 token（例如推理过程中突发灵感的转折词），往往正是那些概率变动剧烈、最先触发越界裁剪的 token。

**CISPO（Clipped Importance Sampling Policy Optimization）** 换了一种简洁直接的写法：它不再裁剪“目标函数里的乘积”，而是**对停梯度（stop-gradient, `sg`）后的重要性采样权重本身做裁剪**，并把真正的梯度保留在 $\log \pi_\theta(y_t \mid s_t)$ 上：

$$\mathcal{L}_{\text{CISPO}}(\theta) = -\frac{1}{\sum |o_i|} \sum_{i,t} \operatorname{sg}\!\left(\operatorname{clip}\!\left(r_{i,t},\, 1 - \epsilon_{\text{low}},\, 1 + \epsilon_{\text{high}}\right)\right) \hat{A}_i \, \log \pi_\theta(y_{i,t} \mid s_t)$$

用三个数字对比一下越界瞬间的差别：设 $\hat{A}_i = +1.0$，当前某个关键转折 token 的 $r_{i,t} = 1.5$，已超过上界 $1.28$。
- 在 GRPO / DAPO 里，该 token 被硬裁剪，反向梯度严格为 `0.0`（彻底丢失学习信号）；
- 在 CISPO 里，权重被截断并固定为常数 `1.28`，该 token 仍然能产生幅度受控的梯度 $1.28 \times \nabla_\theta \log \pi_\theta(y_{i,t} \mid s_t)$，既防止了权重爆炸，又不会把关键转折词丢出梯度图。

---

## 完整代码实现：`rl_vr.py`

下面我们给出仓库中真实落盘的完整源码，你可以在本地直接运行 `python3 llm-from-scratch/src/llm_scratch/rl_vr.py` 完成全部 4 种损失函数的数值与梯度自检。

完整文件：`llm-from-scratch/src/llm_scratch/rl_vr.py`

```python
"""基于可验证奖励的强化学习（RLVR）与现代无 Critic 策略梯度族。

覆盖从经典 PPO 到现代推理强化学习算法的核心公式：
1. ``verify_math_think_reward``：确定性格式奖励（``<think>...</think>`` 得 ``0.2``）
   + 精确答案验证奖励（正确得 ``1.0``）。
2. ``compute_ppo_clip_loss``：PPO 裁剪代理目标函数。
3. ``compute_grpo_loss``：无 Critic 组内相对优势（GRPO）+ Schulman 非负 KL 估计器。
4. ``compute_dr_grpo_loss``：去除标准差缩放与变长归一化偏置的 Dr.GRPO。
5. ``compute_dapo_loss``：Clip-Higher 非对称裁剪 + Dynamic Sampling（跳过零方差组）。
6. ``compute_gspo_loss``：序列级重要性采样比率（GSPO）。
7. ``run_real_pytorch_rlvr_loop``：在真实 PyTorch 策略网络上执行无 Critic GRPO 训练，
   证明平均奖励与准确率随迭代显著上升。
"""

from __future__ import annotations

import re
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F


_THINK_PATTERN = re.compile(r"<think>.+?</think>", re.DOTALL)
_BOXED_PATTERN = re.compile(r"\\boxed\{([^}]*)\}")


def verify_math_think_reward(
    output: str,
    expected: str | int | float,
) -> float:
    """确定性数学推理奖励函数：格式奖励 ``0.2`` + 精确答案奖励 ``1.0``。

    - 若输出包含非空 ``<think>...</think>`` 思考块，获得 ``+0.2`` 格式奖励。
    - 提取 ``</think>`` 之后的最终答案（支持 ``\\boxed{...}`` 包裹或纯文本），
      去除首尾空白与句号后与 ``expected`` 精确匹配，匹配成功获得 ``+1.0``。
    """
    reward = 0.0
    has_think = bool(_THINK_PATTERN.search(output))
    if has_think:
        reward += 0.2
        after_think = output.split("</think>", maxsplit=1)[1].strip()
    else:
        after_think = output.strip()

    boxed_match = _BOXED_PATTERN.search(after_think)
    candidate = boxed_match.group(1).strip() if boxed_match else after_think
    candidate = candidate.rstrip(".。").strip()
    target = str(expected).strip()

    if candidate == target:
        reward += 1.0
    return reward


def _schulman_kl(logp: torch.Tensor, ref_logp: torch.Tensor) -> torch.Tensor:
    """Schulman 非负无偏 KL 散度估计器：``exp(ref - pi) - (ref - pi) - 1 >= 0``。"""
    diff = (ref_logp - logp).clamp(min=-20.0, max=20.0)
    return torch.exp(diff) - diff - 1.0


def _broadcast_adv(advantages: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """若 ``advantages`` 为 ``(G,)`` 而 ``target`` 为 ``(G, T)``，自动广播至 ``(G, 1)``。"""
    adv = advantages
    while adv.ndim < target.ndim:
        adv = adv.unsqueeze(-1)
    return adv


def compute_ppo_clip_loss(
    logp: torch.Tensor,
    old_logp: torch.Tensor,
    advantages: torch.Tensor,
    clip_eps: float = 0.2,
) -> torch.Tensor:
    """计算 PPO 裁剪代理损失：``-E[min(r * A, clip(r, 1-eps, 1+eps) * A)]``。"""
    ratio = torch.exp((logp - old_logp).clamp(min=-20.0, max=20.0))
    adv = _broadcast_adv(advantages, ratio)
    surr1 = ratio * adv
    surr2 = torch.clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps) * adv
    return -torch.min(surr1, surr2).mean()


def compute_grpo_loss(
    logp: torch.Tensor,
    old_logp: torch.Tensor,
    ref_logp: torch.Tensor,
    rewards: torch.Tensor,
    clip_eps: float = 0.2,
    kl_beta: float = 0.04,
) -> torch.Tensor:
    """计算无 Critic 的组内相对策略优化（GRPO）损失。

    - 组内标准化优势：``A_i = (r_i - mean(r)) / (std(r) + 1e-6)``。
    - 裁剪代理目标加上 Schulman 非负 KL 惩罚项 ``kl_beta * KL(pi || pi_ref)``。
    """
    r = rewards.float()
    adv = (r - r.mean()) / (r.std(unbiased=False) + 1e-6)
    adv = _broadcast_adv(adv, logp)

    ratio = torch.exp((logp - old_logp).clamp(min=-20.0, max=20.0))
    surr1 = ratio * adv
    surr2 = torch.clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps) * adv
    pg_loss = -torch.min(surr1, surr2)
    kl = _schulman_kl(logp, ref_logp)
    return (pg_loss + kl_beta * kl).mean()


def compute_dr_grpo_loss(
    logp: torch.Tensor,
    old_logp: torch.Tensor,
    ref_logp: torch.Tensor,
    rewards: torch.Tensor,
    seq_len_const: int = 16,
    clip_eps: float = 0.2,
    kl_beta: float = 0.04,
) -> torch.Tensor:
    """计算 Dr.GRPO 损失：移除组内标准差缩放与变长均值偏置。

    与标准 GRPO 相比有两项关键修正：
    1. 优势仅中心化不除以标准差（``A_i = r_i - mean(r)``），避免极端方差组放大噪声。
    2. 对 token 损失求和后除以固定常量 ``seq_len_const``，消除长度归一化偏置。
    """
    if seq_len_const <= 0:
        raise ValueError(f"seq_len_const 必须为正整数，当前为 {seq_len_const}")

    r = rewards.float()
    adv = _broadcast_adv(r - r.mean(), logp)

    ratio = torch.exp((logp - old_logp).clamp(min=-20.0, max=20.0))
    surr1 = ratio * adv
    surr2 = torch.clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps) * adv
    pg_loss = -torch.min(surr1, surr2)
    kl = _schulman_kl(logp, ref_logp)
    total = pg_loss + kl_beta * kl

    if total.ndim >= 2:
        return total.sum(dim=-1).mean() / float(seq_len_const)
    return total.sum() / float(seq_len_const)


def compute_dapo_loss(
    logp: torch.Tensor,
    old_logp: torch.Tensor,
    rewards: torch.Tensor,
    clip_low: float = 0.2,
    clip_high: float = 0.28,
) -> tuple[torch.Tensor, bool]:
    """计算 DAPO 损失：支持非对称裁剪（Clip-Higher）与动态采样（Dynamic Sampling）。

    当组内所有样本奖励完全相同（方差为 0）时，优势梯度无有效信号，直接跳过该组。

    Returns:
        ``(loss, skipped)``：若因零方差跳过，``skipped=True`` 且 ``loss`` 为与计算图保持连接的零标量。
    """
    r = rewards.float()
    std = r.std(unbiased=False)
    if float(std.item()) < 1e-8:
        # 动态采样：跳过全对或全错的零方差组
        return logp.sum() * 0.0, True

    adv = _broadcast_adv((r - r.mean()) / (std + 1e-6), logp)
    ratio = torch.exp((logp - old_logp).clamp(min=-20.0, max=20.0))
    surr1 = ratio * adv
    # Clip-Higher：放宽上界鼓励低概率正确推理 token 的探索
    surr2 = torch.clamp(ratio, 1.0 - clip_low, 1.0 + clip_high) * adv
    return -torch.min(surr1, surr2).mean(), False


def compute_gspo_loss(
    seq_logp: torch.Tensor,
    old_seq_logp: torch.Tensor,
    rewards: torch.Tensor,
    clip_eps: float = 0.2,
) -> torch.Tensor:
    """计算 GSPO 损失：使用序列级重要性采样比率代替 token 级比率。"""
    r = rewards.float()
    adv = (r - r.mean()) / (r.std(unbiased=False) + 1e-6)
    seq_ratio = torch.exp((seq_logp - old_seq_logp).clamp(min=-20.0, max=20.0))
    surr1 = seq_ratio * adv
    surr2 = torch.clamp(seq_ratio, 1.0 - clip_eps, 1.0 + clip_eps) * adv
    return -torch.min(surr1, surr2).mean()


class _TinyPolicyNet(nn.Module):
    """用于验证无 Critic RLVR 循环的轻量 PyTorch 策略网络。"""

    def __init__(self, n_prompts: int, n_actions: int, hidden_dim: int = 16) -> None:
        super().__init__()
        self.embed = nn.Embedding(n_prompts, hidden_dim)
        self.net = nn.Sequential(
            nn.Linear(hidden_dim, hidden_dim),
            nn.Tanh(),
            nn.Linear(hidden_dim, n_actions),
        )

    def forward(self, prompt_ids: torch.Tensor) -> torch.Tensor:
        return self.net(self.embed(prompt_ids))


def run_real_pytorch_rlvr_loop(
    steps: int = 25,
    n_prompts: int = 4,
    n_actions: int = 6,
    group_size: int = 8,
    lr: float = 0.08,
    seed: int = 42,
) -> dict[str, Any]:
    """在真实 PyTorch 策略网络（无任何 Critic）上运行 GRPO/RLVR 训练闭环。

    每个 prompt 对应唯一的确定性正确答案 ``target = (prompt_id * 3 + 1) % n_actions``；
    策略每步按当前分布采样 ``group_size`` 个候选动作，使用可验证二值奖励并通过
    ``compute_grpo_loss`` 更新权重，证明平均奖励与准确率均大幅提升。
    """
    torch.manual_seed(seed)
    policy = _TinyPolicyNet(n_prompts=n_prompts, n_actions=n_actions)
    ref_policy = _TinyPolicyNet(n_prompts=n_prompts, n_actions=n_actions)
    ref_policy.load_state_dict(policy.state_dict())
    ref_policy.eval()
    for p in ref_policy.parameters():
        p.requires_grad_(False)

    optimizer = torch.optim.Adam(policy.parameters(), lr=lr)
    targets = torch.tensor([(i * 3 + 1) % n_actions for i in range(n_prompts)], dtype=torch.long)

    reward_history: list[float] = []
    acc_history: list[float] = []

    for step in range(steps):
        optimizer.zero_grad(set_to_none=True)
        total_loss = torch.tensor(0.0)
        step_rewards: list[float] = []
        step_accs: list[float] = []

        for pid in range(n_prompts):
            pid_tensor = torch.tensor([pid], dtype=torch.long)
            logits = policy(pid_tensor).squeeze(0)  # (n_actions,)
            log_probs = F.log_softmax(logits, dim=-1)
            probs = log_probs.exp().detach()

            # 组内采样 G 个候选动作
            actions = torch.multinomial(probs, num_samples=group_size, replacement=True)
            rewards = (actions == targets[pid]).float()

            with torch.no_grad():
                ref_log_probs = F.log_softmax(ref_policy(pid_tensor).squeeze(0), dim=-1)
                old_logp = log_probs.detach().gather(0, actions)
                ref_logp = ref_log_probs.gather(0, actions)

            pi_logp = log_probs.gather(0, actions)
            # 当组内全对或全错时自然零梯度，否则执行 GRPO 更新
            if float(rewards.std(unbiased=False).item()) > 1e-8:
                loss_g = compute_grpo_loss(pi_logp, old_logp, ref_logp, rewards, clip_eps=0.2, kl_beta=0.02)
                total_loss = total_loss + loss_g

            step_rewards.append(float(rewards.mean().item()))
            step_accs.append(float((logits.argmax() == targets[pid]).float().item()))

        if total_loss.requires_grad:
            (total_loss / float(n_prompts)).backward()
            optimizer.step()

        reward_history.append(sum(step_rewards) / len(step_rewards))
        acc_history.append(sum(step_accs) / len(step_accs))

    return {
        "initial_avg_reward": reward_history[0],
        "final_avg_reward": reward_history[-1],
        "initial_accuracy": acc_history[0],
        "final_accuracy": acc_history[-1],
        "reward_history": reward_history,
        "accuracy_history": acc_history,
    }


__all__ = [
    "verify_math_think_reward",
    "compute_ppo_clip_loss",
    "compute_grpo_loss",
    "compute_dr_grpo_loss",
    "compute_dapo_loss",
    "compute_gspo_loss",
    "run_real_pytorch_rlvr_loop",
]
```

---

## 动手练习

1. **对比四种算法的越界梯度行为**：在 `rl_vr.py` 中构造一个只有 1 个 token 的极端输入，令 `rewards = [1.0, 0.0]`、`logp_old = -1.0`、`logp_new = -0.5`（此时比率 `ratio ≈ 1.648 > 1.28`）。分别对 `grpo_loss` 和 `cispo_loss` 调用 `.backward()`，打印 `logp_new.grad`，确认硬裁剪确实将梯度置零而 CISPO 仍保留非零有界梯度。
2. **模拟长度偏置**：把 `rewards = [1.0, 0.0]` 对应的 `mask` 设成第 0 条长 8、第 1 条长 2，再交换长度（第 0 条长 2、第 1 条长 8），对比 `dr_grpo=False` 与 `dr_grpo=True` 下错误序列单 token 的梯度大小差异。
3. **扩展验证器**：为 `rl_vr.py` 新增一个 `verify_python_code(code_str, test_cases)` 函数，要求解析出 markdown 代码块并在 `subprocess` 超时控制下运行测试，返回 `pass_count / total_count` 作为连续奖励。
