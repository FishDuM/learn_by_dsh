/**
 * 阶段 6 动手练习（TDD Starter）：PTC 程序化工具调用运行时（ctx.ptcRuntime）
 *
 * 目标：基于 Node.js 原生 `node:vm` 实现隔离异步 JS 沙箱，落实：
 * 1. 错误是数据字段（`run()` 永远不 throw/reject）；
 * 2. 跨 Realm 无损 JSON 边界校验；
 * 3. 双层超时（`vm` 同步 timeout + `Promise.race` 异步超时）与 `AbortSignal`；
 * 4. `tools.*` 绑定 100% 回流 Stage 4 `executeBatch()`（严防绕过审批与守卫）。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-06-skills-mcp-ptc/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

/** 严格无损 JSON 值联合类型 */
export type PtcJsonValue =
  | null
  | boolean
  | number
  | string
  | PtcJsonValue[]
  | { [key: string]: PtcJsonValue }

/** 沙箱内捕获的单条 `console` 输出 */
export interface PtcOutput {
  readonly channel: 'stdout' | 'stderr'
  readonly text: string
}

/** PTC 结构化失败分类 */
export interface PtcRunFailure {
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  readonly message: string
}

/** 单次 PTC 脚本执行请求 */
export interface PtcRunRequest {
  readonly program: string
  readonly scopeId?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly bindings?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>
}

/** PTC 统一返回契约 */
export interface PtcRunResult {
  readonly value?: PtcJsonValue
  readonly output: readonly PtcOutput[]
  readonly outputTruncated?: boolean
  readonly durationMs: number
  readonly error?: PtcRunFailure
}

/** PTC 运行时配置 */
export interface PtcRuntimeOptions {
  readonly defaultTimeoutMs?: number
  readonly maxOutputChars?: number
}

/**
 * TODO: 严格校验并深克隆无损 JSON 值。
 * 步骤指引：
 * 1. `null` / `boolean` / `string` 直接放行；
 * 2. `number` 必须 `Number.isFinite(value)`，拒绝 `NaN` / `Infinity`；
 * 3. 拒绝 `undefined`、`function`、`symbol`、`bigint`；
 * 4. 使用 `WeakSet` 检测循环引用；
 * 5. 数组递归校验并重建为宿主新数组；
 * 6. **跨 Realm 纯对象**：除了 `proto === null || proto === Object.prototype`，
 *    还要允许来自 `node:vm` 的 `{}`（`Object.prototype.toString.call(v) === '[object Object]' && proto?.constructor?.name === 'Object'`），
 *    但继续拒绝 `Map` / `Set` / `Date` / `RegExp` / `Error` 及自定义类实例。
 */
export function validateLosslessJson(_value: unknown, _seen = new WeakSet<object>()): PtcJsonValue {
  throw new Error('TODO: 请按阶段 6 教程完成实现')
}

/**
 * 基于 Node.js 原生 `node:vm` 的零依赖 PTC 隔离沙箱运行时。
 *
 * TODO 步骤指引：
 * 1. 创建无原型纯净沙箱 `Object.create(null)`（不暴露 `fs` / `process` / `require` / `fetch`）；
 * 2. 注入带字符上限截断的 `console.log/warn/error`；
 * 3. 从 `ctx.tools.listSchemas(scopeId)` 构造 `tools.*` 异步绑定，跳过 `run_code` 防递归套娃；
 *    每个绑定回流 `tools.executeBatch()`，并将 `isError` 转为 Promise rejection 抛回沙箱；
 * 4. 将程序包为 `(async () => {\n${program}\n})()` 编译，语法错误返回 `error.kind = 'syntax'`；
 * 5. 使用 `script.runInContext(context, { timeout })` + `Promise.race` 兜底异步超时与 `AbortSignal`；
 * 6. 对非 `undefined` 返回值执行 `validateLosslessJson()`，失败则返回 `error.kind = 'boundary'`。
 */
export class NodeVmPtcRuntime {
  constructor(ctx: MiniContext, options: PtcRuntimeOptions = {}) {
    void ctx
    void options
  }

  async run(_req: PtcRunRequest): Promise<PtcRunResult> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }
}

/**
 * TODO: 返回名为 `'ptc-runtime'` 的插件定义：
 * - 提供 `ctx.ptcRuntime` 服务；
 * - 若存在 `ctx.tools`，注册 `run_code` 工具（标记 `isConcurrencySafe: false`）。
 */
export function createPtcRuntimePlugin(_options: PtcRuntimeOptions = {}): PluginDefinition {
  throw new Error('TODO: 请按阶段 6 教程完成实现')
}
