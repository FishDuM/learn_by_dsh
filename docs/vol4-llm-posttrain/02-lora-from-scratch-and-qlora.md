# 02 从零实现 LoRA 与 QLoRA 量化微调

全量监督微调的显存开销往往比直觉大得多。以一个 70 亿参数（7B）的模型为例，就算用 FP16/BF16 存储权重本身只需要 14 GB，但在训练期使用标准混合精度 AdamW 时，你至少还得同时常驻：14 GB 梯度、28 GB 的 FP32 主权重副本、28 GB 的一阶动量 $m_t$、28 GB 的二阶方差 $v_t$。光是静态参数与优化器状态就已经逼近 **98–112 GB**，还没算前向传播时随着序列长度和 batch size 膨胀的激活值显存。

对于绝大多数研发团队来说，为了适应一个垂直任务或一套输出格式，去维护全量参数副本既昂贵也容易引发灾难性遗忘。LoRA（Low-Rank Adaptation）从线性代数的角度提出了一个简洁的替代方案：**冻结预训练主干权重 $W_0$，只在旁边挂载一对极其纤细的低秩矩阵 $A$ 和 $B$，只训练这不足 1% 的旁路参数。** 而 QLoRA 更进一步，把冻结的主干权重压缩到 4-bit NF4 存储，让单张 16 GB 或 24 GB 的消费级显卡也能微调 7B 甚至 14B 模型。

这一章我们不直接调用 `peft` 黑盒，而是从零手写一个可在生产脚本里直接使用的 `LoRALinear` 模块，算清低秩假设与缩放系数 $\alpha / r$ 的每一笔账，实现训练期的旁路注入与推理期的 `merge_and_unload()` 无损合并；随后拆解 QLoRA 的三大核心部件——NF4 非均匀分位码本、双重量化（Double Quantization）与分页优化器（Paged Optimizers）。

---

## 低秩适应假设与缩放系数推导

在动手写类之前，先用三个具体数字算清楚 LoRA 到底省下了多少参数，以及为什么要引入缩放系数 $\alpha / r$。

假设 Transformer 的某一个投影层（例如 `q_proj`）的权重矩阵维度是 $d_{\text{out}} = 4096, d_{\text{in}} = 4096$，那么：

- 全量权重矩阵 $W_0$ 共有 $4096 \times 4096 = 16,777,216$ 个参数。
- 我们选取一个很小的秩 $r = 16$，用矩阵 $A \in \mathbb{R}^{16 \times 4096}$ 和 $B \in \mathbb{R}^{4096 \times 16}$ 的乘积 $BA$ 来近似增量 $\Delta W$。
- $A$ 与 $B$ 的参数总数是 $16 \times 4096 + 4096 \times 16 = 131,072$，只有原矩阵的 **0.78%**。

由于 $W_0$ 被彻底冻结（`requires_grad=False`），它不再需要存储梯度，也不再需要维护 AdamW 的 $m_t$ 和 $v_t$ 状态。更重要的是，实证研究发现预训练模型在适应特定下游任务时，权重更新矩阵 $\Delta W$ 确实存在很小的“内在秩”（Intrinsic Rank）——也就是说，任务相关的方向变化往往集中在少数几个主奇异向量上，强行更新满秩矩阵反而更容易把预训练学到的通用知识冲散。

把前向计算写成正式公式：对于输入向量 $x \in \mathbb{R}^{d_{\text{in}}}$，挂载 LoRA 旁路后的线性层输出为：

$$h = W_0 x + \Delta W x = W_0 x + \frac{\alpha}{r} B (A x)$$

其中 $\alpha$ 是人为设定的缩放超参数（例如 $\alpha = 32$）。注意括号的结合顺序：**计算时必须先算 $A x$（把维度从 4096 压到 16），再乘 $B$（升回 4096）**，这样单次旁路的 FLOPs 只是主干矩阵乘法的 $2r / d \approx 0.78\%$；如果傻乎乎地先显式算出 $B A$ 再乘 $x$，不仅慢，还会白白占满一张 $4096 \times 4096$ 的临时显存矩阵。

![LoRA 低秩适配器分解与推理期无损权重合并示意图](/images/v4-lora-low-rank-merge.svg)

### 为什么必须是 $B = 0$ 初始化，而不是两个都为 0

在训练开始的第 0 步，我们希望挂载了 LoRA 的模型行为与原基座模型**逐位完全一致**，也就是说初始时必须满足 $\Delta W = \frac{\alpha}{r} B A = 0$。

要让乘积 $BA$ 等于 0，直觉上似乎有三种初始化方案，但只有一种真正可行：

- **方案一：$A = 0, B = 0$**。绝对不行。因为反向传播时 $\frac{\partial L}{\partial A} \propto B^\top g$ 且 $\frac{\partial L}{\partial B} \propto g A^\top$，两者都会乘上对方的零矩阵，导致梯度永远等于 0，参数锁死在原点。
- **方案二：$A, B$ 都随机初始化**。第 0 步就往每层输出里注入了随机噪声，破坏了基座模型辛苦学到的分布，损失会瞬间飙升。
- **方案三：$A$ 使用 Kaiming/高斯随机初始化，$B$ 严格全 0 初始化**。在第 0 步，由于 $B=0$，旁路输出严格为 0，模型从原始的基座起点出发；而在第一次反向传播时，梯度通过非零的 $A$ 流入 $B$，立刻把 $B$ 推离零点，第二步起 $A$ 和 $B$ 就同时开始正常更新。

### 为什么 $\alpha / r$ 能让秩和学习率解耦

当你把秩 $r$ 从 `8` 调大到 `32` 时，矩阵乘积 $BA$ 的求和项数增加了 4 倍，在初始随机尺度下输出的方差和梯度幅值都会跟着放大。如果没有分母 `/ r`，每次更换秩 `r` 你都得重新扫描一遍学习率。

把缩放因子写成 $\alpha / r$ 后，你可以把 $\alpha$ 理解为固定的目标缩放基准（常见经验值设为 `2 * r` 或固定为 `16`/`32`）。这样在微调实验里调整秩 `r` 时，旁路的有效步长保持在相近量级，超参搜索的稳定性会显著提高。

---

## 选秩、选模块与推理期无损合并

实际落地 LoRA 时，工程师最常问的三个配置问题往往比代码本身更影响最终效果：

1. **挂载哪些线性层（`target_modules`）**：早期的论文为了省事只改了注意力的 `q_proj` 和 `v_proj`。但在大量后续实验里，只改注意力层往往在复杂推理、代码和结构化输出上略逊于全量微调；工程上更推荐的默认配置是**把注意力（`q_proj`、`k_proj`、`v_proj`、`o_proj`）和前馈网络（`gate_proj`、`up_proj`、`down_proj`）的所有线性投影层全部挂上 LoRA**。即使全挂上，可训练参数量通常也只占总量的 0.5%–2%，但容量和收敛速度明显更稳。
2. **如何选择 `rank`（`r`）**：简单的风格迁移或单一 JSON 格式适配，`r=8` 或 `16` 就足够；多任务指令遵循、代码生成或领域知识注入，常用 `r=32` 或 `64`。盲目把 `r` 开到 256 以上不仅丧失了显存优势，还容易把低秩正则化作用丢掉，导致和小数据集过拟合。
3. **推理期零延迟合并（`merge_and_unload`）**：LoRA 最具工程魅力的地方在于它是纯粹的线性叠加。训练完成后，我们只需执行一次矩阵加法：

$$W_{\text{merged}} = W_0 + \frac{\alpha}{r} B A$$

然后把 `LoRALinear` 替换回标准的 `nn.Linear`，卸载旁路矩阵 $A$ 和 $B$。上线推理时，模型拓扑、算子调用与显存占用与原生基座模型完全一致，**额外推理延迟严格为 0**。同时，如果你在同一个基座上为不同客户或不同任务训练了 20 套 LoRA 权重，只需要在磁盘上存 1 份 14 GB 的基座外加 20 份各约 100 MB 的适配器文件，热切换成本极低。

> **合并时的精度陷阱**：如果训练时 $W_0$ 存放在 FP16/BF16 中，而增量 $\frac{\alpha}{r} B A$ 的数值量级很小（比如 `1e-4`），直接相加可能会因低精度尾数截断损失更新信息。工程上在 `merge_and_unload()` 时，建议先把 $W_0$ 和 $BA$ 转成 FP32 做完加法，再 cast 回目标推理精度（BF16/FP16）。

---

## QLoRA：NF4 分位码本、双重量化与分页优化器

当模型尺寸来到 30B、65B 甚至 70B 时，仅仅把冻结主干用 BF16 存进显存就已经需要 60–140 GB，普通 LoRA 依然放不下。QLoRA 在 2023 年用三个相互配合的系统工程设计，把这一门槛压到了大约原来的四分之一。

![QLoRA 三大支柱：NF4 分位量化、双重量化与分页优化器](/images/v4-qlora-nf4-double-quant.svg)

### 支柱一：4-bit NormalFloat（NF4）码本

最朴素的 4-bit 量化是把 `[-absmax, +absmax]` 均匀切成 16 个等距桶（Uniform INT4）。但预训练大模型的权重矩阵并不是均匀分布的——它们绝大多数近似于零均值的正态分布 $\mathcal{N}(0, \sigma^2)$。均匀量化把大量宝贵的码值浪费在了几乎没有权重的两侧尾部，而在最密集的零点附近却分辨率不足。

NF4 换了一个思路：**既然知道权重服从正态分布，那就按照正态分布的等概率分位数来放置 16 个量化刻线**，让每一个 4-bit 码值在期望意义上覆盖完全相同数量的权重元素。为了精确表达常见的 `0` 值（避免微小的零点漂移累积），NF4 专门在正负半轴上做了非对称分位划分（负半轴 7 个、零点 1 个、正半轴 8 个），归一化到 `[-1, 1]` 区间。

用一个 3 个数字的例子感受它的优势：假设三个接近零点的权重分别是 `0.02`、`0.05`、`0.09`（而该块最大绝对值是 `1.0`）。在均匀 4-bit 量化中，最小步长是 $1.0 / 7 \approx 0.143$，这三个本来相差 4.5 倍的细微权重会被全部四舍五入压成 `0.0`；而在 NF4 码本里，零点附近最靠近的刻线是 `0.0` 与 `0.0796`，`0.02` 落到 `0.0`，`0.05` 和 `0.09` 落到 `0.0796`，保留了显著更丰富的分布细节。

### 支柱二：双重量化（Double Quantization）

只存 4-bit 索引还不够，为了防止单个离群大权重（Outlier）撑爆整张矩阵的动态范围，我们必须把权重按每 `blocksize = 64` 个元素切成一个小块，为每一块单独存一个 FP32 缩放因子 $c_1$。

算一笔简单的比特账：每个权重本身占 `4` bit，而每 64 个权重共享 1 个 32-bit 的 FP32 缩放因子，相当于平均每个权重额外背负了 $32 / 64 = 0.50$ bit 的元数据开销。

双重量化发现，这些缩放因子 $c_1$ 自己也是浮点数，完全可以再按 256 个一组做第二次量化（压到 FP8，每组 256 个再共享 1 个 FP32 的二级缩放因子 $c_2$）。我们来算一下新的平均元数据开销：

$$\text{bits/param} = \frac{8}{64} + \frac{32}{64 \times 256} = 0.125 + 0.00195 \approx 0.127\text{ bit}$$

从 `0.50` bit 降到 `0.127` bit，每个参数净省下 `0.373` bit。对于一个 65B 模型，光是量化常数这一项就凭空省出约 **3 GB** 显存，且几乎不增加任何重建误差。

### 支柱三：分页优化器（Paged Optimizers）

即使静态权重压到了 4-bit，训练过程中只要碰到一个特别长的 batch（例如 8192 token 的对话样本），激活值峰值依然可能瞬间击穿显存触发 OOM。Paged Optimizers 借用了操作系统虚拟内存的思路，依赖 CUDA 统一内存机制，在 GPU 显存吃紧时自动把部分暂时用不到的优化器状态“分页换出”到 CPU 内存，等该层需要更新参数时再按页拉回。它不降低平均计算时的显存需求，却能稳稳兜住偶发的长序列显存尖峰。

---

## 纯 PyTorch 实现 `LoRALinear` 与注入/合并工具

下面的 `lora.py` 用纯 PyTorch 实现了完整的 LoRA 生命周期：自定义 `LoRALinear`（含 `B=0` 初始化与 FP32 安全合并）、按模块名正则批量注入模型、参数量统计报告、以及仅保存/加载轻量化适配器权重。同时附录了一个教学版分块 NF4 量化与反量化函数，让你亲眼看到 4-bit 码本查询和 `blocksize=64` 缩放是如何逐元素工作的。

```python
# llm-from-scratch/src/llm_scratch/lora.py
from __future__ import annotations

import math
from typing import Iterable

import torch
import torch.nn as nn
import torch.nn.functional as F


# 16 个 NF4 标准归一化分位码值（覆盖 [-1, 1]，包含精确的 0.0）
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
    """
    包裹标准 nn.Linear 的低秩适配器层：
    h = W_0 x + (alpha / r) * B(A(dropout(x)))
    """

    def __init__(
        self,
        base_layer: nn.Linear,
        rank: int = 16,
        alpha: float = 32.0,
        dropout: float = 0.0,
    ) -> None:
        super().__init__()
        if rank <= 0:
            raise ValueError(f"rank 必须为正整数，当前为 {rank}")

        self.in_features = base_layer.in_features
        self.out_features = base_layer.out_features
        self.rank = rank
        self.alpha = alpha
        self.scaling = alpha / rank

        # 冻结原始线性层
        self.base_layer = base_layer
        self.base_layer.weight.requires_grad_(False)
        if self.base_layer.bias is not None:
            self.base_layer.bias.requires_grad_(False)

        device = base_layer.weight.device
        dtype = base_layer.weight.dtype

        # A: Kaiming 均匀初始化；B: 严格全 0 初始化，保证第 0 步恒等于基座
        self.lora_a = nn.Parameter(torch.empty((rank, self.in_features), device=device, dtype=dtype))
        self.lora_b = nn.Parameter(torch.zeros((self.out_features, rank), device=device, dtype=dtype))
        nn.init.kaiming_uniform_(self.lora_a, a=math.sqrt(5))

        self.dropout = nn.Dropout(dropout) if dropout > 0.0 else nn.Identity()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        base_out = self.base_layer(x)
        # 先降维 x @ A^T，再升维 @ B^T，避免构造 (out, in) 满秩临时矩阵
        lora_x = self.dropout(x)
        delta = F.linear(F.linear(lora_x, self.lora_a), self.lora_b)
        return base_out + delta * self.scaling

    @torch.no_grad()
    def merge_and_unload(self) -> nn.Linear:
        """
        将低秩增量以 FP32 精度无损合并回原始 nn.Linear 并返回。
        推理期调用后零额外延迟。
        """
        orig_dtype = self.base_layer.weight.dtype
        delta_w = (self.lora_b.float() @ self.lora_a.float()) * self.scaling
        merged_w = (self.base_layer.weight.float() + delta_w).to(orig_dtype)

        merged = nn.Linear(
            self.in_features,
            self.out_features,
            bias=self.base_layer.bias is not None,
            device=self.base_layer.weight.device,
            dtype=orig_dtype,
        )
        merged.weight.copy_(merged_w)
        if self.base_layer.bias is not None:
            merged.bias.copy_(self.base_layer.bias)
        return merged


def _get_parent_module(root: nn.Module, dotted_name: str) -> tuple[nn.Module, str]:
    parts = dotted_name.split(".")
    parent = root
    for part in parts[:-1]:
        parent = getattr(parent, part)
    return parent, parts[-1]


def inject_lora(
    model: nn.Module,
    target_modules: Iterable[str] = (
        "q_proj",
        "k_proj",
        "v_proj",
        "o_proj",
        "gate_proj",
        "up_proj",
        "down_proj",
    ),
    rank: int = 16,
    alpha: float = 32.0,
    dropout: float = 0.05,
) -> list[str]:
    """
    先冻结整个模型，再将匹配 target_modules 后缀的 nn.Linear 替换为 LoRALinear。
    """
    for param in model.parameters():
        param.requires_grad_(False)

    targets = set(target_modules)
    replaced: list[str] = []

    for full_name, module in list(model.named_modules()):
        if not isinstance(module, nn.Linear):
            continue
        leaf = full_name.split(".")[-1]
        if leaf not in targets:
            continue
        parent, attr = _get_parent_module(model, full_name)
        setattr(parent, attr, LoRALinear(module, rank=rank, alpha=alpha, dropout=dropout))
        replaced.append(full_name)

    return replaced


def merge_lora_model(model: nn.Module) -> nn.Module:
    """将模型内所有 LoRALinear 合并回原生 nn.Linear，返回可零开销部署的模型。"""
    for full_name, module in list(model.named_modules()):
        if not isinstance(module, LoRALinear):
            continue
        parent, attr = _get_parent_module(model, full_name)
        setattr(parent, attr, module.merge_and_unload())
    return model


def count_trainable_parameters(model: nn.Module) -> tuple[int, int, float]:
    total = sum(p.numel() for p in model.parameters())
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    ratio = 100.0 * trainable / max(1, total)
    return trainable, total, ratio


def get_lora_state_dict(model: nn.Module) -> dict[str, torch.Tensor]:
    """仅导出可训练的 LoRA 旁路参数，体积极小。"""
    return {
        name: tensor.detach().cpu()
        for name, tensor in model.state_dict().items()
        if "lora_a" in name or "lora_b" in name
    }


def quantize_nf4_blockwise(
    weight: torch.Tensor,
    block_size: int = 64,
) -> tuple[torch.Tensor, torch.Tensor, tuple[int, ...]]:
    """
    教学版分块 NF4 量化：返回 (4-bit 索引张量[uint8], 每块 absmax[float32], 原始形状)。
    """
    orig_shape = tuple(weight.shape)
    flat = weight.detach().float().reshape(-1)
    pad = (block_size - flat.numel() % block_size) % block_size
    if pad > 0:
        flat = F.pad(flat, (0, pad))

    blocks = flat.view(-1, block_size)
    absmax = blocks.abs().amax(dim=1, keepdim=True).clamp_min(1e-8)
    normed = blocks / absmax

    codebook = NF4_CODEBOOK.to(device=weight.device, dtype=torch.float32)
    # 计算每个元素到 16 个码值的绝对距离，取最近邻索引 0..15
    indices = torch.argmin((normed.unsqueeze(-1) - codebook).abs(), dim=-1).to(torch.uint8)
    return indices, absmax.squeeze(1), orig_shape


def dequantize_nf4_blockwise(
    indices: torch.Tensor,
    absmax: torch.Tensor,
    orig_shape: tuple[int, ...],
    dtype: torch.dtype = torch.bfloat16,
) -> torch.Tensor:
    """将分块 NF4 索引与缩放因子即时反量化回 BF16/FP16 权重矩阵。"""
    codebook = NF4_CODEBOOK.to(device=indices.device, dtype=torch.float32)
    values = codebook[indices.long()] * absmax.unsqueeze(1)
    total = math.prod(orig_shape)
    return values.reshape(-1)[:total].view(orig_shape).to(dtype)
```

> **提示**：上述 `quantize_nf4_blockwise` 为了清晰展示 NF4 映射原理，每个 4-bit 索引暂存为一个 `uint8` 字节；在生产级内核（例如 `bitsandbytes`）里，每两个相邻的 4-bit 索引会被位打包（Bit-pack）进同一个字节，并通过自定义 CUDA kernel 在反量化的同时完成矩阵乘（fused dequant-GEMM），从而把显存和带宽同时压到极限。

---

## 动手练习

1. **验证第 0 步恒等性与合并一致性**：创建一个 `nn.Linear(128, 256)`，用 `LoRALinear(base, rank=8, alpha=16)` 包裹。先断言初始化瞬间两者在随机输入上的输出最大误差严格为 `0.0`；随后手动给 `lora_b` 填入小随机数，比较“旁路前向输出”与 `merge_and_unload()` 后标准 `nn.Linear` 的输出误差（应在浮点容差 `1e-5` 内）。
2. **对比均匀 INT4 与 NF4 的重建误差**：采样一个形状为 `(1024, 1024)` 的标准正态权重矩阵，分别用 `quantize_nf4_blockwise` 与等距 16 级均匀量化做压缩再反量化，打印两者的均方误差（MSE）和最大绝对误差，观察 NF4 在零点附近的精度优势。
3. **验证 `target_modules` 参数占比**：在一个 4 层微型 Transformer 上调用 `inject_lora`，对比只注入 `("q_proj", "v_proj")` 与注入全部 7 个投影层时的 `count_trainable_parameters` 占比差异。
