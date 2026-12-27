"""MiniDeepSeekV4：面向学习与实验的真实 PyTorch 现代大模型架构实现。

涵盖核心前沿组件（全部使用标准 PyTorch 张量算子，兼容 Apple Silicon MPS / CPU float32）：
- ``RMSNorm``：均方根归一化，省略均值中心化以降低同步与计算开销。
- ``SwiGLU``：门控线性单元前馈网络。
- ``apply_rope`` / ``build_rope_cache``：旋转位置编码，支持可选 YaRN 频率缩放。
- ``MultiHeadLatentAttention``：低秩 KV 潜空间压缩（MLA）+ 解耦 RoPE + DSA Lightning Indexer 稀疏注意。
- ``DeepSeekMoE``：共享专家 + 细粒度路由专家 + 无辅助损失动态偏置均衡（零均值重中心化）。
- ``ManifoldHyperConnection``（mHC, arXiv:2512.24880）：Sinkhorn-Knopp 投影生成双随机混合矩阵。
- ``EngramMemory``（Engram, arXiv:2601.07372）：O(1) 多头 bigram/trigram 哈希查表 + 上下文门控。
- ``MiniDeepSeekV4``：支持多 token 预测（MTP）与自回归 ``generate()`` 的完整模型。
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F


@dataclass
class MiniDeepSeekV4Config:
    """MiniDeepSeekV4 模型超参数配置。"""

    vocab_size: int = 256
    d_model: int = 64
    n_layers: int = 2
    n_heads: int = 4
    kv_lora_rank: int = 16
    rope_dim: int = 8
    n_routed_experts: int = 4
    n_shared_experts: int = 1
    top_k_experts: int = 2
    dsa_top_k: int = 16
    engram_vocab_size: int = 512
    mhc_streams: int = 2
    use_mtp: bool = True
    max_seq_len: int = 256
    norm_eps: float = 1e-6
    yarn_scale: float = 1.0
    engram_heads: int = 2
    bias_update_rate: float = 0.01
    moe_hidden_dim: int | None = None

    def __post_init__(self) -> None:
        if self.d_model % self.n_heads != 0:
            raise ValueError(f"d_model ({self.d_model}) 必须能被 n_heads ({self.n_heads}) 整除")
        if self.rope_dim % 2 != 0:
            raise ValueError(f"rope_dim ({self.rope_dim}) 必须为偶数")
        if self.top_k_experts > self.n_routed_experts:
            raise ValueError("top_k_experts 不能大于 n_routed_experts")
        if self.mhc_streams < 1:
            raise ValueError("mhc_streams 必须 >= 1")


class RMSNorm(nn.Module):
    """均方根归一化：``y = x * rsqrt(mean(x^2) + eps) * weight``。"""

    def __init__(self, dim: int, eps: float = 1e-6) -> None:
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(dim))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: (..., dim) -> fp32 计算均方根提升数值稳定性
        orig_dtype = x.dtype
        xf = x.float()
        rms = xf.pow(2).mean(dim=-1, keepdim=True).add(self.eps).rsqrt()
        return (xf * rms).to(orig_dtype) * self.weight


class SwiGLU(nn.Module):
    """SwiGLU 门控前馈网络：``W_down(SiLU(W_gate(x)) * W_up(x))``。"""

    def __init__(self, d_model: int, hidden_dim: int) -> None:
        super().__init__()
        self.w_gate = nn.Linear(d_model, hidden_dim, bias=False)
        self.w_up = nn.Linear(d_model, hidden_dim, bias=False)
        self.w_down = nn.Linear(hidden_dim, d_model, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: (..., d_model) -> (..., d_model)
        return self.w_down(F.silu(self.w_gate(x)) * self.w_up(x))


def build_rope_cache(
    seq_len: int,
    rope_dim: int,
    base: float = 10000.0,
    yarn_scale: float = 1.0,
    device: torch.device | None = None,
    dtype: torch.dtype = torch.float32,
) -> tuple[torch.Tensor, torch.Tensor]:
    """预计算旋转位置编码（RoPE）的 ``cos`` 与 ``sin`` 表。

    若 ``yarn_scale > 1.0``，按简化 YaRN 频率缩放将位置索引除以 ``yarn_scale``
    以温和外推上下文窗口。
    返回张量形状均为 ``(seq_len, rope_dim // 2)``。
    """
    half = rope_dim // 2
    inv_freq = 1.0 / (base ** (torch.arange(0, half, device=device, dtype=torch.float32) / half))
    positions = torch.arange(seq_len, device=device, dtype=torch.float32)
    if yarn_scale > 1.0:
        # 简化 YaRN：高频保持分辨率，低频平滑外推
        positions = positions / yarn_scale
    angles = torch.outer(positions, inv_freq)  # (seq_len, rope_dim // 2)
    return angles.cos().to(dtype), angles.sin().to(dtype)


def apply_rope(
    x: torch.Tensor,
    cos: torch.Tensor,
    sin: torch.Tensor,
) -> torch.Tensor:
    """对最后一维偶数长度的向量施加旋转位置编码。

    Args:
        x: 形状 ``(B, H, T, rope_dim)``。
        cos: 形状 ``(T, rope_dim // 2)`` 或可广播至 ``(1, 1, T, rope_dim // 2)``。
        sin: 形状 ``(T, rope_dim // 2)`` 或可广播至 ``(1, 1, T, rope_dim // 2)``。
    """
    while cos.ndim < x.ndim:
        cos = cos.unsqueeze(0)
        sin = sin.unsqueeze(0)
    x1 = x[..., ::2]  # (B, H, T, rope_dim // 2)
    x2 = x[..., 1::2]  # (B, H, T, rope_dim // 2)
    out1 = x1 * cos - x2 * sin
    out2 = x1 * sin + x2 * cos
    return torch.stack((out1, out2), dim=-1).flatten(-2)


class MultiHeadLatentAttention(nn.Module):
    """低秩 KV 潜空间压缩注意力（MLA）+ 解耦 RoPE + DSA Lightning Indexer。

    张量流：
    - 输入 ``x``: ``(B, T, d_model)``
    - KV 压缩：``c_kv = w_dkv(x)`` -> ``(B, T, kv_lora_rank)``，显著缩小 KV Cache 维度
    - 解压：``k_nope = w_uk(c_kv)``, ``v = w_uv(c_kv)`` -> ``(B, H, T, head_dim)``
    - 解耦 RoPE：``k_rope = w_kr(x)`` 在所有头间共享 -> ``(B, 1, T, rope_dim)`` 广播至 ``H`` 头
    - DSA Lightning Indexer：用轻量索引头快速估计 ``(B, T, T)`` 相关性，只保留因果可见的前 ``dsa_top_k`` 个键。
    """

    def __init__(self, config: MiniDeepSeekV4Config) -> None:
        super().__init__()
        self.d_model = config.d_model
        self.n_heads = config.n_heads
        self.head_dim = config.d_model // config.n_heads
        self.kv_lora_rank = config.kv_lora_rank
        self.rope_dim = config.rope_dim
        self.dsa_top_k = config.dsa_top_k
        self.yarn_scale = config.yarn_scale
        self.scale = 1.0 / math.sqrt(self.head_dim + self.rope_dim)

        # Query 投影：非旋转内容部分 + 解耦旋转位置部分
        self.w_q_nope = nn.Linear(self.d_model, self.n_heads * self.head_dim, bias=False)
        self.w_q_rope = nn.Linear(self.d_model, self.n_heads * self.rope_dim, bias=False)

        # Low-rank KV 潜向量压缩与解压
        self.w_dkv = nn.Linear(self.d_model, self.kv_lora_rank, bias=False)
        self.kv_norm = RMSNorm(self.kv_lora_rank, eps=config.norm_eps)
        self.w_uk = nn.Linear(self.kv_lora_rank, self.n_heads * self.head_dim, bias=False)
        self.w_uv = nn.Linear(self.kv_lora_rank, self.n_heads * self.head_dim, bias=False)
        self.w_kr = nn.Linear(self.d_model, self.rope_dim, bias=False)

        # DSA Lightning Indexer：轻量双线性打分头用于 top-k 稀疏选择
        idx_dim = max(8, self.d_model // 4)
        self.w_idx_q = nn.Linear(self.d_model, idx_dim, bias=False)
        self.w_idx_k = nn.Linear(self.d_model, idx_dim, bias=False)
        self.idx_scale = 1.0 / math.sqrt(idx_dim)

        self.w_o = nn.Linear(self.n_heads * self.head_dim, self.d_model, bias=False)

    def _compute_dsa_mask(self, x: torch.Tensor, causal_mask: torch.Tensor) -> torch.Tensor:
        """计算 DSA Lightning Indexer 的因果稀疏掩码（True 表示允许关注）。

        Args:
            x: 形状 ``(B, T, d_model)``。
            causal_mask: 布尔下三角掩码 ``(1, T, T)``，``True`` 表示因果可见。
        Returns:
            布尔掩码 ``(B, 1, T, T)``。
        """
        bsz, seq_len, _ = x.shape
        k_keep = min(self.dsa_top_k, seq_len)
        if k_keep >= seq_len:
            return causal_mask.unsqueeze(1).expand(bsz, 1, seq_len, seq_len)

        q_idx = self.w_idx_q(x)  # (B, T, idx_dim)
        k_idx = self.w_idx_k(x)  # (B, T, idx_dim)
        idx_scores = torch.bmm(q_idx, k_idx.transpose(1, 2)) * self.idx_scale  # (B, T, T)
        idx_scores = idx_scores.masked_fill(~causal_mask, float("-inf"))
        topk_indices = torch.topk(idx_scores, k=k_keep, dim=-1).indices  # (B, T, k_keep)

        sparse_mask = torch.zeros_like(idx_scores, dtype=torch.bool)
        sparse_mask.scatter_(dim=-1, index=topk_indices, value=True)
        # 确保与因果掩码求交（杜绝越界未来 token）且对角线始终可见（防止全 -inf softmax NaN）
        diag = torch.eye(seq_len, device=x.device, dtype=torch.bool).unsqueeze(0)
        sparse_mask = (sparse_mask & causal_mask) | diag
        return sparse_mask.unsqueeze(1)  # (B, 1, T, T)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        bsz, seq_len, _ = x.shape
        cos, sin = build_rope_cache(
            seq_len=seq_len,
            rope_dim=self.rope_dim,
            yarn_scale=self.yarn_scale,
            device=x.device,
            dtype=x.dtype,
        )

        q_nope = self.w_q_nope(x).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        q_rope = self.w_q_rope(x).view(bsz, seq_len, self.n_heads, self.rope_dim).transpose(1, 2)
        q_rope = apply_rope(q_rope, cos, sin)  # (B, H, T, rope_dim)
        q = torch.cat((q_nope, q_rope), dim=-1)  # (B, H, T, head_dim + rope_dim)

        # 低秩潜空间压缩与解压
        c_kv = self.kv_norm(self.w_dkv(x))  # (B, T, kv_lora_rank)
        k_nope = self.w_uk(c_kv).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        v = self.w_uv(c_kv).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)

        # 解耦 K 位置向量在头间共享后广播
        k_rope = self.w_kr(x).view(bsz, seq_len, 1, self.rope_dim).transpose(1, 2)
        k_rope = apply_rope(k_rope, cos, sin).expand(bsz, self.n_heads, seq_len, self.rope_dim)
        k = torch.cat((k_nope, k_rope), dim=-1)  # (B, H, T, head_dim + rope_dim)

        attn_scores = torch.matmul(q, k.transpose(-2, -1)) * self.scale  # (B, H, T, T)

        causal_mask = torch.tril(
            torch.ones((1, seq_len, seq_len), device=x.device, dtype=torch.bool)
        )
        dsa_mask = self._compute_dsa_mask(x, causal_mask)  # (B, 1, T, T)
        attn_scores = attn_scores.masked_fill(~dsa_mask, float("-inf"))

        attn_weights = F.softmax(attn_scores, dim=-1)
        out = torch.matmul(attn_weights, v)  # (B, H, T, head_dim)
        out = out.transpose(1, 2).contiguous().view(bsz, seq_len, self.d_model)
        return self.w_o(out)


class DeepSeekMoE(nn.Module):
    """共享专家 + 细粒度路由专家 + 无辅助损失动态偏置负载均衡。

    关键设计：
    - 门控选择时使用 ``scores + expert_bias``，但回传给专家输出的权重来自不含偏置的 ``scores``。
    - ``expert_bias`` 作为 ``register_buffer`` 注册在模块上，不进入损失函数与反向传播。
    - 每次调用 ``update_expert_bias()`` 后执行零均值重中心化，防止偏置整体漂移。
    """

    def __init__(self, config: MiniDeepSeekV4Config) -> None:
        super().__init__()
        self.d_model = config.d_model
        self.n_routed_experts = config.n_routed_experts
        self.n_shared_experts = config.n_shared_experts
        self.top_k_experts = config.top_k_experts
        self.bias_update_rate = config.bias_update_rate

        hidden_dim = config.moe_hidden_dim or max(16, config.d_model * 2)
        self.shared_experts = nn.ModuleList(
            [SwiGLU(self.d_model, hidden_dim) for _ in range(self.n_shared_experts)]
        )
        self.routed_experts = nn.ModuleList(
            [SwiGLU(self.d_model, hidden_dim) for _ in range(self.n_routed_experts)]
        )
        self.router = nn.Linear(self.d_model, self.n_routed_experts, bias=False)

        # 无辅助损失均衡偏置（非可训练参数，独立于梯度更新）
        self.register_buffer("expert_bias", torch.zeros(self.n_routed_experts))
        self.register_buffer("last_expert_counts", torch.zeros(self.n_routed_experts))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: (B, T, d_model)
        orig_shape = x.shape
        x_flat = x.view(-1, self.d_model)  # (N, d_model)

        # 1) 共享专家：所有 token 始终经过
        out = torch.zeros_like(x_flat)
        for expert in self.shared_experts:
            out = out + expert(x_flat)

        # 2) 路由打分：sigmoid 亲和度 + 偏置用于选择 top-k
        affinity = torch.sigmoid(self.router(x_flat))  # (N, E)
        biased_scores = affinity + self.expert_bias.detach().unsqueeze(0)
        topk_idx = torch.topk(biased_scores, k=self.top_k_experts, dim=-1).indices  # (N, K)

        # 3) 权重归一化仅使用原始 affinity（不让偏置污染梯度权重）
        topk_weights = affinity.gather(dim=-1, index=topk_idx)  # (N, K)
        topk_weights = topk_weights / (topk_weights.sum(dim=-1, keepdim=True) + 1e-8)

        # 4) 记录负载计数供外部调用 update_expert_bias()
        with torch.no_grad():
            counts = torch.bincount(
                topk_idx.reshape(-1), minlength=self.n_routed_experts
            ).to(dtype=self.last_expert_counts.dtype, device=self.last_expert_counts.device)
            self.last_expert_counts.copy_(counts)

        # 5) 分发到各个路由专家并加权聚合
        routed_out = torch.zeros_like(x_flat)
        for e_idx, expert in enumerate(self.routed_experts):
            mask = topk_idx == e_idx  # (N, K)
            if not mask.any():
                continue
            token_pos, slot_pos = torch.where(mask)
            e_in = x_flat[token_pos]  # (M, d_model)
            e_out = expert(e_in)  # (M, d_model)
            w = topk_weights[token_pos, slot_pos].unsqueeze(-1)  # (M, 1)
            routed_out.index_add_(0, token_pos, e_out * w)

        return (out + routed_out).view(orig_shape)

    @torch.no_grad()
    def update_expert_bias(
        self,
        load_counts: torch.Tensor | None = None,
        rate: float | None = None,
    ) -> torch.Tensor:
        """根据负载计数更新无辅助损失偏置，并执行零均值重中心化。"""
        counts = self.last_expert_counts if load_counts is None else load_counts
        counts = counts.to(device=self.expert_bias.device, dtype=self.expert_bias.dtype)
        total = counts.sum()
        if total <= 0:
            return self.expert_bias
        target = total / float(self.n_routed_experts)
        step = self.bias_update_rate if rate is None else float(rate)
        # 过载专家降低偏置，欠载专家提高偏置
        delta = torch.sign(target - counts) * step
        self.expert_bias.add_(delta)
        # 零均值重中心化，避免偏置整体无限偏移
        self.expert_bias.sub_(self.expert_bias.mean())
        return self.expert_bias


class ManifoldHyperConnection(nn.Module):
    """流形约束超连接（mHC, arXiv:2512.24880）。

    通过 Sinkhorn-Knopp 迭代将可学习矩阵投影到双随机流形（Birkhoff 多面体），
    使得混合矩阵 ``H_res`` 的每一行之和与每一列之和都 ``≈ 1.0``，从而在多流残差
    传播中保持信号范数有界、训练稳定。
    """

    def __init__(self, n_streams: int, sinkhorn_iters: int = 20) -> None:
        super().__init__()
        self.n_streams = n_streams
        self.sinkhorn_iters = sinkhorn_iters

        # 初始化为接近单位阵的对角占优 logits，利于训练初期保持恒等残差
        init_res = torch.eye(n_streams) * 2.0
        self.h_res_raw = nn.Parameter(init_res)
        self.h_pre_raw = nn.Parameter(torch.zeros(n_streams))
        self.h_post_raw = nn.Parameter(torch.zeros(n_streams))

    def get_doubly_stochastic_matrix(self) -> torch.Tensor:
        """执行 Sinkhorn-Knopp 投影，返回形状 ``(S, S)`` 的双随机矩阵。"""
        mat = torch.exp(self.h_res_raw.float().clamp(min=-10.0, max=10.0))
        eps = 1e-8
        for _ in range(self.sinkhorn_iters):
            mat = mat / (mat.sum(dim=-1, keepdim=True) + eps)
            mat = mat / (mat.sum(dim=-2, keepdim=True) + eps)
        return mat.to(self.h_res_raw.dtype)

    def collapse(self, streams: torch.Tensor) -> torch.Tensor:
        """将多流状态 ``(B, T, S, D)`` 加权汇聚为子层输入 ``(B, T, D)``。"""
        pre_w = F.softmax(self.h_pre_raw, dim=0)  # (S,)
        return torch.einsum("s,btsd->btd", pre_w, streams)

    def merge(self, streams: torch.Tensor, branch_out: torch.Tensor) -> torch.Tensor:
        """使用双随机矩阵混合残差流，并将子层输出分发回多流状态。

        Args:
            streams: ``(B, T, S, D)``
            branch_out: ``(B, T, D)``
        Returns:
            ``(B, T, S, D)``
        """
        h_res = self.get_doubly_stochastic_matrix()  # (S, S)
        mixed = torch.einsum("ij,btjd->btid", h_res, streams)
        post_w = torch.sigmoid(self.h_post_raw) * 2.0  # (S,) 均值约 1.0
        return mixed + branch_out.unsqueeze(2) * post_w.view(1, 1, self.n_streams, 1)


class EngramMemory(nn.Module):
    """Engram 条件记忆模块（arXiv:2601.07372）。

    使用 O(1) 多头确定性 bigram/trigram 哈希查表检索静态 n-gram 记忆向量，
    再通过由当前隐状态驱动的 sigmoid 门控将其上下文相关地注入残差流。
    """

    def __init__(self, config: MiniDeepSeekV4Config) -> None:
        super().__init__()
        self.d_model = config.d_model
        self.vocab_size = config.engram_vocab_size
        self.n_heads = max(1, config.engram_heads)
        self.head_dim = max(8, config.d_model // self.n_heads)

        # 为每个哈希头分配独立的 bigram 与 trigram 嵌入表
        self.bigram_tables = nn.ModuleList(
            [nn.Embedding(self.vocab_size, self.head_dim) for _ in range(self.n_heads)]
        )
        self.trigram_tables = nn.ModuleList(
            [nn.Embedding(self.vocab_size, self.head_dim) for _ in range(self.n_heads)]
        )
        for table in list(self.bigram_tables) + list(self.trigram_tables):
            nn.init.normal_(table.weight, mean=0.0, std=0.02)

        # 确定性多头哈希乘数（奇素数避免周期共振）
        primes = [1000003, 1000033, 1000037, 1000039, 1000081, 1000099, 1000117, 1000121]
        self.p1 = [primes[(i * 2) % len(primes)] for i in range(self.n_heads)]
        self.p2 = [primes[(i * 2 + 1) % len(primes)] for i in range(self.n_heads)]
        self.p3 = [primes[(i * 3 + 2) % len(primes)] for i in range(self.n_heads)]

        mem_dim = self.n_heads * self.head_dim * 2
        self.mem_proj = nn.Linear(mem_dim, self.d_model, bias=False)
        self.gate_proj = nn.Linear(self.d_model * 2, self.d_model, bias=True)
        self.norm = RMSNorm(self.d_model, eps=config.norm_eps)

    def _compute_ngram_hashes(
        self,
        input_ids: torch.Tensor,
        head_idx: int,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """在 O(1) 时间内构造当前位置 ``t`` 的 bigram 与 trigram 哈希索引。"""
        # input_ids: (B, T)
        bsz, seq_len = input_ids.shape
        ids = input_ids.to(torch.int64)
        zero_col = torch.zeros((bsz, 1), device=ids.device, dtype=torch.int64)
        prev1 = torch.cat((zero_col, ids[:, :-1]), dim=1)
        prev2 = torch.cat((zero_col, zero_col, ids[:, :-2]), dim=1) if seq_len >= 2 else torch.zeros_like(ids)

        bi_hash = (prev1 * self.p1[head_idx] + ids * self.p2[head_idx]) % self.vocab_size
        tri_hash = (
            prev2 * self.p1[head_idx]
            + prev1 * self.p2[head_idx]
            + ids * self.p3[head_idx]
        ) % self.vocab_size
        return bi_hash, tri_hash

    def forward(self, input_ids: torch.Tensor, hidden_states: torch.Tensor) -> torch.Tensor:
        """检索 n-gram 记忆并执行上下文 sigmoid 门控融合。

        Args:
            input_ids: ``(B, T)``
            hidden_states: ``(B, T, d_model)``
        Returns:
            门控后的记忆残差增量 ``(B, T, d_model)``
        """
        chunks: list[torch.Tensor] = []
        for h in range(self.n_heads):
            bi_idx, tri_idx = self._compute_ngram_hashes(input_ids, h)
            chunks.append(self.bigram_tables[h](bi_idx))
            chunks.append(self.trigram_tables[h](tri_idx))
        raw_mem = torch.cat(chunks, dim=-1)  # (B, T, 2 * n_heads * head_dim)
        mem = self.norm(self.mem_proj(raw_mem))  # (B, T, d_model)
        gate = torch.sigmoid(self.gate_proj(torch.cat((hidden_states, mem), dim=-1)))
        return gate * mem


class MiniDeepSeekV4Block(nn.Module):
    """单个 MiniDeepSeekV4 Transformer 块：mHC + MLA(DSA) + mHC + DeepSeekMoE。"""

    def __init__(self, config: MiniDeepSeekV4Config) -> None:
        super().__init__()
        self.attn_norm = RMSNorm(config.d_model, eps=config.norm_eps)
        self.attn = MultiHeadLatentAttention(config)
        self.mhc_attn = ManifoldHyperConnection(config.mhc_streams)

        self.ffn_norm = RMSNorm(config.d_model, eps=config.norm_eps)
        self.moe = DeepSeekMoE(config)
        self.mhc_ffn = ManifoldHyperConnection(config.mhc_streams)

    def forward(self, streams: torch.Tensor) -> torch.Tensor:
        # streams: (B, T, S, D)
        attn_in = self.attn_norm(self.mhc_attn.collapse(streams))
        attn_out = self.attn(attn_in)
        streams = self.mhc_attn.merge(streams, attn_out)

        ffn_in = self.ffn_norm(self.mhc_ffn.collapse(streams))
        ffn_out = self.moe(ffn_in)
        streams = self.mhc_ffn.merge(streams, ffn_out)
        return streams


class MiniDeepSeekV4(nn.Module):
    """MiniDeepSeekV4 完整语言模型。

    ``forward(input_ids)`` 返回 ``(logits, mtp_logits_or_none)``：
    - ``logits``: 形状 ``(B, T, vocab_size)``，预测下一 token（``t+1``）。
    - ``mtp_logits``: 当 ``config.use_mtp=True`` 时，形状 ``(B, T, vocab_size)``，
      利用当前隐状态 ``h_t`` 与下一步嵌入 ``emb_{t+1}`` 预测 ``t+2`` token；否则为 ``None``。
    """

    def __init__(self, config: MiniDeepSeekV4Config) -> None:
        super().__init__()
        self.config = config
        self.tok_emb = nn.Embedding(config.vocab_size, config.d_model)
        self.engram = EngramMemory(config)
        self.layers = nn.ModuleList(
            [MiniDeepSeekV4Block(config) for _ in range(config.n_layers)]
        )
        self.final_norm = RMSNorm(config.d_model, eps=config.norm_eps)
        self.lm_head = nn.Linear(config.d_model, config.vocab_size, bias=False)

        # 可选多 token 预测（MTP）头：预测 t+2 位置
        if config.use_mtp:
            self.mtp_proj = nn.Linear(config.d_model * 2, config.d_model, bias=False)
            self.mtp_norm = RMSNorm(config.d_model, eps=config.norm_eps)
            self.mtp_head = nn.Linear(config.d_model, config.vocab_size, bias=False)
        else:
            self.mtp_proj = None
            self.mtp_norm = None
            self.mtp_head = None

        self.apply(self._init_weights)

    def _init_weights(self, module: nn.Module) -> None:
        if isinstance(module, nn.Linear):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)
            if module.bias is not None:
                nn.init.zeros_(module.bias)
        elif isinstance(module, nn.Embedding):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)

    def forward(
        self,
        input_ids: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor | None]:
        # input_ids: (B, T)
        tok_h = self.tok_emb(input_ids)  # (B, T, D)
        mem_delta = self.engram(input_ids, tok_h)
        h0 = tok_h + mem_delta

        # 复制初始化多条残差流: (B, T, S, D)
        streams = h0.unsqueeze(2).expand(-1, -1, self.config.mhc_streams, -1).contiguous()
        for layer in self.layers:
            streams = layer(streams)

        # 对多条流求均值后送入最终归一化与词表投影
        hidden = self.final_norm(streams.mean(dim=2))  # (B, T, D)
        logits = self.lm_head(hidden)  # (B, T, vocab_size)

        mtp_logits: torch.Tensor | None = None
        if self.config.use_mtp and self.mtp_proj is not None and self.mtp_norm is not None and self.mtp_head is not None:
            bsz, seq_len, _ = hidden.shape
            # 对位置 t 取 emb_{t+1}，末位补零保持张量形状为 (B, T, D)
            if seq_len > 1:
                next_emb = torch.cat(
                    (tok_h[:, 1:, :], torch.zeros((bsz, 1, self.config.d_model), device=tok_h.device, dtype=tok_h.dtype)),
                    dim=1,
                )
            else:
                next_emb = torch.zeros_like(tok_h)
            mtp_h = self.mtp_norm(self.mtp_proj(torch.cat((hidden, next_emb), dim=-1)))
            mtp_logits = self.mtp_head(mtp_h)  # (B, T, vocab_size)

        return logits, mtp_logits

    @torch.no_grad()
    def update_all_expert_biases(self, rate: float | None = None) -> None:
        """统一更新所有层的 MoE 无辅助损失负载均衡偏置。"""
        for layer in self.layers:
            layer.moe.update_expert_bias(rate=rate)

    @torch.no_grad()
    def generate(
        self,
        input_ids: torch.Tensor,
        max_new_tokens: int = 20,
        temperature: float = 0.8,
        top_k: int = 20,
        top_p: float = 0.9,
    ) -> torch.Tensor:
        """自回归因果解码生成新 token。"""
        from llm_scratch.inference import sample_next_token

        was_training = self.training
        self.eval()
        generated = input_ids.clone()
        try:
            for _ in range(max_new_tokens):
                ctx = generated[:, -self.config.max_seq_len :]
                logits, _ = self(ctx)
                next_logits = logits[:, -1, :]  # (B, vocab_size)
                next_tokens = []
                for b in range(next_logits.shape[0]):
                    tok = sample_next_token(
                        next_logits[b],
                        temperature=temperature,
                        top_k=top_k,
                        top_p=top_p,
                    )
                    next_tokens.append(tok)
                next_col = torch.tensor(next_tokens, device=generated.device, dtype=generated.dtype).unsqueeze(1)
                generated = torch.cat((generated, next_col), dim=1)
        finally:
            if was_training:
                self.train()
        return generated


__all__ = [
    "MiniDeepSeekV4Config",
    "RMSNorm",
    "SwiGLU",
    "build_rope_cache",
    "apply_rope",
    "MultiHeadLatentAttention",
    "DeepSeekMoE",
    "ManifoldHyperConnection",
    "EngramMemory",
    "MiniDeepSeekV4Block",
    "MiniDeepSeekV4",
]
