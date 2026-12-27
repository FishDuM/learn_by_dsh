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
