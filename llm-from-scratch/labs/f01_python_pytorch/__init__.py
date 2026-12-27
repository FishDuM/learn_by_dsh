"""F01 基础实验包：Python 语法、NumPy 矩阵运算与 PyTorch 自动求导。

本包把常用的基础能力拆成两个文件，方便新手逐行阅读和运行：
1. py_basics_lab.py：变量、列表、循环、字典、数据类、文件读写和异常处理。
2. numpy_torch_lab.py：NumPy 矩阵乘法、广播机制、PyTorch 设备选择与自动求导。
"""

# 从同目录的 py_basics_lab.py 导入基础函数和配置类
from .py_basics_lab import (
    MiniModelConfig,
    lookup_model_price,
    safe_divide,
    save_and_load_greeting,
    summarize_scores,
)

# 从同目录的 numpy_torch_lab.py 导入数值计算和 PyTorch 函数
from .numpy_torch_lab import (
    autograd_square_check,
    best_device,
    broadcast_add_bias_numpy,
    milktea_order_revenue_numpy,
    torch_roundtrip_matmul,
)

# __all__ 明确告诉 Python：使用 from ... import * 时导出哪些名字
__all__ = [
    "MiniModelConfig",
    "autograd_square_check",
    "best_device",
    "broadcast_add_bias_numpy",
    "lookup_model_price",
    "milktea_order_revenue_numpy",
    "safe_divide",
    "save_and_load_greeting",
    "summarize_scores",
    "torch_roundtrip_matmul",
]
