# 03 现代 Transformer、MLA 低秩压缩与百万上下文稀疏注意力

2017 年的原始 Transformer 骨架在今天依然清晰可辨，但真正跑在前沿集群上的大语言模型，几乎把里面的每一个零件都重新打磨过一遍。归一化从 LayerNorm 换成了更省访存的 RMSNorm，前馈网络从 ReLU/GELU 换成了带门控的 SwiGLU，绝对位置编码换成了支持外推的 RoPE 与 YaRN。而在决定长上下文生死线的注意力层，行业则走过了一条非常连贯的演进路线：从标准多头注意力（MHA），到压低 KV Cache 的 GQA 与 **MLA（Multi-head Latent Attention）**，再到 **DeepSeek-V3.2 的 DSA（DeepSeek Sparse Attention）**，以及 2026 年 **DeepSeek-V4 / V4.1-Flash** 的 **CSA / HCA 混合稀疏注意力与非对称因果编解码器（Asymmetric Causal Encoder-Decoder）**。

这一章我们把这两层演进拆开讲透：前半部分稳扎稳打实现现代 Transformer 的核心组件，后半部分结合具体显存与算力账本，把 MLA、DSA Lightning Indexer 以及 CSA/HCA 非对称架构的取舍全部算清楚。

---

## RMSNorm、SwiGLU 与 RoPE + YaRN

### RMSNorm：去掉减均值，只保留均方根缩放

在传统 LayerNorm 里，我们既要减均值又要除标准差。研究发现，Transformer 残差分支对“重新中心化（re-centering）”并不敏感，真正起稳定作用的是“重新缩放（re-scaling）”。**RMSNorm** 去掉了减均值操作，也不再需要偏置参数 $\beta$，少了一遍规约统计和一次内存写回。

先看三个数字：设某一个 token 的隐藏向量 $x = [3.0, 4.0, 0.0]$，缩放参数 $\gamma = [1.0, 1.0, 1.0]$，$\epsilon = 0$。平方平均是 $(9 + 16 + 0)/3 = 25/3 \approx 8.333$，均方根 $\text{RMS}(x) = \sqrt{8.333} \approx 2.887$，归一化后得到 $[1.039, 1.386, 0.0]$。

$$\text{RMSNorm}(x) = \frac{x}{\sqrt{\frac{1}{d}\sum_{i=1}^{d} x_i^2 + \epsilon}} \odot \gamma$$

### SwiGLU：带门控的前馈网络

标准 FFN 只有两层线性变换：`W_2 * GELU(W_1 * x)`。**SwiGLU** 引入了一个平行的门控分支，用 `SiLU` 激活后的门控向量逐元素乘在信息分支上：

$$\text{SwiGLU}(x) = \big(\text{SiLU}(x W_{\text{gate}}) \odot (x W_{\text{up}})\big) W_{\text{down}}$$

其中 $\text{SiLU}(u) = u \cdot \sigma(u)$。先用三个数字看一次门控的效果：假设某个通道上信息分支算出 $x W_{\text{up}} = [2.0, -4.0, 5.0]$，门控分支经过 SiLU 后给出 $[1.0, 0.0, 0.5]$，逐元素相乘得到 $[2.0, 0.0, 2.5]$——第二通道被平滑关断，第三通道被半开保留。

因为多了第三块矩阵 $W_{\text{gate}}$，为了保持总参数量和计算量与原始 $4d$ 中间层持平，工程上把中间隐藏维度从 $4d$ 缩到大约 $\frac{8}{3}d$（再向上取整到 64 或 256 的倍数，以对齐 GPU Tensor Core 的分块效率）。

### RoPE 与 YaRN：把相对位置编进复平面旋转

绝对位置编码直接加在词嵌入上，到了训练长度之外就容易崩溃。**RoPE（Rotary Position Embedding）** 把 $Q$ 和 $K$ 向量的每两个相邻维度看作一个二维平面上的复数点，第 $m$ 个 token 的向量旋转角度 $m \theta_j$，其中各频率维度呈几何衰减：

$$\theta_j = b^{-2j / d_{\text{head}}}, \qquad b = 10000 \text{（长上下文常扩至 } 5\times 10^5 \sim 10^6\text{）}$$

先用三个数字核对最核心的“相对位置不变性”：假设平面上有一对二维向量 $q$ 和 $k$，如果把 $q$ 逆时针旋转 $m = 3$ 个单位角（比如 $30^\circ$），把 $k$ 逆时针旋转 $n = 1$ 个单位角（$10^\circ$），那么它们的点积只取决于夹角变化，而夹角变化恰好是 $(m - n) = 3 - 1 = 2$ 个单位角（$20^\circ$）。也就是说：

$$\langle R_m q, R_n k \rangle = q^\top R_{n - m} k$$

注意一个关键事实：RoPE 只作用在 $Q$ 和 $K$ 上，不作用在 $V$ 上。

当我们要把在短窗口（比如 `4k`）上预训练好的模型外推到长窗口（比如 `64k` 或 `128k`）时，不同频率分量的表现截然不同：

- **高频维度**（波长很短，转得很快）：在短短几百个 token 内已经转过很多圈，强行按比例拉长（Linear PI）会把相邻 token 的局部位置辨别力压糊；
- **低频维度**（波长极长，在 `4k` 里可能连半圈都没转完）：直接外推会遇到从未见过的角度区域，导致注意力分布失控。

**YaRN（Yet another RoPE extensioN）** 的思路叫做 NTK-by-parts：对高频维度保持不缩放，对低频维度按扩展倍数 $s = L_{\text{new}} / L_{\text{orig}}$ 做插值缩放，中间频段平滑过渡，同时给注意力 logit 乘上一个微小的温度修正系数（$\sqrt{t} \approx 0.1 \ln s + 1$），弥补长上下文中注意力熵的变化。

---

## 因果自注意力与 KV Cache 的显存墙

标准多头因果自注意力（Causal Multi-Head Attention）在位置 $t$ 计算输出时，只允许看到 $1 \dots t$ 的键和值：

$$\text{Attention}(Q, K, V) = \text{softmax}\left(\frac{Q K^\top}{\sqrt{d_k}} + M_{\text{causal}}\right) V$$

先用三个数字看缩放因子 $\sqrt{d_k}$ 的必要性：如果 $d_k = 64$，且 $q, k$ 各维度均值为 $0$、方差为 $1$，那么未缩放的点积 $q^\top k$ 的方差就是 $64$（标准差 $8$）。三个随机点积很可能出现 `[12.0, -4.0, 2.0]`，送进 softmax 后最大项权重直接逼近 $1.0$，梯度趋近于 $0$。除以 $\sqrt{64} = 8$ 后，方差重新回到 $1.0$，梯度保持健康。

在推理阶段（Decode），为了不每生成一个新 token 就重算前面所有 token 的 $K$ 和 $V$，系统会把每层历史的 $K$ 和 $V$ 缓存在显存里，也就是 **KV Cache**。算一笔具体的显存账：假设一个模型有 $L = 60$ 层，$n_h = 64$ 个头，$d_h = 128$，用 FP16（2 字节）存 $K$ 和 $V$，那么**单个 token** 的 KV Cache 占用为：

$$2 \times 60 \times 64 \times 128 \times 2\text{ B} \approx 1.97\text{ MB / token}$$

如果并发请求有 16 个，上下文长度是 `32k` token，光 KV Cache 就会吃掉接近 **1 TB** 显存。这就是过去几年注意力架构演进的核心驱动力——不是为了显得花哨，而是为了活下来。

GQA（Grouped-Query Attention）通过让多个 Q 头共享同一组 KV 头（例如 64 个 Q 头配 8 个 KV 头），直接把 KV Cache 压缩到了原来的 $1/8$。但它付出的代价是硬性削减了 KV 的通道容量。

---

## MLA：低秩潜在 KV 压缩与解耦 RoPE

DeepSeek-V2 / V3 提出的 **MLA（Multi-head Latent Attention）** 给出了一套更巧妙的方案：不再直接缓存庞大的多头 $K$ 和 $V$，而是先把当前 token 的隐藏状态 $h_t$ **下投影**到一个低维的潜在向量（latent vector）$c_t^{KV} \in \mathbb{R}^{d_c}$（典型取值 $d_c = 512$，远小于 $n_h d_h$），**推理时只缓存这个极小的潜在向量**。

$$c_t^{KV} = W^{DKV} h_t, \qquad K_t^C = W^{UK} c_t^{KV}, \qquad V_t^C = W^{UV} c_t^{KV}$$

先用三个数字算压缩比：假设单头维度 $d_h = 128$，头数 $n_h = 64$，原始每 token 的 $K$ 和 $V$ 加起来是 $2 \times 64 \times 128 = 16{,}384$ 个数；而低秩潜在维度取 $d_c = 512$，只需存 $512$ 个数，**理论压缩比达到 $32\times$**（加上下面要讲的解耦 RoPE 键，也有约 $28\times$）。

### 矩阵吸收（Weight Absorption）：为什么不用在推理时真解压

初看 MLA 可能会疑惑：“如果推理时每次还要把 $c_t^{KV}$ 乘上 $W^{UK}$ 还原出庞大的 $K_t^C$，计算和显存带宽不又回去了吗？”

MLA 真正的精妙之处在于**线性变换可以结合（矩阵吸收）**：在计算 $Q_t^\top K_j^C$ 时，

$$(Q_t^C)^\top \big(W^{UK} c_j^{KV}\big) = \big((W^{UK})^\top Q_t^C\big)^\top c_j^{KV}$$

我们不需要把历史上成千上万个缓存的 $c_j^{KV}$ 解压还原成 $K_j^C$，而只需要把投影矩阵 $W^{UK}$ 提前吸收进**当前这一个新 token** 的查询向量 $Q_t^C$ 里，然后直接拿它和极短的潜在缓存 $c_j^{KV}$ 做点积。输出侧的 $W^{UV}$ 同理，可以直接吸收进输出投影矩阵 $W^O$ 里。

### 为什么必须使用解耦 RoPE（Decoupled RoPE）

矩阵吸收有一个严格的前提：在 $Q_t^C$ 和 $c_j^{KV}$ 之间不能夹着一个**随位置 $j$ 变化**的旋转矩阵 $R_j$。如果强行把 RoPE 施加在 $K_j^C = W^{UK} c_j^{KV}$ 上，那么 $R_j$ 就夹在了 $(W^{UK})^\top$ 和 $c_j^{KV}$ 中间，吸收立刻失效。

MLA 的解法非常干净：**把键拆成两段**：

- 一段是不带位置编码的内容键 $k_t^C$，走低秩压缩与矩阵吸收；
- 另一段是专门承载相对位置的极小共享键 $k_t^R \in \mathbb{R}^{d_R}$（典型 $d_R = 64$，**所有头共享一份**），单独施加 RoPE 后直接缓存；查询侧也对应拼接一段 $q_t^R = \text{RoPE}(W^{QR} c_t^Q)$。

![MLA 低秩潜在 KV 压缩、解耦 RoPE 与矩阵吸收结构图](/images/v3-mla-kv-compression.svg)

最终注意力 logit 就是这两段内积之和：$(q_t^C)^\top k_j^C + (q_t^R)^\top k_j^R$。每 token 的 KV Cache 总量只是 $d_c + d_R$（例如 $512 + 64 = 576$ 个标量），既保留了完整多头的表达能力，又把 KV Cache 压到了比激进 GQA 还要低得多的水平。

---

## DeepSeek-V3.2 DSA：用 Lightning Indexer 实现动态稀疏注意力

MLA 解决了**显存（KV Cache 容量）**问题，但并没有改变另一个随长度二次增长的开销：当上下文拉长到 `128k` 甚至 `1M` 时，当前查询向量依然要和前面所有 token 的潜在向量计算注意力权重。也就是说，**计算复杂度仍然是 $O(L^2)$**。

2025 年底发布的 **DeepSeek-V3.2**（论文 `arXiv:2512.02556`）在 MLA 之上引入了 **DSA（DeepSeek Sparse Attention）**，把长上下文注意力从“每步扫描全部历史”变成了“先极速筛选最相关的 top-k 个历史 token，再对这 k 个 token 跑完整注意力”。

DSA 的核心部件叫 **Lightning Indexer（闪电索引器）**。它由三步组成：

1. **轻量级打分**：对当前查询 $t$ 与每个历史位置 $s \le t$，使用一组极低维、且可走 FP8/BF16 高吞吐算子的索引头 $q_{t,j}^I, k_s^I$ 计算粗粒度相关性得分。得分函数采用 ReLU 而不是 softmax（避免昂贵的全局归一化，且天然产生稀疏性），再按权重 $w_{t,j}^I$ 求和：

$$I_{t,s} = \sum_{j=1}^{H^I} w_{t,j}^I \cdot \text{ReLU}\!\left(q_{t,j}^I \cdot k_s^I\right)$$

先看三个数字：假设只有 2 个索引头，权重 $w = [0.6, 0.4]$，某历史 token 的两头点积分别为 $[2.0, -1.0]$。经过 ReLU 后变成 $[2.0, 0.0]$，加权得分 $I_{t,s} = 0.6 \times 2.0 + 0.4 \times 0.0 = 1.2$。

2. **Top-k 精细挑选**：在所有 $s \le t$ 的得分里只保留最大的 $k$ 个位置集合 $\mathcal{S}_t = \text{TopK}(I_{t, \cdot}, k)$（例如在 `128k` 上下文里只选 $k = 2048$ 个最相关的 token）。
3. **主注意力只在入选集合上执行**：MLA 主注意力只读取 $\mathcal{S}_t$ 对应的潜在向量 $c_s^{KV}$ 计算 softmax 与加权求和。这让主注意力的复杂度从 $O(L^2)$ 陡降至 $O(L \cdot k)$。

### 索引器怎么训练

因为 `TopK` 操作本身是离散不可导的，Lightning Indexer 并不能靠主损失直接反传。DeepSeek-V3.2 采用了**两阶段蒸馏对齐**：

- **密集预热（Dense Warm-up）**：冻结主干网络，先用完整密集注意力算出的注意力分布作为老师目标 $p_t$，用 KL 散度监督索引器输出分布：
  $$\mathcal{L}_{\text{idx}} = \sum_{t} D_{\text{KL}}\!\left(p_t \,\|\, \text{softmax}(I_{t,\cdot})\right)$$
- **稀疏联合微调（Sparse Training）**：切入真正的 top-k 稀疏模式，主网络继续优化语言建模损失，同时索引器只在其选中集合内部继续对齐主注意力的分布，避免错失关键召回 token。

---

## DeepSeek-V4 与 V4.1-Flash：CSA/HCA 混合注意力与非对称因果编解码器

把视野进一步推进到 2026 年，模型面对的 Agent 与代码库分析任务动辄要求处理 **100 万 token（1M）** 级别的输入，而且表现出鲜明的**重输入、轻输出**特征：读入几十万 token 的工程上下文（Prefill），只生成几百到几千 token 的修改建议或工具调用（Decode）。

传统的全层对称 Decoder-Only 架构在这个场景下撞上了双重瓶颈：Prefill 阶段要让整套深层网络把海量输入算一遍，同时每一层都要独立维护自己的 KV Cache 和稀疏索引。**DeepSeek-V4** 与 **V4.1-Flash** 引入了两项标志性的结构升级来正面破解这个问题。

### 1. CSA 与 HCA 百万上下文混合稀疏注意力

在 DeepSeek-V4 体系中，模型不再要求每一层都用同一种注意力模式，而是采用混合调度：

- **CSA（Compressed Sparse Attention）**：结合局部滑动窗口与动态稀疏索引，在保持局部语法与跨页精确检索能力的同时，压低长序列的注意力算力。
- **HCA（Heavily Compressed Attention）**：在部分历史区域或辅助层上执行更激进的压缩，进一步削减全局显存占用。

到了 **DeepSeek-V4.1-Flash**，这套机制进一步演化为 **CSA2**，加入了四项非常扎实的工程设计：

1. **静态层模式复用（Full / Reindex / Reuse）**：把不同注意力层静态划分为完整计算、重索引和复用三类模式，跨层共享主 KV 和索引器键，直接砍掉重复存储；
2. **层级稀疏索引器（Hierarchical Sparse Indexer）**：限制深层索引器的候选池规模，让更深层的索引成本不再随上下文长度线性暴涨；
3. **FP4 KV Cache**：对主 KV Cache 采用 4-bit 浮点量化存储，大幅压缩长上下文驻留显存；
4. **SWA 有界重放（Bounded Replay）**：不把滑动窗口注意力（SWA）的历史 KV 持久落盘，只在需要时重放最近一个窗口的 token 现场重建。

![DeepSeek-V3.2 DSA 闪电索引器与 DeepSeek-V4/V4.1-Flash CSA/HCA 非对称因果编解码器架构对比](/images/v3-dsa-csa-hca-hybrid.svg)

### 2. 非对称因果编解码器（Asymmetric Causal Encoder-Decoder）

从 GPT-1 到 DeepSeek-V3，几乎所有主流前沿大模型都是对称的 Decoder-Only：输入和输出经过完全相同的一摞层。**DeepSeek-V4.1-Flash** 打破了这个惯例，把 40 层 MoE 网络切分成 **20 层因果编码器（Causal Encoder）+ 20 层解码器（Decoder）**，从而实现不对称的参数激活：

- **Prefill（读输入）阶段**：庞大的上下文只穿过前 20 层因果编码器，仅激活约 **8B** 参数，Prefill 算力开销接近腰斩；
- **全局 KV 投影**：解码器不再自己重算每一层的输入 KV Cache，而是直接从编码器最后一层输出的隐藏状态，通过各层独立的投影权重一次性映射出解码器的全局 KV Cache；
- **Decode（生成）阶段**：自回归吐出新 token 时再走完完整的编码器与解码器，激活参数达到 **16B**，保证复杂推理和代码生成的质量。

先用三个数字看它对 Agent 负载的收益：假设一次工具调用任务读入 $100{,}000$ token 的代码仓库，只生成 $500$ token 的补丁。对称架构里这 $100{,}000$ 个输入 token 必须全部穿过 40 层；非对称因果编解码器只让这 $100{,}000$ 个 token 穿过前 20 层编码器，再加上跨层共享与低比特 KV 缓存，最终把全局 KV Cache footprint 压缩到上一代的约 $1/4$ HBM 和 $1/8$ SSD 占用。

| 架构阶段 | KV Cache 主要策略 | 长上下文复杂度 | 核心工程权衡 |
| :--- | :--- | :--- | :--- |
| 标准 MHA | 全头完整存 $K, V$ | $O(L^2)$ | 表达最直接，但长序列最先爆显存 |
| GQA | 多 Q 头共享少量 KV 头 | $O(L^2)$ | 简单易部署，压缩倍数有限（通常 4~8×） |
| **MLA** | 低秩潜在向量 $c_t^{KV}$ + 共享解耦 RoPE | $O(L^2)$ | 矩阵吸收实现超高压缩比，保留多头容量 |
| **DSA (V3.2)** | MLA + Lightning Indexer Top-k | $O(L \cdot k)$ | 两阶段蒸馏训练索引器，大幅降低长文本算力 |
| **CSA/HCA + 非对称 CED (V4/V4.1-Flash)** | 跨层模式复用 + 层级索引 + FP4 KV + 编码器投影全局 KV | 近似线性 / 局部有界 | Prefill 与 Decode 解耦，专为百万上下文 Agent 负载优化 |

---

## 动手练习

1. **手写 MLA 压缩比计算器**：写一个 Python 函数，输入 `n_heads`、`d_head`、`d_c`、`d_rope`、`bytes_per_elem`，对比标准 MHA、8-group GQA 和 MLA 的每 token KV Cache 字节数，以及在 `context_len = 131072`、60 层时的总显存（GB）。
2. **验证矩阵吸收等价性**：在 PyTorch 里随机生成 `q_c`、`c_kv`、`w_uk`，分别用“先解压 `k_c = c_kv @ w_uk.T` 再算 `q_c @ k_c.T`”和“先吸收 `q_abs = q_c @ w_uk` 再算 `q_abs @ c_kv.T`”两种方式计算注意力 logits，验证两者最大绝对误差在浮点精度内（如 `< 1e-5`）。
3. **实现迷你 Lightning Indexer**：编写一个 20 行函数模拟 `I_{t,s} = sum_j w_j * ReLU(q_j · k_s)`，生成长度 `L=64` 的因果得分矩阵，掩蔽未来位置（`s > t`）后取出每个位置 `t` 的 `top-k`（`k=8`）索引，并核对没有越界访问任何未来位置。
4. **对比 RMSNorm 与 LayerNorm 耗时**：在本地设备（CPU/MPS/CUDA）上对形状为 `(16, 1024, 2048)` 的随机张量各跑 100 次 `RMSNorm` 与 `torch.nn.LayerNorm`，记录输出分布差异和平均延迟。
