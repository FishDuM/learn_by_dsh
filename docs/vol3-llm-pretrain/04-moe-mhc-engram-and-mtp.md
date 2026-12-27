# 04. 稀疏路由、流形残差、条件记忆与多词元预测：MoE、mHC、Engram 与 MTP

前面三章已经把一条现代解码器主干的基础骨架搭好了：从词元切分与嵌入映射，到带 RoPE 位置编码和 RMSNorm 的归一化层，再到低秩键值压缩注意力（MLA）与稀疏索引。真正决定一个万亿参数级模型能不能同时兼顾“总容量足够大”“单步激活算力足够低”“深层信号不爆炸”以及“静态知识不挤占推理算力”的，是挂在注意力层之外的四块关键拼图：**细粒度混合专家（DeepSeekMoE）**、**流形约束超连接（mHC，`arXiv:2512.24880`）**、**可扩展条件记忆（Engram，`arXiv:2601.07372`）**，以及**多词元预测头（MTP）**。

这一章我们沿着信号在单个 Transformer Block 里的真实流向，逐个拆解这四套机制的数学本质与工程实现。每引入一条公式之前，我们都会先用三个具体数字手工走一遍，再将其推广到通用张量维度，最后落到 `llm-from-scratch/src/llm_scratch/model.py` 的可运行代码结构中。

![mHC 流形约束超连接与 Sinkhorn-Knopp 双随机投影示意图](/images/v3-mhc-sinkhorn-knopp.svg)

---

## 一、细粒度 DeepSeekMoE 与无辅助损失动态偏置均衡

在稠密（Dense）Transformer 中，每一个词元（token）都要完整穿过整个前馈网络（FFN）。当模型参数量从 7B 推高到 671B 时，把所有参数都塞进同一块大 FFN，意味着每次生成单个词元都要做数十倍的矩阵乘法，训练和推理成本都会迅速失控。**混合专家（Mixture-of-Experts, MoE）** 的出发点很朴素：把一整块大 FFN 拆成很多个小专家，让一个轻量的路由器（Router）根据当前词元的隐状态，只挑出最相关的少数几个专家来计算。

### 1.1 为什么还要“细粒度切分 + 共享专家”

早期 MoE（如 GShard、Switch Transformer）通常只设 8 或 16 个与稠密 FFN 一样大的粗粒度专家，每次激活 Top-1 或 Top-2。这种设计有一个明显缺陷：**专业化程度低，且容易在多个专家之间重复学到通用语法知识**。

DeepSeekMoE 引入了两个结构性改动：
1. **细粒度专家切分（Fine-Grained Expert Segmentation）**：保持总参数量和单步激活参数量不变，把每个大专家的中间维度再缩小 `m` 倍（例如 `m = 4`），同时把专家总数和 Top-K 都放大 `m` 倍。组合空间从 $\binom{8}{2} = 28$ 种跃升到 $\binom{32}{8} = 10{,}518{,}300$ 种，不同词元可以按需拼出极细的专业能力组合。
2. **共享专家隔离（Shared Expert Isolation）**：永远固定拿出 `N_s` 个共享专家，无论路由器怎么打分，**每一个词元都会强制经过共享专家**。这样一来，像“标点接续”“主谓一致”“常见代码括号闭合”这类几乎所有词元都需要的通用能力会被稳定沉淀在共享专家里，剩下的 `N_r` 个路由专家（Routed Experts）就能腾出全部容量去记忆垂直领域的长尾特征。

### 1.2 先算三个数字：无辅助损失动态偏置均衡

MoE 训练里最经典的工程灾难叫**路由坍缩（Routing Collapse）**：在训练初期，如果专家 0 偶然得到稍高的梯度，它就学得更快、打分更高，于是路由器把越来越多的词元都塞给专家 0，最终 90% 的流量压在少数几张卡上，其他专家变成闲置参数。

传统做法是在主交叉熵损失里强行加一项**辅助均衡损失（Auxiliary Load-Balancing Loss）**。但这种做法有一个内在矛盾：辅助损失强迫路由器为了“流量均匀”而把某些词元推给**并不是最擅长**的专家，直接拉低了主任务的模型质量。

DeepSeek-V3 以及后续架构改用了**无辅助损失负载均衡（Auxiliary-Loss-Free Load Balancing）**：**在决定“选哪 Top-K 个专家”的索引阶段加入一个不可微的动态偏置 `b_i`，但在最终计算加权输出系数 `g_i` 时，依然使用原始、未经偏置污染的亲和度分数 `s_i`！**

用三个具体专家来看就非常清楚。假设某词元经过路由器投影与 `sigmoid` 激活后，对 3 个专家的原始亲和度分数是：
- `s = [0.72, 0.55, 0.48]`
- 假设当前专家 0 已经严重过载，统计到的动态偏置为 `b = [-0.20, +0.05, +0.10]`
- 若要求 `Top-K = 2`：
  1. **选人阶段（加偏置，仅用于排序取下标）**：`s + b = [0.52, 0.60, 0.58]`。原本排第一的专家 0 掉到了第三，本次被选中的 Top-2 下标变成 `{1, 2}`。
  2. **加权阶段（不加偏置，用原始分数归一化）**：只取出 `s_1 = 0.55` 和 `s_2 = 0.48`，归一化得到权重 `g_1 = 0.55 / (0.55 + 0.48) ≈ 0.534`，`g_2 = 0.48 / (0.55 + 0.48) ≈ 0.466`。

推广到一般形式，设第 $t$ 个词元的隐状态为 $\mathbf{u}_t$，第 $i$ 个路由专家的中心向量为 $\mathbf{e}_i$，亲和度分数、门控权重与专家输出分别为：

$$
s_{i,t} = \sigma\bigl(\mathbf{u}_t^{\top}\mathbf{e}_i\bigr)
$$

$$
g'_{i,t} = \begin{cases} s_{i,t}, & s_{i,t} + b_i \in \operatorname{TopK}\bigl(\{s_{j,t} + b_j\}_{j=1}^{N_r}, K_r\bigr) \\ 0, & \text{otherwise} \end{cases}
$$

$$
g_{i,t} = \frac{g'_{i,t}}{\sum_{j=1}^{N_r} g'_{j,t}}, \qquad \mathbf{h}'_t = \mathbf{u}_t + \sum_{i=1}^{N_s} \operatorname{FFN}^{(s)}_i(\mathbf{u}_t) + \sum_{i=1}^{N_r} g_{i,t} \operatorname{FFN}^{(r)}_i(\mathbf{u}_t)
$$

而在每个训练步结束时，我们不通过反向传播去改 `b_i`，而是根据当前批次（batch）里各个专家的实际负载计数 $c_i$ 与平均负载 $\bar{c} = \frac{1}{N_r}\sum_{j=1}^{N_r} c_j$ 做一次极简单的符号更新：

$$
b_i \leftarrow b_i + \gamma \cdot \operatorname{sign}(\bar{c} - c_i)
$$

沿用刚才的 3 个专家举例：如果本步总路由次数是 30，理想均值 $\bar{c} = 10$，而实际负载是 $c = [18, 7, 5]$，更新步长 $\gamma = 0.001$。那么过载的专家 0 偏置减 `0.001`，欠载的专家 1 和专家 2 偏置各加 `0.001`。**注意这个更新是纯标量符号运算，完全切断了与主梯度图的耦合**——梯度下降只负责把主语言建模误差降到最低，偏置 `b_i` 只负责在长周期上把流量抚平。

在工程上还有两个细节值得留意：
- **偏置钳位与初始化**：`b_i` 通常初始化为 0，必要时加上合理的上下界或小 `γ`（例如 `1e-3` 到 `1e-2`），避免训练后期某个偏置震荡得过于剧烈。
- **组受限路由（Device-Limited Routing）**：当专家分散在多台物理机器上时，先按节点分组取组内 Top-2 分数之和，只允许词元发往得分最高的 `M` 个节点，从拓扑上直接封死跨机通信爆炸的可能。

---

## 二、mHC（流形约束超连接）：把残差流稳稳锁在 Birkhoff 多胞体上

经典的 Pre-Norm 残差连接已经沿用了近十年：

$$
\mathbf{x}_{l+1} = \mathbf{x}_l + \mathcal{F}(\mathbf{x}_l, \mathbf{W}_l)
$$

它的稳定性来自一个极强的几何性质——**恒等映射（Identity Mapping）**：无论堆叠 32 层还是 128 层，反向传播时梯度总有一条乘数严格等于 1 的直达高速路穿过 $\mathbf{x}_l$。但也正因为宽度只有 1 条残差流（维度 `C`），层与层之间的信息混合能力是受限的。

### 2.1 从 Hyper-Connections 到无约束崩溃

近年来提出的**超连接（Hyper-Connections, HC）**把单条宽度为 `C` 的残差流扩展成 `n` 条并行流（通常 `n = 4`），也就是把每一层的隐藏状态从 $\mathbb{R}^{C}$ 扩大成 $\mathbb{R}^{n \times C}$，并用三个可学习矩阵来控制读写与跨流混合：
- `H_pre`（形状 `1 × n`）：从 `n` 条流里加权读出，聚合成维度 `C` 送进注意力/FFN 子层 $\mathcal{F}$；
- `H_post`（形状 `1 × n`）：把子层输出散射写回 `n` 条流；
- `H_res`（形状 `n × n`）：**直接对 `n` 条残差流本身做线性混合**。

问题恰好出在 `H_res` 上。假设你把 60 层的 `H_res` 连乘起来：$\prod_{l=1}^{60} H_{\text{res}}^{(l)}$。哪怕单层矩阵的最大奇异值只比 1 大了一点点——比如 1.05——连乘 60 次之后：

$$
1.05^{60} \approx 18.68
$$

如果某一层是 1.15，60 层后就是 $1.15^{60} \approx 4{,}384$；反过来，如果是 0.90，60 层后就是 $0.90^{60} \approx 0.0018$。在千亿模型上，**无约束的 `H_res` 会让前向激活范数和反向梯度范数在几十层内出现剧烈发散或坍缩**，这正是 `arXiv:2512.24880` 指出原生 HC 难以大规模稳定训练的根源。

### 2.2 先算三个数字：Sinkhorn-Knopp 双随机投影

**mHC（Manifold-Constrained Hyper-Connections，流形约束超连接）** 的核心想法极具几何美感：既然任意矩阵连乘会爆炸，那就**强行把残差混合矩阵 `H_res` 投影到双随机矩阵（Doubly Stochastic Matrix）流形上**——这个集合在数学上被称为 **Birkhoff 多胞体（Birkhoff Polytope）** $\mathcal{B}_n$：

$$
\mathcal{B}_n = \left\{ \mathbf{M} \in \mathbb{R}^{n \times n} \;\middle|\; M_{ij} \ge 0,\; \sum_{j=1}^n M_{ij} = 1,\; \sum_{i=1}^n M_{ij} = 1 \right\}
$$

为什么这个约束能一劳永逸地保住深层稳定性？因为双随机矩阵同时满足三个极好的性质：
1. **范数不膨胀（谱范数 $\le 1$）**：任何双随机矩阵都是置换矩阵的凸组合，它作用在向量上相当于做**凸加权平均**，绝对不会把信号总能量放大；
2. **对乘法封闭**：两个双随机矩阵相乘，结果**依然是一个双随机矩阵**。哪怕连乘 100 层，最终的复合转移矩阵仍然老老实实躺在 $\mathcal{B}_n$ 里，既不会爆炸，也不会因为符号正负抵消而发散；
3. **跨流信息守恒**：每行之和为 1，意味着目标流的每个新状态都是源流状态的凸组合；每列之和为 1，意味着每条源流的总贡献度恒定为 1，不会有任何一条流在深层里被悄无声息地饿死。

如何把网络预测出的任意实数打分矩阵 $\tilde{\mathbf{H}}_{\text{res}}$ 变成双随机矩阵？用经典的 **Sinkhorn-Knopp 迭代算法**。先用三个具体数字组成的 `2 × 2` 小例子走一遍（假设 `n = 2`）：

取原始logits经过 `exp` 后的正矩阵 $\mathbf{M}^{(0)}$：
- 初始矩阵：第一行 `[2.0, 1.0]`，第二行 `[1.0, 3.0]`。
  - 当前行和分别为 `3.0` 和 `4.0`；列和分别为 `3.0` 和 `4.0`。
- **第 1 步（行归一化）**：每行除以各自的行和，得到第一行 `[0.667, 0.333]`，第二行 `[0.250, 0.750]`。
  - 此时行和精确等于 `[1.0, 1.0]`，但列和变成 `[0.917, 1.083]`，还差一点。
- **第 2 步（列归一化）**：每列除以各自的列和，得到第一行 `[0.727, 0.308]`，第二行 `[0.273, 0.692]`。
  - 此时列和精确等于 `[1.0, 1.0]`，行和变成 `[1.035, 0.965]`，误差从 0.083 骤降到 0.035！
- 只需要继续交替归一化几步（实践中通常 `t_max = 20` 步，甚至 `10 ~ 20` 步即可收敛到 float32 精度），行和与列和就会同时收敛到 `1.000`。

推广到一般形式，mHC 对第 $l$ 层的残差流更新如下：

$$
\mathbf{H}_{\text{pre}}^{(l)} = \sigma\bigl(\tilde{\mathbf{H}}_{\text{pre}}^{(l)}\bigr), \qquad \mathbf{H}_{\text{post}}^{(l)} = 2\sigma\bigl(\tilde{\mathbf{H}}_{\text{post}}^{(l)}\bigr)
$$

$$
\mathbf{H}_{\text{res}}^{(l)} = \operatorname{SinkhornKnopp}\Bigl(\exp\bigl(\tilde{\mathbf{H}}_{\text{res}}^{(l)}\bigr)\Bigr)
$$

$$
\mathbf{x}_{l+1} = \mathbf{H}_{\text{res}}^{(l)} \mathbf{x}_l + \mathbf{H}_{\text{post}}^{(l)\top} \mathcal{F}\bigl(\mathbf{H}_{\text{pre}}^{(l)} \mathbf{x}_l, \mathbf{W}_l\bigr)
$$

这里还有一个很值得琢磨的细节：**为什么 `H_post` 前面要乘 `2`？** 因为 `sigmoid` 的值域是 `(0, 1)`，均值在 `0.5` 左右。乘以 `2` 后值域变为 `(0, 2)`，默认初始化零点处刚好对应缩放因子 `1.0`，这样写回每条流时不会因为无意的 `0.5` 衰减而抑制残差分支的学习效率。

在工程实现中，直接用普通 PyTorch 算子跑 `n = 4` 的 mHC 会有不少显存带宽开销（因为要把 `n` 倍宽度的隐藏状态反复搬进搬出 HBM）。论文给出的配套系统优化包括：
- **算子融合（Kernel Fusion）**：把 RMSNorm、动态投影参数计算、Sinkhorn-Knopp 迭代以及残差加权写回尽可能融合在少量 GPU Kernel 里，把中间 `4 × C` 缓冲留在片上 SRAM；
- **选择性重计算（Recomputation）**：反向传播时不长期缓存每一层 `n` 条流的中间展开状态，而是在需要时以极低代价重算；
- **DualPipe 通信重叠**：在流水线并行下，把跨流混合的计算尽量藏在阶段间点对点通信（P2P）的等待窗口里。

---

## 三、Engram（可扩展条件记忆）：用 `O(1)` 哈希查表解放推理算力

MoE 解决了“计算稀疏化”问题，让模型可以用更少的 FLOPs 激活更大的容量。但在真实语言建模任务里，我们很快会撞上第二个结构性浪费：**Transformer 的每一层都在用昂贵的自注意力和前馈网络，反复“现场推导”本质上纯属静态查表的东西**。

想想看，当模型看到 `"戴高乐"` 后面大概率跟 `"机场"`、`"HTTP 404 Not"` 后面跟着 `"Found"`、`"import torch.nn as"` 后面跟着 `"nn"` 时，这些局部固定搭配其实根本不需要 20 层注意力去推理因果关系，它更像一本词典里可以直接翻到的静态词条。**Engram（Conditional Memory via Scalable Lookup，`arXiv:2601.07372`）** 正是把“静态记忆”和“动态计算”从架构层面解耦出来。

![Engram 条件记忆 O(1) 多头 N-gram 查表与 U 型稀疏分配律示意图](/images/v3-engram-conditional-memory.svg)

### 3.1 先算三个数字：多头 N-gram 哈希查表与压缩词表

直接为所有 2-gram、3-gram 建一张完整嵌入表在数学上是不可能的：如果词表大小 $V = 128{,}000$，那么光 2-gram 组合就有 $V^2 \approx 1.6 \times 10^{10}$ 种，3-gram 更是高达 $2 \times 10^{15}$ 种。Engram 用了三步工程设计把它变成真正可落地的 $O(1)$ 查表：

1. **词元规范化压缩（Tokenizer Compression）**：很多词元在表面字节不同，但语义等价（例如 `"Apple"`、`" apple"`、`"APPLE"`）。先构建一个离线映射表，把规范化后等价的词元折算到同一规范 ID 上，通常能把有效词表规模压缩约 23%。
2. **多头质数哈希（Multi-Head Hashing）**：对每个 n-gram 后缀窗口，不用单张巨大表，而是并行使用 `K` 个独立的哈希头（`K` 张规模为互异大质数 $P_{n,k}$ 的小表），用简单的乘法异或（Multiplicative-XOR）哈希把历史 `n` 个规范词元映射到桶索引。不同头各自独立取模，单头即使偶发碰撞，多头拼接后碰撞概率也会指数级下降。
3. **上下文感知门控（Context-Aware Gating）**：查出来的静态记忆向量 $\mathbf{e}_t$ 不能盲目加进主干，因为一词多义和反语会造成哈希或语境误触发！必须让当前隐状态 $\mathbf{h}_t$ 当“查询向量（Query）”，和静态记忆经过投影的 Key 做点积门控，再通过轻量深度卷积（Depthwise Causal Conv）融合局部语境。

用三个具体数字走一遍 2-gram 多头哈希。假设当前位置 `t` 及其前一个词元的规范 ID 分别是 `x_{t-1} = 15`、`x_t = 42`，哈希乘数 `a = 131`，当前头的质数表长 `P = 17`：
- 第 1 步（加权异或混合）：`(15 * 131) ^ 42 = 1965 ^ 42 = 1991`
- 第 2 步（质数取模定位桶）：`1991 mod 17 = 2`
- 第 3 步（`O(1)` 查表取值与门控）：直接从该头嵌入表第 `2` 行取出向量 $\mathbf{e}_{t,1}$；假设当前隐状态 $\mathbf{h}_t$ 与投影后的记忆 $\mathbf{k}_t$ 做归一化点积得 `z = 1.2`，则门控值 $\alpha_t = \sigma(1.2) \approx 0.769$，只放行约 76.9% 的静态记忆进入主干。

推广到一般形式，设截至位置 $t$ 的 $n$-gram 后缀为 $g_{t,n} = (x'_{t-n+1}, \dots, x'_t)$，多头检索与门控融合写成：

$$
z_{t,n,k} = \varphi_{n,k}(g_{t,n}) \bmod P_{n,k}, \qquad \mathbf{e}_t = \operatorname*{Concat}_{n=2}^{N} \operatorname*{Concat}_{k=1}^{K} \mathbf{E}_{n,k}\bigl[z_{t,n,k}\bigr]
$$

$$
\mathbf{k}_t = \mathbf{W}_K \mathbf{e}_t, \qquad \mathbf{v}_t = \mathbf{W}_V \mathbf{e}_t
$$

$$
\alpha_t = \sigma\left(\frac{\operatorname{RMSNorm}(\mathbf{h}_t)^{\top}\operatorname{RMSNorm}(\mathbf{k}_t)}{\sqrt{d}}\right)
$$

$$
\tilde{\mathbf{v}}_t = \alpha_t \cdot \mathbf{v}_t, \qquad \mathbf{y}_t = \operatorname{SiLU}\Bigl(\operatorname{Conv1D}\bigl(\operatorname{RMSNorm}(\tilde{\mathbf{v}}_t)\bigr)\Bigr) + \tilde{\mathbf{v}}_t
$$

这里有一条极有工程价值的推论：**因为哈希索引只依赖输入的词元 ID，不依赖前面任何一层的隐藏状态**，推理时系统可以在 GPU 还在跑前几层计算的时候，**提前通过 PCIe 异步把需要的那几行 Engram 嵌入表从主机内存（DRAM）预取过来**。这意味着百亿参数级的静态记忆表几乎可以零算力代价地卸载到廉价的 CPU 内存中，而不是全都挤在昂贵的 GPU HBM 里。

### 3.2 U 型稀疏分配律（Sparsity Allocation Law）

一个自然而紧迫的架构问题是：**如果总参数预算固定（比如 30B 总参数、3B 激活参数），稀疏参数应该全给 MoE 路由专家，还是分一部分给 Engram 条件记忆？分多少最合适？**

定义分配比例 $\rho \in [0, 1]$ 为留给 MoE 计算专家的稀疏参数占比，则 $(1 - \rho)$ 就是留给 Engram 静态记忆的参数占比。`arXiv:2601.07372` 在大规模 iso-FLOPs 和 iso-parameter 实验中发现了一条非常清晰的 **U 型曲线**：
- 当 $\rho = 1$（纯 MoE，无 Engram）时，验证集损失偏高，因为路由专家被迫消耗容量去死记局部静态短语；
- 当 $\rho \to 0$（几乎全是 Engram，MoE 退化）时，验证集损失同样急剧恶化，因为查表无法完成多步逻辑组合、代码状态追踪和长程推理；
- 最优甜点稳稳落在中间区域（论文实验中大约 **75%～80% 预算给 MoE，20%～25% 预算给 Engram**）。

换句话说，**计算稀疏（MoE）与记忆稀疏（Engram）是互补的两种轴**，而不是替代关系。把 Engram 放在主干较靠前（以及适当间隔）的层里，相当于让浅层先用 $O(1)$ 查表消化掉大量固定搭配和实体别名，把宝贵的深层注意力深度留给真正的全局推理。

---

## 四、MTP（多词元预测）：一次前向榨出多份监督信号

传统自回归语言模型每走一步前向计算，只预测下一个词元 $x_{t+1}$，只拿到 1 份交叉熵梯度。这样做有两个遗憾：第一，训练数据的**监督信号密度**偏低，模型容易过于短视地只拟合紧挨着的下一个词；第二，推理时无法自然地与投机采样（Speculative Decoding）衔接。

**MTP（Multi-Token Prediction）** 的做法是在主干输出隐藏状态 $\mathbf{h}_t^{(0)}$ 之后，额外挂接 `D` 个串行预测模块（DeepSeek-V3 中 `D = 1`，即除了主头预测 `t+1` 外再多预测 `t+2`；教学代码里通常可以配置 `mtp_depth = 1` 或 `2`）。

用三个具体数字先算一遍总损失怎么加权。假设 `mtp_depth = 2`，主预测头的交叉熵损失是 `L_main = 2.40`，第 1 个 MTP 辅助头（预测 `t+2`）的损失是 `L_1 = 2.80`，第 2 个 MTP 辅助头（预测 `t+3`）的损失是 `L_2 = 3.10`，MTP 总权重系数设为 $\lambda_{\text{mtp}} = 0.30$：
- 辅助头平均损失：`(2.80 + 3.10) / 2 = 2.95`
- 加权后的总训练损失：`L_total = 2.40 + 0.30 * 2.95 = 3.285`

推广到一般形式，第 $k$ 个 MTP 模块（$k = 1, \dots, D$）先把上一层的隐藏状态 $\mathbf{h}_t^{(k-1)}$ 与真实词元 $x_{t+k}$ 的嵌入向量各自做 RMSNorm，拼接后经过线性投影降回维度 $d$，再送进一个轻量 Transformer Block 和**与主干共享权重**的输出头（LM Head）去预测 $x_{t+k+1}$：

$$
\mathbf{h}'^{(k)}_t = \mathbf{M}_k \bigl[\operatorname{RMSNorm}(\mathbf{h}_t^{(k-1)}) \;;\; \operatorname{RMSNorm}(\operatorname{Emb}(x_{t+k}))\bigr]
$$

$$
\mathbf{h}^{(k)}_t = \operatorname{TransformerBlock}_k\bigl(\mathbf{h}'^{(k)}_t\bigr), \qquad \mathbf{p}^{(k)}_{t+k+1} = \operatorname{Softmax}\bigl(\mathbf{W}_{\text{head}} \mathbf{h}^{(k)}_t\bigr)
$$

$$
\mathcal{L}_{\text{total}} = \mathcal{L}_{\text{main}} + \frac{\lambda_{\text{mtp}}}{D} \sum_{k=1}^{D} \mathcal{L}_{\text{CE}}\bigl(\mathbf{p}^{(k)}_{t+k+1},\; x_{t+k+1}\bigr)
$$

共享词嵌入表 $\operatorname{Emb}$ 和共享输出头 $\mathbf{W}_{\text{head}}$ 是非常关键的省显存设计：对于 `V = 128,000, d = 7,168` 的模型，一张独立词表矩阵就接近 1B 参数；共享之后，每个 MTP 模块只需要付出一个单层投影矩阵和一个轻量 Block 的极小参数开销。**而且推理部署时，MTP 模块可以按需直接丢弃，或者作为免费的原生草稿模型（Draft Model）用于投机解码，一次性验证多个候选词元。**

---

## 五、在 `llm-from-scratch/src/llm_scratch/model.py` 中的统一组装

把这四套机制放进同一个最小可运行 PyTorch 模型里，数据流非常干净清晰。下面是一份完整的核心组件参考实现，展示了如何在不依赖外部黑盒库的情况下，把 `DeepSeekMoE`、`SinkhornKnopp / mHC`、`EngramMemory` 与 `MTPHead` 串联进一个前向通路：

```python
import math
import torch
import torch.nn as nn
import torch.nn.functional as F


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = 1e-6):
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(dim))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        norm = x.float().pow(2).mean(dim=-1, keepdim=True)
        return (x.float() * torch.rsqrt(norm + self.eps)).type_as(x) * self.weight


class SwiGLU(nn.Module):
    def __init__(self, dim: int, hidden_dim: int):
        super().__init__()
        self.w1 = nn.Linear(dim, hidden_dim, bias=False)
        self.w2 = nn.Linear(hidden_dim, dim, bias=False)
        self.w3 = nn.Linear(dim, hidden_dim, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.w2(F.silu(self.w1(x)) * self.w3(x))


class DeepSeekMoE(nn.Module):
    def __init__(
        self,
        dim: int,
        expert_hidden: int,
        n_routed: int = 8,
        n_shared: int = 1,
        top_k: int = 2,
        bias_update_rate: float = 1e-3,
    ):
        super().__init__()
        self.n_routed = n_routed
        self.top_k = top_k
        self.bias_update_rate = bias_update_rate
        self.router = nn.Linear(dim, n_routed, bias=False)
        self.register_buffer("expert_bias", torch.zeros(n_routed))
        self.shared_experts = nn.ModuleList(
            [SwiGLU(dim, expert_hidden) for _ in range(n_shared)]
        )
        self.routed_experts = nn.ModuleList(
            [SwiGLU(dim, expert_hidden) for _ in range(n_routed)]
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        bsz, seqlen, dim = x.shape
        flat = x.reshape(-1, dim)

        # 原始亲和度分数用于加权，不混入负载均衡偏置
        raw_scores = torch.sigmoid(self.router(flat))
        routing_scores = raw_scores + self.expert_bias.unsqueeze(0)
        _, topk_idx = torch.topk(routing_scores, k=self.top_k, dim=-1)

        # 仅用原始分数归一化
        topk_raw = raw_scores.gather(dim=-1, index=topk_idx)
        topk_weights = topk_raw / (topk_raw.sum(dim=-1, keepdim=True) + 1e-9)

        out = torch.zeros_like(flat)
        for shared in self.shared_experts:
            out = out + shared(flat)

        counts = torch.zeros(self.n_routed, device=x.device, dtype=torch.float32)
        for i, expert in enumerate(self.routed_experts):
            mask = (topk_idx == i)
            token_hits, slot_hits = torch.where(mask)
            if token_hits.numel() == 0:
                continue
            counts[i] = float(token_hits.numel())
            expert_out = expert(flat[token_hits])
            w = topk_weights[token_hits, slot_hits].unsqueeze(-1)
            out.index_add_(0, token_hits, expert_out * w)

        if self.training:
            with torch.no_grad():
                mean_count = counts.mean()
                delta = self.bias_update_rate * torch.sign(mean_count - counts)
                self.expert_bias.add_(delta)

        return out.view(bsz, seqlen, dim)


def sinkhorn_knopp(logits: torch.Tensor, iters: int = 12, eps: float = 1e-8) -> torch.Tensor:
    """把实数矩阵通过 exp + 交替行列归一化投影到 Birkhoff 双随机多胞体。"""
    m = torch.exp(logits - logits.amax(dim=(-2, -1), keepdim=True))
    for _ in range(iters):
        m = m / (m.sum(dim=-1, keepdim=True) + eps)
        m = m / (m.sum(dim=-2, keepdim=True) + eps)
    return m


class MHCResidualBlock(nn.Module):
    def __init__(self, dim: int, n_streams: int, sublayer: nn.Module, sinkhorn_iters: int = 12):
        super().__init__()
        self.n_streams = n_streams
        self.sinkhorn_iters = sinkhorn_iters
        self.sublayer = sublayer
        self.norm = RMSNorm(dim)
        # 静态可学习 logits，初始化为接近恒等映射的对角优势矩阵
        self.h_pre_logits = nn.Parameter(torch.zeros(n_streams))
        self.h_post_logits = nn.Parameter(torch.zeros(n_streams))
        init_res = torch.eye(n_streams) * 3.0
        self.h_res_logits = nn.Parameter(init_res)

    def forward(self, streams: torch.Tensor) -> torch.Tensor:
        # streams: [B, T, n_streams, C]
        h_pre = torch.sigmoid(self.h_pre_logits)
        h_post = 2.0 * torch.sigmoid(self.h_post_logits)
        h_res = sinkhorn_knopp(self.h_res_logits, iters=self.sinkhorn_iters)

        # 聚合成单流并经过子层
        merged = torch.einsum("s,btsc->btc", h_pre, streams)
        delta = self.sublayer(self.norm(merged))

        # 双随机残差混合 + 写回多流
        mixed = torch.einsum("ij,btjc->btic", h_res, streams)
        scattered = torch.einsum("i,btc->btic", h_post, delta)
        return mixed + scattered


class EngramMemory(nn.Module):
    def __init__(
        self,
        dim: int,
        mem_dim: int = 32,
        n_heads: int = 2,
        table_primes: tuple[int, ...] = (1009, 1013),
    ):
        super().__init__()
        assert len(table_primes) == n_heads
        self.n_heads = n_heads
        self.table_primes = table_primes
        self.multipliers = (131, 257)
        self.tables = nn.ModuleList(
            [nn.Embedding(p, mem_dim) for p in table_primes]
        )
        total_mem = mem_dim * n_heads
        self.w_k = nn.Linear(total_mem, dim, bias=False)
        self.w_v = nn.Linear(total_mem, dim, bias=False)
        self.q_norm = RMSNorm(dim)
        self.k_norm = RMSNorm(dim)
        self.v_norm = RMSNorm(dim)
        self.conv = nn.Conv1d(dim, dim, kernel_size=3, padding=2, groups=dim)

    def forward(self, hidden: torch.Tensor, token_ids: torch.Tensor) -> torch.Tensor:
        # 构造 2-gram: (x_{t-1}, x_t)，序列首位用 0 填充
        prev_ids = F.pad(token_ids[:, :-1], (1, 0), value=0)
        chunks = []
        for head_idx, table in enumerate(self.tables):
            prime = self.table_primes[head_idx]
            mult = self.multipliers[head_idx]
            hashed = ((prev_ids * mult) ^ token_ids).abs() % prime
            chunks.append(table(hashed))
        e = torch.cat(chunks, dim=-1)
        k = self.w_k(e)
        v = self.w_v(e)

        # 上下文感知门控
        dot = (self.q_norm(hidden) * self.k_norm(k)).sum(dim=-1, keepdim=True)
        alpha = torch.sigmoid(dot / math.sqrt(hidden.shape[-1]))
        gated = alpha * v

        # 因果深度卷积残差融合
        conv_in = self.v_norm(gated).transpose(1, 2)
        conv_out = self.conv(conv_in)[:, :, : hidden.shape[1]].transpose(1, 2)
        return hidden + F.silu(conv_out) + gated


class MTPHead(nn.Module):
    def __init__(self, dim: int, hidden_dim: int):
        super().__init__()
        self.h_norm = RMSNorm(dim)
        self.e_norm = RMSNorm(dim)
        self.proj = nn.Linear(dim * 2, dim, bias=False)
        self.block_norm = RMSNorm(dim)
        self.ffn = SwiGLU(dim, hidden_dim)

    def forward(
        self,
        prev_hidden: torch.Tensor,
        next_token_emb: torch.Tensor,
        shared_lm_head: nn.Linear,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        cat = torch.cat([self.h_norm(prev_hidden), self.e_norm(next_token_emb)], dim=-1)
        h = self.proj(cat)
        h = h + self.ffn(self.block_norm(h))
        logits = shared_lm_head(h)
        return h, logits
```

仔细对照上面的实现，你会看到每一行都和前文推导严丝合缝：
- `DeepSeekMoE.forward` 中，偏置 `self.expert_bias` 只参与 `torch.topk` 选下标，`topk_weights` 完全由原始 `raw_scores` 计算；负载更新发生在 `torch.no_grad()` 内。
- `sinkhorn_knopp` 在 `exp` 前先减去行/列最大值防止溢出，交替除以行和与列和，保证输出矩阵逼近 $\mathcal{B}_n$。
- `EngramMemory.forward` 用 `F.pad(..., (1, 0), value=0)` 构造严格的因果 2-gram，并且对 `nn.Conv1d` 的输出裁掉未来填充位 `[:, :, : hidden.shape[1]]`，杜绝任何信息泄漏。
- `MTPHead.forward` 复用主干传入的 `shared_lm_head`，不额外分配词表参数。

---

## 六、四项机制如何协同工作

把它们放在同一张系统视角下，你会发现这四个设计并不是彼此孤立的技巧，而是分别守住大模型规模化的四条物理边界：

| 机制 | 解决的核心瓶颈 | 关键不变量 / 数学约束 | 推理期收益 |
| --- | --- | --- | --- |
| **DeepSeekMoE + 无辅助损失偏置** | FFN 参数与单步算力耦合、路由坍缩 | 选下标加 `b_i`，加权只用原始 `s_i` | 高总容量、低激活 FLOPs |
| **mHC (`arXiv:2512.24880`)** | 多流残差连乘导致深层激活/梯度发散 | $\mathbf{H}_{\text{res}} \in \mathcal{B}_n$（Sinkhorn-Knopp） | 跨层信号守恒，支持超深网络 |
| **Engram (`arXiv:2601.07372`)** | 深层算力浪费在局部静态短语查表 | $O(1)$ 多头质数哈希 + 上下文门控 | 支持从 CPU DRAM 异步预取表项 |
| **MTP 多词元预测** | 单步自回归监督信号稀疏 | 共享 `Emb` 与 `LM Head`，辅助权重 $\lambda_{\text{mtp}}$ | 训练期提升表征，推理期可做投机草稿 |

---

## 动手练习

1. **验证无辅助损失偏置收敛**：编写一个小脚本，构造 8 个专家和 200 步偏斜的输入分布（例如前 3 个专家初始权重偏大 0.3），分别打印第 1、50、200 步时各专家的命中计数 `counts` 与 `expert_bias`。观察 `counts` 标准差如何随步数单调下降，而 `topk_weights` 是否仍保持原始分数的相对顺序。
2. **检验 Birkhoff 多胞体连乘稳定性**：对比随机初始化的 `4 × 4` 矩阵 `M_raw` 与经 `sinkhorn_knopp(M_raw, iters=20)` 投影后的 `M_ds`。把它们各自连乘 64 次，打印矩阵最大奇异值（`torch.linalg.matrix_norm(..., ord=2)`）以及行和/列和与 `1.0` 的最大偏差。
3. **测试 Engram 因果隔离**：在 `EngramMemory` 中构造一条长度为 16 的输入序列，只修改位置 `t = 12` 的词元 ID，验证输出张量在第 `0..11` 位上的最大绝对误差是否严格等于 `0.0`。如果把 `Conv1d` 的切片裁切去掉或改成居中对称 padding，观察误差出现在哪一位。
4. **给 `model.py` 接上 `MTPHead` 训练目标**：用随机张量模拟 `batch=2, seq_len=32, dim=64, vocab=1000`，同时计算主预测头交叉熵 `L_main`（对位 `t -> t+1`）与 1 步 `MTPHead` 交叉熵 `L_mtp`（对位 `t, t+1 -> t+2`），校验反向传播后 `shared_lm_head.weight.grad` 同时收到来自主头和 MTP 头的梯度贡献。
