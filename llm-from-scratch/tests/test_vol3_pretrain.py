"""Wave 2 预训练与推理模块综合验证套件（Vol.3）。"""

from __future__ import annotations

import json
import math
import urllib.request
from pathlib import Path

import pytest
import torch

from llm_scratch.autograd import MiniAdamW, Value, cosine_warmup_lr
from llm_scratch.bpe import (
    ByteLevelBPE,
    PackedMemmapDataset,
    minhash_jaccard_dedup,
    save_packed_memmap,
)
from llm_scratch.inference import (
    quantize_linear_int8,
    sample_next_token,
    start_openai_sse_server,
)
from llm_scratch.model import (
    DeepSeekMoE,
    EngramMemory,
    ManifoldHyperConnection,
    MiniDeepSeekV4,
    MiniDeepSeekV4Config,
)
from llm_scratch.pretrain import (
    load_checkpoint,
    pretrain_tiny_model,
    quantize_fp8_e4m3_blockwise,
    quantize_fp8_e4m3_pertensor,
    save_checkpoint_atomic,
)


def test_value_autograd_matches_torch() -> None:
    """标量 Value.backward() 与 torch.autograd 数值误差必须 < 1e-5。"""
    a_v, b_v, c_v = Value(1.3), Value(-0.7), Value(2.1)
    y_v = (((a_v * b_v + c_v) / (a_v.exp() + 1.0)).tanh() + (a_v ** 2).relu() - c_v.log())
    y_v.backward()

    a_t = torch.tensor(1.3, dtype=torch.float64, requires_grad=True)
    b_t = torch.tensor(-0.7, dtype=torch.float64, requires_grad=True)
    c_t = torch.tensor(2.1, dtype=torch.float64, requires_grad=True)
    y_t = torch.tanh((a_t * b_t + c_t) / (torch.exp(a_t) + 1.0)) + torch.relu(a_t ** 2) - torch.log(c_t)
    y_t.backward()

    assert abs(y_v.data - y_t.item()) < 1e-5
    assert abs(a_v.grad - a_t.grad.item()) < 1e-5
    assert abs(b_v.grad - b_t.grad.item()) < 1e-5
    assert abs(c_v.grad - c_t.grad.item()) < 1e-5


def test_mini_adamw_and_cosine_warmup_lr() -> None:
    """验证 MiniAdamW 对 list[Value] 收敛以及余弦预热学习率曲线边界。"""
    x = Value(3.0)
    opt = MiniAdamW([x], lr=0.2, weight_decay=0.0)
    for _ in range(40):
        opt.zero_grad()
        loss = (x - 1.0) ** 2
        loss.backward()
        opt.step()
    assert abs(x.data - 1.0) < 0.25

    lr_start = cosine_warmup_lr(0, max_steps=100, warmup_steps=10, max_lr=1e-3, min_lr=1e-4)
    lr_peak = cosine_warmup_lr(9, max_steps=100, warmup_steps=10, max_lr=1e-3, min_lr=1e-4)
    lr_mid = cosine_warmup_lr(55, max_steps=100, warmup_steps=10, max_lr=1e-3, min_lr=1e-4)
    lr_end = cosine_warmup_lr(100, max_steps=100, warmup_steps=10, max_lr=1e-3, min_lr=1e-4)
    assert math.isclose(lr_start, 1e-4, rel_tol=1e-6)
    assert math.isclose(lr_peak, 1e-3, rel_tol=1e-6)
    assert 1e-4 < lr_mid < 1e-3
    assert math.isclose(lr_end, 1e-4, rel_tol=1e-6)


def test_byte_level_bpe_utf8_roundtrip() -> None:
    """ByteLevelBPE 对英文、中文与 emoji 必须实现 100% 无损 UTF-8 往返。"""
    corpus = "你好世界！Hello LLM 🚀🔥 你好世界！机器学习与深度学习 🚀"
    tok = ByteLevelBPE().train(corpus, vocab_size=290)
    assert tok.vocab_size > 256
    assert tok.vocab_size <= 290

    samples = [
        corpus,
        "中文测试：向量空间、矩阵乘法、概率分布 😀🎉",
        "未见过的符号：Ω≈ç√∫˜µ≤≥÷",
        "",
    ]
    for s in samples:
        ids = tok.encode(s)
        assert tok.decode(ids) == s


def test_minhash_dedup_and_packed_memmap(tmp_path: Path) -> None:
    """验证 MinHash 去重剔除近似重复文档，以及 PackedMemmapDataset 切片对齐。"""
    docs = [
        "the quick brown fox jumps over the lazy dog in the sunny park",
        "the quick brown fox jumps over the lazy dog in the sunny park!",
        "quantum mechanics describes nature at atomic and subatomic scales",
        "深度学习模型通过反向传播算法自动计算参数梯度并更新权重",
    ]
    deduped = minhash_jaccard_dedup(docs, num_perm=32, threshold=0.8)
    assert len(deduped) == 3
    assert docs[0] in deduped
    assert docs[2] in deduped
    assert docs[3] in deduped

    token_ids = list(range(100))
    mm_path = save_packed_memmap(token_ids, tmp_path / "packed.bin")
    ds = PackedMemmapDataset(mm_path, seq_len=16)
    assert len(ds) == (100 - 1) // 16
    x, y = ds[0]
    assert x.shape == (16,)
    assert y.shape == (16,)
    assert torch.equal(x, torch.arange(0, 16, dtype=torch.long))
    assert torch.equal(y, torch.arange(1, 17, dtype=torch.long))


def test_minideekseek_v4_components_and_forward_backward() -> None:
    """验证 mHC 双随机矩阵、Engram 查表、MoE 无辅助损失偏置均衡及整网前后向传播。"""
    # 1) mHC 双随机性验证
    mhc = ManifoldHyperConnection(n_streams=4, sinkhorn_iters=25)
    with torch.no_grad():
        mhc.h_res_raw.copy_(torch.randn(4, 4))
    h_res = mhc.get_doubly_stochastic_matrix()
    assert torch.allclose(h_res.sum(dim=-1), torch.ones(4), atol=1e-4)
    assert torch.allclose(h_res.sum(dim=-2), torch.ones(4), atol=1e-4)
    assert (h_res >= 0).all()

    # 2) Engram 查表验证
    cfg = MiniDeepSeekV4Config(
        vocab_size=256,
        d_model=32,
        n_layers=2,
        n_heads=4,
        kv_lora_rank=8,
        rope_dim=4,
        n_routed_experts=4,
        n_shared_experts=1,
        top_k_experts=2,
        dsa_top_k=6,
        engram_vocab_size=128,
        mhc_streams=2,
        use_mtp=True,
    )
    engram = EngramMemory(cfg)
    ids = torch.randint(0, 256, (2, 10))
    h = torch.randn(2, 10, 32)
    mem_delta = engram(ids, h)
    assert mem_delta.shape == (2, 10, 32)

    # 3) MoE 动态偏置均衡验证（更新后零均值且过载专家偏置下降）
    moe = DeepSeekMoE(cfg)
    bias_before = moe.expert_bias.clone()
    skewed_counts = torch.tensor([100.0, 2.0, 1.0, 1.0])
    moe.update_expert_bias(load_counts=skewed_counts, rate=0.05)
    assert not torch.equal(moe.expert_bias, bias_before)
    assert abs(float(moe.expert_bias.mean().item())) < 1e-6
    assert moe.expert_bias[0] < moe.expert_bias[2]

    # 4) MiniDeepSeekV4 前后向传播 + MPS 兼容检查
    model = MiniDeepSeekV4(cfg)
    logits, mtp_logits = model(ids)
    assert logits.shape == (2, 10, 256)
    assert mtp_logits is not None and mtp_logits.shape == (2, 10, 256)
    loss = logits.mean() + mtp_logits.mean()
    loss.backward()
    assert model.tok_emb.weight.grad is not None

    if torch.backends.mps.is_available():
        mps_model = MiniDeepSeekV4(cfg).to("mps")
        mps_ids = ids.to("mps")
        mps_logits, mps_mtp = mps_model(mps_ids)
        assert mps_logits.device.type == "mps"
        assert mps_mtp is not None and mps_mtp.device.type == "mps"


def test_fp8_blockwise_beats_pertensor_on_outliers() -> None:
    """在包含强离群值的权重上，FP8 E4M3 分块量化 MSE 必须显著低于整张量量化。"""
    torch.manual_seed(0)
    w = torch.randn(8, 128) * 0.5
    # 离群值与正常值的比值超过 FP8 E4M3 正规动态范围 (448 / 2^-6 = 28672)
    w[0, 0] = 50000.0
    deq_pt, mse_pt = quantize_fp8_e4m3_pertensor(w)
    deq_bw, mse_bw = quantize_fp8_e4m3_blockwise(w, block_size=128)
    assert mse_bw < mse_pt
    # 非离群块误差应显著更低（分块缩放隔离了第 0 块离群值）
    mse_non_outlier_pt = float(((deq_pt[1:] - w[1:]) ** 2).mean().item())
    mse_non_outlier_bw = float(((deq_bw[1:] - w[1:]) ** 2).mean().item())
    assert mse_non_outlier_bw < mse_non_outlier_pt * 0.1


def test_pretrain_tiny_model_and_atomic_checkpoint(tmp_path: Path) -> None:
    """真实预训练损失必须下降，且原子 checkpoint 保存/恢复参数完全等价。"""
    text = (
        "abcdefghijklmnopqrstuvwxyz "
        "0123456789 "
        "deep learning transformers and mixture of experts. "
    ) * 4
    cfg = MiniDeepSeekV4Config(
        vocab_size=256,
        d_model=32,
        n_layers=1,
        n_heads=4,
        kv_lora_rank=8,
        rope_dim=4,
        n_routed_experts=4,
        n_shared_experts=1,
        top_k_experts=2,
        dsa_top_k=8,
        engram_vocab_size=128,
        mhc_streams=2,
        use_mtp=True,
    )
    res = pretrain_tiny_model(
        text=text,
        config=cfg,
        steps=20,
        batch_size=4,
        seq_len=16,
        lr=8e-3,
        grad_accum=1,
        device="cpu",
    )
    assert res["final_loss"] < res["initial_loss"]
    assert len(res["losses"]) == 20

    # 原子 checkpoint 保存与重载
    model = MiniDeepSeekV4(cfg)
    opt = MiniAdamW(model.parameters(), lr=1e-3)
    x = torch.randint(0, 256, (2, 8))
    logits, _ = model(x)
    logits.mean().backward()
    opt.step()

    ckpt_path = tmp_path / "ckpt.pt"
    save_checkpoint_atomic(ckpt_path, model, opt, step=7, loss=1.23)
    assert ckpt_path.exists()

    model2 = MiniDeepSeekV4(cfg)
    opt2 = MiniAdamW(model2.parameters(), lr=1e-3)
    meta = load_checkpoint(ckpt_path, model2, opt2)
    assert meta["step"] == 7
    assert math.isclose(meta["loss"], 1.23, rel_tol=1e-6)
    for (k1, v1), (k2, v2) in zip(model.state_dict().items(), model2.state_dict().items()):
        assert k1 == k2
        assert torch.allclose(v1, v2)


def test_int8_quant_and_openai_sse_server() -> None:
    """验证按通道 INT8 量化、采样与真实 HTTP SSE /v1/chat/completions 流式响应。"""
    torch.manual_seed(7)
    w = torch.randn(32, 64)
    report = quantize_linear_int8(w)
    assert report["q_weight"].dtype == torch.int8
    assert report["mse"] < 1e-3
    assert report["compression_ratio"] > 3.5

    logits = torch.tensor([0.1, 0.2, 5.0, 0.3])
    assert sample_next_token(logits, temperature=0.0) == 2

    cfg = MiniDeepSeekV4Config(
        vocab_size=256,
        d_model=16,
        n_layers=1,
        n_heads=2,
        kv_lora_rank=8,
        rope_dim=4,
        n_routed_experts=2,
        n_shared_experts=1,
        top_k_experts=1,
        dsa_top_k=8,
        engram_vocab_size=64,
        mhc_streams=2,
        use_mtp=False,
    )
    model = MiniDeepSeekV4(cfg)
    tok = ByteLevelBPE()
    handle = start_openai_sse_server(model, tok, host="127.0.0.1", port=0)
    try:
        req_body = json.dumps(
            {
                "model": "mini-deepseek-v4",
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 4,
                "stream": True,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{handle.url}/v1/chat/completions",
            data=req_body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            assert "text/event-stream" in resp.headers.get("Content-Type", "")
            raw = resp.read().decode("utf-8")

        data_lines = [line for line in raw.splitlines() if line.startswith("data: ")]
        assert len(data_lines) >= 5  # 4 token chunks + stop chunk + [DONE]
        assert data_lines[-1] == "data: [DONE]"
        first_chunk = json.loads(data_lines[0][6:])
        assert first_chunk["object"] == "chat.completion.chunk"
        assert "delta" in first_chunk["choices"][0]
    finally:
        handle.close()
