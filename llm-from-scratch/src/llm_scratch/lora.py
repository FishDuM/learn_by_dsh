"""参数高效微调（PEFT）：LoRA 低秩适配与 QLoRA NF4 分块双重量化。

包含三个核心组件：
1. ``LoRALinear``：冻结原始 ``nn.Linear`` 权重，并行添加可训练低秩分解
   :math:`\\Delta W = \\frac{\\alpha}{r} B A`（``A`` 采用 Kaiming 均匀初始化，
   ``B`` 全零初始化以保证微调起点与原模型严格等价）；支持 ``merge_and_unload()``
   将低秩增量无损合并回普通 ``nn.Linear``。
2. ``inject_lora``：递归扫描模型并按模块名注入 ``LoRALinear``，同时冻结全部
   非 LoRA 参数，返回注入层数与可训练参数占比统计。
3. ``NF4BlockQuantizedLinear``：纯 PyTorch 复现 QLoRA 的 16 级 NormalFloat（NF4）
   码本、分块归一化（block-wise absmax）、4-bit 双字节打包与双重量化（double quantization）
   缩放因子，前向时实时反量化执行矩阵乘法。
"""

from __future__ import annotations

import math
from typing import Any, Sequence

import torch
import torch.nn as nn
import torch.nn.functional as F

# QLoRA (Dettmers et al., 2023) 标准 16 级 NormalFloat (NF4) 非对称分位点码本，
# 严格归一化到 [-1, 1] 区间，在标准正态分布假设下信息论最优。
NF4_CODEBOOK = torch.tensor(
    [
        -1.0,
        -0.6961928009986877,
        -0.5250730514526367,
        -0.39491748809814453,
        -0.28444138169288635,
        -0.18477343022823334,
        -0.09105003625154495,
        0.0,
        0.07958029955625534,
        0.16093020141124725,
        0.24611230194568634,
        0.33791524171829224,
        0.44070982933044434,
        0.5626170039176941,
        0.7229568362236023,
        1.0,
    ],
    dtype=torch.float32,
)


class LoRALinear(nn.Module):
    """包裹冻结 ``nn.Linear`` 的低秩适配（LoRA）线性层。

    计算公式：``y = base(x) + (alpha / rank) * B(A(x))``。
    """

    def __init__(
        self,
        base: nn.Linear,
        rank: int = 4,
        alpha: float = 8.0,
        dropout: float = 0.0,
    ) -> None:
        super().__init__()
        if rank <= 0:
            raise ValueError(f"LoRA rank 必须为正整数，当前为 {rank}")
        if not isinstance(base, nn.Linear):
            raise TypeError(f"base 必须是 nn.Linear，当前为 {type(base)}")

        self.in_features = base.in_features
        self.out_features = base.out_features
        self.rank = rank
        self.alpha = float(alpha)
        self.scaling = self.alpha / float(rank)

        # 冻结原始基础线性层权重与偏置
        self.base = base
        self.base.weight.requires_grad_(False)
        if self.base.bias is not None:
            self.base.bias.requires_grad_(False)

        self.dropout = nn.Dropout(dropout) if dropout > 0.0 else nn.Identity()

        device = base.weight.device
        dtype = base.weight.dtype
        # A 使用 Kaiming 均匀初始化，B 使用全零初始化，确保第 0 步 ΔW = 0
        self.lora_a = nn.Parameter(torch.empty((rank, self.in_features), device=device, dtype=dtype))
        self.lora_b = nn.Parameter(torch.zeros((self.out_features, rank), device=device, dtype=dtype))
        nn.init.kaiming_uniform_(self.lora_a, a=math.sqrt(5))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        base_out = self.base(x)
        lora_hidden = F.linear(self.dropout(x), self.lora_a)
        lora_out = F.linear(lora_hidden, self.lora_b) * self.scaling
        return base_out + lora_out

    @torch.no_grad()
    def merge_and_unload(self) -> nn.Linear:
        """将低秩增量 ``(alpha / rank) * (B @ A)`` 合并回普通 ``nn.Linear`` 并卸载适配器。"""
        has_bias = self.base.bias is not None
        merged = nn.Linear(
            self.in_features,
            self.out_features,
            bias=has_bias,
            device=self.base.weight.device,
            dtype=self.base.weight.dtype,
        )
        delta_w = torch.matmul(self.lora_b.data, self.lora_a.data) * self.scaling
        merged.weight.copy_(self.base.weight.data + delta_w)
        if has_bias and merged.bias is not None and self.base.bias is not None:
            merged.bias.copy_(self.base.bias.data)
        return merged


def inject_lora(
    model: nn.Module,
    target_names: Sequence[str] = (
        "q_proj",
        "k_proj",
        "v_proj",
        "o_proj",
        "w_kv_down",
        "w_q_down",
    ),
    rank: int = 4,
    alpha: float = 8.0,
    dropout: float = 0.0,
) -> dict[str, Any]:
    """向模型中名称匹配 ``target_names`` 的 ``nn.Linear`` 子模块注入 LoRA。

    注入前先冻结全部已有参数，使微调阶段只有新增的 ``lora_a`` / ``lora_b`` 接收梯度。

    Returns:
        包含以下统计字段的字典：
        - ``injected_count``: 实际注入的 ``LoRALinear`` 层数。
        - ``injected_modules``: 被替换的子模块完整路径列表。
        - ``trainable_params``: 可训练参数总量。
        - ``total_params``: 模型参数总量。
        - ``trainable_ratio``: 可训练参数占比。
    """
    target_set = set(target_names)
    for param in model.parameters():
        param.requires_grad_(False)

    injected_modules: list[str] = []

    def _replace_recursive(parent: nn.Module, prefix: str = "") -> None:
        for child_name, child in list(parent.named_children()):
            full_name = f"{prefix}.{child_name}" if prefix else child_name
            if isinstance(child, nn.Linear) and child_name in target_set:
                setattr(
                    parent,
                    child_name,
                    LoRALinear(child, rank=rank, alpha=alpha, dropout=dropout),
                )
                injected_modules.append(full_name)
            elif not isinstance(child, LoRALinear):
                _replace_recursive(child, full_name)

    _replace_recursive(model)

    total_params = sum(p.numel() for p in model.parameters())
    trainable_params = sum(p.numel() for p in model.parameters() if p.requires_grad)
    ratio = float(trainable_params) / float(total_params) if total_params > 0 else 0.0

    return {
        "injected_count": len(injected_modules),
        "injected_modules": injected_modules,
        "trainable_params": trainable_params,
        "total_params": total_params,
        "trainable_ratio": ratio,
    }


class NF4BlockQuantizedLinear(nn.Module):
    """纯 PyTorch 4-bit NormalFloat（NF4）分块量化 + 双重量化缩放因子线性层模拟。

    量化流程（对应 QLoRA 核心思想）：
    1. 将展平权重按 ``block_size`` 分块，每块记录 ``absmax`` 缩放因子。
    2. 对 ``absmax`` 缩放因子本身再执行一次 8-bit 对称/偏移量化（Double Quantization）。
    3. 将归一化到 ``[-1, 1]`` 的权重映射到 16 级 ``NF4_CODEBOOK`` 中最近的索引（0..15）。
    4. 将两个 4-bit 索引打包进一个 ``uint8`` 字节存储；前向时反量化并调用 ``F.linear``。
    """

    def __init__(
        self,
        weight: torch.Tensor,
        bias: torch.Tensor | None = None,
        block_size: int = 64,
        double_quant_block_size: int = 256,
    ) -> None:
        super().__init__()
        if weight.ndim != 2:
            raise ValueError(f"weight 必须是二维矩阵，当前形状 {weight.shape}")
        if block_size <= 0:
            raise ValueError(f"block_size 必须为正整数，当前为 {block_size}")

        out_features, in_features = weight.shape
        self.out_features = out_features
        self.in_features = in_features
        self.block_size = block_size
        self.double_quant_block_size = double_quant_block_size
        self.orig_numel = weight.numel()

        self.register_buffer("codebook", NF4_CODEBOOK.clone())
        self._quantize_and_pack(weight.detach().float())

        if bias is not None:
            self.register_buffer("bias", bias.detach().clone())
        else:
            self.bias = None

    @classmethod
    def from_linear(
        cls,
        linear: nn.Linear,
        block_size: int = 64,
        double_quant_block_size: int = 256,
    ) -> "NF4BlockQuantizedLinear":
        """从现有 ``nn.Linear`` 构造 NF4 分块量化层。"""
        return cls(
            weight=linear.weight,
            bias=linear.bias,
            block_size=block_size,
            double_quant_block_size=double_quant_block_size,
        )

    def _quantize_and_pack(self, w_float: torch.Tensor) -> None:
        flat = w_float.reshape(-1)
        pad_len = (self.block_size - (flat.numel() % self.block_size)) % self.block_size
        if pad_len > 0:
            flat = F.pad(flat, (0, pad_len), value=0.0)
        blocks = flat.view(-1, self.block_size)  # (N_blocks, block_size)

        # 1) 计算每块 absmax 缩放因子并归一化到 [-1, 1]
        absmax = blocks.abs().amax(dim=-1)  # (N_blocks,)
        safe_absmax = absmax.clamp(min=1e-8).unsqueeze(-1)
        normed = (blocks / safe_absmax).clamp(-1.0, 1.0)

        # 2) 最近邻映射到 16 级 NF4 码本
        cb = self.codebook.to(device=normed.device)
        dists = (normed.unsqueeze(-1) - cb.view(1, 1, 16)).abs()
        indices = dists.argmin(dim=-1).to(torch.uint8).reshape(-1)  # (N_blocks * block_size,)

        # 3) 将两个 4-bit 索引打包为一个 uint8 字节（高 4 位存偶数索引，低 4 位存奇数索引）
        if indices.numel() % 2 != 0:
            indices = F.pad(indices, (0, 1), value=0)
        high = indices[0::2] << 4
        low = indices[1::2] & 0x0F
        packed = (high | low).to(torch.uint8)
        self.register_buffer("packed_weight", packed)
        self._padded_numel = int(flat.numel())

        # 4) 对 per-block absmax 执行 8-bit 双重量化（Double Quantization）
        n_blocks = absmax.numel()
        dq_bs = self.double_quant_block_size
        dq_pad = (dq_bs - (n_blocks % dq_bs)) % dq_bs
        absmax_padded = F.pad(absmax, (0, dq_pad), value=0.0).view(-1, dq_bs)
        dq_min = absmax_padded.amin(dim=-1, keepdim=True)
        dq_max = absmax_padded.amax(dim=-1, keepdim=True)
        dq_scale = (dq_max - dq_min).clamp(min=1e-8) / 255.0
        q_absmax = torch.round((absmax_padded - dq_min) / dq_scale).clamp(0, 255).to(torch.uint8)

        self._n_blocks = n_blocks
        self.register_buffer("q_absmax", q_absmax)
        self.register_buffer("dq_min", dq_min.squeeze(-1))
        self.register_buffer("dq_scale", dq_scale.squeeze(-1))

    def _dequantize_absmax(self) -> torch.Tensor:
        """从双重量化的 uint8 缓冲还原 per-block ``absmax`` 缩放因子。"""
        deq = self.q_absmax.float() * self.dq_scale.unsqueeze(-1) + self.dq_min.unsqueeze(-1)
        return deq.reshape(-1)[: self._n_blocks]

    def dequantize_weight(self) -> torch.Tensor:
        """将 4-bit 打包权重与双重量化缩放因子反量化为二维浮点矩阵。"""
        high = (self.packed_weight >> 4) & 0x0F
        low = self.packed_weight & 0x0F
        indices = torch.stack((high, low), dim=-1).reshape(-1)[: self._padded_numel].long()

        vals = self.codebook[indices].view(-1, self.block_size)
        absmax = self._dequantize_absmax().unsqueeze(-1)
        w_flat = (vals * absmax).reshape(-1)[: self.orig_numel]
        return w_flat.view(self.out_features, self.in_features)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        w = self.dequantize_weight().to(dtype=x.dtype, device=x.device)
        b = self.bias.to(dtype=x.dtype, device=x.device) if self.bias is not None else None
        return F.linear(x, w, b)


__all__ = [
    "NF4_CODEBOOK",
    "LoRALinear",
    "inject_lora",
    "NF4BlockQuantizedLinear",
]
