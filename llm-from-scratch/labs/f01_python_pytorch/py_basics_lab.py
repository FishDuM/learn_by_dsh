"""F01-A：Python 基础语法入门实验。

这个文件里的每个函数都只做一件小事，并且附带了逐行中文注释，
帮助你快速掌握以下核心语法：
- 变量、列表（list）与循环（for）
- 字典（dict）与安全取值（.get）
- 数据类（dataclass）与方法
- 上下文管理器（with open）读写 UTF-8 文本文件
- 异常处理（try / except ZeroDivisionError）
"""

# 导入 dataclass 装饰器，它可以帮我们自动生成类的初始化方法和打印格式
from dataclasses import dataclass

# 导入 Path，用来更安全、跨平台地拼接文件路径
from pathlib import Path

# 定义一个默认的模型单价字典（单位：元 / 百万 Token，仅作教学示例）
MODEL_PRICES: dict[str, float] = {
    "mini-chat": 1.0,
    "smart-chat": 4.5,
    "code-helper": 6.0,
}


def summarize_scores(
    scores: list[int | float],
    pass_line: int | float = 60,
) -> dict[str, object]:
    """统计一组分数的总数、总分、平均分以及及格/不及格人数。

    参数：
        scores: 分数列表，例如 [80, 55, 92]。
        pass_line: 及格分数线，默认 60 分。

    返回：
        包含统计结果的字典。
    """
    # 如果传入的是空列表，提前返回全 0 结果，避免后面除以 0 报错
    if not scores:
        return {
            "count": 0,
            "total": 0.0,
            "average": 0.0,
            "passed": 0,
            "failed": 0,
            "pass_list": [],
            "fail_list": [],
        }

    # 用变量记录累加的总分，初始值为 0.0（浮点数）
    total = 0.0
    # 准备两个空列表，分别用来收集及格的分数和不及格的分数
    pass_list: list[float] = []
    fail_list: list[float] = []

    # 用 for 循环依次取出列表里的每一个分数
    for raw_score in scores:
        # 统一转成 float，方便整数和小数混用
        score = float(raw_score)
        # 把当前分数累加到总分上
        total += score
        # 判断当前分数是否达到及格线
        if score >= pass_line:
            # 及格就放进 pass_list
            pass_list.append(score)
        else:
            # 不及格就放进 fail_list
            fail_list.append(score)

    # 列表长度就是分数的个数
    count = len(scores)
    # 平均分 = 总分 / 个数，并保留两位小数方便阅读
    average = round(total / count, 2)

    # 把所有统计结果打包成字典返回
    return {
        "count": count,
        "total": round(total, 2),
        "average": average,
        "passed": len(pass_list),
        "failed": len(fail_list),
        "pass_list": pass_list,
        "fail_list": fail_list,
    }


def lookup_model_price(model_name: str) -> float | None:
    """根据模型名字安全查询单价，找不到时返回 None 而不是报错。

    参数：
        model_name: 模型名称字符串，例如 "mini-chat"。

    返回：
        对应的单价（float）；如果模型不存在，则返回 None。
    """
    # 去掉用户输入首尾可能多余的空格，再统一转成小写方便匹配
    normalized_name = model_name.strip().lower()
    # 使用 .get() 安全查字典：键不存在时会返回第二个参数 None，不会抛出 KeyError
    return MODEL_PRICES.get(normalized_name, None)


# 使用 @dataclass 装饰器定义一个简单的模型配置类
@dataclass
class MiniModelConfig:
    """用来保存一个小型模型核心参数的数据类。"""

    # 模型名称
    name: str
    # 网络层数（正整数）
    layers: int
    # 隐藏层维度（每层向量有多少个数字）
    hidden_dim: int

    def describe(self) -> str:
        """返回一句人类一眼就能看懂的配置描述。"""
        # 使用 f-string 把三个属性拼接到中文句子里
        return (
            f"模型名称={self.name}，"
            f"层数={self.layers}，"
            f"隐藏维度={self.hidden_dim}"
        )


def save_and_load_greeting(tmp_path: str | Path, text: str) -> str:
    """把一段问候语写入 UTF-8 文本文件，再重新读出来验证内容一致。

    参数：
        tmp_path: 临时目录路径，可以是字符串或 Path 对象。
        text: 要写入文件的文字内容。

    返回：
        从文件中重新读取到的文字内容。
    """
    # 确保目录路径是 Path 对象，并用 / 运算符拼出完整文件路径
    target_file = Path(tmp_path) / "greeting.txt"

    # 使用 with 语句打开文件（"w" 表示写入模式），指定 UTF-8 防止中文乱码
    # with 会在代码块结束时自动关闭文件，即使中途出错也不会泄漏文件句柄
    with open(target_file, mode="w", encoding="utf-8") as file:
        # 把文本内容写入文件
        file.write(text)

    # 再次使用 with 语句打开同一个文件（"r" 表示只读模式）
    with open(target_file, mode="r", encoding="utf-8") as file:
        # 一次性读取文件里的全部文本
        loaded_text = file.read()

    # 把读回来的内容返回给调用者
    return loaded_text


def safe_divide(a: int | float, b: int | float) -> dict[str, object]:
    """安全地计算 a / b，遇到除以 0 时优雅返回错误说明。

    参数：
        a: 被除数。
        b: 除数。

    返回：
        成功时返回 {"ok": True, "value": 商, "error": None}；
        除以 0 时返回 {"ok": False, "value": None, "error": 错误提示}。
    """
    # 把可能出错的除法放在 try 代码块里
    try:
        # 正常执行除法运算
        result = a / b
    # 如果 b 是 0，Python 会抛出 ZeroDivisionError，我们在这里接住它
    except ZeroDivisionError:
        # 返回清晰的结构化结果，告诉调用者失败了以及原因是什么
        return {
            "ok": False,
            "value": None,
            "error": "除数不能为 0",
        }

    # 没有出错时，返回成功标记和计算结果
    return {
        "ok": True,
        "value": result,
        "error": None,
    }


# 只有直接运行本文件（python py_basics_lab.py）时，下面的演示代码才会执行
if __name__ == "__main__":
    # 演示分数统计
    print("分数统计：", summarize_scores([92, 58, 76, 84, 49]))
    # 演示安全查字典
    print("已知模型价格：", lookup_model_price("mini-chat"))
    print("未知模型价格：", lookup_model_price("unknown-model"))
    # 演示数据类
    cfg = MiniModelConfig(name="tiny-gpt", layers=4, hidden_dim=128)
    print("模型配置：", cfg.describe())
    # 演示安全除法
    print("正常除法：", safe_divide(10, 2))
    print("除以零：", safe_divide(10, 0))
