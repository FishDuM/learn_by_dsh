"""F01-B：NumPy 矩阵运算与 PyTorch 自动求导入门实验。

这个文件用生活化的“奶茶点单算总价”例子带你建立直觉：
- NumPy 矩阵乘法（@）：一次算出多笔订单的总价
- NumPy 广播机制（Broadcasting）：让一维偏置向量自动加到每一行
- PyTorch 设备选择：自动挑出 cuda / mps / cpu 中最快的可用设备
- PyTorch 张量乘法与往返 CPU：验证张量能在真实设备上算对
- PyTorch 自动求导（autograd）：用代码验证 y = x^2 + 2x 的导数是 2x + 2
"""

# 导入 NumPy，约定俗成简写成 np
import numpy as np

# 导入 PyTorch，这是深度学习最常用的框架之一
import torch


def milktea_order_revenue_numpy() -> dict[str, object]:
    """用 NumPy 矩阵乘法计算两笔奶茶订单的总价。

    业务背景：
    - 菜单上有 3 种奶茶：原味（10 元）、珍珠（12 元）、水果（15 元）
    - 订单 1：买了 2 杯原味、1 杯珍珠、0 杯水果 -> 2*10 + 1*12 + 0*15 = 32 元
    - 订单 2：买了 0 杯原味、3 杯珍珠、2 杯水果 -> 0*10 + 3*12 + 2*15 = 66 元
    """
    # 构造 2 行 3 列的订单矩阵：每一行是一笔订单，每一列是一种奶茶的杯数
    orders = np.array(
        [
            [2, 1, 0],
            [0, 3, 2],
        ],
        dtype=np.float64,
    )

    # 构造 3 行 1 列的单价列向量：每一行对应一种奶茶的单价
    prices = np.array(
        [
            [10],
            [12],
            [15],
        ],
        dtype=np.float64,
    )

    # 使用 @ 运算符做矩阵乘法：(2, 3) @ (3, 1) -> 结果形状是 (2, 1)
    totals = orders @ prices

    # 返回所有关键数据，方便查看形状和具体数值
    return {
        "orders": orders,
        "prices": prices,
        "totals": totals,
        "orders_shape": tuple(orders.shape),
        "prices_shape": tuple(prices.shape),
        "totals_shape": tuple(totals.shape),
        # 展平并转成普通 Python 列表，方便断言和打印
        "totals_list": totals.flatten().tolist(),
    }


def broadcast_add_bias_numpy(
    matrix: np.ndarray | list[list[float]],
    bias: np.ndarray | list[float],
) -> np.ndarray:
    """演示 NumPy 广播机制：把一维偏置加到二维矩阵的每一行。

    例如 matrix 形状是 (2, 3)，bias 形状是 (3,)：
    NumPy 会自动把 bias 想象成“复制成 2 行”，然后逐元素相加。
    """
    # 把输入统一转换成浮点型 NumPy 数组，兼容普通 Python 列表
    matrix_arr = np.asarray(matrix, dtype=np.float64)
    # 同样把偏置转成浮点型 NumPy 数组
    bias_arr = np.asarray(bias, dtype=np.float64)
    # 直接相加，NumPy 会在底层自动完成广播（不会真的浪费内存复制数据）
    return matrix_arr + bias_arr


def best_device() -> str:
    """按速度优先级自动选择当前电脑可用的最佳 PyTorch 计算设备。

    优先级：NVIDIA 显卡 (cuda) -> Apple 芯片 GPU (mps) -> 通用处理器 (cpu)。
    """
    # 如果有可用的 NVIDIA CUDA 显卡，优先使用它
    if torch.cuda.is_available():
        return "cuda"
    # 如果在 Mac 上且 MPS GPU 后端可用，使用 mps 加速
    if torch.backends.mps.is_available():
        return "mps"
    # 否则退回到任何电脑都能运行的 CPU
    return "cpu"


def torch_roundtrip_matmul(device: str | None = None) -> dict[str, object]:
    """在目标设备上创建张量、执行矩阵乘法，再把结果搬回 CPU。

    参数：
        device: 指定设备名（如 "cpu" 或 "mps"）；为 None 时自动调用 best_device()。
    """
    # 如果调用者没有指定设备，就自动选当前最快的设备
    target_device = device if device is not None else best_device()

    # 在目标设备上创建 2x3 的浮点张量（float32 是 GPU/MPS 上最常用的精度）
    a = torch.tensor(
        [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]],
        dtype=torch.float32,
        device=target_device,
    )
    # 在同一个设备上创建 3x2 的浮点张量（注意：两个张量必须在同一设备上才能相乘）
    b = torch.tensor(
        [[7.0, 8.0], [9.0, 10.0], [11.0, 12.0]],
        dtype=torch.float32,
        device=target_device,
    )

    # 在目标设备上执行矩阵乘法：(2, 3) @ (3, 2) -> (2, 2)
    product = a @ b

    # 把结果搬回 CPU 并转成普通 Python 列表，方便后续保存、打印或断言
    values_on_cpu = product.detach().cpu().tolist()

    # 返回实际使用的设备类型、输出形状以及具体数值
    return {
        "device": product.device.type,
        "shape": tuple(product.shape),
        "values": values_on_cpu,
    }


def autograd_square_check(x_val: float = 3.0) -> dict[str, float | str]:
    """用 PyTorch 自动求导验证函数 y = x^2 + 2x 的导数。

    根据微积分求导公式：
        dy / dx = 2x + 2
    当 x = 3 时，y = 9 + 6 = 15，导数应该等于 2*3 + 2 = 8。
    """
    # 选择当前最快的可用设备（mps / cuda / cpu）
    target_device = best_device()

    # 创建标量张量 x，并打开 requires_grad=True，告诉 PyTorch 跟踪它的计算历史
    x = torch.tensor(
        float(x_val),
        dtype=torch.float32,
        device=target_device,
        requires_grad=True,
    )

    # 按公式计算 y = x 的平方 + 2 倍的 x
    y = x**2 + 2 * x

    # 调用 backward() 反向传播，PyTorch 会自动算出 dy/dx 并存到 x.grad 中
    y.backward()

    # 确认梯度已经成功算出（理论上一定不为 None，这里写出来更严谨）
    assert x.grad is not None, "反向传播后 x.grad 不应为 None"

    # 从张量中取出普通 Python 浮点数
    grad_value = float(x.grad.detach().cpu().item())
    # 用手写微积分公式算出理论上的导数，用来核对
    expected_grad = 2.0 * float(x_val) + 2.0

    # 把设备、输入、输出、PyTorch 求出的导数和理论导数一起返回
    return {
        "device": target_device,
        "x": float(x_val),
        "y": float(y.detach().cpu().item()),
        "grad": grad_value,
        "expected_grad": expected_grad,
    }


# 只有直接运行本文件时，才会执行下面的演示打印
if __name__ == "__main__":
    print("奶茶订单总价：", milktea_order_revenue_numpy()["totals_list"])
    print(
        "广播加偏置：\n",
        broadcast_add_bias_numpy([[1, 2, 3], [4, 5, 6]], [10, 20, 30]),
    )
    print("最佳设备：", best_device())
    print("张量矩阵乘法：", torch_roundtrip_matmul())
    print("自动求导验证：", autograd_square_check(3.0))
