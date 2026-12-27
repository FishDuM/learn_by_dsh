# 第 1 篇：JavaScript 基础——对象、数组流水线与防踩坑

上一篇里，你已经用 `const`、`if/else`、`for` 和函数写出了人生第一个小程序。你现在其实已经握住了编程的 4 块基础积木。

但在真实的 `my-dsh` 智能体工程里，电脑处理的数据很少只是孤零零的一个数字或一句话。它要处理的是**一份订单、一条聊天消息、一组工具调用记录、一份超时配置**。

这一篇，我们用生活里最熟悉的比喻——**带格子的小档案袋、工厂流水线、快递签收单**——带你一步步吃透 JavaScript（以及 TypeScript 底层）最常用、也最容易踩坑的 6 个核心招式。

---

## 1. 先立规矩：`const` 和 `let` 到底怎么选？

在 `01-first-program.md` 里，我们把变量比作贴了标签的收纳盒。JavaScript 给了你两种“封箱胶带”：

- **`const`（锁死标签）**：一旦贴好标签装进东西，就**不许再把标签撕下来贴到另一个东西上**。
- **`let`（活页标签）**：以后如果确实需要换内容（比如计分板上的分数不断往上加），才用 `let`。

> 顺便提一句：老教材里偶尔会看到 `var`，它在现代工程里已经彻底退休了，因为它很容易悄悄串改别的区块的变量。你只需要记住：**平时无脑先写 `const`，只有发现真的要重新赋值时，再改成 `let`**。

很多初学者看到 `const` 会有一个误解：“用 `const` 装的东西，是不是永远一点都不能变？”

其实不是！**`const` 锁住的是“标签绑定的那个盒子”，不是盒子里面的小格子**。打个比方：你用 502 胶水把门牌号 `room` 粘在了 302 房间的门上，你不能把门牌号拆下来贴到 305 门上；但你完全可以走进 302 房间，把桌上的台灯挪个位置。

来看看代码里的表现：

```ts
// 用 const 声明一个数字：以后不能再写 count = 2（会报错）
const count = 1

// 用 let 声明一个计数器：因为等下要递增，所以用 let
let score = 90
score = 95 // 合法：把标签指向了新的数字 95

// 用 const 声明一个对象（档案袋）
const user = { name: "小林", level: 1 }

// 合法！我们没有换掉 user 这个档案袋，只是改了袋子里的 level 纸条
user.level = 2

// 如果你取消下面这行的注释，就会立刻报错：Assignment to constant variable.
// user = { name: "小王", level: 1 }

console.log("count:", count, "score:", score, "user:", user)
```

把上面这段思想记成一句口诀：**能用 `const` 就绝不用 `let`；改属性可以，换盒子不行**。这样别人读你的代码时，一眼就知道哪些名字从头到尾都没被偷偷掉包。

### 试着跑一下：触发一次 `const` 保护

打开终端，运行下面两条命令，感受一下 `const` 的“防呆护栏”：

```bash
node -e 'const u = { name: "小林", level: 1 }; u.level = 2; console.log(u)'
# 预期输出：{ name: '小林', level: 2 }

node -e 'const count = 1; count = 2'
# 预期输出（会看到报错，这正是预期的）：
# TypeError: Assignment to constant variable.
```

---

## 2. 箭头函数：把“榨汁机”写得更短、更顺手

你还记得上一篇的普通函数 `function checkScore(score) { ... }` 吗？在现代 JavaScript 和 TypeScript 里，人们更喜欢用**箭头函数（Arrow Function）**来写短小的加工步骤。

你可以把 `=>` 读成“**变成**”或者“**送进去加工成**”。就像餐厅点单机上的流水牌：`苹果 => 苹果汁`。

来看看普通写法和箭头写法的对比，每一行都标了中文说明：

```ts
// 写法一：上一篇学过的传统 function 写法
function doubleTraditional(x: number): number {
  return x * 2
}

// 写法二：箭头函数（带花括号，需要自己写 return）
const doubleArrow = (x: number): number => {
  return x * 2
}

// 写法三：当函数体只有“返回一句话”时，花括号和 return 都可以省掉！
const doubleShort = (x: number): number => x * 2

// 接收两个参数的箭头函数：记住多个参数必须用圆括号包起来
const add = (a: number, b: number): number => a + b

// 没有参数的箭头函数：写一对空圆括号 () => ...
const getGreeting = (): string => "你好，欢迎来到 JS/TS 世界。"

console.log(doubleTraditional(5), doubleArrow(5), doubleShort(5))
console.log(add(3, 7), getGreeting())
```

> **新手最容易漏的一个小细节**：如果你打算让箭头函数**直接返回一个对象** `{ name: "小林" }`，必须用圆括号把花括号包起来：`() => ({ name: "小林" })`。否则电脑会把那对花括号误以为是“函数体的开始”，而不是一个对象。

::: details 进阶小贴士：箭头函数和普通函数还有什么隐藏区别？
除了写起来更短，箭头函数还有一个非常重要的特性：**它没有自己独立的 `this`**。

在老式 JavaScript 里，把一个普通函数传进定时器或按钮回调时，`this` 经常会莫名其妙跑偏成 `undefined`，让无数开发者头疼。箭头函数直接“借用”外面那一层代码的 `this`，就像站在透明玻璃房里往外看一样，永远不会迷路。这就是为什么在现代 `React`、`Node.js` 和 `my-dsh` 里，回调函数几乎清一色都使用箭头函数。
:::

---

## 3. 对象、解构赋值与默认值：拆快递的正确姿势

现实世界里的东西通常有很多属性。比如外卖订单上的一杯奶茶，不会只有一个数字，它同时有**名字、价格、数量、是否加冰**。

在 JavaScript 里，我们用**对象（Object）**——也就是一对花括号 `{ }` 加上“**属性名: 值**”——把这些信息装进同一个档案袋里：

```ts
// 创建一个表示商品的对象
const item = {
  name: "杨枝甘露",     // 商品名称（字符串）
  price: 18,            // 单价（数字）
  quantity: 2,          // 数量（数字）
  note: "少糖去冰",     // 备注（字符串）
}

// 用“点号 .”从档案袋里取出对应字段
console.log(item.name, "单价：", item.price)
```

如果我们要从 `item` 里同时拿好几个字段，传统写法要写一堆 `item.xxx`，又长又啰嗦：

```ts
// 传统写法：重复写了 3 次 item.
const nameOld = item.name
const priceOld = item.price
const quantityOld = item.quantity
```

于是 JavaScript 提供了**解构赋值（Destructuring）**——你可以把它想象成**拆快递**：把箱子放在等号右边，在等号左边写上你想掏出来的东西名字，电脑就会自动帮你一一对应取出来。

更贴心的是，解构时还能顺便塞一个**默认值**，万一商家忘了填价格（`price` 是 `undefined`），就自动用兜底值顶上：

```ts
// 准备一个没有填写 price 的商品对象（模拟接口偶尔漏字段）
const sampleOrder: { name: string; price?: number; quantity?: number } = {
  name: "经典原味奶茶",
}

// 解构赋值 + 默认值：
// 1. 取出 name
// 2. 取出 price；如果它是 undefined，就自动使用默认值 10
// 3. 取出 quantity；同时顺手改个本地变量名叫 qty，默认值 1
const { name, price = 10, quantity: qty = 1 } = sampleOrder

console.log(`${name}：单价 ${price} 元 × ${qty} 杯`)
```

还有一种很常见的操作叫**展开运算符 `...`**（三个点），就像复印机：把旧档案袋里的内容**全部复印到新袋子里**，再单独覆盖你想改的那一项，原袋子保持不变。

```ts
// 基础配置档案袋
const baseConfig = { host: "localhost", port: 3000, timeoutMs: 5000 }

// 复印一份 baseConfig，只把 port 改成 8080，绝不污染原对象！
const nextConfig = { ...baseConfig, port: 8080 }

console.log("原配置：", baseConfig)
console.log("新配置：", nextConfig)
```

在 `my-dsh` 的状态更新、配置合并以及后续的 React 组件里，**“不改旧对象，而是用 `{ ...old, changed }` 造新对象”**是最核心的防 Bug 习惯之一。

### 试着跑一下：解构与默认值

在终端里直接跑一遍，验证一下 `price = 10` 什么时候会生效：

```bash
node -e '
const a = { name: "奶茶" };
const b = { name: "咖啡", price: 0 };
const { name: n1, price: p1 = 10 } = a;
const { name: n2, price: p2 = 10 } = b;
console.log(n1, p1, "|", n2, p2);
'
# 预期输出：奶茶 10 | 咖啡 0
```

看最后那个输出：**`咖啡 0`**。因为 `b.price` 是 `0`（不是 `undefined`），所以解构默认值没有把“免费赠饮的 0 元”错误地覆盖成 `10` 元。记住这一点，第 5 节我们会专门拿它和 `||` 做一次对比。

---

## 4. 数组流水线：`map`、`filter`、`reduce`

如果一个对象是“一份档案”，那么**数组（Array）**就是“一排整齐排队的档案”。

假设我们收到了一批订单，里面混着**已取消的废单**、**正常的有效单**，我们想算出“所有有效订单的**总金额**”。

在 `01-first-program.md` 里，你可以写一个 `for` 循环，建一个临时变量 `let total = 0`，边判断边累加。但当数据加工超过 2 步时，用**工厂传送带（数组流水线）**会让代码像读句子一样清楚！

![数组流水线：filter 筛选、map 加工、reduce 汇总](/images/f02-js-array-pipeline.svg)

你只要记住传送带上的 3 台核心机器：

| 机器名称 | 生活比喻 | 输入 → 输出 | 会不会改原数组？ |
| --- | --- | --- | --- |
| `filter` | **安检筛子** | 一排商品 → 留下满足条件的（数量变少或不变） | 不会，产新数组 |
| `map` | **贴标/加工机** | 一排商品 → 每个一一变形（数量完全不变） | 不会，产新数组 |
| `reduce` | **打包收银机** | 一排数字/商品 → 滚雪球合成**1 个最终结果** | 不会，产单个值 |

来看看这 3 台机器连成一条流水线后有多优雅，每一行都加了中文解释：

```ts
// 定义一排原始订单（每条订单有名称、单价、数量、是否已取消）
const orders = [
  { name: "机械键盘", price: 299, quantity: 1, cancelled: false },
  { name: "退货鼠标", price: 89, quantity: 2, cancelled: true },
  { name: "蓝牙耳机", price: 150, quantity: 2, cancelled: false },
  { name: "免费贴纸", price: 0, quantity: 3, cancelled: false },
]

// 启动 3 段式流水线：
const totalPrice = orders
  // 第 1 站 filter（安检筛子）：只留下“没有被取消”且“单价大于 0”的有效订单
  .filter((order) => !order.cancelled && order.price > 0)
  // 第 2 站 map（加工机）：把每条订单变成它的“小计金额”（单价 × 数量）
  .map((order) => order.price * order.quantity)
  // 第 3 站 reduce（收银机）：从 0 元开始，把每一笔小计逐个累加进 sum
  .reduce((sum, subtotal) => sum + subtotal, 0)

console.log("有效订单总金额：", totalPrice) // 299 + 300 = 599
console.log("原订单数量依然是：", orders.length) // 原数组完好无损，还是 4 条
```

第一次看 `reduce((sum, subtotal) => sum + subtotal, 0)` 时，初学者常常犯迷糊：“`sum` 是哪儿冒出来的？”

其实它就是收银台旁边的**累计纸条**：
- 后面的 `0` 是开店前的**初始金额**；
- 第 1 笔 `299` 过来时，`sum` 是 `0`，算完 `0 + 299 = 299`，成为下一轮的新 `sum`；
- 第 2 笔 `300` 过来时，`sum` 是 `299`，算完 `299 + 300 = 599`，成为最终结果。

> **为什么工程师特别爱写流水线？** 因为**每一步只干一件小事**，而且**不破坏原数据**。如果结果算错了，你可以在两行之间随便插一句查看中间产物，调试起来非常轻松。

::: details 进阶小贴士：除了 map / filter / reduce，还有 4 个高频好帮手
在日常写 `my-dsh` 时，你还会经常遇到它们：
- **`find`**：找到**第一个**符合条件的元素就立刻停下来（找不到返回 `undefined`）；
- **`some`**：只要有**至少一个**满足条件就返回 `true`（类似“这批订单里有退货单吗？”）；
- **`every`**：必须**全部**满足条件才返回 `true`（类似“所有工具都加载好了吗？”）；
- **`includes`**：简单判断数组里包不包含某个值（如 `["a", "b"].includes("a")`）。
:::

---

## 5. 可选链 `?.` 与经典大坑 `0 || 5000` vs `0 ?? 5000`

在真实工程里，网络接口传过来的数据经常“缺胳膊少腿”。比如你去查某个用户的收货城市 `user.profile.address.city`，结果这个新用户还没填 `profile`，它其实是 `undefined`。

如果你硬写 `user.profile.address.city`，程序会当场崩溃，甩给你一条最臭名昭著的报错：
`TypeError: Cannot read properties of undefined (reading 'address')`

**可选链 `?.`** 就像一个温柔的门卫：**“左边如果是 `null` 或 `undefined`，就礼貌地停下来直接返回 `undefined`，绝对不硬闯报错！”**

```ts
// 模拟一个还没完善资料的新用户
const newUser: { name: string; profile?: { address?: { city?: string } } } = {
  name: "小陈",
}

// 加上 ?. 后，每一层都会先检查是否存在，再往里走
const city = newUser.profile?.address?.city ?? "未填写城市"

console.log(newUser.name, "所在城市：", city)
```

好了，现在看**本篇最容易踩、也最值得记住的一个坑**：`||`（逻辑或）和 `??`（空值合并）的区别。

![解构默认值、可选链 ?. 以及 || 与 ?? 的致命差异](/images/f02-js-destructure-nullish.svg)

假设你在写一个超时配置函数：用户传入 `timeoutMs`，如果用户**没传**（`undefined`）或者传了 `null`，就默认用 `5000` 毫秒；如果用户**故意传了 `0` 毫秒**（意思是“立刻超时/不等待”），必须尊重用户的 `0`！

很多新手会顺手写 `timeoutMs || 5000`，结果就酿成了大 bug！为什么？因为：
- **`||` 的眼睛太挑剔**：只要左边是**假值（falsy）**——包括 `0`、`""`（空字符串）、`false`、`NaN`、`null`、`undefined`——它都会强行把它扔掉，换成右边的值！
- **`??` 非常讲原则**：它**只把 `null` 和 `undefined` 当成“没传值”**。对于 `0`、`""`、`false`，它都会老老实实保留！

来看一组清晰的实测对比：

```ts
// 定义两个超时选择函数，只差一个符号（|| 还是 ??）
const pickWithOr = (ms?: number | null): number => ms || 5000
const pickWithNullish = (ms?: number | null): number => ms ?? 5000

console.log("传 0 时  => || 返回:", pickWithOr(0), " | ?? 返回:", pickWithNullish(0))
console.log("传 null  => || 返回:", pickWithOr(null), " | ?? 返回:", pickWithNullish(null))
console.log("传 undef => || 返回:", pickWithOr(undefined), " | ?? 返回:", pickWithNullish(undefined))
console.log("传 1200  => || 返回:", pickWithOr(1200), " | ?? 返回:", pickWithNullish(1200))
```

预期输出结果：

```text
传 0 时  => || 返回: 5000  | ?? 返回: 0
传 null  => || 返回: 5000  | ?? 返回: 5000
传 undef => || 返回: 5000  | ?? 返回: 5000
传 1200  => || 返回: 1200  | ?? 返回: 1200
```

看第一行。在 `my-dsh` 里，如果用户把重试次数设为 `0`、把超时设为 `0`、把提示前缀设为空字符串 `""`，用 `||` 就会把用户填写的合法配置悄悄吞掉，换成默认的大数值，这种 Bug 特别隐蔽。**所以，给默认值时，优先用 `??`。**

---

## 6. 实战连线：直通 `my-dsh` 的 `ts-foundations.ts`

这一篇学到的所有招式，在后续 `my-dsh/packages/util/src/ts-foundations.ts` 里会被直接组合成两个非常实用的工具函数：`summarizeOrderPrices`（订单价格汇总流水线）和 `pickTimeoutMs`（安全超时取值）。

下面把它们的完整实现逻辑写出来，你可以在自己本机直接运行验证，每一行都标注了清晰解释：

```ts
// 定义单条订单的结构（第 3 篇会系统学习 interface 和 type）
interface OrderItem {
  name: string
  price?: number
  quantity?: number
  cancelled?: boolean
}

// 订单汇总结果结构
interface OrderSummary {
  validCount: number   // 有效订单条数
  totalAmount: number  // 有效订单总金额
  itemNames: string[]  // 有效商品名称列表
}

// 工具函数 1：用解构默认值 + filter/map/reduce 流水线汇总订单
export function summarizeOrderPrices(orders: readonly OrderItem[]): OrderSummary {
  // 先用 filter 剔除已取消的订单
  const validOrders = orders.filter((order) => !order.cancelled)

  // 用 map 提取商品名列表（如果缺 name 也不用担心类型报错）
  const itemNames = validOrders.map((order) => order.name)

  // 用 reduce + 解构默认值汇总金额（默认单价 0、默认数量 1）
  const totalAmount = validOrders.reduce((sum, order) => {
    const { price = 0, quantity = 1 } = order
    return sum + price * quantity
  }, 0)

  return {
    validCount: validOrders.length,
    totalAmount,
    itemNames,
  }
}

// 工具函数 2：用 ?? 安全挑选超时毫秒数（绝不吞掉合法的 0）
export function pickTimeoutMs(configured?: number | null, fallback = 5000): number {
  return configured ?? fallback
}

// 直接自测一次
const demoSummary = summarizeOrderPrices([
  { name: "键盘", price: 299, quantity: 1 },
  { name: "已取消订单", price: 999, quantity: 1, cancelled: true },
  { name: "数据线", price: 25, quantity: 2 },
  { name: "赠品贴纸" }, // 没填 price 和 quantity，会走默认值 0 和 1
])

console.log("汇总结果：", demoSummary)
console.log("用户传 0ms：", pickTimeoutMs(0))
console.log("用户未配置：", pickTimeoutMs(undefined))
```

把上面这段代码保存成任意临时 `.ts` 文件并用 `npx tsx` 运行时，预期输出是：

```text
汇总结果： { validCount: 3, totalAmount: 349, itemNames: [ '键盘', '数据线', '赠品贴纸' ] }
用户传 0ms： 0
用户未配置： 5000
```

你已经把“对象、解构、默认值、箭头函数、数组三件套流水线、可选链、`??` 空值合并”串起来跑通了一遍。

---

## 7. 动手实验

### 实验 1：一行命令对比 `||` 与 `??`（必做）

在终端直接粘贴运行，亲眼看 `0`、`""`、`false` 在两个运算符下的命运：

```bash
node -e '
for (const v of [0, "", false, null, undefined, 42]) {
  console.log(JSON.stringify(v), "=> ||:", v || "DEFAULT", "| ??:", v ?? "DEFAULT");
}
'
```

预期输出：

```text
0 => ||: DEFAULT | ??: 0
"" => ||: DEFAULT | ??: 
false => ||: DEFAULT | ??: false
null => ||: DEFAULT | ??: DEFAULT
undefined => ||: DEFAULT | ??: DEFAULT
42 => ||: 42 | ??: 42
```

### 实验 2：给你的订单流水线加一条“满减”规则

用 `npx tsx -e` 运行下面这段挑战：找出所有未取消且单价 `>= 20` 的商品，先算总价；如果总价 `>= 300`，立减 `30` 元：

```bash
npx tsx -e '
const orders = [
  { name: "鼠标", price: 120, quantity: 2, cancelled: false },
  { name: "贴纸", price: 5, quantity: 10, cancelled: false },
  { name: "旧键盘", price: 300, quantity: 1, cancelled: true },
  { name: "键帽", price: 80, quantity: 1, cancelled: false },
];
const subtotal = orders
  .filter((o) => !o.cancelled && o.price >= 20)
  .map((o) => o.price * o.quantity)
  .reduce((acc, n) => acc + n, 0);
const finalPrice = subtotal >= 300 ? subtotal - 30 : subtotal;
console.log({ subtotal, finalPrice });
'
# 预期输出：{ subtotal: 320, finalPrice: 290 }
```

### 思考题

1. 如果一个配置项 `{ retries: 0 }` 被解构为 `const { retries = 3 } = config`，结果是 `0` 还是 `3`？如果传入 `{ retries: null }` 呢？
2. 为什么在 `filter -> map -> reduce` 流水线里，通常建议**先 `filter` 再 `map`**，而不是反过来？

---

## 8. 前沿拓展

现代 JavaScript（ES2023–ES2025）还在不断让“不改原数据”的写法更舒服：

- **非破坏性数组方法（ES2023）**：以前 `arr.sort()` 和 `arr.reverse()` 会偷偷把原数组改乱，现在有了 `arr.toSorted()`、`arr.toReversed()` 和 `arr.with(index, newValue)`，它们和 `map`/`filter` 一样，永远返回全新数组，原数组丝毫不动。
- **`Object.groupBy`（ES2024）**：想把一排订单按 `{ paid, cancelled }` 分组，以前得手写一段长长的 `reduce`，现在一行 `Object.groupBy(orders, (o) => (o.cancelled ? "cancelled" : "paid"))` 就能直接分好类。

::: details 进阶小贴士：为什么不可变（Immutable）思维在工程里越来越流行？
当你和 10 个同事一起维护一个几十万行代码的系统（或者你自己同时打开 `my-dsh` 的后端、TUI 界面和日志模块）时，最难查的 Bug 往往是：“**谁在 200 行之外偷偷改了我数组里的第 3 项？**”

用 `{ ...obj }`、`filter`、`map`、`toSorted` 产生新副本，让每次数据变化都像拍照留档一样清楚。后面学到 React（F03）时你会发现，React 判断“要不要重新画界面”的秘诀，正是看你有没有给它一个新的对象引用！
:::

下一篇，我们来看 JavaScript 的异步机制：**单线程事件循环（`Event Loop`）、`Promise` 与 `AbortSignal` 取消信号**。
