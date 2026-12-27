# TS 前置 1：现代 JS 与 TypeScript 基础语法

如果你以前没写过 TypeScript（简称 TS），直接打开阶段 0 的源码，大概率会被满屏的冒号、尖括号、`interface` 和 `import type` 晃花眼。其实写一个 Agent 项目真正用得到的 TS 语法不到全语言的三成。这四篇前置课不会像工具书一样背概念，只讲**你读懂本仓库和 `deepseek-harness` 源码一定会撞见的写法**。

先看一张图，搞清楚 TS 和最终运行在 Node.js 里的 JS 是什么关系。

![TypeScript 编译期检查与运行期类型擦除](/images/ts-compile-and-runtime.svg)

记住这张图里最重要的一句话：**所有类型标注都只在写代码和跑 `pnpm typecheck` 时生效，程序真正跑起来时（`tsx *.ts`），它们会被全部擦掉。** 这也解释了为什么后面阶段 4 里，哪怕我们已经给函数写了严格的类型，依然要手写 `validateToolArgs()` 去检查大模型在运行时吐出来的 JSON。

---

## 1. 变量与只读约束：`const`、`let` 与 `readonly`

在现代 TS 里基本不再使用 `var`。规则很简单：默认用 `const`，确实需要重新赋值再用 `let`。

```ts
const model = 'deepseek-chat'   // 不能再写 model = 'xxx'
let retryCount = 0              // 计数器会变化，用 let
retryCount += 1
```

需要格外注意：`const` 只锁住「变量指向哪个对象」，不锁住对象里面的字段。所以本仓库里描述事件、消息、配置的对象接口，几乎都会在字段前面加上 `readonly`：

```ts
interface TokenUsage {
  readonly inputTokens: number   // 写完之后不允许在别处偷偷改写
  readonly outputTokens: number
  readonly cacheHitTokens?: number // 问号 ? 表示这个字段可以不传
}
```

这里的 `readonly` 同样只在编译期帮你防手滑。如果要在**运行期**也禁止别人修改对象（比如阶段 2 的不可变事件日志），还得配合 `Object.freeze()` 递归冻结。

---

## 2. 箭头函数、解构与可选链

阅读本仓库源码时，这三种简写出现频率极高，放到一起对照看一眼就会很顺手。

### 箭头函数

```ts
// 普通写法
function add(a: number, b: number): number {
  return a + b
}

// 箭头函数（函数体只有一行表达式时可省略大括号和 return）
const addShort = (a: number, b: number): number => a + b

// 经常作为回调传给 map / filter / effect
const names = tools.map((tool) => tool.name)
```

### 对象解构与默认值

```ts
interface RetryOptions {
  maxRetries?: number
  baseDelayMs?: number
}

// 直接从参数对象里拆出字段，并给可选字段设默认值
function setupRetry({ maxRetries = 2, baseDelayMs = 200 }: RetryOptions = {}) {
  return { maxRetries, baseDelayMs }
}
```

最后那个 `= {}` 很重要：这样调用方既可以传 `setupRetry({ maxRetries: 5 })`，也可以干脆不传参数直接调用 `setupRetry()`。

### 可选链 `?.` 与空值合并 `??`

```ts
// 传统写法容易写出一串 if (req && req.config && req.config.model)
const model = req.config?.model ?? 'deepseek-chat'
```

`?.` 的意思是「前面如果是 `null` 或 `undefined`，就立刻停下返回 `undefined`，别抛崩溃异常」。

`??` 和 `||` 长得很像，但差别非常坑人：

- `0 || 100` 会得到 `100`（因为 `0` 在 JS 里算假值，**把合法的 0 覆盖掉了**）；
- `0 ?? 100` 会老老实实保留 `0`，因为 `??` **只在左边是 `null` 或 `undefined` 时才走默认值**。

写 Token 计数、超时时间、端口号、重试次数时，请一定优先用 `??`。

---

## 3. ESM 模块与 `import type`

本仓库的 `package.json` 里写了 `"type": "module"`，全部使用标准的 ESM（`import` / `export`）语法，不再使用老的 `require()`。

你还会经常看到两种不同的 `import`：

```ts
// 普通导入：运行时真的需要加载这个模块的值/函数/类
import { Session } from './session-engine.ts'

// 类型导入：只在编译期做类型检查，运行时整行会被擦掉
import type { SessionEvent, UserMessage } from './session-engine.ts'

// 也可以混在一行里写
import { Session, type SessionEvent } from './session-engine.ts'
```

为什么要特意区分 `import type`？

1. 避免两个文件相互引用造成运行时循环依赖；
2. 明确告诉读代码的人：「我只是借用了它的形状描述，并没有在运行时依赖它的实现」——这也是 `deepseek-harness` 官方文档特意强调的习惯。

你可能会留意到导入路径末尾带着 `.ts` 后缀（例如 `'./session-engine.ts'`）。这是我们在 `tsconfig.json` 里开启了 `allowImportingTsExtensions: true`，这样 Node 的 `tsx` 和 `tsc` 可以直接对应到同一份源文件，不用先编译出一堆 `.js`。

---

## 4. `interface` 与 `type` 怎么选

初学者最纠结的问题之一：「到底该写 `interface` 还是 `type`？」

```ts
// interface：适合描述「对象长什么样」，并且可以被别的模块用 declare module 合并扩展
interface ToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

// type：除了描述对象，还能写联合类型、别名、函数签名等
type Role = 'system' | 'user' | 'assistant' | 'tool-result'
type Disposer = () => void
```

本仓库和 `deepseek-harness` 的约定很一致：

- 需要开放给插件扩展的映射表或对象形状（例如 `SessionEventMap`、`ContentBlockMap`），用 **`interface`**；
- 联合类型（`A | B`）、字面量枚举、回调函数签名，用 **`type`**。

---

## 5. 类（`class`）里的 `private readonly`

TS 给 `class` 加了三个只在编译期生效的访问修饰符：`public`、`protected`、`private`。

```ts
class TokenCounter {
  // private：只有类内部方法能碰，避免外部直接篡改状态
  // readonly：只能在 constructor 里赋值一次，之后不能换引用
  private readonly items: string[] = []

  // count 是一个只读 getter，外面写 counter.count 就像读普通属性
  get count(): number {
    return this.items.length
  }

  add(token: string): void {
    this.items.push(token)
  }
}
```

如果函数没有返回值，返回类型标注为 `: void`。如果是异步函数没有返回值，返回类型就是 `: Promise<void>`。

---

## 6. 3 分钟小练习

打开本仓库 `stages/stage-00-llm-foundations/capstone/types.ts`，试着自己找出并翻译下面四样东西：

1. 一处带 `?` 的可选字段；
2. 一处 `readonly` 字段；
3. 一处联合类型 `|`；
4. 如果把某个 `number` 类型的变量故意改成字符串，跑一次 `pnpm typecheck` 看看 `tsc` 会给出怎样的报错位置（看完再改回来）。

下一篇：[TS 前置 2：读懂 Agent 架构必备的类型系统](/guide/ts-primer/02-type-system-for-agent-architecture)
