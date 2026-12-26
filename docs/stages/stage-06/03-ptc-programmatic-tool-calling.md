# 6.3 PTC（Programmatic Tool Calling）：用代码一次性编排 N 次工具调用

> **本讲目标**：掌握 2026 年最能省下 **60%～80% 往返延迟与 Token 成本** 的 Agent 架构革新——**PTC（程序化工具调用）**！我们将对照 `deepseek-harness` 官方 `dsh-ptc-runtime` 规范，从零构建零依赖 `node:vm` 隔离运行时 `ctx.ptcRuntime`，吃透“错误是数据字段”、“跨 Realm 无损 JSON 边界校验”与“双层超时控制”三大核心工程不变式。
>
> **配套实验**：`pnpm stage6:ex3`

---

## 1. 痛点引入：传统多轮工具调用的“乒乓球灾难”

假设你要让 Agent 完成一个再普通不过的统计任务：“列出当前目录 20 个 `.ts` 文件，统计每个文件的行数，找出最长的 3 个并把摘要写入 MCP 键值库。”

如果只用传统的“模型 → 单工具 → 模型 → 单工具”模式：
1. 第 1 步调 `ws_list`，返回 20 个文件名；
2. 第 2 步调 20 次 `ws_read`，把 20 个文件的**全部原文**塞进上下文窗口（假设 40,000 Token！）；
3. 第 3 步模型自己肉眼数行数（还容易数错！），再调用 `mcp_demo_kv_set`；
4. 整个过程不仅耗费多轮推理延迟，而且那 40,000 Token 的中间原始数据会**一直躺在会话历史里，后续每一轮都要反复重新计费！**

**PTC（Programmatic Tool Calling）的解法令人拍案叫绝**：让大模型只用 **1 次请求** 调用 `run_code` 工具，在隔离沙箱里跑一小段异步 JavaScript：

```js
// 1. 先在沙箱内枚举目录（文件列表不回传大模型，节省上下文 Token）
const res = await tools.ws_list({ path: "." });
const stats = [];
// 2. 逐个读取 .ts 文件并只在沙箱内存中计算行数，40,000 Token 原文用完即焚
for (const file of res.entries.filter((f) => f.endsWith(".ts"))) {
  const text = await tools.ws_read({ path: file, maxLines: 500 });
  stats.push({ file, lines: text.split("\n").length });
}
// 3. 排序后仅返回 Top 3 精简摘要 JSON 给模型
stats.sort((a, b) => b.lines - a.lines);
return stats.slice(0, 3);
```

**中间那 40,000 Token 的文件原文永远留在沙箱内存里，用完即焚；真正返回给大模型的，只有那短短 50 Token 的 Top 3 统计摘要 JSON！**

![阶段 6：PTC 程序化工具调用（1 步代码编排 N 次受守卫工具）](/images/stage6-ptc-sandbox.svg)

---

## 2. 第一性原理：对照 `dsh-ptc-runtime` 的 4 条核心契约

在 `stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts` 中，我们严格还原了 `deepseek-harness` (`docs/subsystems/ptc-runtime.zh.md`) 最精髓的 4 条运行时设计契约：

### 2.1 错误是结果字段，绝不是异常路径

`ptcRuntime.run(req)` **永远 `resolve(PtcRunResult)`，绝不 `reject()`！** 无论是语法错误、运行时报错、超时、被 `AbortSignal` 取消，还是返回值越过 JSON 边界，都统一收敛到 `result.error`：

```ts
// 所有执行失败统一收敛到结构化数据字段（ptcRuntime.run() 永不 reject）
export interface PtcRunFailure {
  // 失败分类：语法 / 运行期(含守卫拒绝) / 同步或异步超时 / 外部取消 / 非无损 JSON 边界
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  // 面向宿主日志或模型自修的人类可读错误信息
  readonly message: string
}
```

这样调用方只需判断 `if (res.error)` 就能做结构化分类处理（例如把语法错误回灌给模型让它自修代码），而不必在业务层到处包易漏的 `try/catch`。

### 2.2 最小无原型沙箱（`Object.create(null)` + `codeGeneration: { strings: false, wasm: false }`）

构造 VM 上下文时，我们不把宿主的 `globalThis`、`process`、`require`、`fetch`、`fs` 暴露进去，只注入两个**完全冻结**的对象：
- `tools`：当前作用域可见的受守卫异步工具绑定（并且显式排除 `run_code` 自身，防止递归套娃！）；
- `console`：仅把 `log` / `warn` / `error` 重定向捕获进 `result.output[]` 并受 `maxOutputChars` 截断保护。

同时在挂载自定义绑定时显式跳过 `__proto__`、`constructor` 与 `prototype`，防止原型链污染。

### 2.3 双层超时 + `AbortSignal` 协作取消

Node.js 的异步 JS 有两类截然不同的“卡死”：
1. **同步 CPU 死循环**（如 `while (true) {}`）：普通的 `Promise.race` 和 `setTimeout` **根本没机会触发！** 必须依靠 `vm.Script.runInContext(context, { timeout: timeoutMs })` 从 V8 引擎层面强行打断；
2. **异步永久挂起**（如 `await new Promise(() => {})`）：`vm` 同步超时对它无效，必须依靠外层 `Promise.race([executionPromise, deadlinePromise])` + `AbortSignal` 兜底！

只有双层并用，才能同时治住同步死循环和异步死等。

### 2.4 无损 JSON 边界校验（以及我们真实踩到的跨 Realm 坑！）

模型写的脚本如果 `return { leak: () => 1 }`、`return NaN` 或返回循环引用对象，不仅无法写入仅存无损 JSON 的 `Session` 日志，还可能意外泄漏宿主函数引用。

> [!WARNING]
> **真实踩坑实录：跨 Realm `Object.prototype` 陷阱！**
> 初版实现里，我们写了 `Object.getPrototypeOf(value) === Object.prototype`。结果测试一跑立刻炸出：
> `返回值必须是纯对象或数组（不允许类实例 / Map / Set / Error）`！
>
> **原因极度经典**：`node:vm` 沙箱内部创建的 `{ count: 5 }` 位于**另一个 V8 Realm**，它的原型是 **VM 的 `Object.prototype`**，与宿主 Realm 的 `Object.prototype` 并**不相等**（`!==`）！
>
> **修复方案**：采用兼容跨 Realm 的纯对象判断：
> ```ts
> const isPlainCrossRealmObject =
>   proto === null ||
>   proto === Object.prototype ||
>   (Object.prototype.toString.call(value) === '[object Object]' && proto?.constructor?.name === 'Object')
> ```
> 它既放行了沙箱内创建的普通字面量对象，又依然坚决拦住 `Map`、`Set`、`Date`、`Error` 与自定义类实例！

---

## 3. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`ptc-runtime.ts`） |
| :--- | :--- | :--- |
| 直接用 `eval()` 或 `new Function()` 跑模型代码 | 模型可直接 `process.exit()` 或读取全部环境变量密钥 | 使用无原型 `node:vm` 上下文并显式禁用 `eval`/WASM 生成 |
| 只加 `setTimeout` 不加 `vm` 的 `timeout` | 模型写出 `while (true) {}` 直接把整个 Node 进程永久卡死 | 同步 `vm` `timeout` + 异步 `Promise.race` 双层防护 |
| 允许 `run_code` 调用 `tools.run_code` | 模型自递归嵌套启动无限个 VM 沙箱 | 绑定构建时跳过 `schema.name === 'run_code'` |
| 对返回值不做 JSON 校验直接 `JSON.stringify` | 静默吞掉函数/`undefined`，把 `NaN`/`Infinity` 悄悄变成 `null` | `validateLosslessJson()` 严格拦截并报 `kind: 'boundary'` |

---

## 4. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/docs/subsystems/ptc-runtime.zh.md`：
- 官方将 `ctx.ptcRuntime` 设计为独立能力 seam，支持 `function-body`、`repl`、`scoped-repl` 与 `script` 四种源码形态；
- 官方生产提供方（`packages/ptc-runtime/ptc-runtime-node/`）还支持**跨调用保留顶层变量状态（`stateOwner`）**以及 OS 级沙箱约束（`sandboxPolicy`）；
- **安全边界提示**：在真实面向不可信代码的多租户生产环境中，`node:vm` 不是硬安全边界（已知存在极端 JS 原型链逃逸技巧）——真实部署必须结合 **OS 级沙箱（Seatbelt / Bubblewrap / Landlock）、独立子进程或 WASM/QuickJS/微虚拟机（Firecracker）** 隔离！

---

## 5. 动手实验与思考题

运行配套实验 `pnpm stage6:ex3`，逐条核对 4 组输出：
1. 正常脚本返回 `{ count: 5, total: 15 }` 并捕获 `stdout`；
2. 沙箱内 `typeof require`、`typeof process`、`typeof fetch` 全部为 `'undefined'`；
3. `while (true) {}` 在 80ms 左右被硬打断并返回 `{ error: { kind: 'timeout', ... } }`；
4. 返回 `{ leak: () => "no" }` 被无损 JSON 边界拦截并返回 `{ error: { kind: 'boundary', ... } }`！

**自测思考题：**
1. 为什么在 `validateLosslessJson()` 中我们要用 `WeakSet<object>` 跟踪 `seen`？它解决了什么问题？
2. 对比 `console.log("hi")` 捕获到 `output[]` 与直接 `return` 返回到 `value`，哪一个更适合把结构化聚合结果传给后续程序？
3. 在 `node:vm` 中，如果用户代码先执行 `await new Promise(() => {})`（异步永不 resolve），会触发哪个超时分支？

---

## 6. 2026 前沿拓展实验室

1. **拓展 A（子进程 + 内存上限隔离）**：把 `NodeVmPtcRuntime` 升级为 `Worker` 或独立子进程执行器（`--max-old-space-size=64`），防住恶意脚本分配超大数组打爆宿主内存（OOM）；
2. **拓展 B（`stateOwner` 持久 REPL 会话）**：实现按 `sessionId` 复用同一个 VM Context，让模型可以在第 1 步写 `const data = await tools.ws_read(...)` 并在第 2 步直接分析变量 `data`；
3. **拓展 C（TypeScript 类型声明提示）**：在 `run_code` 工具描述里自动根据 `tools.listSchemas(scopeId)` 生成极简 TS 函数签名提示，大幅提高模型一次写对参数名的准确率！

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
