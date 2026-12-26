# TS 前置 4：真实 `dsh` 代码翻译表与 `tsconfig` 速读

看完前三篇，你已经掌握了读懂本仓库所需的全部语法。这一篇专门帮你做「实战热身」：从阶段 0 到阶段 12 的真实代码里各挑一句最容易让新手愣住的写法，逐字翻译成人话，再把 `tsconfig.json` 里那几个严格开关一次讲明白。

---

## 1. 各阶段高频「吓人写法」逐句翻译

### 写法一：泛型 + 联合返回值（阶段 2 & 阶段 4）

```ts
export function validateToolArgs(
  def: ToolDefinition,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string }
```

人话翻译：这个函数接收一个工具定义和**还不知道类型的原始参数（`unknown`）**，返回值只有两种可能——要么 `{ ok: true, args }`（校验通过），要么 `{ ok: false, error }`（校验失败带原因）。调用方只要写 `if (!res.ok) return res.error`，下面就能放心访问 `res.args`。

> 小技巧：`unknown` 比 `any` 安全得多。`any` 会彻底关掉类型检查，而 `unknown` 强制你在使用前先判断类型（比如 `typeof x === 'string'`）。

### 写法二：类型断言与类型守卫（阶段 0 ～ 阶段 8）

```ts
const nums = raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
```

人话翻译：那个奇怪的 `n is number` 叫**类型谓词（Type Predicate）**。意思是告诉 TS：「只要这个回调返回 `true`，你就把留下来的元素当成 `number`」。所以过滤完的 `nums` 类型是干净的 `number[]`，不再是 `unknown[]`。

### 写法三：可选返回值类型 `Exclude` 与交叉类型 `&`（阶段 7）

```ts
type UpdateOp = Exclude<'create' | 'update' | 'clear', 'clear'>
```

人话翻译：`Exclude<A, B>` 就是从联合类型 `A` 里剔除 `B`，上面结果就是 `'create' | 'update'`。

而 `A & B` 叫交叉类型，意思是「同时拥有 `A` 和 `B` 的全部字段」：

```ts
type RequiredOptions = Omit<CompactionOptions, 'summarizer'> & {
  summarizer?: (events: readonly SessionEvent[]) => Promise<string> | string
}
```

### 写法四：非空断言 `!` 与 `satisfies`（阶段 2 ～ 阶段 7）

```ts
const first = arr[0]!
```

在我们的 `tsconfig.json` 里开了 `noUncheckedIndexedAccess: true`，所以 `arr[0]` 的类型默认是 `T | undefined`。如果上一行你已经用 `if (arr.length > 0)` 确定元素一定存在，就可以在末尾加个 `!` 告诉 TS「我担保这里不是 `undefined`」。

但别滥用 `!`：如果实际上真为 `undefined`，它**不会帮你拦截**，运行时照样会报错。能用 `if (!item) return` 安全收窄时，优先写 `if`。

### 写法五：函数重载 / 回调类型中的 `...args`（阶段 1）

```ts
type WaterfallNext<T> = (...args: unknown[]) => T
```

人话翻译：`...args` 是剩余参数，表示「这个函数接收任意数量的参数，打包成数组」。`waterfall` 中间件里调用 `next()` 时就能透传任意个参数下去。

### 写法六：Branded Type 品牌化标识（阶段 9 ～ 阶段 11）

```ts
export type Branded<T extends string> = string & { readonly __brand: T }
export type SessionId = Branded<'SessionId'>
export type TerminalSessionId = Branded<'TerminalSessionId'>
```

人话翻译：运行时它们都是普通字符串，没有任何额外开销；但编译期 TS 会把 `SessionId` 和 `TerminalSessionId` 当成两种完全不同的类型，防止你手滑把终端 ID 传进需要会话 ID 的函数里。

### 写法七：`AsyncDisposable` 与 `NoInfer<S>`（阶段 9）

```ts
export interface SessionHandle extends AsyncDisposable {
  close(): Promise<void>
}
export function defineProjection<K extends string, S>(def: {
  init(): S
  apply(state: NoInfer<S>, event: SessionEvent): NoInfer<S>
}): void
```

人话翻译：`AsyncDisposable` 让你能用 `await using handle = await store.open(...)` 自动在作用域结束时释放写锁与文件句柄；`NoInfer<S>` 告诉 TS：「推导泛型 `S` 时只看 `init()` 的返回值，不要让 `apply()` 里的临时变量把类型带偏」。

---

## 2. 看懂本仓库 `tsconfig.json` 的 4 个关键开关

打开根目录的 `tsconfig.json`，下面这 4 项决定了我们的代码风格：

| 配置项 | 值 | 对你的实际影响 |
| :--- | :---: | :--- |
| `strict` | `true` | 开启全套严格检查（禁止隐式 `any`、强制处理 `null`/`undefined`） |
| `noUncheckedIndexedAccess` | `true` | 读 `arr[i]` 或 `obj[key]` 时自动带上 `undefined`，逼你防越界 |
| `allowImportingTsExtensions` | `true` | 允许写 `import { x } from './a.ts'`，和 `tsx` 直接执行完美对齐 |
| `noEmit` | `true` | `tsc` 只做体检不生成编译产物文件，运行交给 `tsx` |

记住：当你跟着教程手敲代码遇到 TS 报错时，**90% 的情况不是你语法记错了，而是编译器真的替你提前逮住了一个潜在的 `undefined` 空指针或字段拼写错误**。

---

## 3. 5 分钟快速自检：你能读懂这段真实代码吗？

下面是从阶段 6 `ptc-runtime.ts` 摘出来的核心片段，试着不看注释读一遍，看自己能不能把每个符号都认出来：

```ts
export interface PtcRunFailure {
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  readonly message: string
}

export interface PtcRunResult {
  readonly value?: PtcJsonValue
  readonly output: readonly PtcOutput[]
  readonly durationMs: number
  readonly error?: PtcRunFailure
}
```

核对答案：

- `kind` 是一个 5 选 1 的字面量联合，写 `'network'` 会被 `tsc` 拦截；
- `value?` 和 `error?` 是可选字段——成功时有 `value`（或无返回值），失败时有 `error`；
- `readonly PtcOutput[]` 表示数组本身也不能在外部被 `.push()` 或 `.pop()` 修改；
- 整个接口没有任何方法，纯数据结构——这就是「把错误当作数据字段返回，而不是到处 `throw`」。

如果上面 4 条你都能一眼看懂，你已经做好了读懂全书 **五部曲** 全部源码的准备！接下来，我们正式进入 **[第三部：大模型原理、训练、微调与强化学习（第一讲：Transformer、MLA、DeepSeekMoE 与 DSA）](/llm-mastery/01-transformer-attention-mla-moe-dsa)**——先亲手用纯 TypeScript 掀开大模型的黑盒，看懂 DeepSeek-V3 / R1 / V3.2 是怎么炼成的，再回到阶段 0～12 给它装上完整的 `dsh` 智能体系统。遇到不熟的 TS 写法时，随时回这 4 篇里翻查即可。
