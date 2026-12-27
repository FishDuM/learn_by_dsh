# 第 1 篇：完全零基础编程启蒙——5 分钟写出人生第一个程序

如果你以前**从来没有写过一行代码**，看到 `function`、`def`、`console.log` 就觉得头皮发麻——这一篇就是专门为你准备的。我们不讲任何计算机专业黑话，只用生活里最常见的东西，带你 5 分钟彻底看懂程序的 4 个积木：**变量、判断与循环、函数、以及读懂报错**。

读完这一篇，你会在 **Python** 和 **TypeScript** 里各自跑通第一个小程序。

---

## 1. 先记住一句话：程序只是一份“写给电脑看的菜谱”

电脑其实特别“笨”——它不懂你的眼神，也不会自己猜你的意思。你让它干活，必须把每一步写成非常明确的句子，放在一个纯文本文件里，它才会**从上到下、老老实实一行一行执行**。

写给电脑看的菜谱，用的语言叫**编程语言**。在本书里，我们只学两种最实用的：

- **Python**：写法最像英语，专门用来**训练大模型、跑 PyTorch 矩阵计算和强化学习**（`llm-from-scratch/`）。
- **TypeScript（简称 TS）**：在 JavaScript 基础上加了“类型防呆标签”，专门用来**搭建 `my-dsh` 智能体后端、终端界面和网页**（`my-dsh/`）。

---

## 2. 第一个积木：变量（贴了标签的收纳盒）

想象你在桌子上放了 3 个收纳盒：一个贴着 `name` 标签装着名字 `"Alice"`，一个贴着 `score` 标签装着数字 `95`，一个贴着 `passed` 标签装着判断结果 `true`。**这些贴了标签的收纳盒，就叫“变量”**。

![变量是贴了标签的收纳盒：Python 与 TypeScript 的常见数据类型](/images/f00-variables-and-memory.svg)

看看同一件事在 Python 和 TypeScript 里分别怎么写：

```python
# Python 写法（直接写名字就能建盒子，不用加关键字）
name = "Alice"       # 字符串（文字，一定要用引号包起来）
score = 95           # 整数（不带小数点的数字）
price = 18.5         # 小数（浮点数）
passed = True        # 布尔值（只有 True 对 / False 错 两种，注意首字母大写）

print(name, "考了", score, "分，及格了吗？", passed)
```

```ts
// TypeScript 写法（用 const 声明不常换内容的盒子，let 声明会改内容的盒子）
const name: string = "Alice"     // string 表示“文字”
let score: number = 95           // number 表示“数字（整数和小数都算）”
const price: number = 18.5
const passed: boolean = true     // boolean 表示“true 或 false（全小写）”

console.log(name, "考了", score, "分，及格了吗？", passed)
```

> **试着跑一下**：打开终端，复制下面两行分别回车看看结果：
>
> ```bash
> .venv/bin/python -c 'name="Alice"; score=95; print(name, score)'
> # 预期输出：Alice 95
>
> node -e 'const name="Alice"; const score=95; console.log(name, score)'
> # 预期输出：Alice 95
> ```

---

## 3. 第二个、第三个和第四个积木：分支、循环、函数与看懂报错

任何再庞大的软件——不管是微信还是 DeepSeek 大模型——拆到最底层都离不开另外 3 个基础积木：

1. **分支（`if / else`）**：就像路口指示牌——“如果分数 `>= 60`，打印及格；否则打印加油”。
2. **循环（`for`）**：就像流水线——“把列表里的 5 个订单，**逐个**算一遍价格”。
3. **函数（`def` / `function`）**：就像榨汁机——把水果放进去（参数），按下按钮（函数体），吐出果汁（`return` 返回值）。下次想再榨汁，不用重新造一台机器，喊它的名字就行。

![编程三大核心结构（分支、循环、函数）与报错行号定位](/images/f00-loops-functions-errors.svg)

来看一份完整的“计算成绩是否及格”对比代码，每一行都加了中文解释：

```python
# 定义一个名叫 check_score 的“榨汁机”（函数），接收一个数字 score
def check_score(score):
    # 如果分数大于等于 60（注意 Python 用冒号和 4 个空格缩进表示“属于里面”）
    if score >= 60:
        return "及格"
    # 否则
    else:
        return "需要复习"

# 准备一排待检查的成绩（列表，用方括号包起来）
scores = [92, 55, 78]

# 逐个取出成绩，交给函数检查
for s in scores:
    result = check_score(s)
    print(s, "->", result)
```

再看 TypeScript 版本（几乎长得一模一样，只是用花括号 `{ }` 代替缩进）：

```ts
// 定义一个函数，要求传入 number 类型的 score，承诺返回 string 类型
function checkScore(score: number): string {
  if (score >= 60) {
    return "及格"
  } else {
    return "需要复习"
  }
}

// 准备一组数字（数组）
const scores: number[] = [92, 55, 78]

// 逐个遍历数组里的每个成绩
for (const s of scores) {
  const result = checkScore(s)
  console.log(s, "->", result)
}
```

## 4. 看到红字报错？先看这 3 个信息

新手最怕屏幕冒出红字，其实报错信息是电脑在帮你指路。比如你把 `print(name)` 不小心打错成了 `prnt(name)`：

```text
Traceback (most recent call last):
  File "hello.py", line 3, in <module>
    prnt(name)
NameError: name 'prnt' is not defined
```

你只需要盯住 3 件事：
1. **哪一行**：`line 3`（第 3 行）；
2. **错误类型**：`NameError`（名字不认识）；
3. **人话翻译**：电脑不认识 `prnt` 这个词，是不是你漏打了一个字母 `i`？

---

## 5. 小结与下一步

你已经看到并跑通了编程世界的 4 块基础积木（变量、分支循环、函数、读报错）。每一行代码都是按规则执行的普通指令。

接下来，我们按循序渐进的节奏进入 **卷一：双语言核心**：
- 先学 **[F01-1：Python 变量、数字与字符串](/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings)**（为后面用 PyTorch 训大模型打地基）；
- 再学 **[F02-1：JavaScript 对象、数组流水线与防踩坑](/vol1-languages/f02-js-ts-monorepo/01-js-basics-objects-and-arrays)**（为后面用 TypeScript 写 `my-dsh` 和网页/终端打地基）。
