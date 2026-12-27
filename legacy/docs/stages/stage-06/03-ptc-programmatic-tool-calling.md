# 6.3 PTC（Programmatic Tool Calling）：用代码一次性编排 N 次工具调用

> **本讲范围**：对照 `deepseek-harness` 官方 `dsh-ptc-runtime` 规范，从零写出零依赖 `node:vm` 隔离运行时 `ctx.ptcRuntime`。重点讲清四个工程契约：错误是数据字段、`programFormat` 与 `stateOwner` 生命周期、双层超时与 `AbortSignal`，以及我们真实踩过的跨 Realm `Object.prototype` 校验陷阱。
>
> **配套实验**：`pnpm stage6:ex3`

---

## 1. 一个真实 Bug 开场，以及为什么要少打几次“乒乓球”

先说一个我在写 `ptc-runtime.ts` 初版时踩到的真实报错。测试脚本里模型只返回了一个再普通不过的对象字面量 `{ count: 5, total: 15 }`，结果边界校验函数直接把它拒了：

`返回值必须是纯对象或数组（不允许类实例 / Map / Set / Error）`

原因很简单也很隐蔽：`Object.getPrototypeOf(value) === Object.prototype` 在跨 Realm 的情况下会返回 `false`。`node:vm` 沙箱里创建的 `{ count: 5 }` 挂的是 **VM Realm 的 `Object.prototype`**，不是宿主 Realm 的。

之所以费这番功夫把代码放进沙箱跑，是因为传统“模型 -> 单工具 -> 模型 -> 单工具”的调用方式在批处理任务上实在太浪费了。假设你要“列出当前目录 20 个 `.ts` 文件，统计行数，找出最长的 3 个并写入 MCP 键值库”：
1. 第 1 步调 `ws_list`，返回 20 个文件名；
2. 第 2 步调 20 次 `ws_read`，把 40,000 Token 的文件原文全部塞进上下文窗口；
3. 第 3 步让模型自己数行数（还容易数错），再调 `mcp_demo_kv_set`。

更糟的是，这 40,000 Token 的中间数据会一直留在会话历史里，后面每一轮都要反复计费。PTC（Programmatic Tool Calling）换了个思路：让模型只用 1 次 `run_code` 调用，把这 20 次读取和聚合写成一小段异步 JS：

```js
// 1. 沙箱内枚举目录（文件列表不回传大模型，节省上下文 Token）
const res = await tools.ws_list({ path: "." });
const stats = [];
// 2. 逐个读取 .ts 文件并只在沙箱内存中算行数，原文用完即丢
for (const file of res.entries.filter((f) => f.endsWith(".ts"))) {
  const text = await tools.ws_read({ path: file, maxLines: 500 });
  stats.push({ file, lines: text.split("\n").length });
}
// 3. 排序后只把 Top 3 精简 JSON 交回给模型
stats.sort((a, b) => b.lines - a.lines);
return stats.slice(0, 3);
```

中间原文永远留在沙箱内存里，真正回到模型上下文的只有那几十 Token 的 Top 3 摘要。代价是：模型必须能写出语法正确的 JS，并且你必须在运行时里把错误处理、超时、返回值校验和日志审计全部兜住。

![阶段 6：PTC 程序化工具调用（1 步代码编排 N 次受守卫工具）](/images/stage6-ptc-sandbox.svg)

---

## 2. 对照 `dsh-ptc-runtime` 的核心运行时契约

### 2.1 错误是结果字段，不是异常路径

在 `docs/subsystems/ptc-runtime.zh.md` 里有一条明确规定：`ptcRuntime.run()` **永远 resolve `PtcRunResult`，不通过 reject 报告程序失败**。语法错、运行报错、超时、外部取消、越过无损 JSON 边界，全部统一落在 `result.error` 字段里：

```ts
// 所有执行失败统一收敛到结构化数据字段（ptcRuntime.run() 永不 reject）
export interface PtcRunFailure {
  // 失败分类：语法 / 运行期(含守卫拒绝) / 同步或异步超时 / 外部取消 / 非无损 JSON 边界
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  // 面向宿主日志或模型自修的人类可读错误信息
  readonly message: string
}
```

这么做的好处很实在：调用方只需判断 `if (res.error)`，就能按 `kind` 分类处理（例如把语法错误回灌给模型让它自修代码），不会到处散落漏写的 `try/catch`。只有调用方自己传入的请求输入不合法（例如不支持的选项）时，才会在执行前拒绝。

### 2.2 最小无原型上下文

构造 VM 上下文时用 `Object.create(null)`，不暴露宿主 `globalThis`、`process`、`require`、`fetch`、`fs`，同时设置 `codeGeneration: { strings: false, wasm: false }` 禁掉 `eval` 和 WebAssembly。沙箱里只挂载两个冻结对象：
- `tools`：当前作用域可见的异步工具绑定（显式跳过 `run_code` 自身，防止递归嵌套启动 VM）；
- `console`：仅把 `log` / `warn` / `error` 重定向到 `result.output[]`，并受 `maxOutputChars` 截断保护。

挂载绑定名时作为自有属性写入，并跳过 `__proto__`、`constructor`、`prototype`。

### 2.3 双层超时与 `AbortSignal`

Node.js 里有两类完全不同的“卡死”：
1. **同步 CPU 死循环**（如 `while (true) {}`）：事件循环被占满，外层 `setTimeout` 和 `Promise.race` 根本没机会运行。必须依赖 `vm.Script.runInContext(context, { timeout: timeoutMs })` 从 V8 层面硬打断。
2. **异步永久挂起**（如 `await new Promise(() => {})`）：同步 `vm` 超时对它无效，必须靠外层 `Promise.race([executionPromise, deadlinePromise])` 和 `AbortSignal` 收口。

只做其中一层都会留死角。官方规范还提醒一点：`AbortSignal` 中止后，运行时会停止发起新的绑定调用并返回 `kind: 'abort'`，但**已经在飞的宿主绑定调用需要调用方自己去 settle**。

### 2.4 跨 Realm 无损 JSON 边界校验

返回值要写入仅存无损 JSON 的 `Session` 日志，所以必须拦截函数、`undefined`、`NaN`、`Infinity` 和循环引用。修复开头提到的跨 Realm 坑后，纯对象判断写成这样：

```ts
const isPlainCrossRealmObject =
  proto === null ||
  proto === Object.prototype ||
  (Object.prototype.toString.call(value) === '[object Object]' && proto?.constructor?.name === 'Object')
```

它放行了 VM 沙箱里创建的字面量对象，同时继续挡住 `Map`、`Set`、`Date`、`Error` 和自定义类实例。如果返回值非法或超限，运行直接以 `kind: 'boundary'` 失败，不会悄悄用 `JSON.stringify` 吞掉字段或拿 `String(value)` 顶替。

---

## 3. `dsh-ptc-runtime` 的三个关键进阶契约

本讲的 `node:vm` 实现以 `function-body` 形态跑通了最小闭环，但在向生产级运行时演进时，还有三个正交契约值得先在脑海里建立模型（完整实现见[阶段 11.1：MCP Streamable HTTP、ACP 与有状态 PTC](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc)）：

1. **`programFormat` 四种源码形态**：用 `PtcProgramFormat = 'function-body' | 'repl' | 'script' | 'scoped-repl'` 区分代码评估形式，并且它和“是否保留内存状态”是**正交**的。`function-body` 支持顶层 `await` 和 `return`；`repl`、`scoped-repl`、`script` 支持顶层声明、`await` 和末尾表达式，但不支持顶层 `return`。其中 `scoped-repl` 每次调用拿到之前顶层绑定的拷贝，因此可以重新声明同名变量而不破坏前一段代码的闭包引用。
2. **`stateOwner` 与 `release(owner)` 内存状态生命周期**：需要跨调用保留变量时，消费者传入一个进程内对象身份作为 `stateOwner`，不同对象互不串味；省略 `stateOwner` 就表示单次执行、用完即丢。消费者在所有者结束时**必须** `await runtime.release(owner)`，清理失败时该调用会 reject。注意，保留对象只存在于内存里，**绝不进入持久 Session 格式**；无状态提供方会忽略这个字段。
3. **`PtcRunSandbox` 的三个独立事实**：返回结果里的 `sandbox` 对象包含三个互不蕴含的字段——`mode`（本次执行请求的文件效果模式）、`denied`（程序失败文本是否匹配了后端拒绝诊断，注意它既不是强制执行证明，也不是穷尽记录）、`enforcement`（选中的限制后端所报告的强制完整性）。**程序顺利跑完本身，不能证明你请求的每一项限制都已被强制执行。**

> [!WARNING]
> **安全边界提示**：在真实多租户或执行不可信代码的生产环境里，`node:vm` **不是**硬安全边界（已知存在原型链逃逸技巧）。它在本教程里用于隔离误操作和做 API 边界约束；真要防恶意代码，必须叠加 OS 级沙箱（macOS Seatbelt / Linux Bubblewrap、Landlock）、独立子进程内存上限，或 WASM / QuickJS / Firecracker 微虚拟机。

---

## 4. 反面踩坑对比

| 反面做法 | 实际后果 | 本实现做法（`ptc-runtime.ts`） |
| :--- | :--- | :--- |
| 用 `eval()` 或 `new Function()` 跑模型代码 | 可直接 `process.exit()` 或读取环境变量密钥 | 无原型 `node:vm` 上下文并禁用 `eval` / WASM |
| 只用 `setTimeout`，不传 `vm` 的 `timeout` | `while (true) {}` 直接卡死整个 Node 进程 | 同步 `vm` `timeout` + 异步 `Promise.race` 双层防护 |
| 直接用 `proto === Object.prototype` 校验返回值 | 跨 Realm 字面量对象误判失败 | `isPlainCrossRealmObject` 兼容 VM 原型同时拦住类实例 |
| 允许 `run_code` 调用 `tools.run_code` | 模型自递归嵌套启动无限个 VM 沙箱 | 绑定构建时显式跳过 `schema.name === 'run_code'` |
| 直接 `JSON.stringify` 返回值 | 静默丢掉函数/`undefined`，把 `NaN` 变成 `null` | `validateLosslessJson()` 严格拦截并报 `kind: 'boundary'` |

---

## 5. 契约总览与后续阶段衔接

本讲落地的无状态 `node:vm` 沙箱与第 11 阶段的有状态 PTC 运行时共享同一套核心契约：
- **请求与结果结构**：`PtcRunRequest`、`PtcRunSpec`、`PtcRunResult`（错误即数据字段：`syntax` / `runtime` / `timeout` / `abort` / `boundary`）；
- **安全事实拆分**：`sandboxPolicy` 与 `mode`、`denied`、`enforcement` 三个相互独立的事实字段；
- **进阶形态演进**：持久 REPL、`stateOwner` 重置与回收语义，以及 `tool/ptc-dispatch` 子调用审计事件，将在[阶段 11.1：MCP Streamable HTTP、ACP 与有状态 PTC](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) 中完整手写。

---

## 6. 动手实验与思考题

运行 `pnpm stage6:ex3`，核对 4 组输出：
1. 正常脚本返回 `{ count: 5, total: 15 }` 并捕获 `stdout`；
2. 沙箱内 `typeof require`、`typeof process`、`typeof fetch` 全为 `'undefined'`；
3. `while (true) {}` 在约 80ms 被打断并返回 `{ error: { kind: 'timeout', ... } }`；
4. 返回 `{ leak: () => "no" }` 被边界拦截并返回 `{ error: { kind: 'boundary', ... } }`。

**思考题：**
1. 为什么 `validateLosslessJson()` 要用 `WeakSet<object>` 跟踪 `seen`？它防的是什么结构？
2. `console.log("hi")` 捕获进 `output[]` 与直接 `return` 写入 `value`，哪个更适合把结构化聚合结果传给后续逻辑？
3. 在 `repl` 和 `scoped-repl` 模式下，如果第二段代码写 `const x = 2`（第一段代码也声明过 `const x = 1`），两者行为有什么不同？

---

## 7. 进阶拓展实验室

1. **拓展 A（独立子进程与内存上限）**：把 `NodeVmPtcRuntime` 换成 `Worker` 或带 `--max-old-space-size=64` 的独立子进程，防住恶意脚本分配超大数组把宿主 OOM 掉；
2. **拓展 B（`stateOwner` 持久 REPL）**：按 `sessionId` 作为 `stateOwner` 复用同一个 VM Context，并在会话结束时调用 `await runtime.release(owner)`，让模型分两步探索同一份变量；
3. **拓展 C（TypeScript 签名提示）**：在 `run_code` 描述里根据 `tools.listSchemas(scopeId)` 动态生成精简 TS 函数签名，降低模型拼错参数名的概率。

---

<!-- BEGIN FULL-SOURCE:stage6-ex3-ptc -->

### 完整可运行源码（node:vm PTC 运行时与隔离实验）

#### 示例 6-3：PTC 沙箱隔离、超时与无损 JSON 边界

完整文件：`stages/stage-06-skills-mcp-ptc/examples/03-ptc-vm-sandbox.ts`

```ts
/**
 * 示例 6-3：node:vm PTC 隔离沙箱、超时控制与无损 JSON 边界校验
 *
 * 运行：pnpm stage6:ex3
 *
 * 本实验依次验证 PTC 运行时的 4 条核心契约：
 * 1. 正常异步脚本的返回值与 `console.log` 输出都能被安全捕获；
 * 2. 无原型纯净沙箱中不存在 `require` / `process` / `fetch` 等宿主逃逸入口；
 * 3. 同步死循环会被 `vm` 超时打断，且错误作为 `result.error` 数据字段返回（绝不崩溃）；
 * 4. 返回函数等非 JSON 值会被跨 Realm `validateLosslessJson()` 拦截为 `kind: 'boundary'`。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from '../capstone/ptc-runtime.ts'

async function main(): Promise<void> {
  // 1. 创建仅挂载 PTC 插件的最小上下文，默认超时设为 150ms
  const ctx = new MiniContext('root')
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 150 }))
  const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

  // 2. 实验 1：正常计算并打印日志，观察 `value` 与 `output` 数组（含 `channel: 'stdout'`）
  console.log('=== 1. 正常执行 + console 输出捕获 ===')
  const ok = await ptc.run({
    program: [
      'const nums = [1, 2, 3, 4, 5];',
      'const total = nums.reduce((a, b) => a + b, 0);',
      'console.log("计算完成 total =", total);',
      'return { count: nums.length, total };',
    ].join('\n'),
  })
  console.log(ok)

  // 3. 实验 2：探测宿主全局 API，观察输出三项全部为 `'undefined'`
  console.log('\n=== 2. 尝试访问宿主 Node API (require / process) ===')
  const escape = await ptc.run({
    program: 'return { hasRequire: typeof require, hasProcess: typeof process, hasFetch: typeof fetch };',
  })
  console.log(escape)

  // 4. 实验 3：同步死循环，观察返回对象中 `error.kind === 'timeout'` 而非抛出异常中断主程序
  console.log('\n=== 3. 同步死循环触发超时（错误以数据字段返回，绝不抛崩溃） ===')
  const loop = await ptc.run({ program: 'while (true) {}', timeoutMs: 80 })
  console.log(loop)

  // 5. 实验 4：尝试把闭包函数带出沙箱，观察返回 `error.kind === 'boundary'`
  console.log('\n=== 4. 尝试返回函数（被无损 JSON 边界拦截） ===')
  const badJson = await ptc.run({ program: 'return { leak: () => "no" };' })
  console.log(badJson)

  ctx.dispose()
}

main()
```

#### 配套核心模块：ptc-runtime.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts`

```ts
/**
 * 阶段 6 大作业模块 3：PTC 程序化工具调用运行时（ctx.ptcRuntime）
 *
 * 对应 dsh 源码：
 * - packages/ptc-runtime/ptc-runtime/src/types.ts
 * - docs/subsystems/ptc-runtime.zh.md
 *
 * 核心设计亮点：
 * 1. **错误是数据字段，不是异常**：`run()` 始终 resolve `PtcRunResult`，失败信息放在 `result.error` 中，
 *    调用方只需检查 `if (res.error)`，永不被用户脚本/模型代码的语法错误或死循环拖垮主进程。
 * 2. **无损 JSON 边界校验**：程序返回值与宿主 `tools.*` 入参/出参必须通过严格 JSON 边界校验，
 *    拒绝 `function`、`symbol`、`undefined`、`NaN`/`Infinity` 与循环引用！
 * 3. **安全绑定回流**：沙箱内没有任何 `fs`、`process`、`fetch`、`require`；
 *    `tools.*` 异步绑定 100% 回流到 Stage 4 `ctx.tools.executeBatch()`，审批与单调守卫绝不可能被绕过！
 * 4. **双层超时 + AbortSignal**：`node:vm` 的 `timeout` 拦住同步死循环，`Promise.race` 拦住异步挂起。
 */

import * as vm from 'node:vm'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * 严格的无损 JSON 值联合类型（排除 `undefined`、`function`、`symbol`、`bigint` 及各类非纯对象实例）。
 */
export type PtcJsonValue =
  | null
  | boolean
  | number
  | string
  | PtcJsonValue[]
  | { [key: string]: PtcJsonValue }

/**
 * 沙箱内 `console.log/warn/error` 捕获的单条输出记录。
 */
export interface PtcOutput {
  readonly channel: 'stdout' | 'stderr'
  readonly text: string
}

/**
 * PTC 失败结构化分类（错误即数据字段，`run()` 永远不 throw/reject）：
 * - `'syntax'`: 脚本编译期语法错误（例如括号未闭合）
 * - `'runtime'`: 脚本运行期抛错，或调用受守卫工具被拒绝（如 `GUARD_DENIED`）
 * - `'timeout'`: 同步死循环触发 `node:vm` 超时，或异步挂起触发 `Promise.race` 截止时间
 * - `'abort'`: 运行前或运行中被外部 `AbortSignal` 协作取消
 * - `'boundary'`: 返回值或传参包含无法无损 JSON 化的非法类型/循环引用
 */
export interface PtcRunFailure {
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  readonly message: string
}

/**
 * 单次 PTC 脚本执行请求参数。
 */
export interface PtcRunRequest {
  /** 待执行的异步函数体 JS 源码（支持顶层 `await` 与 `return`） */
  readonly program: string
  /** 可选的作用域 ID，决定 `tools.*` 绑定的可见工具集合 */
  readonly scopeId?: string
  /** 可选的超时毫秒数，默认取运行时配置 `defaultTimeoutMs` */
  readonly timeoutMs?: number
  /** 可选的协作取消信号 */
  readonly signal?: AbortSignal
  /** 可选的额外宿主绑定函数（仍强制经过无损 JSON 入参校验与原型污染防护） */
  readonly bindings?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>
}

/**
 * PTC 统一返回契约：**错误是数据字段，绝不抛出未捕获异常**。
 * 成功时 `value` 携带经过跨 Realm 无损 JSON 校验的返回值（允许为 `undefined`）；
 * 失败时 `error` 携带结构化的 `PtcRunFailure`。
 */
export interface PtcRunResult {
  readonly value?: PtcJsonValue
  readonly output: readonly PtcOutput[]
  readonly outputTruncated?: boolean
  readonly durationMs: number
  readonly error?: PtcRunFailure
}

/**
 * 严格校验并深克隆无损 JSON 值（防止函数、`NaN`、循环引用或类实例穿透沙箱/宿主边界）。
 *
 * @param value 待校验的任意值（可能来自 `node:vm` 沙箱内部的独立 Realm）
 * @param seen 用于检测对象循环引用的 WeakSet
 * @returns 完全归属宿主 Realm 的安全 `PtcJsonValue` 副本
 */
export function validateLosslessJson(value: unknown, seen = new WeakSet<object>()): PtcJsonValue {
  // 1. 基本合法 JSON 标量：null / boolean / string 原样放行
  if (value === null) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  // 2. 数字必须有限，拒绝 NaN / Infinity / -Infinity（JSON.stringify 会静默把它们变成 null）
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`非法的非有限数值: ${String(value)}`)
    }
    return value
  }
  // 3. 明确禁止无法无损表达的 JS 类型跨越边界
  if (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  ) {
    throw new Error(`不允许跨越无损 JSON 边界的类型: ${typeof value}`)
  }
  if (typeof value === 'object') {
    // 4. 循环引用检查，防止无限递归栈溢出
    if (seen.has(value)) throw new Error('检测到循环引用，无法序列化为无损 JSON')
    seen.add(value)
    // 5. 数组递归校验每个元素并重建为宿主 Realm 的新数组
    if (Array.isArray(value)) {
      return value.map((item) => validateLosslessJson(item, seen))
    }
    const proto = Object.getPrototypeOf(value)
    // 6. 跨 Realm 陷阱：`node:vm` 沙箱内写出的 `{ a: 1 }` 拥有沙箱自己的 Object.prototype，
    //    它与宿主进程的 `Object.prototype` 不全等（`proto === Object.prototype` 会返回 false！）。
    //    因此必须额外接受 `Object.prototype.toString.call(value) === '[object Object]'` 且构造函数名为 `'Object'` 的纯对象，
    //    同时继续拒绝 Map / Set / Date / RegExp / Error 及自定义类实例。
    const isPlainCrossRealmObject =
      proto === null ||
      proto === Object.prototype ||
      (Object.prototype.toString.call(value) === '[object Object]' && proto?.constructor?.name === 'Object')
    if (!isPlainCrossRealmObject) {
      throw new Error('返回值必须是纯对象或数组（不允许类实例 / Map / Set / Error）')
    }
    // 7. 逐键克隆到宿主纯对象中（忽略值为 `undefined` 的属性，与 JSON 序列化语义对齐）
    const out: Record<string, PtcJsonValue> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = validateLosslessJson(v, seen)
      }
    }
    return out
  }
  throw new Error('不支持的返回值类型')
}

/**
 * `NodeVmPtcRuntime` 的运行时安全配额配置。
 */
export interface PtcRuntimeOptions {
  /** 默认单次执行超时上限（毫秒，默认 2000） */
  readonly defaultTimeoutMs?: number
  /** `console` 输出缓冲最大字符数（超出后截断并置 `outputTruncated: true`，默认 8000） */
  readonly maxOutputChars?: number
}

/**
 * 基于 Node.js 原生 `node:vm` 的零依赖 PTC 隔离沙箱运行时。
 */
export class NodeVmPtcRuntime {
  private readonly ctx: MiniContext
  private readonly defaultTimeoutMs: number
  private readonly maxOutputChars: number

  constructor(ctx: MiniContext, options: PtcRuntimeOptions = {}) {
    this.ctx = ctx
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 2000
    this.maxOutputChars = options.maxOutputChars ?? 8000
  }

  /**
   * 将当前作用域可见的全部 Stage 4 工具包装为沙箱内安全的异步函数绑定。
   * 核心安全不变式：所有调用 100% 回流至 Stage 4 `tools.executeBatch()`，
   * 因此审批策略、单调守卫、参数校验、事件溯源与 Spill 溢写绝对无法被脚本绕过！
   */
  private buildToolBindings(scopeId: string, signal?: AbortSignal): Record<string, (args: unknown) => Promise<unknown>> {
    // 使用无原型对象存放绑定表，避免 `tools.toString` / `tools.__proto__` 等原型干扰
    const toolsObj: Record<string, (args: unknown) => Promise<unknown>> = Object.create(null)
    if (!this.ctx.hasService('tools')) return toolsObj

    const tools = this.ctx.getService<ToolRegistry>('tools')
    let callCounter = 0

    for (const schema of tools.listSchemas(scopeId)) {
      // 显式排除 `run_code` 自身，防止沙箱内脚本无限递归套娃消耗宿主资源
      if (schema.name === 'run_code') continue
      toolsObj[schema.name] = async (rawArgs: unknown) => {
        // 1. 传给宿主的入参先经无损 JSON 边界校验与克隆
        const cleanArgs = rawArgs === undefined ? {} : validateLosslessJson(rawArgs)
        callCounter += 1
        // 2. 回流进入 Stage 4 完整工具执行流水线，共享同一 scopeId 与 AbortSignal
        const batch = await tools.executeBatch({
          calls: [
            {
              type: 'tool-call',
              id: `ptc_${Date.now()}_${callCounter}`,
              name: schema.name,
              arguments: JSON.stringify(cleanArgs),
            },
          ],
          scopeId,
          signal,
        })
        const out = batch.results[0]!
        const text = out.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
        // 3. 若 Stage 4 拦截（如 GUARD_DENIED）或工具执行失败，转为 Promise rejection 抛回沙箱脚本
        if (out.isError) {
          throw new Error(`${out.errorCode ?? 'TOOL_ERROR'}: ${out.errorReason ?? text}`)
        }
        // 4. 尝试自动反序列化 JSON 文本，让脚本可以直接访问 `res.entries` 等结构化字段
        try {
          return JSON.parse(text)
        } catch {
          return text
        }
      }
    }
    return toolsObj
  }

  /**
   * 在受限沙箱中执行一段异步 JS 程序。
   * 返回值承诺：无论发生语法错误、运行时异常、超时、取消还是边界违例，始终 resolve `PtcRunResult`。
   */
  async run(req: PtcRunRequest): Promise<PtcRunResult> {
    const started = Date.now()
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs
    const scopeId = req.scopeId ?? 'root'
    const output: PtcOutput[] = []
    let capturedChars = 0
    let outputTruncated = false

    // 1. 构造带总字符上限截断保护的 console 捕获器，防止脚本无限 `console.log` 打爆宿主内存
    const pushOutput = (channel: 'stdout' | 'stderr', args: unknown[]) => {
      const text = `${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`
      if (capturedChars + text.length > this.maxOutputChars) {
        outputTruncated = true
        const remaining = Math.max(0, this.maxOutputChars - capturedChars)
        if (remaining > 0) {
          output.push({ channel, text: text.slice(0, remaining) })
          capturedChars += remaining
        }
        return
      }
      output.push({ channel, text })
      capturedChars += text.length
    }

    // 2. 启动前快速检查取消信号，已取消则零开销直接返回 `abort`
    if (req.signal?.aborted) {
      return { output, durationMs: 0, error: { kind: 'abort', message: '运行前已被取消' } }
    }

    // 3. 构造无原型纯净沙箱（`Object.create(null)`）：不包含 fs / process / require / fetch / globalThis
    const sandbox: Record<string, unknown> = Object.create(null)
    const toolBindings = this.buildToolBindings(scopeId, req.signal)
    if (req.bindings) {
      for (const [k, fn] of Object.entries(req.bindings)) {
        // 显式跳过危险键名，杜绝原型链污染
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        toolBindings[k] = async (rawArgs: unknown) => {
          const clean = rawArgs === undefined ? {} : (validateLosslessJson(rawArgs) as Record<string, unknown>)
          return fn(clean)
        }
      }
    }

    // 4. 冻结注入的 `tools` 与 `console` 命名空间，防止脚本篡改宿主代理对象
    sandbox.tools = Object.freeze(toolBindings)
    sandbox.console = Object.freeze({
      log: (...args: unknown[]) => pushOutput('stdout', args),
      warn: (...args: unknown[]) => pushOutput('stderr', args),
      error: (...args: unknown[]) => pushOutput('stderr', args),
    })

    // 5. 创建独立 VM 上下文，并禁止 `eval()` / `new Function()` 与 WebAssembly 动态代码生成
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    })

    // 6. 将脚本包装为立即执行的 async IIFE，天然支持顶层 `await` 与 `return`；先编译以精准区分语法错误
    const wrapped = `(async () => {\n${req.program}\n})()`
    let script: vm.Script
    try {
      script = new vm.Script(wrapped, { filename: 'ptc-program.js' })
    } catch (err) {
      return {
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
        error: { kind: 'syntax', message: err instanceof Error ? err.message : String(err) },
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    try {
      // 7. 第一层超时：传递给 `script.runInContext` 的 `timeout` 专门打断同步死循环（如 `while (true) {}`）
      const executionPromise = Promise.resolve().then(() =>
        script.runInContext(context, { timeout: timeoutMs, breakOnSigint: true }),
      )

      // 8. 第二层超时 + 协作取消：通过 `Promise.race` 兜底拦截永不 settle 的异步 Promise 挂起
      const deadlinePromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(`PTC 程序执行超时（>${timeoutMs}ms）`), { __ptcKind: 'timeout' }))
        }, timeoutMs)
        if (req.signal) {
          onAbort = () => reject(Object.assign(new Error('PTC 程序已被 AbortSignal 取消'), { __ptcKind: 'abort' }))
          req.signal.addEventListener('abort', onAbort, { once: true })
        }
      })

      const rawValue = await Promise.race([executionPromise, deadlinePromise])
      // 9. 无显式 return（值为 undefined）直接视作正常完成，不触发边界报错
      if (rawValue === undefined) {
        return {
          output,
          ...(outputTruncated ? { outputTruncated } : {}),
          durationMs: Date.now() - started,
        }
      }

      // 10. 对返回值执行跨 Realm 无损 JSON 边界校验；失败则归类为 `'boundary'`
      let safeValue: PtcJsonValue
      try {
        safeValue = validateLosslessJson(rawValue)
      } catch (err) {
        return {
          output,
          ...(outputTruncated ? { outputTruncated } : {}),
          durationMs: Date.now() - started,
          error: { kind: 'boundary', message: err instanceof Error ? err.message : String(err) },
        }
      }

      return {
        value: safeValue,
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
      }
    } catch (err) {
      // 11. 将 VM 抛错、异步超时、AbortSignal 取消统一收敛进 `result.error` 数据字段
      const msg = err instanceof Error ? err.message : String(err)
      const customKind = (err as { __ptcKind?: PtcRunFailure['kind'] })?.__ptcKind
      const kind: PtcRunFailure['kind'] =
        customKind ?? (msg.includes('Script execution timed out') ? 'timeout' : 'runtime')
      return {
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
        error: { kind, message: msg },
      }
    } finally {
      // 12. 无论成功还是失败都务必清理定时器与 abort 监听，防止事件循环驻留或内存泄漏
      if (timer) clearTimeout(timer)
      if (req.signal && onAbort) req.signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * 创建 PTC 运行时插件：
 * 向宿主提供 `ctx.ptcRuntime` 服务；若存在 `ctx.tools`，则同时注册 `run_code` 工具供大模型批量编排调用。
 */
export function createPtcRuntimePlugin(options: PtcRuntimeOptions = {}): PluginDefinition {
  return {
    name: 'ptc-runtime',
    apply(ctx) {
      const runtime = new NodeVmPtcRuntime(ctx, options)
      ctx.provide('ptcRuntime', runtime)

      if (ctx.hasService('tools')) {
        const tools = ctx.getService<ToolRegistry>('tools')
        tools.register(
          defineTool<{ code: string; timeoutMs?: number }>({
            name: 'run_code',
            description:
              '在隔离沙箱中运行异步 JavaScript（支持顶层 await 和 return），可通过 tools.<name>(args) 批量编排调用其他已授权工具。',
            parameters: {
              code: { type: 'string', description: '异步函数体 JS 代码', required: true },
              timeoutMs: { type: 'integer', description: '超时时间（毫秒，默认 2000）' },
            },
            // 沙箱内可能编排有副作用的写工具，保守标记为非并发安全
            isConcurrencySafe: false,
            async execute(args, exec) {
              const res = await runtime.run({
                program: args.code,
                scopeId: exec.scopeId,
                timeoutMs: args.timeoutMs,
                signal: exec.signal,
              })
              // 在 Stage 4 工具层将结构化的 `res.error` 转为带分类前缀的错误，便于模型看懂并自我修正
              if (res.error) {
                throw new Error(`[PTC:${res.error.kind}] ${res.error.message}`)
              }
              return {
                ...(res.value !== undefined ? { value: res.value } : {}),
                output: res.output.map((o) => o.text).join(''),
                durationMs: res.durationMs,
              }
            },
          }),
        )
      }
    },
  }
}
```

<!-- END FULL-SOURCE:stage6-ex3-ptc -->
