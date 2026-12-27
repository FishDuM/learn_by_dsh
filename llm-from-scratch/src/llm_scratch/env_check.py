"""运行环境自检与张量算力基线脚本。

机制说明：
1. 采集操作系统、CPU 架构、Python、PyTorch 与 NumPy 版本信息。
2. 按 `cuda` -> `mps` -> `cpu` 优先级选择当前机器可用的最优计算后端。
3. 在选定设备上执行一次 `1024x1024` float32 矩阵乘预热（warmup），
   再执行计时运算，避免首次 kernel 编译或 Metal shader 初始化扭曲耗时。
4. 依据矩阵乘标准浮点运算量 `2 * M * N * K` 估算近似 GFLOPS。
"""

from __future__ import annotations

import platform
import sys
import time
from typing import Dict, Any

import numpy as np
import torch


def select_best_device() -> torch.device:
    """按 CUDA -> MPS -> CPU 顺序选择最佳可用 PyTorch 设备。"""
    if torch.cuda.is_available():
        return torch.device("cuda")
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


def _synchronize_device(device: torch.device) -> None:
    """等待异步 GPU/MPS 内核全部执行完毕，确保计时口径准确。"""
    if device.type == "cuda":
        torch.cuda.synchronize()
    elif device.type == "mps":
        torch.mps.synchronize()


def benchmark_matmul(
    device: torch.device | None = None,
    size: int = 1024,
) -> Dict[str, Any]:
    """在目标设备上执行 float32 方阵乘法预热与计时基准测试。"""
    target = device if device is not None else select_best_device()
    a = torch.randn((size, size), dtype=torch.float32, device=target)
    b = torch.randn((size, size), dtype=torch.float32, device=target)

    # 预热：触发 GPU/MPS shader 编译与内存池初始化
    _ = a @ b
    _synchronize_device(target)

    start = time.perf_counter()
    c = a @ b
    _synchronize_device(target)
    elapsed_sec = time.perf_counter() - start

    # 确保结果有效（避免极端惰性求值优化）
    if c.shape != (size, size):
        raise RuntimeError(f"矩阵乘输出形状异常：{c.shape}")

    flops = 2.0 * (size ** 3)
    elapsed_ms = elapsed_sec * 1000.0
    gflops = (flops / max(elapsed_sec, 1e-12)) / 1e9

    return {
        "device": str(target),
        "matrix_size": size,
        "dtype": "float32",
        "elapsed_ms": elapsed_ms,
        "gflops": gflops,
    }


def main() -> int:
    """打印系统环境信息并执行 1024x1024 float32 矩阵乘基线测试。"""
    device = select_best_device()
    print("=== LLM From Scratch 环境自检 ===")
    print(f"OS / 架构   : {platform.system()} {platform.release()} ({platform.machine()})")
    print(f"Python 版本 : {sys.version.split()[0]}")
    print(f"PyTorch 版本: {torch.__version__}")
    print(f"NumPy 版本  : {np.__version__}")
    print(f"选定设备    : {device}")

    result = benchmark_matmul(device=device, size=1024)
    print(
        f"Matmul 基准 : {result['matrix_size']}x{result['matrix_size']} {result['dtype']} "
        f"| 耗时 {result['elapsed_ms']:.2f} ms | 近似吞吐 {result['gflops']:.2f} GFLOPS"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
