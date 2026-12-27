"""人类偏好对齐算法：DPO、SimPO、ORPO、拒绝采样（Pass@k）与真实 DPO 微调循环。

覆盖后训练偏好优化的核心数学与实现：
- ``dpo_loss``：直接偏好优化（Direct Preference Optimization），利用隐式奖励差
  :math:`\\beta [(\\log \\pi - \\log \\pi_{\\text{ref}})_w - (\\log \\pi - \\log \\pi_{\\text{ref}})_l]`
  最大化优选回复相对劣选回复的对数优势。
- ``simpo_loss``：无参考模型、长度归一化的简洁偏好优化（SimPO），引入目标间隔 ``gamma``。
- ``orpo_loss``：无参考模型的比值比偏好优化（ORPO），将 SFT 负对数似然与 log-odds ratio 结合。
- ``rejection_sample_filter``：根据确定性验证器筛选高分候选回答（Rejection Sampling / Pass@k）。
- ``run_dpo_mini_training``：在真实 PyTorch 策略与冻结参考模型上执行 DPO 更新，验证 margin 持续上升。
"""

from __future__ import annotations

from typing import Any, Callable, Sequence

import torch
import torch.nn as nn
import torch.nn.functional as F


def dpo_loss(
    pi_chosen: torch.Tensor,
    pi_rejected: torch.Tensor,
    ref_chosen: torch.Tensor,
    ref_rejected: torch.Tensor,
    beta: float = 0.1,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """计算直接偏好优化（DPO）损失、隐式奖励间隔（margin）与偏好准确率。

    Args:
        pi_chosen: 当前策略在优选回答上的序列对数概率 ``(B,)``。
        pi_rejected: 当前策略在劣选回答上的序列对数概率 ``(B,)``。
        ref_chosen: 参考策略在优选回答上的序列对数概率 ``(B,)``。
        ref_rejected: 参考策略在劣选回答上的序列对数概率 ``(B,)``。
        beta: 隐式 KL 惩罚温度系数。

    Returns:
        ``(loss, margin, acc)`` 三元组标量张量。
    """
    chosen_rewards = beta * (pi_chosen - ref_chosen)
    rejected_rewards = beta * (pi_rejected - ref_rejected)
    logits = chosen_rewards - rejected_rewards

    loss = -F.logsigmoid(logits).mean()
    margin = logits.detach().mean()
    acc = (logits.detach() > 0).float().mean()
    return loss, margin, acc


def simpo_loss(
    pi_chosen: torch.Tensor,
    pi_rejected: torch.Tensor,
    len_chosen: torch.Tensor,
    len_rejected: torch.Tensor,
    beta: float = 2.0,
    gamma: float = 0.5,
) -> torch.Tensor:
    """计算无参考模型、长度归一化的 SimPO 损失。

    通过平均 token 对数概率消除长回答偏置，并以 ``gamma`` 强制拉大优选/劣选间隔。
    """
    avg_chosen = pi_chosen / len_chosen.float().clamp(min=1.0)
    avg_rejected = pi_rejected / len_rejected.float().clamp(min=1.0)
    logits = beta * (avg_chosen - avg_rejected) - gamma
    return -F.logsigmoid(logits).mean()


def orpo_loss(
    sft_nll_chosen: torch.Tensor,
    avg_logp_chosen: torch.Tensor,
    avg_logp_rejected: torch.Tensor,
    lam: float = 0.1,
) -> torch.Tensor:
    """计算无参考模型的 ORPO（Odds Ratio Preference Optimization）损失。

    将优选回答的 SFT 交叉熵损失与 log-odds ratio 惩罚相加：
    :math:`\\log \\text{odds}(p) = \\log p - \\log(1 - p)`。
    """
    # clamp 避免 logp == 0 时 1 - exp(logp) == 0 导致 log(0) = -inf
    eps_logp_c = avg_logp_chosen.clamp(max=-1e-6)
    eps_logp_r = avg_logp_rejected.clamp(max=-1e-6)

    log_odds_c = eps_logp_c - torch.log1p(-torch.exp(eps_logp_c))
    log_odds_r = eps_logp_r - torch.log1p(-torch.exp(eps_logp_r))
    log_odds_ratio = log_odds_c - log_odds_r

    pref_loss = -F.logsigmoid(log_odds_ratio).mean()
    return sft_nll_chosen + lam * pref_loss


def rejection_sample_filter(
    candidates: Sequence[Any],
    verifier_fn: Callable[[Any], bool | float],
    top_k: int = 1,
) -> list[Any]:
    """使用确定性验证器对候选样本打分，过滤失败样本并返回得分最高的 ``top_k`` 个。"""
    if top_k <= 0 or not candidates:
        return []
    scored: list[tuple[float, int, Any]] = []
    for idx, cand in enumerate(candidates):
        raw_score = verifier_fn(cand)
        score = float(raw_score)
        if score > 0.0:
            # 加入原始索引 idx 保证平局时顺序稳定
            scored.append((score, -idx, cand))
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in scored[:top_k]]


def _sequence_log_probs(model: nn.Module, input_ids: torch.Tensor) -> torch.Tensor:
    """计算批次内每条序列的自回归总对数概率 ``(B,)``。"""
    out = model(input_ids)
    logits = out[0] if isinstance(out, tuple) else out  # (B, T, V)
    shift_logits = logits[:, :-1, :]
    shift_targets = input_ids[:, 1:]
    log_probs = F.log_softmax(shift_logits, dim=-1)
    token_logp = log_probs.gather(dim=-1, index=shift_targets.unsqueeze(-1)).squeeze(-1)
    return token_logp.sum(dim=-1)


def run_dpo_mini_training(
    policy: nn.Module,
    ref: nn.Module,
    chosen_ids: torch.Tensor,
    rejected_ids: torch.Tensor,
    steps: int = 10,
    lr: float = 1e-3,
    beta: float = 0.1,
) -> dict[str, Any]:
    """在真实 PyTorch 策略网络与冻结参考网络上执行 DPO 小规模训练验证。"""
    if steps <= 0:
        raise ValueError(f"steps 必须为正整数，当前为 {steps}")

    device = next(policy.parameters()).device
    chosen_ids = chosen_ids.to(device)
    rejected_ids = rejected_ids.to(device)

    ref.eval()
    for p in ref.parameters():
        p.requires_grad_(False)
    with torch.no_grad():
        ref_chosen = _sequence_log_probs(ref, chosen_ids)
        ref_rejected = _sequence_log_probs(ref, rejected_ids)

    trainable = [p for p in policy.parameters() if p.requires_grad]
    if not trainable:
        raise ValueError("policy 模型没有任何可训练参数")

    optimizer = torch.optim.AdamW(trainable, lr=lr)
    policy.train()

    losses: list[float] = []
    margins: list[float] = []
    accs: list[float] = []

    for _ in range(steps):
        optimizer.zero_grad(set_to_none=True)
        pi_chosen = _sequence_log_probs(policy, chosen_ids)
        pi_rejected = _sequence_log_probs(policy, rejected_ids)
        loss, margin, acc = dpo_loss(pi_chosen, pi_rejected, ref_chosen, ref_rejected, beta=beta)
        loss.backward()
        optimizer.step()

        losses.append(float(loss.item()))
        margins.append(float(margin.item()))
        accs.append(float(acc.item()))

    return {
        "initial_loss": losses[0],
        "final_loss": losses[-1],
        "initial_margin": margins[0],
        "final_margin": margins[-1],
        "initial_acc": accs[0],
        "final_acc": accs[-1],
        "losses": losses,
        "margins": margins,
        "accs": accs,
    }


__all__ = [
    "dpo_loss",
    "simpo_loss",
    "orpo_loss",
    "rejection_sample_filter",
    "run_dpo_mini_training",
]
