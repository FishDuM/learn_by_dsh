# 03 R1 四阶段训练管线与知识蒸馏：从纯 RL 涌现缺陷到小模型迁移

上一章我们掌握了 GRPO 家族的单步优化公式，但拿到一台真机集群后，立刻会面对一个更工程化的问题：**把算法跑在谁的权重上、按什么顺序串联 SFT 与 RL、以及怎么把超大推理模型的能力压进本地跑得动的小模型？**

DeepSeek-R1 的技术报告给出了一套非常清晰的答案。它先通过纯 RL 实验（R1-Zero）证明了基座模型无需任何思维链标注就能涌现出反思、回溯与自我校验；随后直面纯 RL 带来的语言混杂与可读性缺陷，设计了交替使用监督微调与强化学习的四阶段管线；最后又揭示了一条反直觉但极具工程价值的结论——**对于 1.5B 到 32B 的中小模型，直接从强推理大模型做蒸馏（Distillation），效果显著优于在同规模基座上硬跑纯 RL。**

---

## 纯 RL 的涌现与三个工程缺陷

在 R1-Zero 实验里，研究团队直接拿预训练基座模型（Base Model）跳过全部 SFT，只给极简的系统模板——要求模型先在 `` `<think>` `` 与 `` `</think>` `` 之间写推理过程，再输出最终答案——然后直接用 GRPO 搭配数学和代码的确定性验证器做大规模 RL。

随着训练步数推进，两个现象同时出现。正向的一面是，模型确实自发学会了延长思考时间，并在推理中段频繁出现自我质疑与修正（例如突然停下来检查上一步的符号是否抄错），在竞赛级数学题上的得分大幅跃升。

但负向的一面同样扎眼，直接阻断了 R1-Zero 上线生产：

1. **中英文混杂（Language Mixing）**：如果提示词里混有英文专有名词或数学符号，模型往往在思考过程里毫无征兆地从中文切换到英文，甚至在同一句话里交替使用两种语言，因为验证器只检查最终数字对不对，根本不在乎中间语言是否统一。
2. **重复与死循环**：在遇到难题时，模型有时会在 `` `<think>` `` 标签内陷入“我再检查一遍……等一下我再确认一次……”的无意义循环，直到撞上最大长度上限才强行截断。
3. **可读性差、不擅长通用对话**：输出结构僵硬，缺少面向人类读者的清晰总结；更关键的是，没有经过通用偏好对齐，面对创意写作、翻译或开放式问答时表现明显退化。

这些问题说明：**纯 RL 非常适合把“已经有答案标准”的能力上限往上顶，但它天生缺乏对表达风格、语言规范和人类阅读体验的约束力。** 于是有了 R1 的四阶段管线。

![DeepSeek-R1 四阶段训练管线：从纯 RL 涌现缺陷到全场景对齐](/images/v5-r1-four-stage-pipeline.svg)

---

## 四阶段交替管线：SFT 塑形，RL 破局

这四个阶段的分工非常克制，每一阶段都只解决上一阶段留下的具体短板。

### Stage 1：Cold-Start SFT（冷启动微调）

不再从“一张白纸”的 Base 直接跑 RL，而是先人工整理或筛选出**数千条**结构工整、推理连贯的长思维链样本，对 Base 做一次轻量 SFT。这批冷启动数据不追求覆盖所有难题，它只负责把三件事钉死：第一，严格遵守 `` `<think>` `` 与 `` `</think>` `` 的结构边界；第二，推理结束后附带一段简洁可读的最终总结；第三，整条输出保持语言一致。

先给模型几千个好示范，RL 启动时就不必再在“格式乱飞、语法残缺”的垃圾空间里浪费成千上万步的采样算力，初期收敛速度与最终可读性同步提升。

### Stage 2：Reasoning RL（面向推理的大规模 RL）

在 Stage 1 检查点的基础上，启动大规模 GRPO / DAPO 训练，题目集中在数学、代码、逻辑推理等**有明确确定性验证器**的领域。为了根治 R1-Zero 的中英文混杂，奖励函数里新增了一项**语言一致性奖励（Language Consistency Reward）**——统计目标语言字符在思维链中的占比。

用三个数字看看这项奖励怎么设计：假设一条中文数学题的推理正文里只统计汉字和英文字母（忽略纯数字与数学公式）：
- 全中文 120 个汉字、0 个英文字母：占比 `120 / 120 = 1.0`，拿满语言一致性加分；
- 夹杂少量变量名如 100 个汉字、10 个英文字母：占比 `100 / 110 ≈ 0.91`，基本无损；
- 写到一半突然切成大段英文，60 个汉字、140 个英文字母：占比 `60 / 200 = 0.30`，被明显扣分。

这里有个工程权衡：语言一致性权重不能设得太大，否则模型在表达数学定理或代码术语时会变得别扭，甚至微微拉低推理准确率；但它足以把“莫名其妙切语种”的行为压下去。

### Stage 3：拒绝采样与 SFT（回到 Base 重新微调）

这是整条管线里最容易被初学者忽视、却最关键的设计决策。当 Stage 2 推理 RL 接近收敛时，**我们并没有直接在这个 RL 检查点上继续叠通用对话训练，而是用它去大规模采样，再用采样出的干净数据回到最初的 Base 模型重新做一次 SFT。**

原因在于 RL 训练会收窄策略的熵分布：Stage 2 的权重虽然极擅长做数学和编程题，但对写作、摘要、角色扮演等非推理任务的原始分布已经有所遗忘或偏移。如果直接继续训练，通用能力很难完全恢复。回到 Base 重新微调，相当于把 Stage 2 辛苦探索出来的推理能力“固化成高质量教材”，和通用数据混合后一次性灌注：

- **约 60 万条推理样本**：对每道题用 Stage 2 权重采样多条候选，通过**拒绝采样（Rejection Sampling）**剔除答错的、语言混杂的、篇幅失控的以及含有重复段落的样本；
- **约 20 万条通用样本**：涵盖写作、事实问答、自我认知与翻译等非推理任务，确保模型既能深思熟虑也能日常对话。

在过滤阶段，可以先用规则做一层极低成本的硬筛选（正确性校验、最大字符数限制、语言占比阈值），再对边界模糊的样本使用轻量判别模型做二次清洗。

### Stage 4：All-Scenario RL（全场景对齐 RL）

经过 Stage 3 重训后，我们得到了一台兼具强推理与通用表达的新起点。最后一阶段跑第二轮 RL，目标从“纯答题正确率”扩展到全场景体验：
- 对数学、代码等可验证任务，继续沿用 **RLVR 确定性规则奖励**；
- 对开放式写作、问答等主观任务，引入**有用性（Helpfulness）奖励模型**；
- 对敏感与越界请求，引入**无害性（Harmlessness）奖励模型**（不仅检查最终回复，也要检查 `` `<think>` `` 推理过程里是否泄漏有害步骤）。

这一轮 RL 的步数通常比 Stage 2 短得多，主要负责在保持推理上限不回退的前提下，把最终对话体验与安全边界打磨到可上线水准。

---

## 知识蒸馏：Trace 级 SFT vs 温度缩放 Logit KL

Stage 3 产出的那批 60 万条验证通过的长思维链，除了用来重训大模型自己，还顺手解决了一个现实工程问题：绝大多数开发者本地没有八卡 H100，跑不动 671B 参数的教师模型。把强推理教师模型的本事压进 1.5B、7B、14B 或 32B 的学生模型，核心手段就是**知识蒸馏（Knowledge Distillation）**。

![知识蒸馏双范式：轨迹级 SFT 蒸馏 vs 温度缩放 Logit KL 蒸馏](/images/v5-knowledge-distillation.svg)

工程上有两条主流蒸馏路径：

### 范式 A：Trace 级蒸馏（黑盒 SFT）

最简单、也最通用。我们只拿到教师模型生成的离散文本轨迹（验证通过的 `` `<think>` `` 推理链和最终答案），直接用标准的交叉熵损失训练学生模型：

$$\mathcal{L}_{\text{CE}} = -\sum_{t=1}^{T} \log p_S(y_t^* \mid x, y_{<t}^*)$$

它的工程优势非常突出：学生模型不需要和教师模型共享词表，也不需要同时把教师权重加载进显存，甚至可以直接用开源 API 产出的验证轨迹跨架构蒸馏（例如用 DeepSeek-R1 的轨迹去蒸馏 Qwen 或 Llama 基座）。

### 范式 B：温度缩放 Logit KL 蒸馏（白盒软标签）

Trace 级蒸馏的局限在于，每个位置只告诉学生“标准答案 token 是 1，其他所有词都是 0”，丢失了教师模型对**次优候选词的相对概率判断**（即 Hinton 所说的暗知识，Dark Knowledge）。例如在某一步推导后，教师模型认为 `"因此"` 的概率是 `0.65`，`"所以"` 是 `0.25`，`"苹果"` 是 `0.0001`——这种“哪些词同样合理、哪些词完全荒谬”的分布结构，对参数量受限的学生模型极其宝贵。

为了把低概率区域的相对差异放大出来，我们引入温度系数 $T > 1$（常见取值 $T = 2$ 或 $4$）先软化教师和学生的 logits，再计算 KL 散度。先用三个数字手算一遍温度缩放的作用：设教师的 logits 为 $z_T = [4.0, 2.0, 0.0]$：
- 在 $T = 1$ 时，`softmax([4, 2, 0]) ≈ [0.867, 0.117, 0.016]`，几乎退化成 one-hot；
- 在 $T = 2$ 时，除以 2 得到 `[2, 1, 0]`，`softmax([2, 1, 0]) ≈ [0.665, 0.245, 0.090]`，第二个和第三个候选词的相对信息立刻变得清晰可见。

设学生 logits 在同一温度下的软分布为 $p_S^{(T)} = \operatorname{softmax}(z_S / T)$，教师软分布为 $p_T^{(T)} = \operatorname{softmax}(z_T / T)$，则混合蒸馏损失为：

$$\mathcal{L}_{\text{total}} = (1 - \alpha) \, \mathcal{L}_{\text{CE}} + \alpha \, T^2 \, D_{\text{KL}}\!\left(p_T^{(T)} \,\|\, p_S^{(T)}\right)$$

**为什么 KL 项前面必须乘以 $T^2$？** 因为在 softmax 里把输入除以 $T$，反向传播时链式法则对 $z_S$ 的梯度幅度会被缩小 $\frac{1}{T^2}$ 倍。如果不乘回 $T^2$，当你把温度 $T$ 从 $1$ 调到 $4$ 时，软标签项的梯度会骤降为原来的 $1/16$，混合损失几乎完全退化成只看硬标签的 $\mathcal{L}_{\text{CE}}$。

### 为什么“蒸馏”在小模型上常常赢过“纯 RL”

一个值得记住的经验规律是：在 7B 甚至 14B 级别的小模型上，直接从强推理大模型蒸馏出的思维链模型，往往比把同样的算力花在“对小模型直接跑 RL”上高出不少分数。原因在于 RL 的探索高度依赖模型自身的先验能力——如果小模型根本想不出某种巧妙的辅助线构造法，采样 64 次可能 64 次全错，组内方差永远为零，RL 根本学不到新策略；而蒸馏直接把强教师探索出来的解题路径摊开给它模仿，先跨越“会不会想到”的门槛。反过来说，**只有当你要突破现有最强教师模型的天花板时，大规模 RL 才是不可替代的武器。**

---

## 完整代码实现：`distill_and_agentic_rl.py`

仓库里的 `llm-from-scratch/src/llm_scratch/distill_and_agentic_rl.py` 实现了温度缩放的 `knowledge_distill_step` 混合蒸馏损失，以及下一章多轮 Agentic RL 使用的 `run_agentic_rl_episode` 回合驱动器。

完整文件：`llm-from-scratch/src/llm_scratch/distill_and_agentic_rl.py`

```python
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
```

---

## 动手练习

1. **验证 $T^2$ 梯度补偿**：固定相同的 `student_logits` 与 `teacher_logits`，把 `alpha_ce` 设为 `0.0`，分别用 `temperature = 1.0, 2.0, 4.0` 运行 `logit_kd_loss` 并打印 `student_logits.grad.norm()`，对比有 `* (temperature ** 2)` 和去掉它时的梯度量级变化。
2. **改进语言一致性过滤器**：在 `language_consistency_score` 中，如果一段中文推理里包含代码块（例如 Python 变量名和关键字），当前正则会把代码里的英文字母误判为语言混杂。尝试先剥离围栏代码块与行内代码，再计算目标语言占比。
3. **思考 Stage 3 为什么要重训**：结合信息瓶颈和策略熵衰减的直觉，用自己的话解释为什么不能直接在 Stage 2 权重上混入 20 万条通用数据继续微调，而要耗费额外算力回到 Base 重训一遍？
