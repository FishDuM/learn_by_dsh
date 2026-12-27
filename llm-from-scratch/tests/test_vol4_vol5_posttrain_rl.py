"""卷四/卷五综合测试：SFT、LoRA/QLoRA、DPO/SimPO/ORPO、RLVR (PPO/GRPO/Dr.GRPO/DAPO/GSPO)、蒸馏与 Agentic RL。"""

from __future__ import annotations

import copy

import pytest
import torch
import torch.nn as nn

from llm_scratch.alignment import (
    dpo_loss,
    orpo_loss,
    rejection_sample_filter,
    run_dpo_mini_training,
    simpo_loss,
)
from llm_scratch.bpe import ByteLevelBPE
from llm_scratch.distill_and_agentic_rl import (
    knowledge_distill_step,
    run_agentic_rl_episode,
)
from llm_scratch.lora import (
    NF4_CODEBOOK,
    LoRALinear,
    NF4BlockQuantizedLinear,
    inject_lora,
)
from llm_scratch.model import MiniDeepSeekV4, MiniDeepSeekV4Config
from llm_scratch.rl_vr import (
    compute_dapo_loss,
    compute_dr_grpo_loss,
    compute_grpo_loss,
    compute_gspo_loss,
    compute_ppo_clip_loss,
    run_real_pytorch_rlvr_loop,
    verify_math_think_reward,
)
from llm_scratch.sft import (
    IGNORE_INDEX,
    build_sft_batch,
    format_chat_ml,
    run_sft_steps,
)


def _make_tiny_model(vocab_size: int = 260, seed: int = 0) -> MiniDeepSeekV4:
    torch.manual_seed(seed)
    cfg = MiniDeepSeekV4Config(
        vocab_size=vocab_size,
        d_model=32,
        n_layers=1,
        n_heads=4,
        kv_lora_rank=8,
        rope_dim=4,
        n_routed_experts=2,
        n_shared_experts=1,
        top_k_experts=1,
        dsa_top_k=16,
        engram_vocab_size=64,
        mhc_streams=2,
        use_mtp=False,
        max_seq_len=128,
    )
    return MiniDeepSeekV4(cfg)


# ---------------------------------------------------------------------------
# 1. SFT 测试
# ---------------------------------------------------------------------------

def test_format_chat_ml_and_assistant_span() -> None:
    messages = [
        {"role": "system", "content": "You are concise."},
        {"role": "user", "content": "2+2=?"},
        {"role": "assistant", "content": "4"},
    ]
    res = format_chat_ml(messages)
    assert "<|im_start|>user\n2+2=?<|im_end|>\n" in res["text"]
    assert "<|im_start|>assistant\n4<|im_end|>\n" in res["text"]
    assert res["text"].startswith(res["prompt"])
    start, end = res["assistant_spans"][0]
    assert res["text"][start:end] == "4<|im_end|>\n"


def test_build_sft_batch_masks_prompt_tokens_to_ignore_index() -> None:
    tok = ByteLevelBPE()
    tok.train("user assistant hello world 1+1=2", vocab_size=264)
    examples = [
        [
            {"role": "user", "content": "1+1=?"},
            {"role": "assistant", "content": "2"},
        ],
        [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "hello"},
        ],
    ]
    input_ids, labels = build_sft_batch(tok, examples, seq_len=96)
    assert input_ids.shape == (2, 96)
    assert labels.shape == (2, 96)

    for i in range(2):
        # 前部 prompt token 必须全部被掩码为 -100
        assert int(labels[i, 0].item()) == IGNORE_INDEX
        # 同时必须存在非 -100 的 assistant 目标 token，且与 input_ids 一致
        valid_mask = labels[i] != IGNORE_INDEX
        assert int(valid_mask.sum().item()) > 0
        assert torch.equal(labels[i, valid_mask], input_ids[i, valid_mask])
        # 尾部 padding 也必须为 -100
        assert int(labels[i, -1].item()) == IGNORE_INDEX


def test_run_sft_steps_reduces_loss_on_real_model() -> None:
    torch.manual_seed(42)
    tok = ByteLevelBPE()
    model = _make_tiny_model(vocab_size=256, seed=42)
    examples = [
        [
            {"role": "user", "content": "Q"},
            {"role": "assistant", "content": "A"},
        ]
    ]
    input_ids, labels = build_sft_batch(tok, examples, seq_len=80)
    metrics = run_sft_steps(model, input_ids, labels, steps=15, lr=5e-3)
    assert len(metrics["losses"]) == 15
    assert metrics["final_loss"] < metrics["initial_loss"]


# ---------------------------------------------------------------------------
# 2. LoRA & QLoRA NF4 测试
# ---------------------------------------------------------------------------

def test_lora_frozen_base_and_exact_merge_and_unload() -> None:
    torch.manual_seed(7)
    base = nn.Linear(16, 24, bias=True)
    x = torch.randn(4, 16)
    base_out = base(x).detach()

    lora = LoRALinear(base, rank=4, alpha=8.0)
    assert not lora.base.weight.requires_grad
    assert not lora.base.bias.requires_grad
    assert lora.lora_a.requires_grad
    assert lora.lora_b.requires_grad

    # B 零初始化 -> 第 0 步与原层严格等价
    init_diff = (lora(x) - base_out).abs().max().item()
    assert init_diff < 1e-6

    # 更新 LoRA 参数使 delta W 非零
    with torch.no_grad():
        lora.lora_b.normal_(0.0, 0.2)
    lora_out = lora(x)
    assert (lora_out - base_out).abs().max().item() > 1e-3

    # merge_and_unload 返回普通 nn.Linear 且输出数值一致（max_diff < 1e-5）
    merged = lora.merge_and_unload()
    assert isinstance(merged, nn.Linear)
    assert not isinstance(merged, LoRALinear)
    merged_out = merged(x)
    max_diff = (lora_out - merged_out).abs().max().item()
    assert max_diff < 1e-5


def test_inject_lora_counts_and_trainable_ratio() -> None:
    class TinyAttn(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.q_proj = nn.Linear(32, 32, bias=False)
            self.k_proj = nn.Linear(32, 32, bias=False)
            self.v_proj = nn.Linear(32, 32, bias=False)
            self.o_proj = nn.Linear(32, 32, bias=False)
            self.other = nn.Linear(32, 32, bias=False)

    net = TinyAttn()
    stats = inject_lora(net, rank=4, alpha=8.0)
    assert stats["injected_count"] == 4
    assert 0.0 < stats["trainable_ratio"] < 0.3
    assert isinstance(net.q_proj, LoRALinear)
    assert isinstance(net.other, nn.Linear) and not isinstance(net.other, LoRALinear)
    assert not net.other.weight.requires_grad


def test_nf4_block_quantized_linear_roundtrip() -> None:
    torch.manual_seed(123)
    assert NF4_CODEBOOK.numel() == 16
    assert float(NF4_CODEBOOK.min().item()) == pytest.approx(-1.0)
    assert float(NF4_CODEBOOK.max().item()) == pytest.approx(1.0)

    linear = nn.Linear(64, 32, bias=True)
    nn.init.normal_(linear.weight, mean=0.0, std=0.5)
    q_linear = NF4BlockQuantizedLinear.from_linear(linear, block_size=64)

    # 4-bit 双打包：字节数应为原元素数的一半
    assert q_linear.packed_weight.dtype == torch.uint8
    assert q_linear.packed_weight.numel() == linear.weight.numel() // 2
    assert q_linear.q_absmax.dtype == torch.uint8

    w_deq = q_linear.dequantize_weight()
    assert w_deq.shape == linear.weight.shape
    # NF4 4-bit 量化重建误差应显著小于权重标准差，且余弦相似度极高
    cos_sim = torch.nn.functional.cosine_similarity(
        w_deq.reshape(1, -1), linear.weight.detach().reshape(1, -1)
    ).item()
    assert cos_sim > 0.99

    x = torch.randn(3, 64)
    y_fp = linear(x)
    y_q = q_linear(x)
    assert y_q.shape == y_fp.shape
    assert torch.isfinite(y_q).all()


# ---------------------------------------------------------------------------
# 3. 偏好对齐：DPO / SimPO / ORPO / Rejection Sampling 测试
# ---------------------------------------------------------------------------

def test_dpo_simpo_orpo_and_rejection_sampling() -> None:
    pi_c = torch.tensor([-2.0, -1.5], requires_grad=True)
    pi_r = torch.tensor([-4.0, -3.5], requires_grad=True)
    ref_c = torch.tensor([-2.5, -2.0])
    ref_r = torch.tensor([-3.0, -2.5])

    loss, margin, acc = dpo_loss(pi_c, pi_r, ref_c, ref_r, beta=0.1)
    assert torch.isfinite(loss)
    assert float(margin.item()) > 0.0
    assert float(acc.item()) == pytest.approx(1.0)
    loss.backward()
    assert pi_c.grad is not None and torch.isfinite(pi_c.grad).all()

    # SimPO：无参考模型、长度归一化
    s_loss = simpo_loss(
        pi_chosen=torch.tensor([-2.0, -4.0]),
        pi_rejected=torch.tensor([-5.0, -10.0]),
        len_chosen=torch.tensor([2.0, 4.0]),
        len_rejected=torch.tensor([2.0, 4.0]),
        beta=2.0,
        gamma=0.5,
    )
    assert torch.isfinite(s_loss) and float(s_loss.item()) > 0.0

    # ORPO：无参考模型 odds-ratio
    o_loss = orpo_loss(
        sft_nll_chosen=torch.tensor(0.8),
        avg_logp_chosen=torch.tensor([-0.4, -0.5]),
        avg_logp_rejected=torch.tensor([-1.5, -2.0]),
        lam=0.1,
    )
    assert torch.isfinite(o_loss) and float(o_loss.item()) > 0.8

    # Rejection Sampling (Pass@k)
    cands = ["wrong", "ok_ans", "best_ans", "also_wrong"]
    def verifier(c: str) -> float:
        return {"ok_ans": 0.5, "best_ans": 1.0}.get(c, 0.0)
    assert rejection_sample_filter(cands, verifier, top_k=1) == ["best_ans"]
    assert rejection_sample_filter(cands, verifier, top_k=2) == ["best_ans", "ok_ans"]


def test_run_dpo_mini_training_increases_margin() -> None:
    torch.manual_seed(9)
    policy = _make_tiny_model(vocab_size=64, seed=9)
    ref = copy.deepcopy(policy)
    chosen_ids = torch.tensor([[1, 2, 3, 4, 5, 6]], dtype=torch.long)
    rejected_ids = torch.tensor([[1, 2, 9, 8, 7, 6]], dtype=torch.long)

    metrics = run_dpo_mini_training(
        policy, ref, chosen_ids, rejected_ids, steps=10, lr=3e-3, beta=0.1
    )
    assert len(metrics["margins"]) == 10
    assert metrics["final_margin"] > metrics["initial_margin"]
    assert metrics["final_loss"] < metrics["initial_loss"]


# ---------------------------------------------------------------------------
# 4. RLVR & 策略梯度族测试
# ---------------------------------------------------------------------------

def test_verify_math_think_reward_deterministic() -> None:
    assert verify_math_think_reward("<think>2+3=5</think>5", 5) == pytest.approx(1.2)
    assert verify_math_think_reward("<think>2+3=5</think> \\boxed{5}", "5") == pytest.approx(1.2)
    assert verify_math_think_reward("<think>oops</think>6", 5) == pytest.approx(0.2)
    assert verify_math_think_reward("5", 5) == pytest.approx(1.0)
    assert verify_math_think_reward("wrong", 5) == pytest.approx(0.0)


def test_ppo_grpo_dr_grpo_dapo_gspo_losses() -> None:
    torch.manual_seed(0)
    logp = torch.randn(4, 8, requires_grad=True)
    old_logp = logp.detach() + 0.05 * torch.randn(4, 8)
    ref_logp = logp.detach() - 0.05 * torch.randn(4, 8)
    rewards = torch.tensor([0.0, 0.2, 1.0, 1.2])
    adv = (rewards - rewards.mean()) / (rewards.std(unbiased=False) + 1e-6)

    ppo_l = compute_ppo_clip_loss(logp, old_logp, adv, clip_eps=0.2)
    assert torch.isfinite(ppo_l)

    grpo_l = compute_grpo_loss(logp, old_logp, ref_logp, rewards, clip_eps=0.2, kl_beta=0.04)
    assert torch.isfinite(grpo_l)

    # 当 logp == old_logp == ref_logp 时 Schulman KL 必须严格为 0
    same = torch.zeros(4, 8)
    assert abs(float(compute_grpo_loss(same, same, same, rewards).item())) < 1e-6

    dr_l = compute_dr_grpo_loss(logp, old_logp, ref_logp, rewards, seq_len_const=16)
    assert torch.isfinite(dr_l)

    # DAPO Dynamic Sampling：零方差组必须跳过
    zero_var_rewards = torch.tensor([1.0, 1.0, 1.0, 1.0])
    dapo_skip_l, skipped = compute_dapo_loss(logp, old_logp, zero_var_rewards)
    assert skipped is True
    assert float(dapo_skip_l.item()) == pytest.approx(0.0)

    # DAPO 非零方差组正常计算且支持 Clip-Higher
    dapo_l, skipped_active = compute_dapo_loss(logp, old_logp, rewards, clip_low=0.2, clip_high=0.28)
    assert skipped_active is False
    assert torch.isfinite(dapo_l)

    # GSPO 序列级比率
    seq_logp = torch.tensor([-3.0, -2.0, -1.5, -1.0], requires_grad=True)
    old_seq_logp = seq_logp.detach() + 0.1
    gspo_l = compute_gspo_loss(seq_logp, old_seq_logp, rewards, clip_eps=0.2)
    assert torch.isfinite(gspo_l)
    gspo_l.backward()
    assert seq_logp.grad is not None and torch.isfinite(seq_logp.grad).all()


def test_real_pytorch_rlvr_loop_improves_reward_and_accuracy() -> None:
    metrics = run_real_pytorch_rlvr_loop(steps=25)
    assert metrics["final_avg_reward"] > metrics["initial_avg_reward"] + 0.25
    assert metrics["final_accuracy"] > metrics["initial_accuracy"]


# ---------------------------------------------------------------------------
# 5. 知识蒸馏与 Agentic RL 回合测试
# ---------------------------------------------------------------------------

def test_knowledge_distill_step_reduces_loss() -> None:
    torch.manual_seed(5)
    teacher_logits = torch.tensor([
        [4.0, 1.0, -1.0, -2.0],
        [-1.0, 4.5, 0.5, -2.0],
        [-2.0, 0.2, 4.2, 0.1],
    ])
    targets = torch.tensor([0, 1, 2], dtype=torch.long)
    student_logits = nn.Parameter(torch.zeros_like(teacher_logits))
    opt = torch.optim.Adam([student_logits], lr=0.2)

    losses = []
    for _ in range(25):
        opt.zero_grad()
        loss = knowledge_distill_step(student_logits, teacher_logits, targets, temp=2.0, alpha=0.5)
        loss.backward()
        opt.step()
        losses.append(float(loss.item()))

    assert losses[-1] < losses[0] * 0.25


def test_run_agentic_rl_episode_collects_verifiable_tool_rewards() -> None:
    torch.manual_seed(1)
    policy_param = nn.Parameter(torch.tensor([0.1, 2.0, -0.5]))

    def policy(state: dict) -> torch.Tensor:
        return policy_param

    def tool_env(state: dict, action: int):
        turn = state["turn"] + 1
        reward = 1.0 if action == 1 else 0.0
        done = (turn >= 2 and action == 1)
        return {"turn": turn, "last_action": action}, reward, done, {"tool_ok": action == 1}

    ep = run_agentic_rl_episode(policy, tool_env, max_turns=3, deterministic=True)
    assert ep["turns"] == 2
    assert ep["done"] is True
    assert ep["total_reward"] == pytest.approx(2.0)
    assert len(ep["log_probs"]) == 2
    assert all(lp.requires_grad for lp in ep["log_probs"])
