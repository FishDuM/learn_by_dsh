# 05. 预训练工程、FP8 分块量化与 DualPipe/DeepEP 系统栈

模型结构定义得再漂亮，如果训练循环在显存、数值精度、通信气泡或节点故障面前站不住脚，依然跑不出可用的权重。真实的大模型预训练一半是算法数学，另一半是冷酷的硬件物理：**如何在有限的 GPU 算力、HBM 带宽、NVLink/InfiniBand 互联和随时可能宕机的集群上，把有效吞吐推到极限，同时确保损失曲线平滑下降、进度随时可恢复。**

这一章从单机可读懂的 PyTorch 预训练主循环出发（对应 `llm-from-scratch/src/llm_scratch/pretrain.py`），逐层拆解 **Chinchilla 缩放律**、**梯度累积与裁剪**、**FP8 E4M3 分块缩放量化（`1×128` / `128×128`）**、**原子 `.pt` 检查点保存与断点续训**，以及 DeepSeek 开源基础设施里的三块核心拼图：**DualPipe**、**DeepEP** 与 **DeepGEMM**。

![FP8 E4M3 分块缩放量化与 Per-Tensor 量化对比图](/images/v3-fp8-blockwise-quant.svg)

---

## 一、Chinchilla 缩放律：先算清预算，再按回车启动训练

在敲下训练脚本之前，第一个工程问题是：**给定固定的算力预算 `C`（总 FLOPs），应该把模型做大一点、少喂点数据，还是把模型做小一点、多喂点数据？**

### 1.1 先算三个数字：训练算力估算公式

对于参数量为 $N$ 的稠密自回归 Transformer，训练时每个词元经过前向传播约需要 $2N$ 次浮点运算，反向传播（激活梯度 + 权重梯度）约需要 $4N$ 次运算，合计每词元约 **$6N$ FLOPs**。

拿三个具体数字算一遍。假设你手头有一个小型实验模型 `N = 100M`（$10^8$ 参数），准备喂给它 `D = 2B`（$2 \times 10^9$）个训练词元：
- 单词元前向：`2 * 10^8 = 2 × 10^8` FLOPs
- 单词元反向：`4 * 10^8 = 4 × 10^8` FLOPs
- 整轮总算力：`C = 6 * 10^8 * 2 * 10^9 = 1.2 × 10^18` FLOPs

推广到通用形式，Chinchilla 缩放律的算力近似与经验最优比例为：

$$
C \approx 6 N D, \qquad D_{\text{opt}} \approx 20 N
$$

这意味着对于稠密模型，在“**仅考虑训练期算力最优**”的假设下，每增加 1 个参数，最好配套喂大约 20 个词元。比如 7B 模型至少需要约 140B 词元才算“算力最优”；70B 模型则需要约 1.4T 词元。

但在 2025～2026 年的真实工业实践里，**推理成本往往远大于一次性的训练成本**。因此主流团队普遍采用“**过训练（Over-training）**”策略：宁愿把一个 7B～8B 级模型喂到 15T 词元（`D / N ≈ 2000`），也不要为了死守 `20N` 而上线一个难以低成本部署的巨无霸。而在 MoE 模型中，`6ND` 里的 `N` 应主要按**单步激活参数量 $N_{\text{active}}$** 估算，这也是为什么总参数 671B、激活仅 37B 的 DeepSeek-V3 可以高效消化 14.8T 词元。

---

## 二、真机 PyTorch 预训练主循环（`pretrain.py`）

把目光拉回单机实验。一个能稳稳跑几千步而不崩、不泄漏、中断后能断点续训的预训练循环，至少要管好五件事：**数据切片与因果位移**、**梯度累积（Gradient Accumulation）**、**学习率预热与余弦退火（Warmup + Cosine Decay）**、**全局梯度裁剪（Gradient Clipping）**，以及**原子检查点保存与续训**。

### 2.1 梯度累积与平均缩放的经典陷阱

单张消费级 GPU 或 Apple Silicon 统一内存往往放不下“大批量 + 长序列”。比如你想用有效批量 `effective_batch = 32` 条序列来获得平滑的梯度估计，但显存一次只能装下 `micro_batch = 8` 条，就需要做 `accum_steps = 32 / 8 = 4` 次微步累积。

这里有一个极易写错的地方：必须把每个微步的损失先除以 `accum_steps` 再调用 `.backward()`。用三个数字算一下：假设 4 个微步各自的真实平均损失分别是 `[3.2, 3.0, 2.8, 3.4]`，那么这整个有效批量的真实平均损失是 `(3.2 + 3.0 + 2.8 + 3.4) / 4 = 3.1`。如果不除以 `4` 就直接累积梯度，累加出来的梯度模长会是真实均值的 **4 倍**，等价于偷偷把学习率放大了 4 倍，或者让梯度裁剪提前误触发。

$$
\mathbf{g}_{\text{accum}} = \sum_{m=1}^{A} \nabla_{\theta}\left(\frac{\mathcal{L}_m}{A}\right) = \frac{1}{A}\sum_{m=1}^{A} \nabla_{\theta}\mathcal{L}_m
$$

### 2.2 全局梯度裁剪（Global Norm Clipping）

预训练途中偶尔会遇到极端文本块（比如乱码表格或超长重复符号），某一步的梯度范数可能突然从正常的 `0.8` 飙升到 `45.0`。如果不加拦截，这一步更新就会把 AdamW 的一阶/二阶动量冲垮，引发连续数十步的损失尖峰（Loss Spike）。

先用三个具体数字看全局 L2 范数裁剪怎么算。假设模型只有 3 个梯度分量 `g = [3.0, 4.0, 0.0]`，设定最大范数阈值 `max_norm = 1.0`：
- 当前全局 L2 范数：$\|\mathbf{g}\|_2 = \sqrt{3^2 + 4^2 + 0^2} = 5.0$
- 裁剪缩放系数：`scale = min(1.0, 1.0 / 5.0) = 0.2`
- 裁剪后梯度：`g_clipped = [0.6, 0.8, 0.0]`，新范数恰好等于 `1.0`，而方向与原梯度完全一致。

$$
\mathbf{g} \leftarrow \mathbf{g} \cdot \min\left(1,\; \frac{G_{\max}}{\|\mathbf{g}\|_2 + \epsilon}\right)
$$

### 2.3 原子 `.pt` 检查点保存与断点续训

大模型训练动辄跑数小时甚至数周。如果你直接写 `torch.save(ckpt, "latest.pt")`，在写入进行到 60% 时如果恰好遇到 OOM、断电或 `Ctrl+C`，磁盘上的 `latest.pt` 会变成一个**损坏的半截压缩包**，之前的全部训练成果瞬间归零。

正确的做法复用卷一 M01 学过的 POSIX 原子替换协议：**先写入同目录下的临时文件 `latest.pt.tmp.<pid>` → 调用 `f.flush()` 与 `os.fsync(f.fileno())` 强制刷盘 → 调用 `os.replace(tmp_path, target_path)` 原子换名 → 对父目录执行 `fsync`**。由于 `os.replace` 在同一挂载点上是内核原子操作，任意时刻打开 `latest.pt`，读到的要么是完整的前一版检查点，要么是完整的新版检查点，绝不会出现损坏态。

完整恢复还需要把这四样东西**一起存进 `.pt`**：
1. `model.state_dict()`（模型权重）
2. `optimizer.state_dict()`（AdamW 的一阶/二阶动量状态与步数计数器）
3. `step` 与 `tokens_seen`（当前全局步数与已消耗词元数）
4. `rng_state`（随机种子状态，确保复现性）

下面是一份精炼但完整可执行的 `pretrain.py` 核心骨架：

```python
import math
import os
import time
from dataclasses import dataclass
from pathlib import Path
import torch
import torch.nn as nn
import torch.nn.functional as F


@dataclass
class TrainConfig:
    total_steps: int = 200
    warmup_steps: int = 20
    micro_batch: int = 8
    accum_steps: int = 4
    seq_len: int = 128
    max_lr: float = 3e-4
    min_lr: float = 3e-5
    weight_decay: float = 0.1
    grad_clip: float = 1.0
    save_every: int = 50
    ckpt_path: str = "checkpoints/latest.pt"


def cosine_lr(step: int, cfg: TrainConfig) -> float:
    if step < cfg.warmup_steps:
        return cfg.max_lr * (step + 1) / max(1, cfg.warmup_steps)
    if step >= cfg.total_steps:
        return cfg.min_lr
    progress = (step - cfg.warmup_steps) / max(1, cfg.total_steps - cfg.warmup_steps)
    return cfg.min_lr + 0.5 * (cfg.max_lr - cfg.min_lr) * (1.0 + math.cos(math.pi * progress))


def fsync_dir(dir_path: Path) -> None:
    dir_fd = os.open(str(dir_path), os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def save_checkpoint_atomic(
    path: str | Path,
    model: nn.Module,
    optimizer: torch.optim.Optimizer,
    step: int,
    tokens_seen: int,
) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(f".{target.name}.tmp.{os.getpid()}")

    payload = {
        "step": step,
        "tokens_seen": tokens_seen,
        "model": model.state_dict(),
        "optimizer": optimizer.state_dict(),
        "torch_rng": torch.get_rng_state(),
    }
    with open(tmp_path, "wb") as f:
        torch.save(payload, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_path, target)
    fsync_dir(target.parent)


def load_checkpoint(
    path: str | Path,
    model: nn.Module,
    optimizer: torch.optim.Optimizer,
    device: torch.device,
) -> tuple[int, int]:
    ckpt = torch.load(path, map_location=device, weights_only=False)
    model.load_state_dict(ckpt["model"])
    optimizer.load_state_dict(ckpt["optimizer"])
    if "torch_rng" in ckpt:
        torch.set_rng_state(ckpt["torch_rng"].cpu())
    return int(ckpt["step"]), int(ckpt["tokens_seen"])


def train_loop(
    model: nn.Module,
    sample_batch_fn,
    cfg: TrainConfig,
    device: torch.device,
    resume: bool = True,
) -> None:
    model.to(device)
    optimizer = torch.optim.AdamW(
        model.parameters(),
        lr=cfg.max_lr,
        betas=(0.9, 0.95),
        weight_decay=cfg.weight_decay,
    )

    start_step = 0
    tokens_seen = 0
    ckpt_file = Path(cfg.ckpt_path)
    if resume and ckpt_file.exists():
        start_step, tokens_seen = load_checkpoint(ckpt_file, model, optimizer, device)

    model.train()
    for step in range(start_step, cfg.total_steps):
        t0 = time.perf_counter()
        lr = cosine_lr(step, cfg)
        for group in optimizer.param_groups:
            group["lr"] = lr

        optimizer.zero_grad(set_to_none=True)
        accum_loss = 0.0
        for _ in range(cfg.accum_steps):
            x, y = sample_batch_fn(cfg.micro_batch, cfg.seq_len, device)
            logits = model(x)
            loss = F.cross_entropy(logits.view(-1, logits.size(-1)), y.view(-1))
            (loss / cfg.accum_steps).backward()
            accum_loss += float(loss.detach()) / cfg.accum_steps
            tokens_seen += x.numel()

        grad_norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip))
        optimizer.step()
        dt_ms = (time.perf_counter() - t0) * 1000.0

        if step % 10 == 0 or step == cfg.total_steps - 1:
            print(
                f"step={step:04d} loss={accum_loss:.4f} lr={lr:.2e} "
                f"gnorm={grad_norm:.3f} tokens={tokens_seen} time={dt_ms:.1f}ms"
            )
        if (step + 1) % cfg.save_every == 0 or step == cfg.total_steps - 1:
            save_checkpoint_atomic(ckpt_file, model, optimizer, step + 1, tokens_seen)
```

---

## 三、FP8 E4M3 分块缩放量化：为什么 Per-Tensor 会翻车

在 Hopper（H100/H800）及更新架构的 GPU 上，FP8 Tensor Core 的峰值算力大约是 BF16 的 **2 倍**，显存占用和搬运带宽也直接减半。但 FP8 只有 **8 个比特**，它的两种主流格式各有偏重：
- **E4M3**（1 位符号、4 位指数、3 位尾数）：最大可表示有限值为 **448.0**，尾数精度更高，适合前向激活和权重；
- **E5M2**（1 位符号、5 位指数、2 位尾数）：动态范围更广（可达 57,344），但精度粗糙，早期常用于反向梯度。

### 3.1 先算三个数字：离群值如何毁掉 Per-Tensor 量化

FP8 E4M3 的最大正数是 `448.0`。如果整个矩阵（Per-Tensor）共用**一个**缩放因子 `s`，只要矩阵里混进了一个巨大的离群值（Outlier），其余所有正常数值就会被压到零附近。

用三个具体数字看一次典型现场：假设张量里绝大多数正常值是 `0.1` 和 `0.5`，但有一个激活通道突然冒出了离群值 `224.0`。
- 若用 **Per-Tensor** 量化：全局绝对最大值 `amax = 224.0`，缩放因子 `s = 448.0 / 224.0 = 2.0`。正常值 `0.1` 乘 `s` 后等于 `0.2`，而 FP8 E4M3 在该区间的量化步长非常粗，甚至 `0.005` 这种小梯度信号乘完 `2.0` 后直接下溢归零，大量细节信息丢失！
- 若用 **Block-wise 分块量化**（激活按 `1 × 128` 瓦片、权重按 `128 × 128` 块各自独立计算 `amax` 和缩放因子）：离群值 `224.0` 只会影响它所在的那个小块（缩放因子 `s_outlier = 448.0 / 224.0 = 2.0`）；其余不含离群值的正常块（假设块内最大值为 `1.0`）就能独享 `s_normal = 448.0 / 1.0 = 448.0` 的高精度比例尺，**误差瞬间下降两个数量级**。

推广到一般形式，对任一块 $T$（激活为 $1 \times 128$ 行块，权重为 $128 \times 128$ 矩阵块），量化与反量化缩放为：

$$
s_T = \frac{\max_{x \in T} |x|}{Q_{\max}}, \qquad \hat{x} = \operatorname{round}_{\text{FP8}}\!\left(\frac{x}{s_T}\right), \qquad \tilde{x} = s_T \cdot \hat{x}
$$

其中对于 E4M3，$Q_{\max} = 448.0$。在矩阵乘法 $\mathbf{C} = \mathbf{A}\mathbf{B}^{\top}$ 内部，由于硬件 Tensor Core 内部以低精度乘加，如果累加太长会带来舍入漂移，DeepSeek-V3 的工程方案是**每累积满 128 个元素就提升（promote）到 FP32 累加器里，同时乘上对应块的反量化比例尺**：

$$
\mathbf{C}_{i,j} \leftarrow \mathbf{C}_{i,j}^{\text{FP32}} + s_{A,i,k} \cdot s_{B,j,k} \cdot \operatorname{MMA}_{\text{FP8}}\bigl(\hat{\mathbf{A}}_{i,k},\; \hat{\mathbf{B}}_{j,k}^{\top}\bigr)
$$

这种“**细粒度分块缩放 + FP32 周期性提升累加**”的组合，让 FP8 混合精度训练在千亿级规模上能贴近 BF16 的损失曲线，彻底摆脱了对易碎的 E5M2 动态范围妥协。注意：并不是所有张量都能放进 FP8——词嵌入、LM Head、RMSNorm 权重、MoE 门控路由分数以及优化器主权重（Master Weights）和动量，依然要稳稳保留在 **BF16 或 FP32** 里。

---

## 四、DualPipe、DeepEP 与 DeepGEMM：把通信与气泡藏进计算里

当模型大到单机装不下，必须跨越成百上千张 GPU 做流水线并行（PP）和专家并行（EP）时，真正的性能瓶颈往往不再是 GPU 算得不够快，而是**大量时间浪费在“等数据”和“等通信”上**。DeepSeek 开源的三套底层基础设施正好分别对应这三个瓶颈。

![DualPipe 双向流水线、DeepEP 全互联通信与 DeepGEMM 架构示意图](/images/v3-dualpipe-deepep-stack.svg)

### 4.1 DualPipe：双向流水线重叠，砍掉一半气泡

传统的 1F1B 流水线并行（Pipeline Parallelism）按单向顺序推进：前向从第 0 号流水阶段走到最后阶段，反向再倒着走回来。只要跨阶段传激活，就不可避免地产生大量**流水线气泡（Pipeline Bubbles）**，而且前向计算和反向通信很难互相掩盖。

**DualPipe** 的做法是从流水线的**两端同时注入微批次（Micro-batch）**：一个流从头向尾跑（正方向），另一个流从尾向头跑（反方向）。它把一个微批次拆成四个可独立调度的细分阶段：**注意力计算（Attention）**、**分发通信（Dispatch）**、**MLP/MoE 计算（MLP）** 和 **汇总通信（Combine）**。

通过精确错位编排，当某张卡的 Tensor Core 正在做前向 `Attention` 时，它的 NVLink / IB 网卡同时在后台跑另一个微批次的 `All-to-All` 通信；当它在算反向权重梯度（`B_w`）时，另一个方向的前向通信也已经在并行流动。结果是：
1. **流水线气泡比传统 1F1B 大幅压缩**（理论稳态气泡降低约一半）；
2. **跨节点 MoE 通信几乎完全被计算掩盖**，即便在没有顶配 NVLink 全互联的跨机集群上也能保持极高的有效算力利用率（MFU）。

代价是**权重内存占用翻倍**（因为需要同时驻留对称位置的流水线参数份数），但在显存相对充裕、互联带宽昂贵的大规模 EP 训练中，这是一笔非常划算的交换。

### 4.2 DeepEP：为 MoE 定制的低延迟 All-to-All 通信库

MoE 训练和推理最核心的通信原语是 **All-to-All（Dispatch 与 Combine）**：把不同卡上的词元按路由器下标发送到对应的专家卡，算完再按原路径送回来。通用的 NCCL 集合通信库并没有针对“高稀疏度 + 不均匀负载 + FP8 载荷”做极致优化。

**DeepEP** 提供了两条针对性极强的内核路径：
- **高吞吐训练 / Prefill 内核**：充分榨干节点内 NVLink 和节点间 RDMA/InfiniBand 带宽，直接传输 FP8 载荷与缩放因子，减少一半通信字节数；
- **极低延迟推理 Decode 内核**：在纯解码阶段，每次通信包非常小（可能只有几十个词元），瓶颈是**启动延迟（Latency）而不是带宽**。DeepEP 通过纯异步 **IBGDA（InfiniBand GPUDirect Async）** 允许 GPU 线程直接往网卡提交 RDMA 队列指令，**彻底绕开 CPU 代理转发的开销**，同时提供基于 Hook 的通信-计算重叠机制，不额外占用宝贵的 SM 计算单元。

### 4.3 DeepGEMM：极简、JIT 编译的 FP8 分块矩阵乘库

前面提到的 `1×128` × `128×128` 分块 FP8 缩放计算，如果直接套用通用 cuBLAS 接口，往往难以把“周期性 FP32 累加 + 分组 MoE 连续/掩码布局”融合到极致。

**DeepGEMM** 的设计哲学非常克制：
- **轻量运行时 JIT 编译**：整个核心内核代码只有数百行 CUDA/PTX，不需要漫长的预先模板实例化编译，而是在运行时根据实际矩阵形状现场编译出最优指令；
- **原生支持 Dense GEMM 与 MoE Grouped GEMM**：包括连续分组（Contiguous）和掩码分组（Masked，非常适合 DeepEP 低延迟路径），把 FP8 分块反量化与 FP32 累加紧密排进 Hopper Tensor Core 的异步流水（TMA + WGMMA）里；
- **精细 Warp 调度**：通过不对齐传统 2 的幂次块尺寸的微调，进一步压榨 SM 占用率和寄存器利用率。

---

## 动手练习

1. **手算并对比 Chinchilla 算力预算**：编写一段 10 行 Python 脚本，分别计算参数量 `N = 125M, 1B, 7B` 在 `D = 20N` 下的总 FLOPs，再对比在 `D = 200N` 过训练下的总 FLOPs 增长倍数。如果单张 GPU 实测有效算力为 `150 TFLOPs/s`，估算各自需要的单卡时长（小时）。
2. **模拟梯度累积等价性**：构造一个简单的 2 层线性模型和 32 条随机样本。分别用（A）一次前向 `batch = 32` 和（B）4 次微步累积 `micro_batch = 8, accum_steps = 4`（注意损失除以 `accum_steps`）计算梯度，断言两组参数梯度的最大绝对误差小于 `1e-5`。再去掉 `/ accum_steps` 重跑一次，观察误差放大了多少倍。
3. **验证原子检查点抗中断能力**：运行本章的 `save_checkpoint_atomic` 保存一个包含 `model` 和 `optimizer` 状态的 `.pt` 文件。在保存前先人为在临时文件里写入半截字节，验证目标文件 `latest.pt` 是否依然能被 `load_checkpoint` 完整读取且参数误差为 `0.0`。
4. **量化误差对照实验**：生成一个 `128 × 128` 的正态随机矩阵，并在第 `(0, 0)` 个元素处注入一个离群值 `200.0`。分别实现 **Per-Tensor** 和 **`1 × 128` 行分块** 的模拟 FP8 E4M3 量化（按 448 上限缩放并模拟 3 位尾数舍入），打印两者的均方误差（MSE）与最大相对误差，直观感受分块量化的保真度差异。
