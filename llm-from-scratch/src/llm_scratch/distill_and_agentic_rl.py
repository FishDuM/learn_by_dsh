"""知识蒸馏（KD）与智能体多轮工具调用强化学习（Agentic RL）闭环。

包含两个模块级函数：
1. ``knowledge_distill_step``：结合软目标温度 KL 散度（乘以 ``temp ** 2`` 保持梯度尺度）
   与硬目标交叉熵损失，将大模型/推理教师的分布知识蒸馏到轻量学生模型中。
2. ``run_agentic_rl_episode``：驱动策略网络在最多 ``max_turns`` 轮的多步工具环境中交互，
   收集每步动作对数概率、环境可验证奖励与结构化轨迹，为多轮 Agentic RL 训练提供数据。
"""

from __future__ import annotations

from typing import Any, Callable

import torch
import torch.nn as nn
import torch.nn.functional as F


def knowledge_distill_step(
    student_logits: torch.Tensor,
    teacher_logits: torch.Tensor,
    targets: torch.Tensor,
    temp: float = 2.0,
    alpha: float = 0.5,
) -> torch.Tensor:
    """计算单步知识蒸馏损失：``alpha * T^2 * KL(p_teacher || p_student) + (1 - alpha) * CE``。

    Args:
        student_logits: 学生模型 logits，形状 ``(B, C)`` 或 ``(B, T, C)``。
        teacher_logits: 教师模型 logits（自动 ``detach`` 不回传梯度），形状同学生。
        targets: 真实类别标签，形状 ``(B,)`` 或 ``(B, T)``。
        temp: 蒸馏温度系数（``> 0``）。
        alpha: 软目标 KL 损失权重，硬目标 CE 权重为 ``1 - alpha``。
    """
    if temp <= 0.0:
        raise ValueError(f"温度 temp 必须 > 0，当前为 {temp}")

    if student_logits.ndim == 3:
        s_flat = student_logits.reshape(-1, student_logits.size(-1))
        t_flat = teacher_logits.detach().reshape(-1, teacher_logits.size(-1))
        y_flat = targets.reshape(-1)
    else:
        s_flat = student_logits
        t_flat = teacher_logits.detach()
        y_flat = targets

    log_p_student = F.log_softmax(s_flat / temp, dim=-1)
    p_teacher = F.softmax(t_flat / temp, dim=-1)
    # 乘以 temp ** 2 补偿温度缩放导致的软目标梯度衰减
    kd_loss = F.kl_div(log_p_student, p_teacher, reduction="batchmean") * (temp ** 2)
    ce_loss = F.cross_entropy(s_flat, y_flat)
    return alpha * kd_loss + (1.0 - alpha) * ce_loss


def run_agentic_rl_episode(
    policy: Callable[[Any], torch.Tensor] | nn.Module,
    env_fn: Callable[[Any, int], tuple[Any, float, bool, dict[str, Any]]],
    max_turns: int = 3,
    initial_state: Any = None,
    deterministic: bool = False,
) -> dict[str, Any]:
    """执行一段多轮工具调用智能体强化学习（Agentic RL）回合。

    Args:
        policy: 接受当前 ``state`` 并返回动作 logits ``(n_actions,)`` 或 ``(1, n_actions)``
            的策略网络或可调用对象。
        env_fn: 工具环境函数，签名为 ``env_fn(state, action) -> (next_state, reward, done, info)``。
        max_turns: 最大工具交互轮数。
        initial_state: 初始环境状态（默认 ``{"turn": 0}``）。
        deterministic: 为 ``True`` 时使用 ``argmax`` 选择动作；否则按策略分布采样。

    Returns:
        包含以下字段的回合结果字典：
        - ``total_reward``: 整段回合累计可验证奖励。
        - ``turns``: 实际执行的交互轮数。
        - ``done``: 环境是否在 ``max_turns`` 内终止。
        - ``rewards``: 每轮奖励列表。
        - ``log_probs``: 每轮所选动作的对数概率张量列表（保留梯度以便后续 REINFORCE/GRPO 更新）。
        - ``trajectory``: 每轮记录 ``{turn, action, reward, done, info}`` 的轨迹列表。
    """
    if max_turns <= 0:
        raise ValueError(f"max_turns 必须为正整数，当前为 {max_turns}")

    state = {"turn": 0} if initial_state is None else initial_state
    rewards: list[float] = []
    log_probs: list[torch.Tensor] = []
    trajectory: list[dict[str, Any]] = []
    done = False

    for turn in range(max_turns):
        logits = policy(state)
        if logits.ndim > 1:
            logits = logits.reshape(-1)
        log_p = F.log_softmax(logits, dim=-1)

        if deterministic:
            action_tensor = log_p.argmax()
        else:
            probs = log_p.exp().detach()
            action_tensor = torch.multinomial(probs, num_samples=1).squeeze(0)

        action = int(action_tensor.item())
        action_logp = log_p[action]

        next_state, reward, done, info = env_fn(state, action)
        rewards.append(float(reward))
        log_probs.append(action_logp)
        trajectory.append(
            {
                "turn": turn,
                "action": action,
                "reward": float(reward),
                "done": bool(done),
                "info": dict(info) if info is not None else {},
            }
        )
        state = next_state
        if done:
            break

    return {
        "total_reward": float(sum(rewards)),
        "turns": len(trajectory),
        "done": bool(done),
        "rewards": rewards,
        "log_probs": log_probs,
        "trajectory": trajectory,
    }


__all__ = [
    "knowledge_distill_step",
    "run_agentic_rl_episode",
]
