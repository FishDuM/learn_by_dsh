"""预训练核心工具：FP8 E4M3 量化仿真、原子 Checkpoint 保存/恢复与端到端微训练循环。

本模块演示现代大规模预训练的三项关键工程机制：
1. FP8 E4M3 分块量化（block-wise）vs 整张量量化（per-tensor）：
   在存在离群值（outlier）时，分块缩放将离群值的影响限制在局部块内，显著降低 MSE。
2. 原子 Checkpoint 保存：先写入同目录临时文件 -> ``flush()`` -> ``os.fsync()`` -> ``os.replace()``，
   即使进程崩溃也不会损坏上一次完整的检查点。
3. ``pretrain_tiny_model``：在 MPS 或 CPU 上运行包含梯度累积、余弦预热学习率、
   MTP 辅助损失与无辅助损失 MoE 偏置更新的真实训练闭环。
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F

from llm_scratch.autograd import MiniAdamW, cosine_warmup_lr
from llm_scratch.bpe import ByteLevelBPE
from llm_scratch.env_check import select_best_device
from llm_scratch.model import MiniDeepSeekV4, MiniDeepSeekV4Config


# FP8 E4M3 标准有限最大表示值（4 指数位，3 尾数位，偏置 7，无 Inf，最大有限值为 448）
_FP8_E4M3_MAX = 448.0
_FP8_E4M3_MIN_NORMAL = 2.0 ** -6  # 0.015625
_FP8_E4M3_SUBNORMAL_STEP = 2.0 ** -9  # 0.001953125


def _round_to_fp8_e4m3_grid(x: torch.Tensor) -> torch.Tensor:
    """将已按 scale 缩放到 ``[-448, 448]`` 范围内的张量舍入到 FP8 E4M3 离散网格。

    使用纯 PyTorch fp32 张量运算模拟，兼容 CPU 与 Apple Silicon MPS。
    """
    sign = torch.sign(x)
    abs_x = torch.abs(x).clamp(max=_FP8_E4M3_MAX)

    # 正规数区间: 量化步长 = 2^(floor(log2(abs_x)) - 3)（3 位尾数）
    safe_abs = abs_x.clamp(min=_FP8_E4M3_MIN_NORMAL)
    exp = torch.floor(torch.log2(safe_abs))
    normal_step = torch.pow(2.0, exp - 3.0)
    q_normal = torch.round(abs_x / normal_step) * normal_step

    # 次正规数区间: 固定步长 2^-9
    q_subnormal = torch.round(abs_x / _FP8_E4M3_SUBNORMAL_STEP) * _FP8_E4M3_SUBNORMAL_STEP

    is_subnormal = abs_x < _FP8_E4M3_MIN_NORMAL
    q_abs = torch.where(is_subnormal, q_subnormal, q_normal).clamp(max=_FP8_E4M3_MAX)
    return sign * q_abs


def quantize_fp8_e4m3_pertensor(tensor: torch.Tensor) -> tuple[torch.Tensor, float]:
    """整张量（per-tensor）FP8 E4M3 量化仿真，返回 ``(dequantized, mse)``。"""
    x = tensor.detach().float()
    max_abs = x.abs().max()
    if float(max_abs.item()) == 0.0:
        return x.clone(), 0.0
    scale = max_abs / _FP8_E4M3_MAX
    q = _round_to_fp8_e4m3_grid(x / scale)
    deq = (q * scale).to(tensor.dtype)
    mse = float(F.mse_loss(deq.float(), x).item())
    return deq, mse


def quantize_fp8_e4m3_blockwise(
    tensor: torch.Tensor,
    block_size: int = 128,
) -> tuple[torch.Tensor, float]:
    """分块（block-wise）FP8 E4M3 量化仿真，返回 ``(dequantized, mse)``。

    将张量展平后按 ``block_size`` 分组，每组独立计算缩放因子 ``scale``，
    避免单个大离群值拉大全局量化步长导致其余正常权重精度崩塌。
    """
    if block_size <= 0:
        raise ValueError(f"block_size 必须为正整数，当前为 {block_size}")
    x = tensor.detach().float()
    orig_shape = x.shape
    flat = x.reshape(-1)
    n = flat.numel()
    pad = (block_size - (n % block_size)) % block_size
    if pad > 0:
        flat_padded = F.pad(flat, (0, pad), value=0.0)
    else:
        flat_padded = flat

    blocks = flat_padded.view(-1, block_size)  # (num_blocks, block_size)
    max_abs = blocks.abs().amax(dim=-1, keepdim=True)  # (num_blocks, 1)
    scales = torch.where(max_abs > 0.0, max_abs / _FP8_E4M3_MAX, torch.ones_like(max_abs))

    q_blocks = _round_to_fp8_e4m3_grid(blocks / scales)
    deq_flat = (q_blocks * scales).reshape(-1)[:n]
    deq = deq_flat.view(orig_shape).to(tensor.dtype)
    mse = float(F.mse_loss(deq.float(), x).item())
    return deq, mse


def save_checkpoint_atomic(
    path: str | os.PathLike[str],
    model: nn.Module,
    optimizer: Any,
    step: int,
    loss: float,
) -> Path:
    """使用「临时文件 + fsync + os.replace」原子保存训练检查点。"""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)

    payload: dict[str, Any] = {
        "model_state_dict": {k: v.detach().cpu() for k, v in model.state_dict().items()},
        "optimizer_state_dict": optimizer.state_dict() if optimizer is not None else None,
        "step": int(step),
        "loss": float(loss),
    }

    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            torch.save(payload, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
    return target


def load_checkpoint(
    path: str | os.PathLike[str],
    model: nn.Module,
    optimizer: Any | None = None,
) -> dict[str, Any]:
    """加载检查点并恢复模型（及可选优化器）状态，返回元数据字典。"""
    target = Path(path)
    payload = torch.load(target, map_location="cpu", weights_only=True)
    model.load_state_dict(payload["model_state_dict"])
    if optimizer is not None and payload.get("optimizer_state_dict") is not None:
        optimizer.load_state_dict(payload["optimizer_state_dict"])
    return {
        "step": int(payload["step"]),
        "loss": float(payload["loss"]),
    }


def _resolve_device(device: str | torch.device | None) -> torch.device:
    if device is None:
        return select_best_device()
    return torch.device(device)


def pretrain_tiny_model(
    text: str,
    config: MiniDeepSeekV4Config,
    steps: int = 30,
    batch_size: int = 4,
    seq_len: int = 16,
    lr: float = 3e-3,
    grad_accum: int = 2,
    device: str | torch.device | None = None,
    seed: int = 42,
) -> dict[str, Any]:
    """在真实文本上端到端预训练 ``MiniDeepSeekV4`` 并返回损失曲线。

    Returns:
        包含 ``initial_loss``, ``final_loss``, ``losses``, ``device`` 的字典。
    """
    torch.manual_seed(seed)
    dev = _resolve_device(device)

    # 编码语料：若词表大于 256 则训练字节级 BPE，否则直接使用原始 UTF-8 字节
    if config.vocab_size > 256:
        tokenizer = ByteLevelBPE().train(text, vocab_size=config.vocab_size)
        token_ids = tokenizer.encode(text)
    else:
        token_ids = [b % config.vocab_size for b in text.encode("utf-8")]

    min_len = seq_len + 2
    if not token_ids:
        raise ValueError("训练文本不能为空")
    while len(token_ids) < min_len:
        token_ids = token_ids + token_ids

    data_tensor = torch.tensor(token_ids, dtype=torch.long)
    max_start = len(data_tensor) - seq_len - 2

    model = MiniDeepSeekV4(config).to(dev)
    model.train()

    optimizer = MiniAdamW(model.parameters(), lr=lr, weight_decay=0.01)
    warmup_steps = max(1, steps // 5)
    min_lr = lr * 0.1

    losses: list[float] = []
    rng = torch.Generator().manual_seed(seed)

    for step in range(steps):
        cur_lr = cosine_warmup_lr(
            step=step,
            max_steps=steps,
            warmup_steps=warmup_steps,
            max_lr=lr,
            min_lr=min_lr,
        )
        optimizer.set_lr(cur_lr)
        optimizer.zero_grad()

        step_loss = 0.0
        for _ in range(grad_accum):
            if max_start <= 0:
                starts = torch.zeros(batch_size, dtype=torch.long)
            else:
                starts = torch.randint(0, max_start + 1, (batch_size,), generator=rng)

            # 组装微批次: x 为 [0..T-1], y_next 为 [1..T], y_mtp 为 [2..T+1]
            x_list = [data_tensor[s : s + seq_len] for s in starts.tolist()]
            y_list = [data_tensor[s + 1 : s + seq_len + 1] for s in starts.tolist()]
            x = torch.stack(x_list, dim=0).to(dev)
            y = torch.stack(y_list, dim=0).to(dev)

            logits, mtp_logits = model(x)
            loss_main = F.cross_entropy(
                logits.reshape(-1, config.vocab_size),
                y.reshape(-1),
            )
            loss = loss_main

            if mtp_logits is not None and seq_len >= 2:
                y2_list = [data_tensor[s + 2 : s + seq_len + 1] for s in starts.tolist()]
                y2 = torch.stack(y2_list, dim=0).to(dev)
                loss_mtp = F.cross_entropy(
                    mtp_logits[:, :-1, :].reshape(-1, config.vocab_size),
                    y2.reshape(-1),
                )
                loss = loss_main + 0.3 * loss_mtp

            scaled_loss = loss / float(grad_accum)
            scaled_loss.backward()
            step_loss += float(loss.item()) / float(grad_accum)

        torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=1.0)
        optimizer.step()
        # 在损失与梯度路径之外更新 MoE 无辅助损失动态偏置
        model.update_all_expert_biases()
        losses.append(step_loss)

    return {
        "initial_loss": losses[0],
        "final_loss": losses[-1],
        "losses": losses,
        "device": str(dev),
    }


__all__ = [
    "quantize_fp8_e4m3_pertensor",
    "quantize_fp8_e4m3_blockwise",
    "save_checkpoint_atomic",
    "load_checkpoint",
    "pretrain_tiny_model",
]
