# 第 3 篇：TypeScript 防弹衣——编译期类型、可辨识联合与泛型

在前面两篇里，你已经能用 JavaScript 写出非常漂亮的数据流水线和异步流程。但你可能也隐隐有点担心：“万一我把 `price` 拼错成 `pirce`，或者把一个数字误传给需要字符串的函数，是不是非得等到程序上线运行、用户点了那个按钮，它才会当场崩溃？”

**TypeScript（简称 TS）** 就是为了在运行前提前拦下这类问题。

它没有发明一门全新的运行引擎，而是像一个细心的质检员：在你**真正运行程序之前**，就把拼写错误、缺字段、类型不匹配的问题用红波浪线标出来。这一篇把 TypeScript 最核心的 6 个概念讲清楚。

---

## 1. 第一件必须想通的事：编译期检查 vs 运行期类型擦除

学习 TypeScript 最大的分水岭，就是彻底搞懂**“写代码的时候”**和**“程序跑起来的时候”**这两件事是完全分开的！

打个比方：**类型注解就像你搬家时贴在纸箱上的便利贴**（“易碎品”“厨房餐具”）。搬家公司工人（**`tsc --noEmit` 编译器**）在出发前会对照清单检查有没有装错箱子。但当你真正开始用盘子吃饭（**Node.js / `tsx` 运行代码**）时，便利贴早就全部撕掉扔了——**运行时里根本不存在 TypeScript 类型！**

这个过程叫**类型擦除（Type Erasure）**。

![TypeScript 编译期类型检查与运行时类型擦除对比](/images/f02-ts-compile-vs-runtime.svg)

这就带来一个极其重要的工程结论：

1. **`tsc --noEmit`**：只做静态质检，不生成 JS 文件。我们在本仓库运行 `pnpm typecheck`，本质就是执行 `tsc --noEmit`。
2. **`tsx` 运行 `.ts`**：`tsx` 内部用超快的 `esbuild` 把类型标签**直接擦掉**，瞬间变成纯 JavaScript 交给 Node.js 去跑。
3. **外部 JSON 依然必须在运行时校验！** 如果你从网络接口或本地磁盘读入一段 `JSON.parse(raw)`，就算你强行写了 `as User`，TypeScript 也**完全看不见**磁盘里到底写了什么。如果 JSON 里其实缺了 `name`，程序运行到那里还是会崩溃！

来看一段一秒看懂的演示代码：

```ts
// 定义用户数据结构（只在编译期存在，运行前会被彻底擦掉）
interface User {
  name: string
  age: number
}

// 模拟从网络收到的一段损坏的 JSON（故意少了 age，而且 name 还是数字）
const rawJsonFromNetwork = '{"name": 12345}'

// ❌ 危险做法：用 as User 强行“欺骗”编译器，运行时没有任何保护！
const unsafeUser = JSON.parse(rawJsonFromNetwork) as User
console.log("强行断言后的 age：", unsafeUser.age) // 其实是 undefined！

// ✅ 安全做法：先当成 unknown（未知物），在运行时亲手检查一遍字段！
function parseUser(raw: string): User | null {
  const data: unknown = JSON.parse(raw)
  if (
    typeof data === "object" &&
    data !== null &&
    "name" in data &&
    "age" in data &&
    typeof data.name === "string" &&
    typeof data.age === "number"
  ) {
    return { name: data.name, age: data.age }
  }
  return null
}

console.log("安全解析结果：", parseUser(rawJsonFromNetwork))
console.log("合法 JSON 解析：", parseUser('{"name":"小林","age":24}'))
```

预期输出结果：

```text
强行断言后的 age： undefined
安全解析结果： null
合法 JSON 解析： { name: '小林', age: 24 }
```

### 试着跑一下：体验 `pnpm typecheck`

就在当前仓库根目录，你可以直接跑一次全仓 TypeScript 质检：

```bash
pnpm typecheck
# 预期输出：没有任何报错（退出码 0），说明所有 .ts 文件都通过了严格类型检查
```

---

## 2. `interface` vs `type`、`readonly`、`?` 与 `unknown` vs `any`

刚学 TS 时，大家最常问的 3 个小问题，我们直接用最清楚的表格一次说透：

| 对比组合 | 一句话区别 | 工程里的推荐习惯 |
| --- | --- | --- |
| `interface` vs `type` | `interface` 擅长描述**对象形状**，且支持同名的“声明合并”；`type` 万能，还能描述**联合类型、元组、字面量** | 对象/插件协议用 `interface`；联合/工具类型用 `type` |
| `readonly` 与 `?` | `readonly` 表示“建好后不许改”；`?` 表示“这个字段可以不填” | 配置和事件数据尽量加 `readonly`，避免被意外篡改 |
| `unknown` vs `any` | `any` 是“**关掉所有质检**”（毒药，会传染）；`unknown` 是“**暂时不知道，必须先检查才能用**”（安全锁） | 永远优先用 `unknown`，能不用 `any` 就坚决不用 |

来看一段包含这几个关键词的迷你配置模型，每一行都有中文说明：

```ts
// interface 描述一个配置对象形状
interface ServerConfig {
  readonly host: string  // 只读：创建后不能被改写
  port: number           // 必填数字
  tls?: boolean          // 可选字段：可以传 boolean，也可以干脆不写
}

// type 定义一个只允许取这 3 个固定字符串之一的类型（字面量联合）
type LogLevel = "debug" | "info" | "error"

// 安全处理未知输入：必须先用 typeof 收窄类型，编译器才会放行
function formatUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value.toUpperCase() // 此时 TS 已经确定 value 是 string，放心调用 .toUpperCase()
  }
  if (typeof value === "number") {
    return value.toFixed(2)    // 此时 TS 已经确定 value 是 number
  }
  return String(value)
}

const cfg: ServerConfig = { host: "127.0.0.1", port: 3000 }
const level: LogLevel = "info"
console.log(cfg, level, formatUnknown("hello"), formatUnknown(3.14159))
```

记住一个超级贴心的细节：在 `my-dsh` 的 `tsconfig.json` 里，我们还开启了 `strict: true` 和 `noUncheckedIndexedAccess: true`。这意味着当你用 `arr[0]` 取数组第一项时，TS 会提醒你：“**数组可能是空的哦，它可能是 `undefined`！**”别嫌它唠叨，它正在提前帮你拦下真实世界里最常见的空指针崩溃。

---

## 3. 泛型 `<T>` 与可辨识联合：可复用的盒子 + `Result<T, E>`

现在来学 TypeScript 里最核心的两个设计：**泛型（Generics）**和**可辨识联合（Discriminated Unions）**。

先看**泛型 `<T>`**：你可以把它想象成一个**“透明材质的通用收纳盒”**。
- 盒子本身的形状和用法固定不变（比如“装进一个东西，再取出来”）；
- 但你今天可以贴上标签 `Box<string>` 专门装书信，明天可以贴上标签 `Box<number>` 专门装金币——**不用为每种东西复制粘贴造十个盒子，同时还保留完整的类型防呆！**

再看**可辨识联合（Discriminated Union）**：
在传统代码里，函数遇到错误常常直接 `throw new Error(...)`，但调用方光看函数签名，根本不知道它会不会抛异常、会抛什么异常！

如果我们改用**一个带“状态标签字段 `ok`”的联合类型 `Result<T, E>`**，把“成功”和“失败”明明白白放进返回值里，就像这样：
- 成功时：`{ ok: true, value: T }`
- 失败时：`{ ok: false, error: E }`

![泛型容器与可辨识联合 Result(T, E) 的类型收窄流程](/images/f02-ts-union-generics.svg)

来看 `my-dsh/packages/util/src/ts-foundations.ts` 里经典的 `Result<T, E>`、`ok`、`err` 和 `unwrapOr` 的完整实现逻辑：

```ts
// 泛型可辨识联合：靠 boolean 字面量字段 ok 精准区分“成功”与“失败”
export type Result<T, E = Error> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E }

// 构造“成功”结果的快捷工厂函数
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value }
}

// 构造“失败”结果的快捷工厂函数
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error }
}

// 安全拆盒：成功就取出 value；失败就返回你提前准备好的 fallback 兜底值
export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  return result.ok ? result.value : fallback
}

// 实战例子：除法函数，绝不胡乱抛异常，也不会偷偷返回 Infinity
function safeDivide(a: number, b: number): Result<number, string> {
  if (b === 0) {
    return err("除数不能为 0")
  }
  return ok(a / b)
}

const r1 = safeDivide(10, 2)
const r2 = safeDivide(10, 0)

// 当你写了 if (r1.ok) 后，TS 会自动收窄类型：
// 在 if 分支里 r1 一定有 .value；在 else 分支里 r1 一定有 .error！
if (r1.ok) {
  console.log("计算成功：", r1.value)
} else {
  console.log("计算失败：", r1.error)
}

console.log("用 unwrapOr 兜底 r2：", unwrapOr(r2, -1))
```

预期输出结果：

```text
计算成功： 5
用 unwrapOr 兜底 r2： -1
```

这就是为什么 Rust、Go 和现代 TypeScript 工程都特别推崇 `Result<T, E>`：**它把“可能会失败”这件事写在了明面上**。你不检查 `result.ok`，TypeScript 根本不让你碰 `result.value`！

::: details 进阶小贴士：穷尽性检查（Exhaustive Check）与 never
如果你的联合类型有 3 种状态（比如 `"idle" | "loading" | "done"`），你在 `switch (status)` 里处理完前 2 种，未来某天同事又加了第 4 种 `"error"`，怎么让编译器**立刻提醒你漏处理了**？

只要在 `default` 分支里写上一句：`const _exhaustive: never = status`。只要还有任何一种状态没被处理掉，TypeScript 就会马上报红灯提醒你！
:::

---

## 4. `as const`、`satisfies` 与 `declare module` 声明合并

在真实看 `my-dsh` 源码时，你还会经常遇到 3 个非常“显水平”的 TypeScript 小技巧。其实它们一点也不神秘，我们用 3 分钟一次搞定：

1. **`as const`（把对象/数组瞬间冻结成最精确的字面量）**：
   平时你写 `const modes = ["plan", "act"]`，TS 会把它放宽成 `string[]`（觉得你以后可能还会往里塞 `"banana"`）。加上 `as const` 后，它就变成了**只读的 `readonly ["plan", "act"]`**，精精确确只有这两个词！
2. **`satisfies`（只做形状体检，不丢掉原本的具体类型）**：
   写配置表时，如果你写 `const colors: Record<string, string> = { ok: "#22c55e" }`，TS 会忘掉你具体只写了 `ok` 这个键。改成 `{ ok: "#22c55e" } satisfies Record<string, string>`，既检查了值都是字符串，又保留了“只有 `ok` 键”的精准自动补全！
3. **`declare module`（声明合并：给插件系统留扩展插槽）**：
   在 `my-dsh` 的插件架构里，核心引擎只定义了几个基础事件。如果某个第三方插件想新增一个带类型提示的自定义事件（比如 `"memory:saved"`），它不用去改核心源码，只需在自己的文件里用 **`declare module`** 往原来的 `interface` 里“插一张补充卡片”！

来看看这 3 个技巧的迷你完整演示：

```ts
// 1. as const：锁定常量数组里的精确字面量
const MODES = ["chat", "code", "review"] as const
type AgentMode = (typeof MODES)[number] // 自动推导出 "chat" | "code" | "review"

// 2. satisfies：校验每个值都是 { label: string; maxSteps: number }，但保留具体键名
interface ModeSpec {
  label: string
  maxSteps: number
}

const MODE_CONFIG = {
  chat: { label: "日常对话", maxSteps: 1 },
  code: { label: "编写代码", maxSteps: 12 },
  review: { label: "代码审查", maxSteps: 6 },
} satisfies Record<AgentMode, ModeSpec>

// 3. interface 同名自动合并（declare module 跨文件时也是同样的原理）
interface HarnessEvents {
  "session:start": { sessionId: string }
}
interface HarnessEvents {
  "memory:saved": { key: string; bytes: number }
}

const demoMode: AgentMode = "code"
const demoEvent: HarnessEvents["memory:saved"] = { key: "prefs", bytes: 128 }
console.log(MODE_CONFIG[demoMode], demoEvent)
```

预期输出结果：

```text
{ label: '编写代码', maxSteps: 12 } { key: 'prefs', bytes: 128 }
```

看最后那个 `MODE_CONFIG[demoMode]`——只要你把 `"code"` 拼错成 `"cod"`，编辑器就会立刻标红线告诉你：“只允许 `"chat" | "code" | "review"`”。这种编译期约束是 TypeScript 最实用的价值。

---

## 5. 动手实验

### 实验 1：用 `npx tsx` 亲眼验证 `Result<T, E>`（必做）

在终端直接运行这段代码，感受一下“成功有 `.value`，失败有 `.error`”的清晰感：

```bash
npx tsx -e '
type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
const parsePort = (raw: string): Result<number, string> => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    return { ok: false, error: `非法端口号: ${raw}` };
  }
  return { ok: true, value: n };
};
console.log(parsePort("8080"));
console.log(parsePort("99999"));
'
```

预期输出：

```text
{ ok: true, value: 8080 }
{ ok: false, error: '非法端口号: 99999' }
```

### 实验 2：给 `as const` + `satisfies` 加一个新模式

在上面的 `MODES` 实验里试着加入一个 `"debug"` 模式，看看如果不往 `MODE_CONFIG` 里同步补齐 `debug` 键，TypeScript 会不会立刻拦住你？（你可以在临时 `.ts` 文件里试完再删掉。）

### 思考题

1. 既然 `tsx` 跑代码时会把所有 TypeScript 类型直接擦掉，那为什么我们在工程里依然要坚持每天跑 `pnpm typecheck`？
2. 如果你从网络请求里拿到了一段未知 JSON，应该先把它标注成 `any` 还是 `unknown`？为什么？

---

## 6. 前沿拓展

在 2025–2026 年的 Node.js 生态里，**原生直接跑 TypeScript** 已经成为现实！

::: details 进阶小贴士：Node.js 22.6+ / 24 已经内置了类型擦除（Type Stripping）
在本书使用的仓库里，为了兼容 `Node >= 20` 以及复杂语法（如路径与枚举），我们统一使用轻量极速的 `tsx` 来直接运行 `.ts` 文件。

而在较新的 Node.js（如本机的 v24）里，你甚至不装任何工具就能直接用 `node file.ts` 运行只包含纯类型擦除语法的 TypeScript 文件。当然，**Node.js 本身只负责“擦掉类型”，它不做类型检查**——所以 `tsc --noEmit`（`pnpm typecheck`）作为项目上线前的质检关卡，地位依然不可撼动！
:::

学会了单文件里的 JS、异步与 TS，下一篇把视野拉高到整个工程架构——**现代 Node.js ESM 模块、内置 `node:` 工具箱，以及 `pnpm` Monorepo 多包仓库是怎么组织起整个 `my-dsh` 的**。
