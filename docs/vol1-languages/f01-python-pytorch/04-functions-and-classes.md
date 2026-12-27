---
title: "第 4 章：函数、类、文件与异常"
---

# 第 4 章：函数、类、文件与异常

前面三章讨论的是单个脚本里的直线执行与基本容器：变量绑定对象，列表和字典组织数据，`if` 与 `for` 控制流程。等程序长到一百行以上，所有逻辑都堆在同一个顶层文件里就会变得难以维护。你改了一处变量名，不知道下面哪一段悄悄依赖了它；你想把某段统计逻辑复用三次，只能复制粘贴三遍；一旦某个文件不存在或者除数为零，整个进程当场崩溃。

这一章引入四个让代码保持边界清晰的工具：函数把一段计算封装成独立契约，类把相关的数据和行为组织在一起，`with` 语句和 `pathlib.Path` 稳妥地管理文件句柄，异常处理与模块导入让程序既能容错，也能拆分成多个协作的文件。

## 函数：契约、返回值与作用域

写函数时，很多人最初把它理解成“把几行代码起个名字，省得反复打字”。这个理解不算错，但只看到了一半。更重要的视角是：函数是一份输入与输出之间的契约。调用者只需要关心要传什么参数、会得到什么返回值，而不必盯着函数内部的每一个临时变量。

为了把契约讲清楚，得先区分两个新手最容易混淆的动作：`print` 和 `return`。`print` 只是把一段文字写到标准输出（通常是你的终端屏幕），它对调用方而言没有任何计算结果——如果一个函数里只写了 `print(a + b)` 而没有 `return`，Python 会默认返回 `None`。你一旦尝试把结果拿去继续计算，比如 `total = add(1, 2) + 10`，就会立刻撞上 `TypeError: unsupported operand type(s) for +: 'NoneType' and 'int'`。`return` 则把计算得到的值真正交回给调用方，让函数可以像积木一样被组合起来。

```python
def add_and_return(a: int, b: int) -> int:
    return a + b

def add_and_print(a: int, b: int) -> None:
    print(a + b)

x = add_and_return(2, 3)   # x 是整数 5，可以继续参与运算
y = add_and_print(2, 3)    # 屏幕上会打印 5，但 y 的值是 None
```

工程里一般只在程序的最外层边界（命令行入口、日志输出、演示脚本）才去 `print`，真正干活的函数只通过 `return` 交付数据。这样一来，它既可以被命令行调用，也可以被单元测试直接断言，还可以被另一个函数作为中间步骤复用。

### 作用域：为什么函数里改变量不会影响外面

在函数内部给一个变量赋值时，Python 默认把它放进这个函数的**局部作用域**（local scope）。函数调用开始时，解释器为这次调用分配一块局部命名空间；函数返回时，这块空间连同里面的局部变量一起销毁。外部的**全局作用域**（global scope）和函数内部的局部作用域是两张不同的名字表，即使两边都叫 `total`，它们指向的也是各自独立的对象。

这种隔离是刻意设计的。试想如果函数里随手写的循环变量 `i` 或累加器 `total` 会悄悄覆盖掉文件顶层的同名变量，阅读任何一段超过五十行的代码都会变成一场噩梦。函数内部如果只读取全局变量而不重新赋值，Python 会在局部找不到时向外层的全局作用域查找；但只要函数体里出现了对 `total` 的赋值语句，Python 在编译字节码时就会把 `total` 判定为局部变量。如果此时你在赋值之前先读取它，就会收到 `UnboundLocalError`。在实际开发里，最稳妥的习惯是把函数需要的数据全部作为参数传进去，把变化的结果通过 `return` 传出来，尽量不要在函数内部依赖或修改全局变量。

### 参数默认值与可变默认参数的陷阱

Python 允许给参数设置默认值，例如 `summarize_scores(scores, pass_line=60)`，调用者大多数时候只需要传 `scores`，特殊情况下再覆盖 `pass_line`。这个设计很实用，但它在 Python 初学者（甚至不少老手）手里藏着一个著名的坑：**可变默认参数**。

看下面这段看似人畜无害的代码：

```python
def append_item(x: str, items: list[str] = []) -> list[str]:
    items.append(x)
    return items

print(append_item("a"))  # ['a']
print(append_item("b"))  # 你以为是 ['b']，实际输出是 ['a', 'b']
```

很多人第一次看到 `['a', 'b']` 都会愣一下。为什么第二次调用明明没有传 `items`，列表里却留着上一次的 `"a"`？答案藏在 Python 执行 `def` 语句的时机里。

在 Python 中，`def` 不是一份静态声明，而是一条**可执行语句**。解释器在模块加载、第一次运行到 `def append_item(...)` 时，就会计算所有默认参数的值，然后把它们存进函数对象的 `__defaults__` 元组里。也就是说，`items=[]` 这个空列表只在定义函数的那一刻创建了**一次**，而不是在每次调用函数时重新创建。之后每一次省略 `items` 的调用，拿到的都是同一个列表对象。第一次 `items.append("a")` 把它改成了 `['a']`，第二次 `items.append("b")` 又往同一个列表里追加了 `"b"`。

因为数字、字符串、元组、`None` 都是不可变对象，把它们作为默认值不会出现跨调用污染；但列表 `[]` 和字典 `{}` 是可变对象，一旦在函数内部原地修改，状态就会在不同调用之间悄悄串台。标准做法非常固定：用 `None` 作为默认值，在函数体内部真正执行时再创建新的列表或字典：

```python
def append_item(x: str, items: list[str] | None = None) -> list[str]:
    if items is None:
        items = []
    items.append(x)
    return items
```

这样一来，每次省略 `items` 时，函数都会新建一个干净的空列表；而如果调用者显式传入了自己已有的列表，函数依然会往传入的列表里追加。只要记住“默认参数在 `def` 定义时求值一次，不在调用时求值”，类似的 Bug 以后你一眼就能看出来。

## 类、实例与 `self` 的真实含义

函数擅长封装一个动作，但很多问题里，数据和操作这些数据的动作天然绑在一起。比如描述一个小型语言模型的配置，它有名称、层数、隐藏层维度，同时你经常需要把它格式化成一段可读的描述，或者检查参数是否合法。如果用零散的变量和函数去维护，很快就会出现 `model_1_name`、`model_1_layers`、`model_2_name`、`model_2_layers` 这种松散的命名。

面向对象里的 `class` 就是用来解决这个问题的。你可以把类看作一份蓝图，把用这个类创建出来的对象看作根据蓝图造出来的具体实例。同一个蓝图可以造出很多份互不干扰的实例，它们各自保存自己的数据（属性），但共享同一套操作方法。

![类蓝图与多个独立实例，以及 with open 自动关闭文件句柄的对比](/images/f01-py-class-and-files.svg)

图左半部分画的就是这件事：一份 `LinearLayer` 蓝图实例化出了 `layer_1` 和 `layer_2`。`layer_1` 的 `in_dim` 是 512、`out_dim` 是 2048，而 `layer_2` 的属性恰恰相反。它们各自占有一块独立的内存字典用来存放属性，但 `forward` 方法只存一份在类里。

理解类的关键，是搞清楚方法签名里那个几乎无处不在的 `self` 到底是什么。新手常以为 `self` 是 Python 的某个神秘关键字。其实它连关键字都不是，只是社区约定俗成的第一个参数名，用来接收**“当前正在调用这个方法的那个实例对象”**。当你写下下面这样的代码：

```python
class LinearConfig:
    def __init__(self, in_dim: int, out_dim: int) -> None:
        self.in_dim = in_dim
        self.out_dim = out_dim

    def summary(self) -> str:
        return f"{self.in_dim} -> {self.out_dim}"

layer = LinearConfig(512, 2048)
print(layer.summary())
```

在底层，Python 做了两步转换。首先在 `LinearConfig(512, 2048)` 时，解释器先在内存里分配一个空实例，再自动调用 `__init__(那个空实例, 512, 2048)`。函数体里的 `self.in_dim = in_dim` 实际上就是往这个刚出生的新实例上挂载属性。其次当你调用 `layer.summary()` 时，Python 会把 `layer` 自动作为第一个参数传进去，等价于 `LinearConfig.summary(layer)`。这就是为什么你在定义方法时必须多写一个 `self` 参数，而在调用时却不需要手动传它。

### 用 `@dataclass` 减少机械样板代码

在工程代码里，我们经常需要定义一类“主要用来装数据”的类，比如模型配置、请求参数、统计结果。如果每个这样的类都手写 `__init__`、`__repr__`（决定打印出来长什么样）和 `__eq__`（决定两个实例用 `==` 比较时是否按字段相等），代码会显得很啰嗦。

标准库 `dataclasses` 提供的 `@dataclass` 装饰器正好替我们生成这些机械代码。回到仓库里的 `llm-from-scratch/labs/f01_python_pytorch/py_basics_lab.py`，里面定义了一个 `MiniModelConfig`：

```python
@dataclass
class MiniModelConfig:
    """用来保存一个小型模型核心参数的数据类。"""

    name: str
    layers: int
    hidden_dim: int

    def describe(self) -> str:
        """返回一句人类一眼就能看懂的配置描述。"""
        return (
            f"模型名称={self.name}，"
            f"层数={self.layers}，"
            f"隐藏维度={self.hidden_dim}"
        )
```

加了 `@dataclass` 之后，你只需要声明三个字段和它们的类型注解，Python 就会在定义类时自动生成接收这三个参数的 `__init__`、清晰的打印格式（如 `MiniModelConfig(name='tiny-gpt', layers=4, hidden_dim=128)`）以及按字段值逐一比较的 `__eq__`。它本质上仍然是一个普通的类，所以你可以像 `describe(self)` 那样继续往里面添加自己的方法。读 PyTorch 或 Transformer 的源码时，各种 `Config`、`Args`、`Batch` 类几乎都采用了这种写法。

## 用 `pathlib.Path` 和 `with open()` 安全读写文件

程序里的变量只活在内存中，进程一退出就全部消失。想要把模型配置、训练日志或者实验结果持久化到硬盘上，就必须读写文件。

新手写文件路径时常常直接拼接字符串，比如 `dir_path + "/" + "greeting.txt"`。这种做法在斜杠重复、末尾多斜杠或者跨操作系统（Windows 用反斜杠 `\`，macOS 和 Linux 用正斜杠 `/`）时很容易出错。Python 标准库的 `pathlib.Path` 用对象来表示路径，并且重载了 `/` 运算符用来安全拼接路径。无论 `tmp_path` 末尾有没有斜杠，`Path(tmp_path) / "greeting.txt"` 都能拼出当前系统规范的路径。

路径拼好之后，真正打开文件时有一个同样关键的问题：资源释放。操作系统给每个进程同时能打开的文件描述符（file handle）数量是有限的。如果你用 `f = open("a.txt", "w")` 打开文件后手动写 `f.close()`，看起来没问题，但正如前面配图右半边画的那样，如果在 `open` 和 `close` 之间发生了任何异常，程序会直接跳出当前代码块，那行 `f.close()` 永远不会被执行。不仅文件句柄可能泄漏，缓冲区里尚未刷到磁盘的数据也可能丢失。

`with` 语句（上下文管理器）就是为了根治这个问题而存在的。进入 `with` 块时，Python 调用文件对象的 `__enter__` 方法把文件句柄交给 `as` 后面的变量；不管代码块是正常执行完毕，还是中途抛出了异常，甚至提前执行了 `return`，Python 都保证在离开 `with` 块时自动调用 `__exit__` 方法关闭文件。

来看 `py_basics_lab.py` 里的 `save_and_load_greeting` 函数：

```python
def save_and_load_greeting(tmp_path: str | Path, text: str) -> str:
    target_file = Path(tmp_path) / "greeting.txt"

    with open(target_file, mode="w", encoding="utf-8") as file:
        file.write(text)

    with open(target_file, mode="r", encoding="utf-8") as file:
        loaded_text = file.read()

    return loaded_text
```

这里还有个不可省略的细节：`encoding="utf-8"`。如果省略 `encoding`，Python 会采用操作系统当前的默认编码。在 macOS/Linux 上通常是 UTF-8，但在某些 Windows 环境下可能是 GBK。只要文本里带有中文或特殊符号，同一份代码换台机器就会报 `UnicodeDecodeError` 或写出乱码。显式指定 `encoding="utf-8"` 是跨平台文本读写的底线习惯。

## 异常处理：`try / except / finally` 的克制用法

文件可能不存在，网络可能超时，用户输入可能是非法字符串，除数可能是零。在运行时，这些错误属于正常世界的一部分，不能指望所有外部输入都永远符合预期。如果完全不做处理，Python 遇到异常就会逐层向上回溯调用栈，直到把整个程序终止并打印一段 traceback。

Python 用 `try / except / finally` 来把可能出错的代码围起来，但关键在于**只捕获你能明确处理的特定异常**。来看 `py_basics_lab.py` 里的 `safe_divide`：

```python
def safe_divide(a: int | float, b: int | float) -> dict[str, object]:
    try:
        result = a / b
    except ZeroDivisionError:
        return {
            "ok": False,
            "value": None,
            "error": "除数不能为 0",
        }

    return {
        "ok": True,
        "value": result,
        "error": None,
    }
```

这里明确写的是 `except ZeroDivisionError:`，而不是光秃秃的 `except:`（裸 `except`）。原因很现实：如果你不小心写错了变量名（`NameError`），或者调用方传进来一个字符串而不是数字（`TypeError`），那些是真正的程序 Bug，你希望它们立刻暴露出来，而不是被笼统的 `except:` 吞掉后伪装成一句“除数不能为 0”。甚至更糟糕的是，裸 `except:` 连用户按 `Ctrl+C` 触发的 `KeyboardInterrupt` 都会拦下来，让程序关都关不掉。

当某项资源不在 `with` 的管辖范围内，或者无论成败都必须记录一条收尾日志、释放一把锁时，可以把收尾动作放进 `finally` 块。即使 `try` 或 `except` 里已经写了 `return`，`finally` 里的代码依然会在函数真正返回之前执行完毕。

## 模块、包与 `if __name__ == "__main__":`

单个 Python 文件就是一个**模块**（module）。当相关的模块多起来时，把它们放进同一个目录，并在目录里放一个 `__init__.py` 文件，这个目录就成了一个**包**（package）。

![包与模块导入树，以及 try / except / finally 三道异常处理流](/images/f01-py-module-import.svg)

`llm-from-scratch/labs/f01_python_pytorch/` 正好就是这样一个标准包。它里面有 `py_basics_lab.py`、`numpy_torch_lab.py` 和 `__init__.py`。`__init__.py` 的作用是把包里散落各处的核心符号集中整理出来对外导出，并且通过 `__all__` 明确声明包的公开接口：

```python
from .py_basics_lab import (
    MiniModelConfig,
    lookup_model_price,
    safe_divide,
    save_and_load_greeting,
    summarize_scores,
)
```

开头那个点 `.py_basics_lab` 是相对导入，意思是“从当前包所在的目录里寻找 `py_basics_lab.py`”。你在外部代码里就可以直接 `from labs.f01_python_pytorch import MiniModelConfig`，而不必记住它具体藏在哪个子文件里。以后如果目录内部需要重构，只要 `__init__.py` 的导出不变，外部调用方一行都不用改。

在运行包里的脚本时，新手经常会遇到 `ModuleNotFoundError`。常见原因是直接跑了 `python my_llm/train.py`，这时 Python 会把 `my_llm/` 目录本身放进模块搜索路径 `sys.path`，导致相对导入和顶层包名导入都找不到上级目录。更稳妥的习惯是从项目根目录使用 `-m` 参数运行模块，比如 `python -m my_llm.train`，Python 会把当前根目录放进搜索路径，包内外的导入关系就不会乱。

最后还有一个几乎每个可运行 `.py` 文件底部都会出现的惯用法：

```python
if __name__ == "__main__":
    cfg = MiniModelConfig(name="tiny-gpt", layers=4, hidden_dim=128)
    print("模型配置：", cfg.describe())
    print("正常除法：", safe_divide(10, 2))
    print("除以零：", safe_divide(10, 0))
```

每个模块都有一个内置变量 `__name__`。当你直接用命令行运行这个文件时，Python 把它的 `__name__` 设为字符串 `"__main__"`，于是下面那段演示代码会执行。而当别的文件（例如单元测试或 `__init__.py`）通过 `import` 导入它时，它的 `__name__` 会变成它的模块路径名（例如 `"labs.f01_python_pytorch.py_basics_lab"`），`if` 条件为假，演示代码就被安静地跳过了。没有这一行保护，任何一次 `import` 都会把测试输出、训练启动甚至文件写入全跑一遍，这是工程里绝不允许的副作用。

## 动手练习

1. 在本地 Python 交互环境或临时脚本里运行一次错误的 `append_item(x, items=[])`，再打印 `append_item.__defaults__`，亲眼观察那个默认列表在两次调用之间如何被原地修改。然后把它改成 `items: list[str] | None = None` 的写法验证结果。
2. 阅读 `llm-from-scratch/labs/f01_python_pytorch/py_basics_lab.py`，尝试给 `MiniModelConfig` 增加一个 `is_valid(self) -> bool` 方法（当 `layers > 0` 且 `hidden_dim > 0` 时返回 `True`）。如果把 `safe_divide` 中的 `ZeroDivisionError` 改成故意不捕获的 `TypeError`，运行 `safe_divide("10", 2)` 会看到什么异常？
3. 用 `python3 -m labs.f01_python_pytorch.py_basics_lab`（在 `llm-from-scratch` 目录下）直接运行模块，观察 `if __name__ == "__main__":` 分支的输出；再打开 Python 交互环境执行 `import labs.f01_python_pytorch.py_basics_lab as lab`，确认导入时不会触发任何打印。
