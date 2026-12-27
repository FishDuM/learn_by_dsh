"""标量自动微分引擎（Value）、MiniAdamW 优化器与余弦预热学习率调度器。

本模块用于从零建立反向传播、一阶/二阶矩估计与权重衰减解耦的数学直觉：
- 每个 ``Value`` 节点只保存一个标量浮点数（shape: 标量 ``()``）与它的梯度 ``grad``。
- 前向计算同时动态构建有向无环图（DAG），反向传播通过拓扑排序按逆序链式求导。
- ``MiniAdamW`` 兼容两类参数：本模块的 ``list[Value]`` 与 PyTorch ``nn.Parameter`` / ``Tensor``。
"""

from __future__ import annotations

import math
from typing import Callable, Iterable, Sequence, Union

import torch


Number = Union[int, float]
ValueLike = Union["Value", Number]


class Value:
    """支持基础初等函数与拓扑反向传播的标量计算图节点。

    数学直觉：若最终标量损失为 :math:`L`，节点 ``self`` 对应的局部值记为 :math:`x`，
    则 ``self.grad`` 在 ``backward()`` 结束后存储 :math:`\\frac{\\partial L}{\\partial x}`。
    """

    def __init__(
        self,
        data: float,
        _children: tuple["Value", ...] = (),
        _op: str = "",
        label: str = "",
    ) -> None:
        self.data: float = float(data)
        self.grad: float = 0.0
        # 保存前驱节点的局部反向闭包，避免显式维护大型算子分发器
        self._backward: Callable[[], None] = lambda: None
        self._prev: set["Value"] = set(_children)
        self._op: str = _op
        self.label: str = label

    def __repr__(self) -> str:
        name = f"{self.label}=" if self.label else ""
        return f"Value({name}data={self.data:.6f}, grad={self.grad:.6f})"

    @staticmethod
    def _ensure_value(other: ValueLike) -> "Value":
        return other if isinstance(other, Value) else Value(float(other))

    def __add__(self, other: ValueLike) -> "Value":
        other_v = self._ensure_value(other)
        out = Value(self.data + other_v.data, (self, other_v), "+")

        def _backward() -> None:
            # ∂(a + b)/∂a = 1, ∂(a + b)/∂b = 1
            self.grad += out.grad
            other_v.grad += out.grad

        out._backward = _backward
        return out

    def __radd__(self, other: ValueLike) -> "Value":
        return self + other

    def __mul__(self, other: ValueLike) -> "Value":
        other_v = self._ensure_value(other)
        out = Value(self.data * other_v.data, (self, other_v), "*")

        def _backward() -> None:
            # ∂(a * b)/∂a = b, ∂(a * b)/∂b = a
            self.grad += other_v.data * out.grad
            other_v.grad += self.data * out.grad

        out._backward = _backward
        return out

    def __rmul__(self, other: ValueLike) -> "Value":
        return self * other

    def __neg__(self) -> "Value":
        return self * -1.0

    def __sub__(self, other: ValueLike) -> "Value":
        return self + (-self._ensure_value(other))

    def __rsub__(self, other: ValueLike) -> "Value":
        return self._ensure_value(other) + (-self)

    def __pow__(self, other: Number) -> "Value":
        if not isinstance(other, (int, float)):
            raise TypeError("Value.__pow__ 目前仅支持标量实数指数（int/float）")
        exp_val = float(other)
        out = Value(self.data**exp_val, (self,), f"**{exp_val:g}")

        def _backward() -> None:
            # ∂(a^n)/∂a = n * a^(n - 1)
            self.grad += (exp_val * (self.data ** (exp_val - 1.0))) * out.grad

        out._backward = _backward
        return out

    def __truediv__(self, other: ValueLike) -> "Value":
        other_v = self._ensure_value(other)
        return self * (other_v ** -1.0)

    def __rtruediv__(self, other: ValueLike) -> "Value":
        return self._ensure_value(other) * (self ** -1.0)

    def relu(self) -> "Value":
        out = Value(self.data if self.data > 0.0 else 0.0, (self,), "relu")

        def _backward() -> None:
            # ∂relu(x)/∂x = 1 (x > 0) 否则为 0
            self.grad += (1.0 if out.data > 0.0 else 0.0) * out.grad

        out._backward = _backward
        return out

    def tanh(self) -> "Value":
        t = math.tanh(self.data)
        out = Value(t, (self,), "tanh")

        def _backward() -> None:
            # ∂tanh(x)/∂x = 1 - tanh(x)^2
            self.grad += (1.0 - t * t) * out.grad

        out._backward = _backward
        return out

    def exp(self) -> "Value":
        e = math.exp(self.data)
        out = Value(e, (self,), "exp")

        def _backward() -> None:
            # ∂exp(x)/∂x = exp(x)
            self.grad += e * out.grad

        out._backward = _backward
        return out

    def log(self) -> "Value":
        if self.data <= 0.0:
            raise ValueError(f"log 输入必须为正数，当前值为 {self.data}")
        out = Value(math.log(self.data), (self,), "log")

        def _backward() -> None:
            # ∂ln(x)/∂x = 1 / x
            self.grad += (1.0 / self.data) * out.grad

        out._backward = _backward
        return out

    def zero_grad(self) -> None:
        self.grad = 0.0

    def backward(self) -> None:
        """从当前标量节点出发，沿拓扑逆序执行反向传播。"""
        topo: list[Value] = []
        visited: set[Value] = set()

        def build_topo(node: Value) -> None:
            if node not in visited:
                visited.add(node)
                for child in node._prev:
                    build_topo(child)
                topo.append(node)

        build_topo(self)
        # 种子梯度：∂L/∂L = 1
        self.grad = 1.0
        for node in reversed(topo):
            node._backward()


class MiniAdamW:
    """解耦权重衰减的 AdamW 优化器，同时支持 ``list[Value]`` 与 PyTorch 张量参数。

    每一步更新公式（对每个参数 :math:`\\theta` 与梯度 :math:`g`）：
    1. 权重衰减（解耦）：:math:`\\theta \\leftarrow \\theta (1 - \\eta \\lambda)`
    2. 一阶矩（动量）：:math:`m_t = \\beta_1 m_{t-1} + (1 - \\beta_1) g_t`
    3. 二阶矩（方差）：:math:`v_t = \\beta_2 v_{t-1} + (1 - \\beta_2) g_t^2`
    4. 偏差修正：:math:`\\hat{m}_t = \\frac{m_t}{1 - \\beta_1^t},\\quad \\hat{v}_t = \\frac{v_t}{1 - \\beta_2^t}`
    5. 参数更新：:math:`\\theta \\leftarrow \\theta - \\eta \\frac{\\hat{m}_t}{\\sqrt{\\hat{v}_t} + \\epsilon}`
    """

    def __init__(
        self,
        params: Iterable[Union[Value, torch.Tensor]],
        lr: float = 1e-3,
        betas: tuple[float, float] = (0.9, 0.999),
        eps: float = 1e-8,
        weight_decay: float = 0.01,
    ) -> None:
        self.params: list[Union[Value, torch.Tensor]] = list(params)
        self.lr: float = float(lr)
        self.betas: tuple[float, float] = betas
        self.eps: float = float(eps)
        self.weight_decay: float = float(weight_decay)
        self.step_count: int = 0

        # 每个参数的状态字典，按索引一一对应
        self._m: list[Union[float, torch.Tensor]] = []
        self._v: list[Union[float, torch.Tensor]] = []
        for p in self.params:
            if isinstance(p, Value):
                self._m.append(0.0)
                self._v.append(0.0)
            elif isinstance(p, torch.Tensor):
                self._m.append(torch.zeros_like(p, memory_format=torch.preserve_format))
                self._v.append(torch.zeros_like(p, memory_format=torch.preserve_format))
            else:
                raise TypeError(f"不支持的参数类型: {type(p)!r}")

    def zero_grad(self) -> None:
        """清零所有受管参数的梯度。"""
        for p in self.params:
            if isinstance(p, Value):
                p.grad = 0.0
            else:
                p.grad = None

    @torch.no_grad()
    def step(self) -> None:
        """执行一次 AdamW 参数更新。"""
        self.step_count += 1
        beta1, beta2 = self.betas
        bc1 = 1.0 - beta1**self.step_count
        bc2 = 1.0 - beta2**self.step_count

        for idx, p in enumerate(self.params):
            if isinstance(p, Value):
                g = p.grad
                if self.weight_decay != 0.0:
                    p.data *= 1.0 - self.lr * self.weight_decay
                m = beta1 * float(self._m[idx]) + (1.0 - beta1) * g
                v = beta2 * float(self._v[idx]) + (1.0 - beta2) * (g * g)
                self._m[idx] = m
                self._v[idx] = v
                m_hat = m / bc1
                v_hat = v / bc2
                p.data -= self.lr * m_hat / (math.sqrt(v_hat) + self.eps)
            else:
                if p.grad is None:
                    continue
                g = p.grad
                # 仅对二维及以上权重张量施加默认衰减时可通过分组控制；此处遵循显式传入值
                if self.weight_decay != 0.0:
                    p.mul_(1.0 - self.lr * self.weight_decay)
                m = self._m[idx]
                v = self._v[idx]
                assert isinstance(m, torch.Tensor) and isinstance(v, torch.Tensor)
                m.mul_(beta1).add_(g, alpha=1.0 - beta1)
                v.mul_(beta2).addcmul_(g, g, value=1.0 - beta2)
                denom = (v / bc2).sqrt().add_(self.eps)
                step_size = self.lr / bc1
                p.addcdiv_(m, denom, value=-step_size)

    def set_lr(self, lr: float) -> None:
        """动态调整当前学习率。"""
        self.lr = float(lr)

    def state_dict(self) -> dict[str, object]:
        """导出优化器状态（用于 checkpoint 保存）。"""
        return {
            "lr": self.lr,
            "betas": self.betas,
            "eps": self.eps,
            "weight_decay": self.weight_decay,
            "step_count": self.step_count,
            "m": [x.clone().cpu() if isinstance(x, torch.Tensor) else x for x in self._m],
            "v": [x.clone().cpu() if isinstance(x, torch.Tensor) else x for x in self._v],
        }

    def load_state_dict(self, state: dict[str, object]) -> None:
        """恢复优化器状态，并自动将动量张量搬运到参数所在设备。"""
        self.lr = float(state["lr"])  # type: ignore[arg-type]
        self.betas = tuple(state["betas"])  # type: ignore[arg-type]
        self.eps = float(state["eps"])  # type: ignore[arg-type]
        self.weight_decay = float(state["weight_decay"])  # type: ignore[arg-type]
        self.step_count = int(state["step_count"])  # type: ignore[arg-type]
        m_list: Sequence[object] = state["m"]  # type: ignore[assignment]
        v_list: Sequence[object] = state["v"]  # type: ignore[assignment]
        for idx, p in enumerate(self.params):
            if isinstance(p, torch.Tensor):
                self._m[idx] = m_list[idx].to(device=p.device, dtype=p.dtype)  # type: ignore[union-attr]
                self._v[idx] = v_list[idx].to(device=p.device, dtype=p.dtype)  # type: ignore[union-attr]
            else:
                self._m[idx] = float(m_list[idx])  # type: ignore[arg-type]
                self._v[idx] = float(v_list[idx])  # type: ignore[arg-type]


def cosine_warmup_lr(
    step: int,
    max_steps: int,
    warmup_steps: int,
    max_lr: float,
    min_lr: float,
) -> float:
    """线性预热 + 余弦退火学习率调度。

    - 当 ``step < warmup_steps``：线性从 ``0`` 升至 ``max_lr``，稳定训练初期的二阶矩估计。
    - 当 ``step >= max_steps``：保持在 ``min_lr``。
    - 中间区间：按余弦曲线平滑衰减：
      :math:`\\eta_t = \\eta_{\\min} + \\frac{1}{2}(\\eta_{\\max} - \\eta_{\\min})(1 + \\cos(\\pi \\cdot p))`
      其中 :math:`p \\in [0, 1]` 为退火进度。
    """
    if max_steps <= 0:
        return float(min_lr)
    if step < 0:
        return 0.0
    if warmup_steps > 0 and step < warmup_steps:
        return float(max_lr) * (float(step + 1) / float(warmup_steps))
    if step >= max_steps:
        return float(min_lr)
    decay_steps = max(1, max_steps - warmup_steps)
    progress = float(step - warmup_steps) / float(decay_steps)
    progress = min(max(progress, 0.0), 1.0)
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return float(min_lr) + (float(max_lr) - float(min_lr)) * cosine


__all__ = ["Value", "MiniAdamW", "cosine_warmup_lr"]
