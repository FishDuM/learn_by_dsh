# 01 自动微分引擎与优化器：从标量计算图到 AdamW 与余弦预热

训练一个大语言模型，本质上是在几十亿到数千亿个浮点数构成的损失地形里，持续回答两个问题：当前这一步应该往哪个方向调整参数（梯度），以及沿着这个方向走多远（优化器与学习率调度）。PyTorch 的 `loss.backward()` 和 `torch.optim.AdamW` 把这两件事封装得极其简洁，但也正因为封装得足够彻底，初学者在遇到梯度爆炸、loss 不下降、权重衰减失效或者显存被优化器状态吃满时，往往无从下手。

这一章我们把这两层封装全部拆开。先用一张只有几个标量节点的计算图，亲手把链式法则算到小数点后，再用纯 Python 写出一个带拓扑排序反向传播的标量 `Value` 引擎；随后把视角从单个梯度拉高到参数更新本身，对比 SGD、Momentum 与 AdamW（重点讲清解耦权重衰减），最后把工程里保命的两个组件——全局梯度裁剪与 Cosine Warmup 学习率调度——接到同一条训练循环里。

---

## 计算图与反向模式自动微分

在写任何类或调用任何库之前，我们先看一个只有三个数字的算术表达式：令 $x = 2.0$，$w = 3.0$，$b = -1.0$。我们依次做一次乘法和一次加法：

- 中间结果 $u = x \cdot w = 2.0 \times 3.0 = 6.0$
- 最终输出 $y = u + b = 6.0 + (-1.0) = 5.0$

现在问一个最朴素的问题：如果我把 $x$ 从 $2.0$ 悄悄增加到 $2.01$（增加了 $0.01$），$y$ 会变多少？答案很直观：$u$ 变成 $2.01 \times 3.0 = 6.03$，$y$ 变成 $5.03$，变化量是 $0.03$，恰好是 $x$ 变化量的 $3$ 倍，这个 $3$ 就是 $\frac{\partial y}{\partial x}$。同理，把 $w$ 增加 $0.01$，$y$ 增加 $0.02$，所以 $\frac{\partial y}{\partial w} = 2$；把 $b$ 增加 $0.01$，$y$ 增加 $0.01$，所以 $\frac{\partial y}{\partial b} = 1$。

如果表达式变长，比如在 $y$ 后面再接一个非线性激活函数 $\tanh(y)$、再算一个平方误差损失 $L = (z - t)^2$，每次都靠“把某个输入加 $0.01$ 再重算一遍”叫做数值微分。数值微分的问题在于：当模型有 $N$ 个参数时，求一次完整梯度需要做 $N$ 次前向计算；对于一个十亿参数模型，这意味着每走一步训练都要跑十亿遍前向。

反向模式自动微分（Reverse-Mode Autodiff，也就是深度学习里的反向传播）把这个代价降到了与一次前向计算同量级。它的做法非常朴素：**在前向计算时顺手记下每个运算的局部导数规则，等算出标量损失 $L$ 后，从终点往起点倒着把上游梯度乘下来。**

把刚才三个数字的例子加上下游损失写成正式符号，设最终标量输出为 $L$，某个中间变量 $u$ 依赖输入 $x$，而 $L$ 又依赖 $u$，那么链式法则告诉我们：

$$\frac{\partial L}{\partial x} = \frac{\partial L}{\partial u} \cdot \frac{\partial u}{\partial x}$$

如果一个变量 $x$ 被多个分支同时使用（例如 $a = x + x$，或残差连接 $y = x + f(x)$），来自不同分支的下游梯度必须**累加**而不是覆盖：

$$\frac{\partial L}{\partial x} = \sum_{k} \frac{\partial L}{\partial u_k} \cdot \frac{\partial u_k}{\partial x}$$

先用三个数字验证一下“累加”这件事为什么绝对不能省。令 $x = 2.0$，分支一 $u_1 = 3.0 \cdot x = 6.0$，分支二 $u_2 = 5.0 \cdot x = 10.0$，求和 $y = u_1 + u_2 = 16.0$。当 $x$ 变动 $0.01$ 时，$u_1$ 变动 $0.03$，$u_2$ 变动 $0.05$，$y$ 总共变动 $0.08$。分支一传回的梯度是 $3.0$，分支二传回的梯度是 $5.0$，如果实现里写成了 `x.grad = ...` 覆盖而不是 `x.grad += ...` 累加，梯度就会算成 $5.0$ 或 $3.0$，模型立刻学偏。

![计算图前向求值与反向链式法则传播示意图](/images/v3-autograd-chain-rule.svg)

这张图展示了一个典型标量计算图的双程旅行：上方从左到右是前向传播，每个节点计算出 `data` 并保存指向输入节点的 `_prev` 引用；下方从右到左是反向传播，沿着拓扑序的逆序执行每个节点的 `_backward` 闭包，把 `out.grad` 按局部导数乘回输入节点的 `grad`。

### 手算一遍带 $\tanh$ 的神经元

我们再完整手算一个包含乘法、加法、激活函数的单神经元，方便等会儿和程序输出逐位核对。取输入 $x_1 = 2.0$，$x_2 = 0.0$，权重 $w_1 = -3.0$，$w_2 = 1.0$，偏置 $b = 6.881373587$（选这个数是刻意让 $\tanh$ 的输出恰好为有理数 $0.7071$ 左右，方便心算校验）：

1. $p_1 = x_1 \cdot w_1 = 2.0 \times (-3.0) = -6.0$
2. $p_2 = x_2 \cdot w_2 = 0.0 \times 1.0 = 0.0$
3. $s = p_1 + p_2 = -6.0$
4. $n = s + b = -6.0 + 6.881373587 = 0.881373587$
5. $o = \tanh(n) \approx 0.70710678$

现在从终点 $o$ 出发，设初始种子梯度 $\frac{\partial o}{\partial o} = 1.0$：

- $\tanh(n)$ 的局部导数是 $1 - \tanh^2(n) = 1 - o^2 \approx 1 - 0.5 = 0.5$，所以 $n.\text{grad} = 0.5$。
- 加法门 $n = s + b$ 的两个局部导数都是 $1$，直接把 $0.5$ 原样分给 $s$ 和 $b$：$s.\text{grad} = 0.5$，$b.\text{grad} = 0.5$。
- 加法门 $s = p_1 + p_2$ 同理：$p_1.\text{grad} = 0.5$，$p_2.\text{grad} = 0.5$。
- 乘法门 $p_1 = x_1 \cdot w_1$ 会把两个输入的值“交叉交换”作为系数：$x_1.\text{grad} = w_1 \cdot p_1.\text{grad} = (-3.0) \times 0.5 = -1.5$；$w_1.\text{grad} = x_1 \cdot p_1.\text{grad} = 2.0 \times 0.5 = 1.0$。
- 乘法门 $p_2 = x_2 \cdot w_2$ 同理：$x_2.\text{grad} = 1.0 \times 0.5 = 0.5$；$w_2.\text{grad} = 0.0 \times 0.5 = 0.0$。

注意 $w_2.\text{grad} = 0.0$ 这个直观结果：因为输入 $x_2 = 0.0$，不管你怎么微调 $w_2$，乘积 $x_2 w_2$ 永远是 $0$，所以 $w_2$ 对当前输出没有任何影响。这也解释了为什么在深层网络里，如果某个激活值长期饱和或归零（例如死掉的 ReLU），对应的权重梯度会彻底消失。

---

## 用纯 Python 实现标量 `Value` 引擎

在 `llm-from-scratch/src/llm_scratch/autograd.py` 中，我们要实现的最小自动微分引擎核心就是一个 `Value` 类。它只做四件事：

1. 存储前向标量值 `data` 和累积梯度 `grad`；
2. 记录前驱节点集合 `_prev` 与当前节点的局部反传函数 `_backward`；
3. 重载基础算术运算符（`+`、`*`、`**`、`-`、`/`）以及常用非线性（`tanh`、`exp`、`log`、`relu`）；
4. 在 `backward()` 里先做深度优先搜索（DFS）完成拓扑排序，再按逆序逐个调用 `_backward()`。

为什么必须先做拓扑排序，而不能直接在 `_backward()` 里递归调用？因为计算图往往是一个有向无环图（DAG），而不是一棵树。还是拿三个数字来说明：如果节点 $a$ 同时流入 $b$ 和 $c$，最终汇合到 $d$，直接递归会在 $d \to b \to a$ 这条路上提前触发 $a$ 的反向传播，此时 $c$ 对 $a$ 的梯度还没算完，$a$ 的上游节点收到的就是不完整的残缺梯度。先对整个 DAG 做拓扑排序，保证**某个节点的所有下游消费者都已经把梯度写进它的 `grad` 之后，才轮到它自己向更上游传播**，就能彻底杜绝这个问题。

```python
# llm-from-scratch/src/llm_scratch/autograd.py
from __future__ import annotations

import math
from typing import Callable, Iterable


class Value:
    """标量反向模式自动微分节点，支持基础算术、常见激活函数与拓扑序反传。"""

    def __init__(
        self,
        data: float,
        _children: Iterable[Value] = (),
        _op: str = "",
        label: str = "",
    ) -> None:
        self.data = float(data)
        self.grad = 0.0
        self._backward: Callable[[], None] = lambda: None
        self._prev = set(_children)
        self._op = _op
        self.label = label

    def __repr__(self) -> str:
        prefix = f"{self.label}=" if self.label else ""
        return f"Value({prefix}{self.data:.6f}, grad={self.grad:.6f})"

    def __add__(self, other: Value | float) -> Value:
        other_val = other if isinstance(other, Value) else Value(other)
        out = Value(self.data + other_val.data, (self, other_val), "+")

        def _backward() -> None:
            self.grad += out.grad
            other_val.grad += out.grad

        out._backward = _backward
        return out

    def __radd__(self, other: float) -> Value:
        return self + other

    def __mul__(self, other: Value | float) -> Value:
        other_val = other if isinstance(other, Value) else Value(other)
        out = Value(self.data * other_val.data, (self, other_val), "*")

        def _backward() -> None:
            self.grad += other_val.data * out.grad
            other_val.grad += self.data * out.grad

        out._backward = _backward
        return out

    def __rmul__(self, other: float) -> Value:
        return self * other

    def __pow__(self, exponent: float) -> Value:
        if not isinstance(exponent, (int, float)):
            raise TypeError("exponent 仅支持 int 或 float 标量")
        out = Value(self.data**exponent, (self,), f"**{exponent}")

        def _backward() -> None:
            self.grad += exponent * (self.data ** (exponent - 1.0)) * out.grad

        out._backward = _backward
        return out

    def __neg__(self) -> Value:
        return self * -1.0

    def __sub__(self, other: Value | float) -> Value:
        return self + (-other)

    def __rsub__(self, other: float) -> Value:
        return Value(other) + (-self)

    def __truediv__(self, other: Value | float) -> Value:
        other_val = other if isinstance(other, Value) else Value(other)
        return self * (other_val**-1.0)

    def __rtruediv__(self, other: float) -> Value:
        return Value(other) * (self**-1.0)

    def exp(self) -> Value:
        val = math.exp(self.data)
        out = Value(val, (self,), "exp")

        def _backward() -> None:
            self.grad += val * out.grad

        out._backward = _backward
        return out

    def log(self) -> Value:
        if self.data <= 0.0:
            raise ValueError(f"log 输入必须大于 0，收到 {self.data}")
        out = Value(math.log(self.data), (self,), "log")

        def _backward() -> None:
            self.grad += (1.0 / self.data) * out.grad

        out._backward = _backward
        return out

    def tanh(self) -> Value:
        t = math.tanh(self.data)
        out = Value(t, (self,), "tanh")

        def _backward() -> None:
            self.grad += (1.0 - t * t) * out.grad

        out._backward = _backward
        return out

    def relu(self) -> Value:
        out = Value(self.data if self.data > 0.0 else 0.0, (self,), "relu")

        def _backward() -> None:
            self.grad += (1.0 if out.data > 0.0 else 0.0) * out.grad

        out._backward = _backward
        return out

    def backward(self) -> None:
        topo: list[Value] = []
        visited: set[Value] = set()

        def build_topo(node: Value) -> None:
            if node not in visited:
                visited.add(node)
                for child in node._prev:
                    build_topo(child)
                topo.append(node)

        build_topo(self)
        self.grad = 1.0
        for node in reversed(topo):
            node._backward()
```

读完这段代码，有三个工程细节值得停下来留意：

- **梯度清零不是框架自动帮你做的**：在 `Value` 里，每次 `_backward` 都用 `+=` 累加梯度。如果连续跑两次 `loss.backward()` 而不重置 `p.grad = 0.0`，第二次的梯度会叠在第一次上面。这正是 PyTorch 里必须在每步前显式调用 `optimizer.zero_grad(set_to_none=True)` 的根本原因——有时候工程上也故意利用这一点来做**梯度累积**（gradient accumulation），把小 batch 凑成等效大 batch 再统一更新一次参数。
- **反传计算图与 PyTorch 的张量引擎是同构的**：`Value` 操作的是 Python 标量，一次前向一个数，慢但透明；PyTorch 的 `autograd` 把节点里的数据换成了多维 `Tensor`，把局部导数换成了 CUDA/MPS 上的矩阵乘法和规约算子，拓扑排序和梯度累加的逻辑完全一样。
- **数值稳定性检查不能少**：在真实模型里，训练到一半出现 `NaN`，最常见的原因就是 `exp` 上溢或 `log(0)`。在标量引擎里我们显式抛出 `ValueError`，在张量训练里则需要配合 `log-sum-exp` 技巧、混合精度缩放和梯度裁剪。

### 用有限差分做梯度校验

写完任何自定义算子或反传规则后，工程上最可靠的验证手段不是肉眼看公式，而是用中心差分（centered finite difference）核对数值梯度。相比单边差分 $\frac{f(x+h)-f(x)}{h}$，中心差分的截断误差是 $O(h^2)$ 而不是 $O(h)$：

$$g_{\text{num}} = \frac{f(x + h) - f(x - h)}{2h}$$

取 $f(x) = x^3$，$x = 2.0$，$h = 10^{-4}$ 来算三个数：$f(2.0001) \approx 8.00120006$，$f(1.9999) \approx 7.99880006$，差值除以 $0.0002$ 得到 $12.00000001$，和解析导数 $3x^2 = 12$ 几乎完全重合。把所有参数的解析梯度与中心差分梯度逐个对比，如果相对误差小于 $10^{-6}$，基本就可以放心地把这套反传用在更大规模的模块上。

---

## 从 SGD、Momentum 到 AdamW：为什么要解耦权重衰减

拿到所有参数的梯度 $g_t = \nabla_\theta L(\theta_{t-1})$ 之后，下一步是如何更新参数 $\theta$。很多训练问题都出在这一步。

### 普通 SGD 与动量（Momentum）

最直接的策略是随机梯度下降（SGD），假设当前权重 $\theta_0 = 10.0$，梯度 $g_1 = 2.0$，学习率 $\eta = 0.1$，那么更新后 $\theta_1 = 10.0 - 0.1 \times 2.0 = 9.8$：

$$\theta_t = \theta_{t-1} - \eta g_t$$

SGD 的短板在狭长山谷（各向异性曲率）里暴露得非常明显：假设某个参数方向很陡，梯度经常在 $+5$ 和 $-5$ 之间来回震荡，而另一个方向很平缓，梯度一直稳定在 $+0.1$。如果学习率选大，陡峭方向会发散；如果学习率选小，平缓方向几乎走不动。

动量（Momentum）的做法类似给参数球加一个质量，维护一份历史梯度的指数移动平均 $v_t$。拿三个数字演示：设上一步速度 $v_0 = 0.0$，当前梯度 $g_1 = 2.0$，动量系数 $\mu = 0.9$，那么新速度 $v_1 = 0.9 \times 0.0 + 2.0 = 2.0$；如果下一步梯度突然反向变成 $g_2 = -2.0$，速度不会立刻反转，而是变成 $v_2 = 0.9 \times 2.0 + (-2.0) = -0.2$，正负震荡互相抵消了。

$$v_t = \mu v_{t-1} + g_t, \qquad \theta_t = \theta_{t-1} - \eta v_t$$

### 自适应二阶矩：Adam

动量缓解了震荡方向，但不同参数在语言模型里的梯度尺度依然相差几个数量级：高频词（如“的”“the”）的 Embedding 行几乎每步都有大梯度，低频词或某些深层 Attention 投影矩阵可能几百步才收到一次微弱信号。

Adam 同时维护梯度的一阶矩（均值估计 $m_t$）和二阶矩（未中心化方差估计 $v_t$）。同样先用三个数字走一遍第一步：设 $m_0 = 0$，$v_0 = 0$，当前梯度 $g_1 = 2.0$，$\beta_1 = 0.9$，$\beta_2 = 0.999$：

- 一阶矩更新：$m_1 = 0.9 \times 0 + 0.1 \times 2.0 = 0.2$
- 二阶矩更新：$v_1 = 0.999 \times 0 + 0.001 \times 2.0^2 = 0.004$
- 因为初始值是 $0$，早期步骤严重偏小，所以必须做偏差修正：$\hat{m}_1 = \frac{0.2}{1 - 0.9^1} = 2.0$，$\hat{v}_1 = \frac{0.004}{1 - 0.999^1} = 4.0$
- 除以根号二阶矩得到归一化的步长方向：$\frac{\hat{m}_1}{\sqrt{\hat{v}_1} + \epsilon} = \frac{2.0}{2.0 + 10^{-8}} \approx 1.0$

注意第一步的更新量级被稳稳归一化到了学习率 $\eta$ 附近，而不是直接被原始梯度 $2.0$ 放大。完整的 Adam 更新公式如下：

$$m_t = \beta_1 m_{t-1} + (1 - \beta_1) g_t, \qquad v_t = \beta_2 v_{t-1} + (1 - \beta_2) g_t^2$$

$$\hat{m}_t = \frac{m_t}{1 - \beta_1^t}, \qquad \hat{v}_t = \frac{v_t}{1 - \beta_2^t}$$

$$\theta_t = \theta_{t-1} - \eta \frac{\hat{m}_t}{\sqrt{\hat{v}_t} + \epsilon}$$

在大语言模型预训练里，常见的默认超参数是 $\beta_1 = 0.9$、$\beta_2 = 0.95$（比视觉任务常用的 $0.999$ 更小，以便对近期梯度变化响应更快）、$\epsilon = 10^{-8}$。显存上，Adam 需要为每个参数额外保存一份 `m` 和一份 `v`（在混合精度训练里通常是 FP32），仅优化器状态就占去每参数 $8$ 字节。

### AdamW：为什么 L2 正则不能直接混进梯度

在普通 SGD 里，给损失加上 L2 正则项 $\frac{\lambda}{2} \|\theta\|^2$ 等价于把梯度改成 $g_t + \lambda \theta_{t-1}$，展开更新式就是 $\theta_t = (1 - \eta \lambda)\theta_{t-1} - \eta g_t$，即每步把权重先乘一个略小于 $1$ 的系数再减梯度。

但到了 Adam 里，如果还把 $\lambda \theta_{t-1}$ 塞进 $g_t$，它会被同时计入 $m_t$ 和 $v_t$，最终除以 $\sqrt{\hat{v}_t}$。后果是：历史梯度很大的权重，它受到的衰减力度反而被分母压小；历史梯度很小的权重，反而被衰减得更狠。权重衰减不再均匀可控。

**AdamW（Decoupled Weight Decay）** 的修正非常简单——把权重衰减从自适应梯度项里摘出来，直接乘在参数上：

$$\theta_t = \theta_{t-1} - \eta \lambda \theta_{t-1} - \eta \frac{\hat{m}_t}{\sqrt{\hat{v}_t} + \epsilon}$$

还是用三个数字核对：假设 $\theta_{t-1} = 10.0$，$\eta = 0.01$，$\lambda = 0.1$，且归一化梯度项 $\frac{\hat{m}_t}{\sqrt{\hat{v}_t} + \epsilon} = 1.0$。权重衰减独立扣掉 $0.01 \times 0.1 \times 10.0 = 0.01$，梯度项独立扣掉 $0.01 \times 1.0 = 0.01$，最终 $\theta_t = 9.98$。

> **工程惯例**：不要对 `RMSNorm`/`LayerNorm` 的缩放权重 `gamma` 以及偏置项 `bias` 施加权重衰减。它们通常是 1D 向量，衰减它们会把归一化层的尺度或偏置强行拉向 0，损伤表达能力。代码里一般按 `p.ndim >= 2` 分成 `decay_params` 和 `nodecay_params` 两组传给 `AdamW`。

---

## 梯度裁剪与 Cosine Warmup 学习率调度

有了干净的 AdamW 之后，预训练循环里还有两道防线决定曲线能不能平稳收敛到底。

### 全局梯度范数裁剪（Gradient Clipping）

大语言模型训练中偶尔会撞到一条异常样本或某个局部特别陡峭的损失面，某一步的梯度范数突然飙升到平时的几十倍。如果直接放进 AdamW，即使有二阶矩缓冲，这一步也会冲进恶劣参数区，导致后面几百步持续出现 loss spike。

全局 L2 范数裁剪的做法是把所有参数的梯度看成一个超长向量，计算它的总欧氏范数 $\|g\|_2$。如果超过了阈值 $c$（LLM 预训练通常取 $c = 1.0$），就把所有梯度按同一比例缩回球面上，**保留更新方向，只限制最大步长**：

$$g \leftarrow g \cdot \min\left(1, \frac{c}{\|g\|_2 + 10^{-6}}\right)$$

先看三个数字：假设只有两个参数，梯度分别是 $g_1 = 3.0$、$g_2 = 4.0$，裁剪阈值 $c = 1.0$。那么总范数 $\|g\|_2 = \sqrt{3^2 + 4^2} = 5.0$，缩放系数为 $1.0 / 5.0 = 0.2$。裁剪后梯度变为 $g_1 = 0.6$、$g_2 = 0.8$，范数恰好等于 $1.0$，方向依然保持 $3:4$。

### Cosine Warmup 学习率调度

为什么训练一开始不能直接用最大学习率 $\eta_{\max}$？因为第一步时模型权重是随机初始化的，输出接近均匀噪声，损失非常陡峭，而 Adam 的二阶矩估计还只看过寥寥几个 batch。这时候给一个大步长，容易把早期表示直接打散。

业界最标准的调度方案是 **线性预热（Linear Warmup）+ 余弦退火（Cosine Decay）**：

![AdamW 状态更新、解耦权重衰减与 Cosine Warmup 学习率曲线](/images/v3-adamw-cosine-warmup.svg)

图里把整个训练周期 $T$ 分为三段：

1. **预热段**（$0 \le t < T_{\text{warm}}$）：学习率从 $0$ 线性爬升到 $\eta_{\max}$。例如 $T_{\text{warm}} = 100$，$\eta_{\max} = 3 \times 10^{-4}$，在第 $25$ 步时学习率就是 $0.25 \times 3 \times 10^{-4} = 7.5 \times 10^{-5}$。
2. **余弦退火段**（$T_{\text{warm}} \le t \le T_{\text{total}}$）：令归一化进度 $p = \frac{t - T_{\text{warm}}}{T_{\text{total}} - T_{\text{warm}}} \in [0, 1]$，学习率沿着半个余弦曲线平滑降到最低值 $\eta_{\min}$（通常取 $0.1 \times \eta_{\max}$）：

$$\eta(t) = \eta_{\min} + \frac{1}{2}(\eta_{\max} - \eta_{\min})\left(1 + \cos(\pi p)\right)$$

拿三个进度点核对（设 $\eta_{\max} = 1.0$，$\eta_{\min} = 0.1$）：$p = 0$ 时 $\cos(0) = 1$，$\eta = 1.0$；$p = 0.5$ 时 $\cos(\pi/2) = 0$，$\eta = 0.55$；$p = 1.0$ 时 $\cos(\pi) = -1$，$\eta = 0.1$。曲线在起点和终点都保持平缓，既能在中期用较高学习率快速跨越高原，又能在末期以小步长收敛进更平坦的极小值盆地。

3. **尾段保持**：若训练步数超过 $T_{\text{total}}$，保持 $\eta_{\min}$ 不再继续下降。

下面是一段可以直接复用进任何 PyTorch 预训练脚本的最小实现，包含了参数分组、AdamW 更新、全局梯度裁剪与 Cosine Warmup：

```python
# 可直接复用的 AdamW 分组与 Cosine Warmup 调度片段
import math
import torch


def get_cosine_warmup_lr(
    step: int,
    warmup_steps: int,
    total_steps: int,
    max_lr: float,
    min_lr: float,
) -> float:
    if step < warmup_steps:
        return max_lr * (step + 1) / max(1, warmup_steps)
    if step >= total_steps:
        return min_lr
    progress = (step - warmup_steps) / max(1, total_steps - warmup_steps)
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return min_lr + (max_lr - min_lr) * cosine


def build_adamw(
    model: torch.nn.Module,
    max_lr: float = 3e-4,
    weight_decay: float = 0.1,
    betas: tuple[float, float] = (0.9, 0.95),
) -> torch.optim.AdamW:
    decay_params = [p for p in model.parameters() if p.requires_grad and p.ndim >= 2]
    nodecay_params = [p for p in model.parameters() if p.requires_grad and p.ndim < 2]
    return torch.optim.AdamW(
        [
            {"params": decay_params, "weight_decay": weight_decay},
            {"params": nodecay_params, "weight_decay": 0.0},
        ],
        lr=max_lr,
        betas=betas,
        eps=1e-8,
    )
```

---

## 把所有部件串起来的训练步

在单步训练里，执行顺序严格固定：

1. 根据当前 `step` 计算学习率并写入 `param_group["lr"]`；
2. `optimizer.zero_grad(set_to_none=True)` 清空上一步残留梯度（`set_to_none=True` 还能省去一次全零写入的内存带宽）；
3. 前向计算得到标量 `loss`；
4. `loss.backward()` 沿计算图逆拓扑序累加全部梯度；
5. `torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)` 做全局梯度范数裁剪；
6. `optimizer.step()` 执行带解耦权重衰减的 AdamW 更新。

如果使用了梯度累积，则第 3、4 步在微批次（micro-batch）上循环 `grad_accum_steps` 次，每次把 `loss` 先除以 `grad_accum_steps` 再 `backward()`，循环结束后只执行一次第 5、6 步。顺序一旦写反——比如在每次 micro-batch 后就做 `clip_grad_norm_` 或者忘记除以 `grad_accum_steps`——等效梯度尺度就会彻底失真。

---

## 动手练习

1. **校验 `Value` 梯度**：在 `autograd.py` 上构造本章手算的五步神经元表达式，打印 `x1.grad`、`w1.grad`、`x2.grad`、`w2.grad`、`b.grad`，并与中心差分（$h = 10^{-5}$）以及 PyTorch `torch.tensor(..., requires_grad=True)` 的结果逐项比对，确认误差小于 $10^{-6}$。
2. **制造共享节点 bug**：把 `Value.__add__` 里的 `self.grad += out.grad` 临时改成 `self.grad = out.grad`，运行 `x = Value(3.0); y = x + x; y.backward()`，观察 `x.grad` 变成了多少，理解为什么残差网络里累加语义是生死线。
3. **对比 Adam 与 AdamW**：写一个 20 行的小脚本，用极小的学习率和很大的初始权重（如 `w = torch.tensor([10.0], requires_grad=True)`）配合纯噪声梯度，分别对比把 L2 正则塞进 `loss` 的 `Adam` 与解耦衰减的 `AdamW` 在 200 步后的权重衰减轨迹。
4. **绘制学习率曲线**：调用 `get_cosine_warmup_lr` 生成 `total_steps = 1000`、`warmup_steps = 50`、`max_lr = 6e-4`、`min_lr = 6e-5` 的序列，打印关键节点（step 0、25、49、525、999），核对它是否与你的手算值一致。
