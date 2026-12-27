"""F01 基础实验单元测试：覆盖 Python 语法、NumPy 与 PyTorch 自动求导。

运行方式：
    .venv/bin/pytest llm-from-scratch/tests/test_f01_python_pytorch.py -v
"""

# 导入 Path，用来配合 pytest 的 tmp_path 类型标注
from pathlib import Path

# 导入 NumPy，用于断言数组数值
import numpy as np

# 导入 pytest，用于浮点数近似比较和运行测试
import pytest

# 导入我们编写的所有 F01 实验函数和类
from labs.f01_python_pytorch import (
    MiniModelConfig,
    autograd_square_check,
    best_device,
    broadcast_add_bias_numpy,
    lookup_model_price,
    milktea_order_revenue_numpy,
    safe_divide,
    save_and_load_greeting,
    summarize_scores,
    torch_roundtrip_matmul,
)


def test_summarize_scores_normal_and_empty() -> None:
    """验证分数统计在正常列表和空列表下都能给出准确结果。"""
    # 准备一组包含及格和不及格分数的测试数据
    result = summarize_scores([92, 58, 76, 84, 49])
    # 一共 5 个分数
    assert result["count"] == 5
    # 总分 92 + 58 + 76 + 84 + 49 = 359
    assert result["total"] == 359.0
    # 平均分 359 / 5 = 71.8
    assert result["average"] == 71.8
    # 及格 3 个（92, 76, 84），不及格 2 个（58, 49）
    assert result["passed"] == 3
    assert result["failed"] == 2
    assert result["pass_list"] == [92.0, 76.0, 84.0]
    assert result["fail_list"] == [58.0, 49.0]

    # 空列表不应报错，应该返回全 0
    empty_result = summarize_scores([])
    assert empty_result["count"] == 0
    assert empty_result["average"] == 0.0
    assert empty_result["passed"] == 0
    assert empty_result["failed"] == 0


def test_lookup_model_price_safe_get() -> None:
    """验证字典 .get() 查询支持大小写/空格清理，且未知模型返回 None。"""
    # 正常模型名（故意带上空格和大写字母）
    assert lookup_model_price("  Mini-Chat ") == 1.0
    # 另一个已知模型
    assert lookup_model_price("smart-chat") == 4.5
    # 不存在的模型应该安全返回 None，而不是抛 KeyError
    assert lookup_model_price("does-not-exist") is None


def test_mini_model_config_describe() -> None:
    """验证数据类属性保存正确，且 describe() 输出可读中文描述。"""
    # 创建一个示例模型配置对象
    cfg = MiniModelConfig(name="tiny-llm", layers=4, hidden_dim=128)
    # 检查属性值
    assert cfg.name == "tiny-llm"
    assert cfg.layers == 4
    assert cfg.hidden_dim == 128
    # 检查描述文本里包含关键参数
    desc = cfg.describe()
    assert "tiny-llm" in desc
    assert "4" in desc
    assert "128" in desc


def test_save_and_load_greeting_utf8(tmp_path: Path) -> None:
    """验证使用 with open(..., encoding='utf-8') 可以无损读写中文文本。"""
    # 准备包含中文和标点的问候语
    message = "你好，PyTorch 实验开始了！"
    # 写入 pytest 提供的临时目录并重新读回
    loaded = save_and_load_greeting(tmp_path, message)
    # 读回的内容必须和写入的完全一致
    assert loaded == message
    # 确认临时目录下确实生成了 greeting.txt 文件
    assert (tmp_path / "greeting.txt").exists()


def test_safe_divide_handles_zero() -> None:
    """验证安全除法能正常计算商，并在除数为 0 时捕获异常。"""
    # 正常除法
    ok_res = safe_divide(15, 3)
    assert ok_res["ok"] is True
    assert ok_res["value"] == 5.0
    assert ok_res["error"] is None

    # 除数为 0 时应被 except ZeroDivisionError 接住
    err_res = safe_divide(15, 0)
    assert err_res["ok"] is False
    assert err_res["value"] is None
    assert "0" in str(err_res["error"])


def test_milktea_order_revenue_numpy() -> None:
    """验证 (2, 3) @ (3, 1) 奶茶订单矩阵乘法结果和形状都正确。"""
    # 调用奶茶算账函数
    res = milktea_order_revenue_numpy()
    # 检查矩阵形状符合乘法规则
    assert res["orders_shape"] == (2, 3)
    assert res["prices_shape"] == (3, 1)
    assert res["totals_shape"] == (2, 1)
    # 订单 1: 2*10 + 1*12 + 0*15 = 32；订单 2: 0*10 + 3*12 + 2*15 = 66
    assert res["totals_list"] == [32.0, 66.0]


def test_broadcast_add_bias_numpy() -> None:
    """验证形状 (2, 3) + (3,) 的 NumPy 广播加法。"""
    # 定义 2x3 的二维矩阵
    matrix = np.array([[1, 2, 3], [4, 5, 6]], dtype=np.float64)
    # 定义长度为 3 的一维偏置向量
    bias = np.array([10, 20, 30], dtype=np.float64)
    # 执行广播加法
    output = broadcast_add_bias_numpy(matrix, bias)
    # 预期每一行都加上 [10, 20, 30]
    expected = np.array([[11, 22, 33], [14, 25, 36]], dtype=np.float64)
    # 验证形状不变
    assert output.shape == (2, 3)
    # 验证每个元素都完全相等
    np.testing.assert_allclose(output, expected)


def test_best_device_and_torch_roundtrip_matmul() -> None:
    """验证设备检测合法，且真实设备上的 PyTorch 矩阵乘法结果正确。"""
    # 获取当前环境最佳设备
    device = best_device()
    # 只可能是三种标准设备之一
    assert device in {"cuda", "mps", "cpu"}

    # 在最佳设备上运行真实矩阵乘法并搬回 CPU
    res = torch_roundtrip_matmul()
    # 实际执行设备应与 best_device() 一致
    assert res["device"] == device
    # (2, 3) @ (3, 2) -> (2, 2)
    assert res["shape"] == (2, 2)
    # 手算验证：
    # [1*7 + 2*9 + 3*11, 1*8 + 2*10 + 3*12] = [58, 64]
    # [4*7 + 5*9 + 6*11, 4*8 + 5*10 + 6*12] = [139, 154]
    assert res["values"] == [[58.0, 64.0], [139.0, 154.0]]


def test_autograd_square_check_matches_calculus() -> None:
    """验证 PyTorch 自动求导结果与微积分公式 2x + 2 一致。"""
    # 在 x = 3.0 处求导：y = 3^2 + 2*3 = 15，dy/dx = 2*3 + 2 = 8
    res = autograd_square_check(3.0)
    assert res["device"] in {"cuda", "mps", "cpu"}
    assert res["x"] == pytest.approx(3.0)
    assert res["y"] == pytest.approx(15.0)
    assert res["grad"] == pytest.approx(res["expected_grad"])
    assert res["grad"] == pytest.approx(8.0)

    # 再换一个负数输入 x = -2.5 验证通用性：y = 6.25 - 5 = 1.25，dy/dx = -5 + 2 = -3
    neg_res = autograd_square_check(-2.5)
    assert neg_res["y"] == pytest.approx(1.25)
    assert neg_res["grad"] == pytest.approx(neg_res["expected_grad"])
    assert neg_res["grad"] == pytest.approx(-3.0)
