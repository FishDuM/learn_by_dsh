# 4.5 阶段 4 大作业实战：从零构建『Guarded Workspace Runner』

> **项目定位**：这是你的第五个完整独立工程项目——一套可作为 AI 编程助手安全执行底座的**受守卫本地工具运行时**。它集成了 6 步流水线、单调守卫、`y/a/n` 三态交互审批、并发安全池与独占屏障、作用域工具隔离、Spill 大输出自动溢写，以及 Read-Before-Edit 先读后改防线。
>
> **参考实现目录**：`stages/stage-04-tool-pipeline/capstone/`
> **一键体验**：`pnpm stage4:capstone`（全链路演示） | `pnpm stage4:cli`（交互式工具执行器）

---

## 1. 产品需求规格与系统架构

在给真实仓库接入 Agent 之前，哪怕是最轻量的本地工具运行器，也得先回答四个工程问题：谁能拦住模型误读 `.env` 或越界路径？谁能防止它没读过文件就直接覆写？多个只读查询和写操作混在同一批时怎么调度才既快又不竞态？工具返回几万字符日志时怎么不撑爆上下文？

下面的模块划分就是对这四个问题的直接回应：

| 模块 | 文件 | 核心职责 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 工具流水线内核 | `tool-pipeline.ts` | `defineTool`、`projectToolSchema`、`validateToolArgs`、6 步流水线、单调守卫、并发池+独占屏障、作用域 `ToolRestriction` | 4.1～4.3 |
| Spill 溢写存储 | `spill-store.ts` | `ctx.spillStore` 无损落盘、不透明 `locator` 句柄、`tools/post-execute` 自动溢写策略、`read_spill` 分页回读工具 | 4.4 |
| 交互审批策略 | `approval-policy.ts` | `ctx.approval` 服务 + `tools/pre-execute` 询问策略，支持 `allow-once` / `allow-session` / `deny` | 4.2 |
| 工作区工具集 | `workspace-tools.ts` | `ws_list` / `ws_read` / `ws_grep`（并行安全）+ `ws_edit`（独占写+Read-Before-Edit+Diff）+ 防越界与 `.env*` 单调守卫 | 4.4 |
| 交互控制台 | `cli.ts` | 提供 `/tools`、`/spills`、`/call <工具> <JSON>` 与终端交互 `y/a/n` 审批 | 4.5 |
| 全链路演示 | `demo.ts` | 自动创建临时工作区跑完越界拦截、盲改拦截、读后 Diff、Spill 溢写回读与只读子作用域过滤 | 4.5 |
| 验收测试 | `tool-pipeline.test.ts` | 5 组 Vitest 单元测试覆盖全部核心安全与调度不变式 | 质量门禁 |

![阶段 4：Spill 溢写、Read-Before-Edit 与审批缓存](/images/stage4-spill-and-sandbox.svg)

本运行器跑通了工具执行的最小闭环内核；在后续演进中，它会在此基础上继续接入 `projectContent` → 快照规范化 → `finalizeContent` 的两段内容不变式、`fs/write-intent` / `fs/edit-intent` / `fs/observed` 事件层、同步冻结的 `tools/result` 通知，以及整批结算后的 `additionalContexts` FIFO 追加（真实 `ctx.subprocess` 与 OS 沙箱见 [阶段 10.1](/stages/stage-10/01-subprocess-seam-and-os-sandbox)，持久终端与后台任务见 [阶段 10.2](/stages/stage-10/02-shell-persistent-terminals-and-jobs)）：

![完整 deepseek-harness 工具执行流水线](/images/stage4-official-dsh-tool-pipeline.svg)

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

从空白目录亲手实现本阶段时，推荐按下面三个里程碑逐层推进，用红绿测试锁住每一步的不变量：

| 里程碑 | 目标与关键文件 | 核心通过标准 |
| :--- | :--- | :--- |
| **V1 最小核心** | 实现 `defineTool`、`projectToolSchema`、`validateToolArgs` 与单条调用流水线（`tool-pipeline.ts`） | 宿主机私有字段不泄漏到投影 Schema；非法参数稳定转为 `INVALID_ARGS` 错误回传而不是抛异常 |
| **V2 核心不变量** | 补齐 `pre-execute` 审批（fail-closed）、`MonotonicGuard`、冻结 `envelope`、并发池与独占屏障、取消配对 `ABORTED_BEFORE_DISPATCH` | 审批服务缺席时返回 `APPROVAL_UNAVAILABLE`；`.env*` 与越界路径被单调守卫拦截；只读工具并行提速且结果仍按模型原序提交 |
| **V3 完整实现** | 接入 `spill-store.ts`、`approval-policy.ts`、`workspace-tools.ts`（Read-Before-Edit + Unified Diff）与交互 `cli.ts` | `read_spill` 不触发递归溢写；盲改被 `READ_BEFORE_EDIT` 拦截；`demo.ts` 跑通完整 Diff 与 Spill 按行回读闭环 |

**`starter/` 红绿测试实操命令**：

```bash
# 运行本阶段 starter 脚手架红绿测试，按 V1 -> V2 -> V3 逐个把红灯变绿
pnpm test:starter stages/stage-04-tool-pipeline/starter

# 全部手写完成后，运行 capstone 全量验收测试
pnpm test stages/stage-04-tool-pipeline
```

---

## 3. 分 6 步从零实现复盘

### Step 1：筑牢工具注册表与 6 步流水线（`tool-pipeline.ts`）

确保每一条调用都按顺序经过：`tool/call` 落盘 → JSON 与 Schema 校验 → `pre-execute`（含 `approval` fail-closed）→ 单调守卫 → `execute`（含可选超时）→ `post-execute` → `tool/result` 落盘与 `tools/result` 广播。

实现时最容易忽略的两处：一是传给 `pre-execute` 与守卫的 `envelope` 必须深冻结关键字段，防止监听器在检查后篡改参数；二是批次中途取消时要为尚未派发的调用补齐成对的 `tool/call` 与 `ABORTED_BEFORE_DISPATCH` 结果。

### Step 2：挂载 Spill 大输出溢写策略（`spill-store.ts`）

重点检查两件事：
1. `read_spill` 自身必须跳过后置溢写判定，避免“回读 → 又被溢写 → 再回读”的死循环；
2. 仅通过 `this.records.get(locator)` 查找磁盘路径，不接受模型传入的任意路径。

工程权衡：本阶段为了保持核心路径聚焦，把 `records` 索引放在内存里，重启后旧 `locator` 会失效；生产实现（如 `spill-local`）需要配合 `0700` 私有目录、`sha256(sessionId)` 命名空间和 `open(path, 'wx', 0o600)` 排他写入，并把保存失败处理为保留原内联结果的尽力而为降级。

### Step 3：实现三态会话审批策略（`approval-policy.ts`）

把 `askHandler` 设计成可注入回调，这样：
- 在 `cli.ts` 里可以弹出交互式 `[y]仅本次 / [a]本会话总是允许 / [n]拒绝`；
- 在 `tool-pipeline.test.ts` 与 `demo.ts` 里可以注入确定性函数实现自动化测试。

记住在非高风险工具路径上必须调用 `return next()` 而不是 `return { action: 'allow' }`，否则会把更内层其他策略插件的拦截直接吞掉。

### Step 4：实现真实工作区工具集（`workspace-tools.ts`）

4 个工具的分工明确：
- 只读 3 个工具（`ws_list` / `ws_read` / `ws_grep`）全部标 `isConcurrencySafe: true`，进入有界并发池；
- 写操作（`ws_edit`）标 `isConcurrencySafe: false` 形成独占屏障，同时强制检查 `observedFiles.has(full)` 并要求 `findText` 精确匹配；
- 单调守卫同时守住 `path.sep` 目录边界和 `.env*` 文件名红线。

### Step 5：组装交互式终端与自动化演示（`cli.ts` & `demo.ts`）

在 `cli.ts` 里，你可以像大模型一样手动输入 `/call` 体验每一条工具调用穿过 6 道关卡的反馈；在 `demo.ts` 里，同一个脚本会构造临时工作区把越界拦截、盲改拦截、审批复用、Spill 回读和只读子作用域过滤一次跑完。

### Step 6：运行验收演示、交互终端与全部单元测试

```bash
# 1. 运行全链路演示（观察 .env 拦截、盲改拦截、Diff、Spill 第 41 行回读）
pnpm stage4:capstone

# 2. 运行阶段 4 全部 5 组单元测试
pnpm test stages/stage-04-tool-pipeline

# 3. 启动交互式 Guarded Workspace Runner
pnpm stage4:cli
```

在 `runner >` 中试着依次输入以下 5 条命令体验全套防线：

```text
runner > /tools
runner > /call ws_list {}
runner > /call ws_read {"path":".env"}
runner > /call ws_edit {"path":"package.json","findText":"x","replaceText":"y"}
runner > /spills
```

---

## 4. 验收自检清单

- [ ] `pnpm stage4:ex1` ～ `pnpm stage4:ex4` 全部跑通并能说明设计原因
- [ ] `pnpm stage4:capstone` 清晰打印：`c2` 被 `GUARD_DENIED` 拦截、`c3` 被 `READ_BEFORE_EDIT` 拦截、`c5` 复用 `allow-session` 产出 Unified Diff、`c7` 从 Spill 文件精准读出第 41 行 `FATAL` 错误
- [ ] `pnpm test stages/stage-04-tool-pipeline` 显示 `5 passed (5)`
- [ ] 确认只读子作用域看不到 `ws_edit` 与 `read_spill`

---

## 5. 常见排雷指南

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 调用 `ws_edit` 报 `APPROVAL_UNAVAILABLE` | 挂了要求 `ask` 的策略插件，但忘记挂载 `approval` 服务 | 检查是否调用了 `ctx.plugin(createApprovalPolicyPlugin(...))`（刻意设计的 fail-closed 行为） |
| `ws_edit` 提示 `READ_BEFORE_EDIT` | 当前会话尚未对目标文件执行 `ws_read` | 先调用 `ws_read` 读取该文件再编辑 |
| `read_spill` 提示找不到定位符 | `locator` 拼写错误或进程重启后内存索引已清空 | 用 `/spills` 查看当前有效定位符列表 |
| 子进程工具正常无匹配却误报沙箱故障 | 类似 Postmortem 0004：仅凭共享 stderr 前缀 + 非零退出码做了过宽归因 | 按多证据合取归因（先精确排除信息性通知，再检查退出码与致命行），并保留下层结构化错误码 |

---

## 6. 进阶拓展挑战

1. **拓展 A：添加 `ws_create` 与 `ws_shell` 工具**：给 `ws_shell` 强制加上 `isConcurrencySafe: false`、命令超时 `timeoutMs`、危险命令单调守卫和审批保护；真实 `ctx.subprocess`、OS 沙箱与 `RunnerFailureRule` 会在 [阶段 10.1](/stages/stage-10/01-subprocess-seam-and-os-sandbox) 展开，持久终端与后台任务见 [阶段 10.2](/stages/stage-10/02-shell-persistent-terminals-and-jobs)。
2. **拓展 B：把 `Spill` 溢写索引持久化到磁盘 JSON**：重启进程后依然能通过 `read_spill` 读回上一轮会话溢写的大输出文件。
3. **拓展 C：把 `ws_read` 的 `observedFiles` 升级为 `Session` 事件 `fs/observed`**：并补齐 `fs/write-intent` / `fs/edit-intent` 拦截点，让跨重启恢复的会话也保留已读证据。

---

<!-- BEGIN FULL-SOURCE:stage4-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`Guarded Workspace Runner`** 的全部 **7 个完整源文件**，没有任何省略！

#### 文件 1/7：受守卫工具流水线核心 tool-pipeline.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts`

```ts
/**
 * 阶段 4 大作业：工具注册表与受守卫的执行流水线 (Tools Seam)
 *
 * 对应 dsh 源码：
 * - packages/core/tools/src/schema.ts
 * - packages/core/tools/src/pipeline.ts
 * - packages/core/tools/src/batch.ts
 * - packages/core/tools/src/registry.ts
 * - docs/tool-execution-pipeline.zh.md
 *
 * 核心设计亮点：
 * 1. `defineTool` 声明式参数 Schema DSL + 运行时参数校验 + `projectToolSchema()`（绝不把内部回调/超时配置泄漏给模型）。
 * 2. 完整 6 步安全流水线：
 *    tool/call -> tools/pre-execute (allow/deny/ask) -> 单调守卫 (Monotonic Guards)
 *    -> tools/execute (超时/沙箱/监控) -> execute() -> tools/post-execute (结果改写/附加信息) -> tool/result
 * 3. 有界并发与独占屏障：连续的 `isConcurrencySafe === true` 工具（如多次只读 read_file）并行执行，
 *    而写操作/命令执行等非安全工具作为独占屏障串行运行；所有结果严格按模型发出的顺序写回 Session！
 * 4. 作用域权限过滤 `ToolRestriction`（allow / deny）：让不同子代理只看到被授权的工具子集。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type {
  ContentBlock,
  Session,
  ToolCallBlock,
  ToolResultMessage,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import type { ToolSchema } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'

// ===================== 1. 参数 Schema DSL 与校验 =====================

/**
 * 单个工具参数的声明式 Schema 描述。
 * 既用于投影面向大模型的 JSON Schema，也驱动 `validateToolArgs()` 的运行时类型校验。
 */
export interface ParameterPropSchema {
  /** 允许的基础 JSON 类型（特意区分 number 与 integer，防止模型把浮点数传给计数参数） */
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  /** 给模型阅读的参数语义说明 */
  readonly description?: string
  /** 是否为必填字段（默认为可选） */
  readonly required?: boolean
  /** 可选的值域白名单 */
  readonly enum?: readonly (string | number | boolean)[]
}

/** 工具参数的键值映射表（参数名 -> 属性 Schema） */
export type ParameterSchemaSpec = Record<string, ParameterPropSchema>

/**
 * 注入到工具 `execute()` 实现函数中的运行时上下文。
 */
export interface ToolRunContext {
  /** 本次调用的唯一 ID，与大模型发出的 `tool_call_id` 一一对应 */
  readonly callId: string
  /** 正在执行的工具名称 */
  readonly toolName: string
  /** 当前调用所属的作用域路径 ID（如 `root` 或 `root/sub-agent`） */
  readonly scopeId: string
  /** 可选的协作式取消信号，供网络请求或子进程提前终止 */
  readonly signal?: AbortSignal
  /** 允许工具在执行后追加上下文提示（在整批工具结果写入后再注入，不破坏 tool_call/tool_result 配对） */
  addAdditionalContext(text: string): void
}

/**
 * 完整的工具定义契约：同时承载“面向模型的元数据”与“仅宿主可见的执行与调度信息”。
 *
 * 注意：绝不能直接把整份 `ToolDefinition` 发给大模型，必须经过 `projectToolSchema()` 白名单投影。
 */
export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  /** 工具唯一名称（模型调用时以此名定位） */
  readonly name: string
  /** 面向模型的工具用途说明，建议重点描述“何时应该调用” */
  readonly description: string
  /** 声明式参数 Schema */
  readonly parameters: ParameterSchemaSpec
  /**
   * 仅宿主可见：是否允许与同批次的其他并发安全工具并行执行。
   * 安全默认值是 `false`（未显式声明时一律按独占屏障串行运行，避免共享状态竞态）。
   */
  readonly isConcurrencySafe?: boolean
  /** 仅宿主可见：协作式超时时间（毫秒），未设置或 <= 0 表示不启用超时包装 */
  readonly timeoutMs?: number
  /**
   * 仅宿主可见：真正的工具执行体。
   * @param args 已通过 `validateToolArgs()` 校验的参数对象
   * @param exec 运行时上下文
   */
  execute(args: TArgs, exec: ToolRunContext): Promise<unknown>
  /** 可选、仅宿主可见：将结构化返回值自定义渲染为给模型看的内容块数组 */
  renderResult?(value: unknown): ContentBlock[]
}

/**
 * 声明工具的辅助函数：利用泛型参数提供编译期 `args` 类型推导，并收敛为注册表统一存储类型。
 * @param def 带具体参数类型的工具定义
 * @returns 可直接传给 `tools.register()` 的统一工具定义
 */
export function defineTool<TArgs extends Record<string, unknown>>(
  def: ToolDefinition<TArgs>,
): ToolDefinition<Record<string, unknown>> {
  return def as ToolDefinition<Record<string, unknown>>
}

/**
 * 将 `ToolDefinition` 投影为仅包含面向模型字段的 `ToolSchema`。
 *
 * 采用**显式白名单机制**而非黑名单剔除：无论将来宿主在 `ToolDefinition` 上新增多少
 * 内部配置（如 `timeoutMs`、`isConcurrencySafe`、回调或敏感标签），都不会泄漏进模型请求体。
 *
 * @param def 完整的宿主工具定义
 * @returns 纯净的 `{ name, description, parameters }` 模型协议 Schema
 */
export function projectToolSchema(def: ToolDefinition): ToolSchema {
  const properties: Record<string, Record<string, unknown>> = {}
  const required: string[] = []

  // 1. 仅按白名单复制面向模型的属性字段：type、description、enum
  for (const [key, spec] of Object.entries(def.parameters)) {
    properties[key] = {
      type: spec.type,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.enum ? { enum: [...spec.enum] } : {}),
    }
    // 2. 收集所有 required: true 的字段名，生成 JSON Schema 标准的 required 数组
    if (spec.required) {
      required.push(key)
    }
  }

  // 3. 只返回 name / description / parameters 三个安全字段，彻底隔离宿主私有字段
  return {
    name: def.name,
    description: def.description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  }
}

/**
 * 在真正调用工具前，对解析后的参数对象执行严格运行时校验。
 *
 * 不变式：校验失败不抛异常中断整个 Agent，而是返回结构化 `{ ok: false, error }`，
 * 由上层包装为 `INVALID_ARGS` 错误消息回传给大模型，让模型在下一轮自我纠正。
 *
 * @param def 目标工具定义（提供 Schema 规则）
 * @param rawArgs `JSON.parse()` 得到的未知输入
 * @returns 校验成功时返回参数对象，失败时返回可读的中文错误信息
 */
export function validateToolArgs(
  def: ToolDefinition,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  // 1. 顶层必须是普通 JSON 对象，排除 null、原始值和数组
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, error: '工具参数必须是一个 JSON 对象' }
  }
  const args = rawArgs as Record<string, unknown>

  // 2. 逐字段校验必填项、基础类型、integer 精确性与 enum 白名单
  for (const [key, spec] of Object.entries(def.parameters)) {
    const val = args[key]
    if (val === undefined) {
      if (spec.required) {
        return { ok: false, error: `缺少必填参数 "${key}"` }
      }
      // 可选参数缺省时直接跳过后续类型检查
      continue
    }
    if (spec.type === 'string' && typeof val !== 'string') {
      return { ok: false, error: `参数 "${key}" 必须是 string` }
    }
    if (spec.type === 'number' && (typeof val !== 'number' || Number.isNaN(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 number` }
    }
    if (spec.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 integer` }
    }
    if (spec.type === 'boolean' && typeof val !== 'boolean') {
      return { ok: false, error: `参数 "${key}" 必须是 boolean` }
    }
    if (spec.type === 'array' && !Array.isArray(val)) {
      return { ok: false, error: `参数 "${key}" 必须是 array` }
    }
    if (spec.type === 'object' && (typeof val !== 'object' || val === null || Array.isArray(val))) {
      return { ok: false, error: `参数 "${key}" 必须是 object` }
    }
    if (spec.enum && !spec.enum.includes(val as string | number | boolean)) {
      return { ok: false, error: `参数 "${key}" 的值 "${String(val)}" 不在允许列表 [${spec.enum.join(', ')}] 中` }
    }
  }
  return { ok: true, args }
}

// ===================== 2. 流水线决策与单调守卫类型 =====================

/**
 * 贯穿 6 步流水线的冻结调用信封。
 * 传递给 `tools/pre-execute`、审批弹窗与单调守卫时必须保持只读，防止 TOCTOU 竞态篡改参数。
 */
export interface ToolExecutionEnvelope {
  /** 工具调用唯一 ID */
  readonly callId: string
  /** 目标工具名称 */
  readonly name: string
  /** 已通过校验且冻结的参数对象 */
  readonly arguments: Record<string, unknown>
  /** 调用发起所在的作用域 ID */
  readonly scopeId: string
  /** 可选的协作式取消信号 */
  readonly signal?: AbortSignal
}

/**
 * `tools/pre-execute` waterfall 钩子可返回的三种前置策略决策：
 * - `allow`：允许进入下一阶段（单调守卫仍会继续执行）
 * - `deny`：直接拒绝执行，生成 `PERMISSION_DENIED`
 * - `ask`：挂起并请求 `ctx.approval` 审批（若审批服务缺席则按 fail-closed 拒绝）
 */
export type PreExecuteDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason: string }

/**
 * 单调守卫（Monotonic Guard）的函数签名。
 *
 * 数学不变式（单调性）：只能投反对票（`deny`）或弃权（`abstain`），不能返回 `allow`！
 * 因此只要众多守卫中任意一个判定拒绝，就没有任何其他守卫或审批决策可以覆盖或“赦免”它。
 */
export type MonotonicGuard = (
  env: Readonly<ToolExecutionEnvelope>,
) => { readonly action: 'deny'; readonly reason: string } | { readonly action: 'abstain' }

/**
 * 审批服务契约（挂载为 `ctx.approval`）。
 * 流水线在遇到 `ask` 决策时才会调用该服务。
 */
export interface ApprovalService {
  /** 向用户或策略后端请求一次授权，返回 true 表示同意执行 */
  ask(env: Readonly<ToolExecutionEnvelope>, reason: string): Promise<boolean>
}

/**
 * 单条工具调用完成流水线后的规范化执行结果。
 */
export interface ToolExecutionOutcome {
  /** 对应的大模型 `tool_call_id` */
  readonly callId: string
  /** 工具名称 */
  readonly toolName: string
  /** 返回给模型的内容块数组 */
  readonly content: ContentBlock[]
  /** 是否为错误结果（包括参数错误、拒绝、守卫拦截、超时与异常） */
  readonly isError: boolean
  /** 机器可读的结构化错误码（如 `INVALID_ARGS`、`GUARD_DENIED`） */
  readonly errorCode?: string
  /** 面向人类/模型的可读错误原因 */
  readonly errorReason?: string
  /** 工具在执行期间挂载的额外上下文提示（整批结果提交后再统一注入） */
  readonly additionalContexts: string[]
}

/**
 * 作用域工具权限过滤器。
 *
 * 重要语义：**仅作用于从祖先作用域继承下来的工具**，不会过滤本作用域自己新注册的工具。
 * 这使得受限子代理即便 `allow: []` 禁止了全部父级工具，仍能保留自己注册的回报工具。
 */
export interface ToolRestriction {
  /** 可选白名单：仅允许列表内存在的继承工具继续可见 */
  readonly allow?: readonly string[]
  /** 可选黑名单：移除列表中指定的继承工具 */
  readonly deny?: readonly string[]
}

/**
 * 一批工具调用的执行请求。
 */
export interface ToolBatchRequest {
  /** 模型在同一轮回复中发出的工具调用列表（顺序即为权威提交顺序） */
  readonly calls: readonly ToolCallBlock[]
  /** 可选的会话日志实例，传入后会先落盘 `tool/call` 再落盘 `tool/result` */
  readonly session?: Session
  /** 当前对话轮次编号（默认 1） */
  readonly turn?: number
  /** 当前推理步编号（默认 1） */
  readonly step?: number
  /** 本批次执行的作用域 ID（默认 `'root'`） */
  readonly scopeId?: string
  /** 并发安全工具的最大并行数（默认 4，设 1 则退化为全串行） */
  readonly maxParallelToolCalls?: number
  /** 可选取消信号；一旦触发，剩余未派发调用会补齐 `ABORTED_BEFORE_DISPATCH` */
  readonly signal?: AbortSignal
}

/**
 * 一批工具调用的执行汇总。
 */
export interface ToolBatchResult {
  /** 严格按模型原始调用顺序排列的执行结果列表 */
  readonly results: ToolExecutionOutcome[]
  /** 从整批所有工具结果中汇总的额外上下文提示（应追加在所有 tool/result 之后） */
  readonly additionalContexts: string[]
}

// ===================== 3. ToolRegistry（提供 ctx.tools 服务） =====================

/**
 * 工具注册表与受守卫执行引擎（挂载为 `ctx.tools`）。
 *
 * 核心职责：
 * - 按作用域链管理可见工具定义与 `ToolRestriction` 继承过滤器；
 * - 维护不可绕过的 `MonotonicGuard` 安全底线列表；
 * - 按“有界并行池 + 独占屏障 + 严格模型顺序提交”调度整批工具调用；
 * - 对单条工具调用执行完整的 6 步受守卫流水线。
 */
export class ToolRegistry {
  private readonly ctx: MiniContext
  /** scopeId -> Map<toolName, ToolDefinition> */
  private readonly scopedTools = new Map<string, Map<string, ToolDefinition>>()
  /** scopeId -> ToolRestriction[]（同作用域多个限制依次叠加，等价于取交集） */
  private readonly restrictions = new Map<string, ToolRestriction[]>()
  /** 单调守卫列表（无法被普通 waterfall 或审批弹窗绕过） */
  private readonly guards: MonotonicGuard[] = []

  /**
   * @param ctx 所属插件上下文，用于触发 waterfall / emit 事件与绑定资源清理效应
   */
  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 注册工具到指定作用域（未传 `scopeCtx` 时默认注册到 `'root'` 全局可见）。
   * 绑定在 `owner.effect()` 上，作用域销毁时会自动卸载（仅当引用仍指向当前定义时）。
   *
   * @param def 通过 `defineTool()` 创建的工具定义
   * @param scopeCtx 可选的目标作用域上下文
   * @returns 用于提前注销该工具的清理函数
   */
  register(def: ToolDefinition, scopeCtx?: MiniContext): Disposer {
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'
    let map = this.scopedTools.get(scopeId)
    if (!map) {
      map = new Map()
      this.scopedTools.set(scopeId, map)
    }
    map.set(def.name, def)

    return owner.effect(() => {
      const current = this.scopedTools.get(scopeId)
      // 仅在未被同名新定义覆盖时删除，防止旧插件卸载误删新工具
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.scopedTools.delete(scopeId)
      }
    })
  }

  /**
   * 为某个作用域添加继承工具过滤器（allow/deny）。
   * 注意：只限制从祖先继承的工具，不限制该作用域自己注册的工具。
   *
   * @param scopeId 目标作用域 ID
   * @param restriction 白名单/黑名单过滤规则
   * @param ownerCtx 规则生命周期宿主（销毁时自动移除该规则）
   * @returns 用于撤销该过滤规则的清理函数
   */
  restrict(scopeId: string, restriction: ToolRestriction, ownerCtx: MiniContext = this.ctx): Disposer {
    let list = this.restrictions.get(scopeId)
    if (!list) {
      list = []
      this.restrictions.set(scopeId, list)
    }
    list.push(restriction)
    return ownerCtx.effect(() => {
      const current = this.restrictions.get(scopeId)
      if (!current) return
      const idx = current.indexOf(restriction)
      if (idx !== -1) current.splice(idx, 1)
      if (current.length === 0) this.restrictions.delete(scopeId)
    })
  }

  /**
   * 注册一个单调守卫（安全底线）。
   * 所有已注册守卫在每次工具执行时都会被逐一检查，任意一个返回 `deny` 即拦截。
   *
   * @param guard 只能返回 `deny` 或 `abstain` 的守卫函数
   * @param ownerCtx 守卫生命周期宿主（销毁时自动注销）
   * @returns 用于撤销该守卫的清理函数
   */
  addGuard(guard: MonotonicGuard, ownerCtx: MiniContext = this.ctx): Disposer {
    this.guards.push(guard)
    return ownerCtx.effect(() => {
      const idx = this.guards.indexOf(guard)
      if (idx !== -1) this.guards.splice(idx, 1)
    })
  }

  /**
   * 按作用域链解析可见工具集合：
   * 作用域链从根向下（例如 `root -> root/agent-1 -> root/agent-1/sub-1`）。
   * 每一层先应用该层的 `ToolRestriction` 过滤继承工具，再叠加该层自身注册的工具。
   *
   * @param scopeId 待解析的目标作用域 ID（默认 `'root'`）
   * @returns 当前作用域最终可见的 `toolName -> ToolDefinition` 映射
   */
  resolveVisibleTools(scopeId = 'root'): Map<string, ToolDefinition> {
    // 1. 将层级路径拆解为自顶向下的作用域链，并确保根作用域 'root' 始终处于链首
    const parts = scopeId.split('/')
    const chain: string[] = []
    for (let i = 0; i < parts.length; i++) {
      chain.push(parts.slice(0, i + 1).join('/'))
    }
    if (chain[0] !== 'root') {
      chain.unshift('root')
    }

    const visible = new Map<string, ToolDefinition>()
    for (const currentScope of chain) {
      // 2. 先用本作用域的限制规则过滤从祖先继承来的工具（多条规则按顺序叠加，逐步收窄）
      const rules = this.restrictions.get(currentScope) ?? []
      for (const rule of rules) {
        if (rule.allow) {
          const allowSet = new Set(rule.allow)
          for (const name of [...visible.keys()]) {
            if (!allowSet.has(name)) visible.delete(name)
          }
        }
        if (rule.deny) {
          for (const name of rule.deny) {
            visible.delete(name)
          }
        }
      }

      // 3. 再叠加本作用域自己注册的工具（本作用域自己的注册不受本层 ToolRestriction 影响）
      const own = this.scopedTools.get(currentScope)
      if (own) {
        for (const [name, def] of own.entries()) {
          visible.set(name, def)
        }
      }
    }
    return visible
  }

  /**
   * 导出当前作用域面向模型的全部 `ToolSchema`（均已通过 `projectToolSchema()` 白名单投影）。
   * @param scopeId 目标作用域 ID（默认 `'root'`）
   * @returns 可直接发送给大模型 API 的工具 Schema 数组
   */
  listSchemas(scopeId = 'root'): ToolSchema[] {
    return [...this.resolveVisibleTools(scopeId).values()].map(projectToolSchema)
  }

  /**
   * 执行模型返回的一整批工具调用：
   * - 连续的 `isConcurrencySafe === true` 工具按有界池并发执行（默认上限 4）
   * - 独占工具（非并发安全或未知工具）作为屏障单独执行
   * - 所有 `tool/result` 严格按模型发出的原始顺序提交，并把 `additionalContexts` 放在整批最后！
   *
   * @param req 批次执行请求
   * @returns 按模型原始顺序排列的结果数组与汇总的附加提示
   */
  async executeBatch(req: ToolBatchRequest): Promise<ToolBatchResult> {
    const scopeId = req.scopeId ?? 'root'
    // 至少保留 1 个 worker，避免传入 0 或负数导致循环卡死
    const maxParallel = Math.max(1, req.maxParallelToolCalls ?? 4)
    const visible = this.resolveVisibleTools(scopeId)
    const turn = req.turn ?? 1
    const step = req.step ?? 1

    const outcomes: ToolExecutionOutcome[] = []
    const allAdditionalContexts: string[] = []

    let i = 0
    while (i < req.calls.length) {
      // 1. 取消配对保障：一旦信号触发，不再派发后续调用，但必须为剩余每条调用
      //    补齐成对的 tool/call 与 ABORTED_BEFORE_DISPATCH 合成 tool/result，
      //    防止下一轮请求模型时因 tool_call_id 缺失配对而触发 HTTP 400
      if (req.signal?.aborted) {
        for (let j = i; j < req.calls.length; j++) {
          const skipped = req.calls[j]!
          req.session?.append('tool/call', {
            turn,
            step,
            callId: skipped.id,
            name: skipped.name,
            arguments: skipped.arguments,
          })
          const out = this.makeErrorOutcome(
            skipped.id,
            skipped.name,
            'ABORTED_BEFORE_DISPATCH',
            '轮次已取消，工具未派发执行',
          )
          this.commitOutcome(out, req.session, turn, step)
          outcomes.push(out)
        }
        break
      }

      const first = req.calls[i]!
      const firstDef = visible.get(first.name)
      // 保守默认：未找到工具或未显式声明 isConcurrencySafe === true 时，一律视作独占屏障
      const isParallel = Boolean(firstDef?.isConcurrencySafe)

      if (!isParallel) {
        // 2. 独占屏障：单条串行执行并立即按序提交，绝不与前后任何工具并发重叠
        const out = await this.executeSingle(first, visible, scopeId, req.session, turn, step, req.signal)
        this.commitOutcome(out, req.session, turn, step)
        outcomes.push(out)
        allAdditionalContexts.push(...out.additionalContexts)
        i += 1
        continue
      }

      // 3. 动态收集一段连续的并发安全工具调用，直到遇到首个非并发安全工具或批次末尾
      const group: ToolCallBlock[] = []
      while (i < req.calls.length) {
        const candidate = req.calls[i]!
        const def = visible.get(candidate.name)
        if (!def?.isConcurrencySafe) break
        group.push(candidate)
        i += 1
      }

      // 4. 在有界并发池中并行运行本组工具；返回值数组严格保持 group 原始顺序
      const groupOutcomes = await runWithConcurrencyLimit(group, maxParallel, (call) =>
        this.executeSingle(call, visible, scopeId, req.session, turn, step, req.signal),
      )

      // 5. 统一在主循环中按模型原始顺序提交结果与日志，杜绝并行完成顺序漂移
      for (const out of groupOutcomes) {
        this.commitOutcome(out, req.session, turn, step)
        outcomes.push(out)
        allAdditionalContexts.push(...out.additionalContexts)
      }
    }

    return {
      results: outcomes,
      additionalContexts: allAdditionalContexts,
    }
  }

  /**
   * 对单条工具调用执行完整的 6 步受守卫流水线。
   * 注意：此方法只计算并返回 `ToolExecutionOutcome`，提交与广播统一由 `commitOutcome()` 按模型原序执行。
   */
  private async executeSingle(
    call: ToolCallBlock,
    visible: Map<string, ToolDefinition>,
    scopeId: string,
    session: Session | undefined,
    turn: number,
    step: number,
    signal: AbortSignal | undefined,
  ): Promise<ToolExecutionOutcome> {
    // 1. 第 1 步（派发前记录 + 参数校验）：执行前先写持久事件 tool/call，
    //    即使进程在工具执行途中崩溃，恢复时也能识别出“已派发但结果未知”的调用
    session?.append('tool/call', {
      turn,
      step,
      callId: call.id,
      name: call.name,
      arguments: call.arguments,
    })

    // 1.1 检查工具是否存在且在当前作用域可见
    const def = visible.get(call.name)
    if (!def) {
      return this.makeErrorOutcome(call.id, call.name, 'TOOL_NOT_FOUND', `工具 "${call.name}" 不存在或在当前作用域不可见`)
    }

    // 1.2 安全解析模型输出的 JSON 参数字符串（语法错误转化为 INVALID_JSON_ARGS 回传自愈）
    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(call.arguments || '{}')
    } catch (e) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'INVALID_JSON_ARGS',
        `参数不是合法 JSON: ${e instanceof Error ? e.message : String(e)}`,
      )
    }

    // 1.3 按声明式 Schema 严格校验必填、类型与枚举值
    const validated = validateToolArgs(def, parsedArgs)
    if (!validated.ok) {
      return this.makeErrorOutcome(call.id, call.name, 'INVALID_ARGS', validated.error)
    }

    // 1.4 浅冻结信封与参数对象，防止 pre-execute 钩子偷偷篡改参数导致 TOCTOU 绕过
    const envelope: Readonly<ToolExecutionEnvelope> = Object.freeze({
      callId: call.id,
      name: call.name,
      arguments: Object.freeze({ ...validated.args }),
      scopeId,
      signal,
    })

    // 2. 第 2 步（Stage A）：tools/pre-execute waterfall（策略、钩子、审批触发）
    let decision: PreExecuteDecision
    try {
      decision = await this.ctx.waterfall<Promise<PreExecuteDecision> | PreExecuteDecision>(
        'tools/pre-execute',
        [envelope],
        () => ({ action: 'allow' as const }),
      )
    } catch (err) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'PRE_EXECUTE_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }

    // 2.1 策略直接拒绝时立刻短路返回
    if (decision.action === 'deny') {
      return this.makeErrorOutcome(call.id, call.name, 'PERMISSION_DENIED', `已拒绝执行：${decision.reason}`)
    }

    // 2.2 策略要求人工审批时检查 ctx.approval；服务缺席必须 fail-closed 安全拒绝！
    if (decision.action === 'ask') {
      if (!this.ctx.hasService('approval')) {
        return this.makeErrorOutcome(
          call.id,
          call.name,
          'APPROVAL_UNAVAILABLE',
          `需要人工审批（${decision.reason}），但未挂载审批服务，默认拒绝`,
        )
      }
      const approval = this.ctx.getService<ApprovalService>('approval')
      const approved = await approval.ask(envelope, decision.reason)
      if (!approved) {
        return this.makeErrorOutcome(call.id, call.name, 'APPROVAL_REJECTED', `用户拒绝了操作：${decision.reason}`)
      }
    }

    // 3. 第 3 步（Stage B）：单调守卫（Monotonic Guards）—— 绝对底线，位于审批之后运行，
    //    即使 pre-execute 放行或用户误点允许，只要任意守卫返回 deny 仍会被强制拦截
    for (const guard of this.guards) {
      const verdict = guard(envelope)
      if (verdict.action === 'deny') {
        return this.makeErrorOutcome(call.id, call.name, 'GUARD_DENIED', `安全守卫拦截：${verdict.reason}`)
      }
    }

    // 4. 第 4 步（Stage C）：tools/execute waterfall（超时包装、指标采集、沙箱执行与真实调用）
    const additionalContexts: string[] = []
    const runCtx: ToolRunContext = {
      callId: call.id,
      toolName: call.name,
      scopeId,
      signal,
      addAdditionalContext: (text) => {
        if (text.trim()) additionalContexts.push(text)
      },
    }

    let rawOutcome: ToolExecutionOutcome
    try {
      const value = await this.ctx.waterfall<Promise<unknown>>(
        'tools/execute',
        [envelope, def, runCtx],
        async (env: ToolExecutionEnvelope, toolDef: ToolDefinition, exec: ToolRunContext) => {
          // 默认执行终结点：按工具声明的 timeoutMs 包裹协作式超时保护
          return runWithOptionalTimeout(toolDef.execute(env.arguments, exec), toolDef.timeoutMs, env.name)
        },
      )

      // 若工具提供自定义渲染器则交由其转换，否则将返回值规范化为文本块
      const content: ContentBlock[] = def.renderResult
        ? def.renderResult(value)
        : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]

      rawOutcome = {
        callId: call.id,
        toolName: call.name,
        content,
        isError: false,
        additionalContexts,
      }
    } catch (err) {
      rawOutcome = this.makeErrorOutcome(
        call.id,
        call.name,
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }

    // 5. 第 5 步（Stage D）：tools/post-execute waterfall（Spill 溢写、脱敏、补充上下文）
    try {
      const postOutcome = await this.ctx.waterfall<Promise<ToolExecutionOutcome> | ToolExecutionOutcome>(
        'tools/post-execute',
        [envelope, rawOutcome],
        (_env: ToolExecutionEnvelope, out: ToolExecutionOutcome) => out,
      )
      return postOutcome
    } catch (err) {
      return this.makeErrorOutcome(
        call.id,
        call.name,
        'POST_EXECUTE_ERROR',
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  /**
   * 第 6 步：将单条冻结后的工具结果同步广播给观测监听器并持久化写入 Session。
   * 仅由 `executeBatch()` 的主循环按模型原始顺序调用，保证回放确定性。
   */
  private commitOutcome(out: ToolExecutionOutcome, session: Session | undefined, turn: number, step: number): void {
    const message: ToolResultMessage = {
      role: 'tool-result',
      toolCallId: out.callId,
      toolName: out.toolName,
      content: out.content,
      ...(out.isError ? { isError: true } : {}),
    }
    // 6.1 同步广播最终冻结结果，防止观测插件原地篡改事实
    this.ctx.emit('tools/result', Object.freeze({ ...out }))
    // 6.2 写入持久事件 tool/result，与执行前写入的 tool/call 严格成对闭合
    session?.append('tool/result', {
      turn,
      step,
      message,
      ...(out.isError && out.errorCode ? { error: { code: out.errorCode, reason: out.errorReason } } : {}),
    })
  }

  /**
   * 构造统一格式的结构化错误结果，让模型能根据错误码与原因进行自我修正。
   */
  private makeErrorOutcome(callId: string, toolName: string, code: string, reason: string): ToolExecutionOutcome {
    return {
      callId,
      toolName,
      content: [{ type: 'text', text: `[错误 ${code}] ${reason}` }],
      isError: true,
      errorCode: code,
      errorReason: reason,
      additionalContexts: [],
    }
  }
}

/**
 * 创建并挂载工具注册表核心插件（向当前作用域提供 `ctx.tools` 服务）。
 * @returns 插件定义
 */
export function createToolRegistryPlugin(): PluginDefinition {
  return {
    name: 'tool-registry',
    apply(ctx) {
      ctx.provide('tools', new ToolRegistry(ctx))
    },
  }
}

// ===================== 辅助函数 =====================

/**
 * 为工具执行 Promise 增加可选的超时竞速包装。
 * @param promise 工具执行体返回的 Promise
 * @param timeoutMs 超时毫秒数（未定义或 <= 0 时原样透传）
 * @param toolName 用于生成超时报错信息的工具名
 * @returns 原始执行结果；若超时则 reject
 */
async function runWithOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, toolName: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`工具 "${toolName}" 执行超过 ${timeoutMs}ms 已超时`)), timeoutMs)
      }),
    ])
  } finally {
    // 无论成功还是失败都必须清除定时器，防止事件循环悬挂泄漏
    if (timer) clearTimeout(timer)
  }
}

/**
 * 无外部依赖的有界滚动并发池：最多同时启动 `limit` 个异步工作协程，
 * 并保证返回的结果数组严格按照输入 `items` 的原始下标对齐。
 *
 * @param items 待并行执行的输入任务列表
 * @param limit 最大并发数
 * @param worker 单个任务的异步执行函数
 * @returns 与 `items` 一一对应、保持原始顺序的结果数组
 */
async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  // 1. 预分配等长结果数组，确保每个任务都能写回自己的原始槽位
  const results = new Array<R>(items.length)
  let nextIdx = 0
  // 2. 启动 min(limit, items.length) 个工作协程，任意协程完成后立即滚动领取下一项
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      // 在单线程事件循环中，同步读取并自增 nextIdx 不会发生两个协程领到同一索引的竞争
      const current = nextIdx++
      results[current] = await worker(items[current]!, current)
    }
  })
  // 3. 等待整组并发任务全部结算，随后返回严格按输入排序的结果
  await Promise.all(runners)
  return results
}
```

#### 文件 2/7：Spill 大输出溢写存储 spill-store.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/spill-store.ts`

```ts
/**
 * 阶段 4 大作业模块：Spill 大输出溢写存储与策略插件（ctx.spillStore）
 *
 * 对应 dsh 源码：packages/spill/spill/src/types.ts & docs/subsystems/spill.zh.md
 *
 * 为什么 2026 年的 Agent 不再“粗暴截断工具大输出”？
 * - 粗暴截断（slice(0, 2000)）：构建报错的真正原因往往在第 850 行，截断直接把答案扔掉了！
 * - Spill 溢写：把完整原文原样落盘到独立文件，返回紧凑的“头尾预览 + 不透明定位符 locator + 按行回读提示”，
 *   让模型按需调用 `read_spill(locator, startLine, maxLines)` 精准查阅任意片段——既省 Token 又零信息丢失！
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolExecutionEnvelope, type ToolExecutionOutcome, type ToolRegistry } from './tool-pipeline.ts'

/**
 * Spill 落盘后返回给上层与模型的引用凭证。
 *
 * 安全不变式：`locator` 是**不透明定位符（opaque locator）**，并非文件系统真实路径。
 * 模型只能凭该句柄向 `SpillStoreService` 查询索引表，无法借此拼接 `../` 读取宿主任意文件。
 */
export interface SpillRef {
  /** 不透明定位符 ID（由存储层生成并维护映射，不可当作路径直接信任） */
  readonly locator: string
  /** 完整内容的 UTF-8 字节数 */
  readonly bytes: number
  /** 完整内容按换行符拆分的物理总行数 */
  readonly totalLines: number
  /** 面向模型的取回提示文案，指导其使用 read_spill 分页读取 */
  readonly retrievalHint: string
}

/**
 * 写入一条 Spill 溢写记录时的输入参数。
 */
export interface SaveSpillInput {
  /** 产生大输出的工具名称（会经正则清洗后嵌入文件名） */
  readonly toolName: string
  /** 对应的工具调用 ID（用于区分同工具的多次溢写） */
  readonly callId: string
  /** 需要无损落盘的完整文本内容 */
  readonly content: string
}

/**
 * `read_spill` 分页回读后的结构化结果。
 */
export interface SpillReadResult {
  /** 命中的不透明定位符 */
  readonly locator: string
  /** 实际返回的起始行号（1-based，已钳制到合法范围） */
  readonly startLine: number
  /** 实际返回的结束行号（1-based，含） */
  readonly endLine: number
  /** 该溢写文件的总行数 */
  readonly totalLines: number
  /** 截取出的行切片文本 */
  readonly content: string
}

/**
 * 本地文件版 Spill 溢写存储服务（挂载为 `ctx.spillStore`）。
 *
 * 职责：
 * - 将超长工具输出原样落盘到独立 `baseDir` 目录；
 * - 维护内存索引 `records`（locator -> 元数据与真实路径），隔绝模型对真实路径的直接访问；
 * - 提供带范围钳制的按行分页读取能力。
 */
export class SpillStoreService {
  /** 溢写文件根目录（构造时已规整为绝对路径） */
  readonly baseDir: string
  /** 不透明定位符到磁盘文件元数据的受控映射表 */
  private readonly records = new Map<string, { filePath: string; bytes: number; totalLines: number; toolName: string }>()
  /** 进程内自增序号，确保同一会话多次溢写不会互相覆盖文件名 */
  private counter = 0

  /**
   * @param baseDir 用于存放溢写文本文件的目录路径
   */
  constructor(baseDir: string) {
    // 1. 解析为绝对路径并确保目录存在（recursive: true 保证幂等）
    this.baseDir = path.resolve(baseDir)
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /**
   * 将完整文本内容持久化保存为一份 Spill 文件并返回不透明定位符。
   * @param input 工具名、调用 ID 与原始文本
   * @returns 包含不透明 `locator`、字节数、总行数与回读提示的 `SpillRef`
   */
  saveText(input: SaveSpillInput): SpillRef {
    // 1. 自增计数并清洗工具名与 callId，防止特殊字符或路径分隔符污染文件名
    this.counter += 1
    const safeTool = input.toolName.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeCall = input.callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const locator = `spill_${this.counter}_${safeTool}_${safeCall}.txt`
    const filePath = path.join(this.baseDir, locator)
    // 2. 以 UTF-8 原样落盘完整文本，确保零信息丢失
    fs.writeFileSync(filePath, input.content, 'utf8')

    // 3. 统计真实 UTF-8 字节数与物理行数，并登记到受控映射表
    const bytes = Buffer.byteLength(input.content, 'utf8')
    const totalLines = input.content.split('\n').length
    this.records.set(locator, { filePath, bytes, totalLines, toolName: input.toolName })

    // 4. 返回不透明 locator 与面向模型的分页调用提示，不暴露宿主磁盘绝对路径
    return {
      locator,
      bytes,
      totalLines,
      retrievalHint: `完整输出已保存至 ${locator}（共 ${totalLines} 行 / ${bytes} 字节）。如需查看具体片段，请调用 read_spill({ locator: "${locator}", startLine: 1, maxLines: 50 })。`,
    }
  }

  /**
   * 按不透明定位符分页读取溢写文件内容。
   * @param locator 由 `saveText` 返回的定位符 ID（未知或非法 ID 会直接抛错）
   * @param startLine 起始行号（1-based，默认第 1 行）
   * @param maxLines 单次最多返回行数（默认 50，硬上限 200 防止一次回读再次撑爆上下文）
   * @returns 分页切片及实际起止行号信息
   */
  readLines(locator: string, startLine = 1, maxLines = 50): SpillReadResult {
    // 1. 仅允许查表命中已登记的 locator，彻底阻断路径穿越攻击
    const rec = this.records.get(locator)
    if (!rec || !fs.existsSync(rec.filePath)) {
      throw new Error(`找不到 spill 定位符: "${locator}"`)
    }
    // 2. 读入全文并按行切分，随后对 startLine 与 maxLines 执行安全边界钳制
    const allLines = fs.readFileSync(rec.filePath, 'utf8').split('\n')
    const start = Math.max(1, Math.min(allLines.length, Math.floor(startLine)))
    const limit = Math.max(1, Math.min(200, Math.floor(maxLines)))
    // 3. 将 1-based 行号转换为 0-based 数组下标切片
    const slice = allLines.slice(start - 1, start - 1 + limit)
    return {
      locator,
      startLine: start,
      endLine: start + slice.length - 1,
      totalLines: allLines.length,
      content: slice.join('\n'),
    }
  }

  /**
   * 列出当前存储中已登记的全部溢写记录摘要（供 CLI 排查与测试断言使用）。
   * @returns 不含宿主真实绝对路径的摘要列表
   */
  list(): Array<{ locator: string; toolName: string; bytes: number; totalLines: number }> {
    return [...this.records.entries()].map(([locator, meta]) => ({
      locator,
      toolName: meta.toolName,
      bytes: meta.bytes,
      totalLines: meta.totalLines,
    }))
  }
}

/**
 * 自动溢写策略插件的配置选项。
 */
export interface SpillPolicyOptions {
  /** Spill 文件落盘目录 */
  readonly spillDir: string
  /** 超过多少字符触发自动溢写（默认 800） */
  readonly maxInlineChars?: number
  /** 预览保留头部与尾部字符数（默认 160） */
  readonly previewChars?: number
}

/**
 * 创建 Spill 自动溢写策略插件。
 *
 * 组合动作：
 * 1. 创建并暴露 `ctx.spillStore` 服务；
 * 2. 自动向 `ctx.tools` 注册只读且并发安全的 `read_spill` 分页回读工具；
 * 3. 在 `tools/post-execute` waterfall 上拦截超长文本输出并改写为紧凑预览 + `retrievalHint`。
 *
 * @param options 溢写目录与阈值配置
 * @returns 插件定义
 */
export function createSpillPolicyPlugin(options: SpillPolicyOptions): PluginDefinition {
  const maxInlineChars = options.maxInlineChars ?? 800
  const previewChars = options.previewChars ?? 160

  return {
    name: 'spill-policy',
    inject: ['tools'],
    provides: ['spillStore'],
    apply(ctx: MiniContext) {
      // 1. 初始化并向当前作用域提供 spillStore 服务
      const store = new SpillStoreService(options.spillDir)
      ctx.provide('spillStore', store)

      // 2. 注册配套回读工具 read_spill（纯只读查询，标记 isConcurrencySafe: true）
      const tools = ctx.getService<ToolRegistry>('tools')
      tools.register(
        defineTool<{ locator: string; startLine?: number; maxLines?: number }>({
          name: 'read_spill',
          description: '按行分页回读被 Spill 自动溢写落盘的完整工具输出',
          parameters: {
            locator: { type: 'string', description: 'Spill 返回的定位符 ID', required: true },
            startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
            maxLines: { type: 'integer', description: '读取行数（默认 50，最多 200）' },
          },
          isConcurrencySafe: true,
          async execute(args) {
            return store.readLines(args.locator, args.startLine ?? 1, args.maxLines ?? 50)
          },
        }),
      )

      // 3. 在 tools/post-execute 上挂载后置改写钩子（先调 next() 等下游生成结果，再检查是否超长）
      ctx.on(
        'tools/post-execute',
        (
          env: ToolExecutionEnvelope,
          out: ToolExecutionOutcome,
          next: () => Promise<ToolExecutionOutcome> | ToolExecutionOutcome,
        ) => {
          const maybe = next()

          /**
           * 对单条工具输出执行按需溢写改写。
           * 不变式：必须跳过 read_spill 本身，避免“回读大片段 -> 又被溢写 -> 再回读”的无限递归。
           */
          const applySpill = (res: ToolExecutionOutcome): ToolExecutionOutcome => {
            // 3.1 递归防护：read_spill 本身不再触发递归溢写
            if (env.name === 'read_spill') return res
            // 3.2 仅对首块为 text 且长度超过内联上限的结果触发溢写
            const first = res.content[0]
            if (!first || first.type !== 'text' || first.text.length <= maxInlineChars) {
              return res
            }
            // 3.3 无损保存完整原文并拿到不透明定位符与回读提示
            const ref = store.saveText({
              toolName: env.name,
              callId: env.callId,
              content: first.text,
            })
            // 3.4 截取头尾预览，保留最常见的开头上下文与结尾报错信息
            const head = first.text.slice(0, previewChars)
            const tail = first.text.slice(-previewChars)
            const summary = [
              `[Spill 自动溢写] 原始输出共 ${first.text.length} 字符（已超过内联上限 ${maxInlineChars}）。`,
              ref.retrievalHint,
              `--- 头部预览 ---\n${head}`,
              `--- 尾部预览 ---\n${tail}`,
            ].join('\n\n')

            // 3.5 返回浅拷贝的新 outcome，避免原地修改下游共享对象
            return {
              ...res,
              content: [{ type: 'text', text: summary }],
            }
          }

          // 3.6 兼容下游 next() 返回 Promise 或同步值的两种情形
          if (maybe && typeof (maybe as Promise<ToolExecutionOutcome>).then === 'function') {
            return (maybe as Promise<ToolExecutionOutcome>).then(applySpill)
          }
          return applySpill(maybe as ToolExecutionOutcome)
        },
      )
    },
  }
}
```

#### 文件 3/7：会话级审批策略 approval-policy.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/approval-policy.ts`

```ts
/**
 * 阶段 4 大作业模块：支持 allow-once / allow-session / deny 的交互审批策略插件
 *
 * 对应 dsh 源码：packages/interaction/approval/ 与 docs/subsystems/approval.zh.md
 *
 * 核心设计意图：
 * - 将“是否需要询问用户（tools/pre-execute 策略）”与“如何向用户弹窗询问（ctx.approval 服务）”解耦；
 * - 引入 allow-session 会话级记忆缓存，避免每次编辑都重复弹窗引发“审批疲劳（Approval Fatigue）”；
 * - 缓存仅保存在当前插件 apply() 的闭包内，随作用域销毁而自动回收，不会跨会话泄漏授权。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ApprovalService, ToolExecutionEnvelope } from './tool-pipeline.ts'

/**
 * 用户面对审批请求时可做出的三种决策：
 * - `allow-once`：仅放行当前这一次调用，下次仍需再次确认
 * - `allow-session`：在当前插件生命周期（会话）内免除对该工具的重复询问
 * - `deny`：拒绝此次调用，并由流水线把拒绝原因回传给模型
 */
export type ApprovalChoice = 'allow-once' | 'allow-session' | 'deny'

/**
 * 交互审批回调函数签名。
 * @param env 冻结后的工具调用信封，确保 UI 展示的参数与最终执行参数完全一致
 * @param reason 策略插件给出的审批原因说明
 * @returns 用户做出的三态审批选择（支持同步返回或异步 Promise）
 */
export type ApprovalPromptHandler = (
  env: Readonly<ToolExecutionEnvelope>,
  reason: string,
) => Promise<ApprovalChoice> | ApprovalChoice

/**
 * 审批策略插件的配置选项。
 */
export interface ApprovalPolicyOptions {
  /** 需要发起审批的高风险工具名称列表（未传时默认拦截 ws_edit 与 run_shell） */
  readonly riskyTools?: readonly string[]
  /** 审批询问回调函数（CLI 中弹 y/a/n，测试中可注入确定性决策） */
  readonly askHandler: ApprovalPromptHandler
}

/**
 * 创建交互式审批策略插件。
 *
 * 职责与挂载契约：
 * 1. 声明 `inject: ['tools']`，确保在工具注册表就绪后才挂载 `tools/pre-execute` 钩子；
 * 2. 通过 `provides: ['approval']` 注册 `ApprovalService`，供流水线在遇到 `ask` 决策时消费；
 * 3. 非高风险工具或已被 `allow-session` 放行的工具必须调用 `next()`，绝不能直接短路返回 `allow`，
 *    否则会吞掉下游其他插件的安全拦截。
 *
 * @param options 审批策略配置
 * @returns 可交给 `ctx.plugin(...)` 加载的插件定义
 */
export function createApprovalPolicyPlugin(options: ApprovalPolicyOptions): PluginDefinition {
  // 1. 预处理高风险工具集合为 Set，使每次 pre-execute 检查保持 O(1) 查找开销
  const riskySet = new Set(options.riskyTools ?? ['ws_edit', 'run_shell'])

  return {
    name: 'approval-policy',
    inject: ['tools'],
    provides: ['approval'],
    apply(ctx: MiniContext) {
      // 2. 会话级已授权工具集合：闭包私有状态，ctx.dispose() 后自然随引用释放
      const sessionAllowedTools = new Set<string>()

      // 3. 实现 ctx.approval 服务：流水线仅在 pre-execute 返回 ask 时才会调用这里
      const service: ApprovalService = {
        /**
         * 执行一次审批询问，并在必要时把工具加入会话白名单。
         * @param env 冻结的工具调用信封
         * @param reason 触发审批的原因
         * @returns true 表示允许继续进入单调守卫与执行阶段，false 表示拒绝
         */
        async ask(env, reason) {
          // 3.1 二次兜底检查：若同批次已有先发调用写入了 allow-session，直接放行避免重复弹窗
          if (sessionAllowedTools.has(env.name)) {
            return true
          }
          // 3.2 调用宿主注入的交互 handler 获取用户选择
          const choice = await options.askHandler(env, reason)
          // 3.3 仅在 allow-session 时记住工具名，后续同会话调用自动豁免弹窗
          if (choice === 'allow-session') {
            sessionAllowedTools.add(env.name)
            return true
          }
          // 3.4 allow-once 放行本次，deny 返回 false 由流水线生成 APPROVAL_REJECTED
          return choice === 'allow-once'
        },
      }

      // 4. 向当前作用域提供审批服务；若缺少此注册，流水线将按 fail-closed 策略默认拒绝 ask
      ctx.provide('approval', service)

      // 5. 在 tools/pre-execute waterfall 上挂载前置审批拦截规则
      ctx.on(
        'tools/pre-execute',
        (
          env: ToolExecutionEnvelope,
          next: () => unknown,
        ) => {
          // 5.1 仅对高风险且尚未获得会话授权的工具返回 ask 决策
          if (riskySet.has(env.name) && !sessionAllowedTools.has(env.name)) {
            return {
              action: 'ask' as const,
              reason: `高风险工具 "${env.name}" 请求变更状态`,
            }
          }
          // 5.2 非命中场景必须委派 next()，保留下游其他策略插件的拦截与审查能力
          return next()
        },
      )
    },
  }
}
```

#### 文件 4/7：工作区工具与 Read-Before-Edit workspace-tools.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/workspace-tools.ts`

```ts
/**
 * 阶段 4 大作业模块：受守卫本地工作区工具插件（含 Read-Before-Edit 防线与 Unified Diff 生成）
 *
 * 对应 dsh 源码：packages/fs/tool-fs/ & docs/tool-execution-pipeline.zh.md
 *
 * 内置三道安全与工程防线：
 * 1. `path.sep` 边界校验（防止 `/tmp/app` 被 `/tmp/app-secret` 前缀撞名绕过）与 `.env*` 单调红线；
 * 2. Read-Before-Edit 不变式：用 `observedFiles` 集合追踪本会话真正读过的文件，拒绝盲改；
 * 3. Compact Diff 输出：编辑完成后仅返回变更行差异，节省 Token 且便于人类审阅。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from './tool-pipeline.ts'

/**
 * 将相对路径安全解析为工作区内的绝对路径，阻止路径穿越越界。
 *
 * 安全不变式：不能只用 `full.startsWith(workspaceRoot)` 判断目录归属！
 * 当 `workspaceRoot` 为 `/tmp/app` 时，`/tmp/app-secret/.env` 也会满足错误的前缀判断；
 * 必须显式补齐 `path.sep` 后校验 `full === workspaceRoot || full.startsWith(rootWithSep)`。
 *
 * @param workspaceRoot 已规范化的工作区根目录绝对路径
 * @param relPath 待解析的目标路径（通常为相对路径）
 * @returns 确认位于工作区边界内的绝对路径
 */
function resolveSafePath(workspaceRoot: string, relPath: string): string {
  // 1. 解析目标为规范绝对路径，消除 `.` 与 `..` 片段
  const full = path.resolve(workspaceRoot, relPath)
  // 2. 确保比较前缀以系统路径分隔符结尾，防止同前缀兄弟目录绕过
  const rootWithSep = workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep
  if (full !== workspaceRoot && !full.startsWith(rootWithSep)) {
    throw new Error(`路径越界：不允许访问工作区之外的路径 "${relPath}"`)
  }
  return full
}

/**
 * 生成紧凑的行级 Unified Diff 文本，供模型与人类快速确认改动范围。
 * @param relPath 用于 diff 头部的相对路径标签
 * @param before 修改前的完整文本
 * @param after 修改后的完整文本
 * @returns 仅包含变更行（`-行号:` / `+行号:`）的紧凑差异文本
 */
function buildCompactDiff(relPath: string, before: string, after: string): string {
  const oldLines = before.split('\n')
  const newLines = after.split('\n')
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`]
  const max = Math.max(oldLines.length, newLines.length)
  for (let i = 0; i < max; i++) {
    const o = oldLines[i]
    const n = newLines[i]
    if (o !== n) {
      if (o !== undefined) lines.push(`-${i + 1}: ${o}`)
      if (n !== undefined) lines.push(`+${i + 1}: ${n}`)
    }
  }
  return lines.join('\n')
}

/**
 * 创建受守卫的本地工作区文件工具插件。
 *
 * 注册 4 个工具：
 * - `ws_list`、`ws_read`、`ws_grep`：纯只读工具，显式标记 `isConcurrencySafe: true`；
 * - `ws_edit`：会改写磁盘文件的独占写工具，显式标记 `isConcurrencySafe: false` 并受 Read-Before-Edit 约束。
 *
 * @param workspaceRoot 工作区根目录（插件内部会通过 `path.resolve` 固化为绝对路径）
 * @returns 插件定义
 */
export function createWorkspaceToolsPlugin(workspaceRoot: string): PluginDefinition {
  const resolvedRoot = path.resolve(workspaceRoot)

  return {
    name: 'workspace-tools',
    inject: ['tools'],
    apply(ctx: MiniContext) {
      const tools = ctx.getService<ToolRegistry>('tools')
      /**
       * Read-Before-Edit 状态集合：记录本会话已被 `ws_read` 真实读取过的文件绝对路径。
       * 只有存在于此集合的文件，才允许 `ws_edit` 执行原地替换，从机制上杜绝模型凭记忆盲改。
       */
      const observedFiles = new Set<string>()

      // 1. 注册单调安全守卫（不可被审批弹窗或 pre-execute 钩子放行）：
      //    同时阻断路径穿越工作区与碰触 .env* 凭据文件这两条绝对红线
      tools.addGuard((env) => {
        if (env.name === 'ws_list' || env.name === 'ws_read' || env.name === 'ws_edit' || env.name === 'ws_grep') {
          const rawTarget = String(env.arguments.path ?? '.')
          const full = path.resolve(resolvedRoot, rawTarget)
          // 1.1 使用带 path.sep 的前缀检查，杜绝同前缀目录逃逸
          const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
          if (full !== resolvedRoot && !full.startsWith(rootWithSep)) {
            return { action: 'deny', reason: `路径越界：拒绝访问工作区之外的 "${rawTarget}"` }
          }
          // 1.2 基于 basename 拦截 .env、.env.local、.env.production 等所有凭据文件
          if (path.basename(full).startsWith('.env')) {
            return { action: 'deny', reason: `安全红线：严禁读取或修改凭据文件 "${rawTarget}"` }
          }
        }
        // 1.3 未命中本守卫红线时必须返回 abstain（弃权），交由其他守卫继续判定
        return { action: 'abstain' }
      })

      // 2. 注册目录列表工具 ws_list（只读、可与其他只读工具并行）
      tools.register(
        defineTool<{ path?: string }>({
          name: 'ws_list',
          description: '列出工作区指定目录下的文件和子目录（并发安全只读）',
          parameters: {
            path: { type: 'string', description: '相对工作区路径，默认 "."' },
          },
          isConcurrencySafe: true,
          timeoutMs: 3000,
          async execute(args) {
            const target = resolveSafePath(resolvedRoot, args.path ?? '.')
            const entries = fs
              .readdirSync(target, { withFileTypes: true })
              // 过滤体积庞大且无关业务代码的目录，避免输出噪音淹没模型上下文
              .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            return { directory: args.path ?? '.', entries }
          },
        }),
      )

      // 3. 注册文件读取工具 ws_read（只读并发安全；成功读取后登记 observedFiles 解锁后续编辑）
      tools.register(
        defineTool<{ path: string; startLine?: number; maxLines?: number }>({
          name: 'ws_read',
          description: '读取工作区文本文件并记录已读状态（编辑任何文件前必须先读取！）',
          parameters: {
            path: { type: 'string', description: '相对工作区文件路径', required: true },
            startLine: { type: 'integer', description: '起始行号，默认 1' },
            maxLines: { type: 'integer', description: '读取行数，默认 80' },
          },
          isConcurrencySafe: true,
          timeoutMs: 3000,
          async execute(args) {
            const full = resolveSafePath(resolvedRoot, args.path)
            const content = fs.readFileSync(full, 'utf8')
            // 3.1 写入 Read-Before-Edit 观测记录，使用规范化后的绝对路径避免 `./a.ts` 与 `a.ts` 键不一致
            observedFiles.add(full)
            const lines = content.split('\n')
            const start = Math.max(1, args.startLine ?? 1)
            const limit = Math.max(1, Math.min(400, args.maxLines ?? 80))
            // 3.2 返回带 1-based 行号的文本切片，便于模型精确引用行位置
            const numbered = lines
              .slice(start - 1, start - 1 + limit)
              .map((line, i) => `${start + i}: ${line}`)
              .join('\n')
            return `文件: ${args.path}（共 ${lines.length} 行）\n${numbered}`
          },
        }),
      )

      // 4. 注册关键词搜索工具 ws_grep（只读并发安全，内部跳过 .env* 与常见大目录并限制最多 40 条命中）
      tools.register(
        defineTool<{ path?: string; keyword: string }>({
          name: 'ws_grep',
          description: '在工作区文本文件中搜索关键词（并发安全只读）',
          parameters: {
            path: { type: 'string', description: '搜索子目录，默认 "."' },
            keyword: { type: 'string', description: '搜索关键词（大小写不敏感）', required: true },
          },
          isConcurrencySafe: true,
          timeoutMs: 5000,
          async execute(args) {
            const rootDir = resolveSafePath(resolvedRoot, args.path ?? '.')
            const kw = args.keyword.toLowerCase()
            const matches: string[] = []

            /** 递归遍历目标目录，收集大小写不敏感的文本行匹配（上限 40 条防输出爆炸） */
            const walk = (dir: string) => {
              if (matches.length >= 40) return
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                // 双重纵深防御：即使守卫只拦截了顶层 path，遍历子目录时也跳过 .env* 凭据文件
                if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.env')) continue
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) {
                  walk(full)
                } else if (/\.(ts|js|mjs|json|md|yml|yaml|txt)$/i.test(entry.name)) {
                  const lines = fs.readFileSync(full, 'utf8').split('\n')
                  for (let i = 0; i < lines.length; i++) {
                    if (lines[i]!.toLowerCase().includes(kw)) {
                      const rel = path.relative(resolvedRoot, full)
                      matches.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 100)}`)
                      if (matches.length >= 40) return
                    }
                  }
                }
              }
            }
            walk(rootDir)
            return matches.length > 0 ? matches.join('\n') : `未找到包含 "${args.keyword}" 的匹配项`
          },
        }),
      )

      // 5. 注册文件编辑工具 ws_edit（独占写屏障：强制 Read-Before-Edit + 精确匹配替换 + 返回紧凑 Diff）
      tools.register(
        defineTool<{ path: string; findText: string; replaceText: string }>({
          name: 'ws_edit',
          description: '精准替换工作区文件内容并返回 Unified Diff（独占写操作，必须先调用 ws_read！）',
          parameters: {
            path: { type: 'string', description: '相对工作区文件路径', required: true },
            findText: { type: 'string', description: '需要替换的精确原文片段', required: true },
            replaceText: { type: 'string', description: '替换后的新文本片段', required: true },
          },
          isConcurrencySafe: false,
          timeoutMs: 3000,
          async execute(args) {
            const full = resolveSafePath(resolvedRoot, args.path)
            // 5.1 Read-Before-Edit 校验：未经过 ws_read 读取的文件一律禁止盲改
            if (!observedFiles.has(full)) {
              throw new Error(`READ_BEFORE_EDIT: 严禁盲改未读取的文件 "${args.path}"！请先调用 ws_read。`)
            }
            const before = fs.readFileSync(full, 'utf8')
            // 5.2 精确片段匹配：若模型产生幻觉记错原代码，立即失败反馈而非静默覆盖
            if (!before.includes(args.findText)) {
              throw new Error(`未在 "${args.path}" 中找到精确匹配片段: ${JSON.stringify(args.findText)}`)
            }
            // 5.3 执行替换并落盘，随后返回紧凑行级 Diff 供人类/模型核验
            const after = before.replace(args.findText, args.replaceText)
            fs.writeFileSync(full, after, 'utf8')
            const diff = buildCompactDiff(args.path, before, after)
            return `已成功编辑 ${args.path}\n${diff}`
          },
        }),
      )
    },
  }
}
```

#### 文件 5/7：交互式执行器终端 cli.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/cli.ts`

```ts
/**
 * 阶段 4 完整独立项目：Guarded Workspace Runner 交互式终端
 *
 * 运行方式：
 *   pnpm stage4:cli
 *
 * 演示如何将 4 个可插拔模块（工具注册表、Spill 溢写策略、工作区工具、交互审批策略）
 * 组装成一个可直接在终端手动调试的受守卫工具执行器。
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

/**
 * 启动 Guarded Workspace Runner 的交互式 REPL 循环。
 *
 * 内部步骤：
 * 1. 解析工作区根目录与 Spill 落盘目录，并创建异步 readline 界面；
 * 2. 按依赖顺序挂载 4 个核心插件（registry -> spill -> workspace -> approval）；
 * 3. 持续解析 `/tools`、`/spills`、`/call` 与 `/quit` 指令并调用 `ctx.tools.executeBatch()`；
 * 4. 在 `finally` 中确保关闭输入流并销毁根上下文，释放所有注册资源。
 */
async function main(): Promise<void> {
  // 1. 解析目标工作区（支持通过 WORKSPACE_ROOT 环境变量覆盖）与 Spill 存储目录
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const spillDir = path.resolve('.mini-dsh-data/spills')
  const rl = readline.createInterface({ input, output })

  // 2. 构建插件内核并依次挂载工具注册表、Spill 策略、工作区工具与审批策略
  const ctx = new MiniContext('guarded-runner')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1200, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  ctx.plugin(
    createApprovalPolicyPlugin({
      // 仅把具有文件写入副作用的 ws_edit 设为需要人工审批的高风险工具
      riskyTools: ['ws_edit'],
      // 将终端 y / a / n 键映射为 allow-once / allow-session / deny 三态决策
      askHandler: async (env, reason) => {
        console.log(`\n\x1b[33m⚠️ 审批请求: 工具=${env.name} 参数=${JSON.stringify(env.arguments)} 原因=${reason}\x1b[0m`)
        const ans = (await rl.question('   允许执行？[y]仅本次 / [a]本会话总是允许 / [n]拒绝 > ')).trim().toLowerCase()
        if (ans === 'a') return 'allow-session'
        if (ans === 'y') return 'allow-once'
        return 'deny'
      },
    }),
  )

  const tools = ctx.getService<ToolRegistry>('tools')
  const spills = ctx.getService<SpillStoreService>('spillStore')

  console.log('======================================================')
  console.log('🛡️ Guarded Workspace Runner 交互式工具执行器')
  console.log(`   工作区: ${workspaceRoot}`)
  console.log('可用命令: /tools  /spills  /call <工具名> <JSON参数>  /quit')
  console.log('======================================================\n')

  try {
    // 3. REPL 命令分发循环
    while (true) {
      const line = (await rl.question('runner > ')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 3.1 /tools：列出经 projectToolSchema() 投影后的面向模型工具清单
      if (line === '/tools') {
        for (const s of tools.listSchemas()) {
          console.log(`  - ${s.name}: ${s.description}`)
        }
        continue
      }
      // 3.2 /spills：查看当前已溢写落盘的记录摘要（仅暴露不透明 locator）
      if (line === '/spills') {
        const list = spills.list()
        console.log(list.length > 0 ? list : '(暂无 Spill 溢写文件)')
        continue
      }
      // 3.3 /call <工具名> <JSON参数>：构造单条 tool-call 走完整 6 步受守卫流水线执行
      if (line.startsWith('/call ')) {
        const rest = line.slice(6).trim()
        const spaceIdx = rest.indexOf(' ')
        const name = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)
        const rawArgs = spaceIdx === -1 ? '{}' : rest.slice(spaceIdx + 1).trim()
        const res = await tools.executeBatch({
          calls: [{ type: 'tool-call', id: `cli_${Date.now()}`, name, arguments: rawArgs }],
        })
        const out = res.results[0]!
        console.log(out.isError ? `\x1b[31m${(out.content[0] as { text: string }).text}\x1b[0m` : (out.content[0] as { text: string }).text)
        continue
      }
      console.log('提示：示例 `/call ws_list {}` 或 `/call ws_read {"path":"package.json"}`')
    }
  } finally {
    // 4. 无论正常退出还是异常中断，都关闭 readline 并销毁插件作用域
    rl.close()
    ctx.dispose()
  }
}

// 仅作为脚本入口直接运行时才启动交互终端，便于其他模块安全导入
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 6/7：全链路演示脚本 demo.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/demo.ts`

```ts
/**
 * 阶段 4 完整独立项目演示：Guarded Workspace Runner 全链路验收
 *
 * 运行方式：
 *   pnpm stage4:capstone
 *
 * 在临时隔离目录中串起本阶段全部核心机制：
 * 1. 并发安全只读 + 单调守卫拦截 .env + Read-Before-Edit 拦截盲改；
 * 2. 先读后改 + allow-session 审批缓存复用 + Compact Unified Diff；
 * 3. 超长输出自动触发 Spill 溢写 + read_spill 精准回读第 41 行；
 * 4. 子作用域 ToolRestriction 权限收敛与 Session 持久事件核验。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

/**
 * 执行阶段 4 综合验收演示，并在结束时自动清理临时工作区。
 */
async function main(): Promise<void> {
  // 1. 准备隔离临时工作区：写入 config.ts（供编辑测试）与 60 行 build.log（供 Spill 溢写测试）
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s4-capstone-'))
  const spillDir = path.join(workDir, '.spills')
  fs.writeFileSync(path.join(workDir, 'config.ts'), 'export const timeout = 1000;\n', 'utf8')
  fs.writeFileSync(
    path.join(workDir, 'build.log'),
    // 在第 41 行（下标 40）埋入关键错误，验证 Spill 溢写不会像粗暴截断那样丢失中后段信息
    Array.from({ length: 60 }, (_, i) => `[${i + 1}] ${i === 40 ? 'FATAL: missing env VAR' : 'compiling module ok'}`).join('\n'),
    'utf8',
  )

  try {
    // 2. 组装插件内核并注入确定性的审批回调（自动返回 allow-session 以验证免重复弹窗）
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 350, previewChars: 90 }))
    ctx.plugin(createWorkspaceToolsPlugin(workDir))
    ctx.plugin(
      createApprovalPolicyPlugin({
        riskyTools: ['ws_edit'],
        askHandler: async (env) => {
          console.log(`  🙋 [审批策略] 收到 "${env.name}" 请求 -> 自动决策：allow-session`)
          return 'allow-session' as const
        },
      }),
    )

    const tools = ctx.getService<ToolRegistry>('tools')
    const spills = ctx.getService<SpillStoreService>('spillStore')
    const session = new Session('stage4-runner-demo')

    // 3. 演示批次 1：
    //    - c1 (ws_list) 正常并发只读成功
    //    - c2 (ws_read .env) 被单调守卫直接拦截，错误码为 GUARD_DENIED
    //    - c3 (ws_edit config.ts) 经审批放行后，在工具内部被 Read-Before-Edit 拦截为 EXECUTION_ERROR
    console.log('=== 1. 并发只读 + 单调守卫拦截 .env + Read-Before-Edit 拦截盲改 ===')
    const batch1 = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: 'c1', name: 'ws_list', arguments: '{}' },
        { type: 'tool-call', id: 'c2', name: 'ws_read', arguments: '{"path":".env"}' },
        { type: 'tool-call', id: 'c3', name: 'ws_edit', arguments: '{"path":"config.ts","findText":"1000","replaceText":"5000"}' },
      ],
    })
    for (const r of batch1.results) {
      console.log(`  [${r.callId}:${r.toolName}] err=${r.isError} (${r.errorCode ?? 'ok'})`)
    }

    // 4. 演示批次 2：先 ws_read 记录 observedFiles，再 ws_edit 复用 allow-session（不再弹审批）并输出 Diff
    //    因为 ws_edit 标记为 isConcurrencySafe: false，调度器保证它等 ws_read 完成后才执行
    console.log('\n=== 2. 先读取 config.ts -> 编辑（复用 allow-session 免重复弹窗）-> 产出 Diff ===')
    const batch2 = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: 'c4', name: 'ws_read', arguments: '{"path":"config.ts"}' },
        { type: 'tool-call', id: 'c5', name: 'ws_edit', arguments: '{"path":"config.ts","findText":"1000","replaceText":"5000"}' },
      ],
    })
    console.log((batch2.results[1]?.content[0] as { text: string }).text)

    // 5. 演示批次 3：读取 60 行日志超过 maxInlineChars(350) 自动溢写，再用 read_spill 精准回读第 40~42 行
    console.log('\n=== 3. 读取超长 build.log 触发 Spill -> 用 read_spill 精准回读第 41 行 ===')
    await tools.executeBatch({
      session,
      calls: [{ type: 'tool-call', id: 'c6', name: 'ws_read', arguments: '{"path":"build.log","maxLines":100}' }],
    })
    const loc = spills.list()[0]!.locator
    const page = await tools.executeBatch({
      session,
      calls: [{ type: 'tool-call', id: 'c7', name: 'read_spill', arguments: JSON.stringify({ locator: loc, startLine: 40, maxLines: 3 }) }],
    })
    console.log((page.results[0]?.content[0] as { text: string }).text)

    // 6. 演示批次 4：子作用域仅允许继承只读工具（ws_edit 被隐藏），并打印 Session 记录的 tool/call + tool/result 总数
    //    本演示共发起 7 条工具调用，每条均成对写入 1 次 tool/call + 1 次 tool/result，因此事件数应为 14
    console.log('\n=== 4. 作用域权限过滤验证 & Session 事件数 ===')
    const sub = ctx.scope('readonly-sub')
    tools.restrict(sub.scopeId, { allow: ['ws_list', 'ws_read', 'ws_grep'] }, sub)
    console.log('  主作用域工具:', tools.listSchemas('root').map((s) => s.name))
    console.log('  只读子作用域工具:', tools.listSchemas(sub.scopeId).map((s) => s.name))
    console.log('  Session 持久记录事件数:', session.length)

    ctx.dispose()
  } finally {
    // 7. 清理临时目录，避免在系统 /tmp 中残留演示文件
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

main()
```

#### 文件 7/7：完整 Vitest 验收测试 tool-pipeline.test.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/tool-pipeline.test.ts`

```ts
/**
 * 阶段 4 大作业单元测试：验证受守卫工具流水线的 5 条核心安全与调度不变式。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import {
  createToolRegistryPlugin,
  defineTool,
  projectToolSchema,
  type ApprovalService,
  type ToolExecutionEnvelope,
  type ToolRegistry,
} from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

describe('Stage 4 Capstone: Guarded Workspace Runner', () => {
  it('projectToolSchema 只保留面向模型字段，并对参数执行严格校验', async () => {
    /**
     * 验证不变式：
     * 1. projectToolSchema() 采用白名单投影，绝不会将 timeoutMs、execute 等宿主字段泄漏给模型；
     * 2. 参数类型为 integer 时拒绝浮点数 1.5，且失败以结构化 INVALID_ARGS 返回而非抛出异常。
     */
    // Arrange 1：初始化独立的插件上下文并挂载工具注册表
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')

    // Arrange 2：注册一个同时带有宿主配置（timeoutMs、isConcurrencySafe）和 integer 参数的工具
    const def = defineTool<{ count: number }>({
      name: 'repeat',
      description: '重复',
      parameters: { count: { type: 'integer', required: true } },
      // 以下字段仅宿主可见，不应出现在面向模型的 Schema 中
      timeoutMs: 1000,
      isConcurrencySafe: true,
      async execute(args) {
        return 'ok'.repeat(args.count)
      },
    })
    tools.register(def)

    // Act 1：调用白名单投影函数生成面向模型的 ToolSchema
    const schema = projectToolSchema(def)
    // Act 2：故意传入浮点数 1.5，验证 validateToolArgs() 会精确区分 number 与 integer
    const bad = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c1', name: 'repeat', arguments: '{"count": 1.5}' }],
    })

    // Assert 1：确认宿主内部字段已被彻底剥离
    expect('timeoutMs' in schema).toBe(false)
    expect('execute' in schema).toBe(false)
    // Assert 2：确认非法参数被转化为可供模型自愈的 INVALID_ARGS 错误结果
    expect(bad.results[0]?.isError).toBe(true)
    expect(bad.results[0]?.errorCode).toBe('INVALID_ARGS')
    ctx.dispose()
  })

  it('单调守卫不可被 pre-execute 审批覆盖，缺席审批服务默认 fail-closed', async () => {
    /**
     * 验证不变式：
     * 1. pre-execute 返回 ask 但宿主未挂载 ctx.approval 时，必须 fail-closed 返回 APPROVAL_UNAVAILABLE；
     * 2. 单调守卫（MonotonicGuard）在审批之后依然生效，即便审批服务始终放行也无法覆盖 GUARD_DENIED。
     */
    // Arrange 1：挂载工具注册表并注册需要测试的 open 工具
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')

    tools.register(
      defineTool<{ path: string }>({
        name: 'open',
        description: '打开',
        parameters: { path: { type: 'string', required: true } },
        async execute(args) {
          return args.path
        },
      }),
    )

    // Arrange 2：在 pre-execute waterfall 上把 need-ask 标记为需要审批，其余放行给 next()
    ctx.on('tools/pre-execute', (env: ToolExecutionEnvelope, next: () => unknown) => {
      if (env.arguments.path === 'need-ask') return { action: 'ask', reason: '需要确认' }
      return next()
    })

    // Act 1：在没有挂载 ctx.approval 的情况下触发 ask 决策
    const noApproval = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c1', name: 'open', arguments: '{"path":"need-ask"}' }],
    })
    // Assert 1：无审批服务时绝不能默许放行，必须返回 APPROVAL_UNAVAILABLE
    expect(noApproval.results[0]?.errorCode).toBe('APPROVAL_UNAVAILABLE')

    // Arrange 3：挂载始终同意的审批服务，并注册一条针对 secret 的单调守卫红线
    ctx.provide<ApprovalService>('approval', { ask: async () => true })
    tools.addGuard((env) => (env.arguments.path === 'secret' ? { action: 'deny', reason: '绝密' } : { action: 'abstain' }))

    // Act 2：同批执行“仅需审批”的调用与“触碰红线”的调用
    const guarded = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c2', name: 'open', arguments: '{"path":"need-ask"}' },
        { type: 'tool-call', id: 'c3', name: 'open', arguments: '{"path":"secret"}' },
      ],
    })

    // Assert 2：need-ask 经审批放行成功，而 secret 被单调守卫强制拦截
    expect(guarded.results[0]?.isError).toBe(false)
    expect(guarded.results[1]?.errorCode).toBe('GUARD_DENIED')
    ctx.dispose()
  })

  it('并发安全工具并行执行且独占工具形成屏障，结果保持模型顺序并支持 ToolRestriction', async () => {
    /**
     * 验证不变式：
     * 1. 连续的 isConcurrencySafe === true 工具会并行重叠执行（fast 早于 slow 结束）；
     * 2. isConcurrencySafe === false 工具构成独占屏障（必须等前面并行组全部结束才启动）；
     * 3. 结果提交顺序严格保持模型原始调用顺序 ['1', '2', '3']；
     * 4. ToolRestriction 白名单会正确过滤子作用域继承的工具集合。
     */
    // Arrange 1：创建上下文与事件时间线记录器
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    const tools = ctx.getService<ToolRegistry>('tools')
    const events: string[] = []

    // Arrange 2：注册并发安全的 read 工具（按入参 ms 模拟异步延迟并埋点）
    tools.register(
      defineTool<{ name: string; ms: number }>({
        name: 'read',
        description: '读',
        parameters: { name: { type: 'string', required: true }, ms: { type: 'number', required: true } },
        isConcurrencySafe: true,
        async execute(args) {
          events.push(`start:${args.name}`)
          await new Promise((r) => setTimeout(r, args.ms))
          events.push(`end:${args.name}`)
          return args.name
        },
      }),
    )
    // Arrange 3：注册非并发安全的 write 工具（作为独占屏障）
    tools.register(
      defineTool<{ name: string }>({
        name: 'write',
        description: '写',
        parameters: { name: { type: 'string', required: true } },
        isConcurrencySafe: false,
        async execute(args) {
          events.push(`start:${args.name}`)
          events.push(`end:${args.name}`)
          return args.name
        },
      }),
    )

    // Act 1：按 slow(40ms) -> fast(5ms) -> barrier 的顺序发起批次调用
    const session = new Session('batch-test')
    const res = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: '1', name: 'read', arguments: '{"name":"slow","ms":40}' },
        { type: 'tool-call', id: '2', name: 'read', arguments: '{"name":"fast","ms":5}' },
        { type: 'tool-call', id: '3', name: 'write', arguments: '{"name":"barrier"}' },
      ],
    })

    // Assert 1：并行组内 fast 提前完成，证明两者确有并发重叠
    expect(events.indexOf('end:fast')).toBeLessThan(events.indexOf('end:slow'))
    // Assert 2：独占屏障 barrier 严格在 slow 结束后才启动，杜绝读写竞态
    expect(events.indexOf('start:barrier')).toBeGreaterThan(events.indexOf('end:slow'))
    // Assert 3：尽管完成顺序被打乱，返回结果仍严格按模型原始顺序排列
    expect(res.results.map((r) => r.callId)).toEqual(['1', '2', '3'])

    // Act 2 & Assert 4：给子作用域挂 allow: ['read'] 后，应只继承到 read 而看不到 write
    const child = ctx.scope('child')
    tools.restrict(child.scopeId, { allow: ['read'] }, child)
    expect(tools.listSchemas(child.scopeId).map((s) => s.name)).toEqual(['read'])
    ctx.dispose()
  })

  it('支持 Spill 自动溢写与按行精准回读（零信息丢失）', async () => {
    /**
     * 验证不变式：
     * 1. 超出 maxInlineChars 的输出在 post-execute 阶段自动落盘并改写为紧凑摘要；
     * 2. 凭不透明 locator 调用 read_spill 可精准取回中段关键行，且不丢失任何原始信息。
     */
    // Arrange 1：创建隔离临时目录作为 Spill 落盘位置，并设置低阈值 maxInlineChars=120 便于触发
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-spill-test-'))
    try {
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createSpillPolicyPlugin({ spillDir: tmpDir, maxInlineChars: 120, previewChars: 30 }))
      const tools = ctx.getService<ToolRegistry>('tools')
      const spills = ctx.getService<SpillStoreService>('spillStore')

      // Arrange 2：注册一个返回 40 行文本的工具，在第 25 行（下标 24）埋入关键标记 NEEDLE_FOUND
      tools.register(
        defineTool({
          name: 'big_log',
          description: '大日志',
          parameters: {},
          async execute() {
            return Array.from({ length: 40 }, (_, i) => `ROW-${i + 1}:${i === 24 ? 'NEEDLE_FOUND' : 'ok'}`).join('\n')
          },
        }),
      )

      // Act 1：调用 big_log 触发 post-execute 自动溢写策略
      const first = await tools.executeBatch({ calls: [{ type: 'tool-call', id: 'b1', name: 'big_log', arguments: '{}' }] })

      // Assert 1：返回给模型的内容已转为溢写摘要，存储索引新增 1 条记录
      expect((first.results[0]?.content[0] as { text: string }).text).toContain('Spill 自动溢写')
      expect(spills.list()).toHaveLength(1)

      // Act 2：读取记录的不透明 locator，调用 read_spill 精准请求第 25 行
      const locator = spills.list()[0]!.locator
      const page = await tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'b2', name: 'read_spill', arguments: JSON.stringify({ locator, startLine: 25, maxLines: 1 }) }],
      })

      // Assert 2：回读内容精准包含中段标记 NEEDLE_FOUND，证明无信息丢失
      expect((page.results[0]?.content[0] as { text: string }).text).toContain('NEEDLE_FOUND')
      ctx.dispose()
    } finally {
      // 清理测试创建的临时 Spill 目录
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('工作区工具强制 Read-Before-Edit 并支持 allow-session 记忆审批', async () => {
    /**
     * 验证不变式：
     * 1. 未经过 ws_read 记录 observedFiles 的文件，即使通过审批也必须被 ws_edit 拒绝盲改；
     * 2. allow-session 会在同一会话内缓存工具授权，后续连续编辑不再重复调用 askHandler。
     */
    // Arrange 1：创建临时工作区与初始源码文件 a.ts，并准备审批调用次数探针
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-ws-test-'))
    fs.writeFileSync(path.join(tmpWork, 'a.ts'), 'const x = 1;\n', 'utf8')
    let askCalls = 0
    try {
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createWorkspaceToolsPlugin(tmpWork))
      // Arrange 2：将 ws_edit 设为高风险工具，审批回调固定返回 allow-session 并累加调用次数
      ctx.plugin(
        createApprovalPolicyPlugin({
          riskyTools: ['ws_edit'],
          askHandler: () => {
            askCalls += 1
            return 'allow-session'
          },
        }),
      )
      const tools = ctx.getService<ToolRegistry>('tools')

      // Act 1：在未调用 ws_read 的情况下直接发起 ws_edit（模拟模型凭记忆盲改）
      const blind = await tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'e1', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"1","replaceText":"2"}' }],
      })
      // Assert 1：审批放行 1 次后仍被工具内的 Read-Before-Edit 校验拦截
      expect(blind.results[0]?.isError).toBe(true)
      expect((blind.results[0]?.content[0] as { text: string }).text).toContain('READ_BEFORE_EDIT')
      expect(askCalls).toBe(1)

      // Act 2：先 ws_read 登记 observedFiles，再在同一批次内连续两次串行编辑 a.ts
      const ok = await tools.executeBatch({
        calls: [
          { type: 'tool-call', id: 'r1', name: 'ws_read', arguments: '{"path":"a.ts"}' },
          { type: 'tool-call', id: 'e2', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"1","replaceText":"2"}' },
          { type: 'tool-call', id: 'e3', name: 'ws_edit', arguments: '{"path":"a.ts","findText":"2","replaceText":"3"}' },
        ],
      })

      // Assert 2：两次编辑全部成功、askHandler 复用 allow-session 未再触发（仍为 1），磁盘结果正确
      expect(ok.results[1]?.isError).toBe(false)
      expect(ok.results[2]?.isError).toBe(false)
      expect(askCalls).toBe(1)
      expect(fs.readFileSync(path.join(tmpWork, 'a.ts'), 'utf8')).toBe('const x = 3;\n')
      ctx.dispose()
    } finally {
      // 清理临时工作区目录
      fs.rmSync(tmpWork, { recursive: true, force: true })
    }
  })
})
```

<!-- END FULL-SOURCE:stage4-capstone-all -->

---

## 下一站：让这双“安全的手”自己思考和循环

到这里，你已经亲手打造了一个带着参数校验、六段式审批守卫、并发池和路径边界保护的 `GuardedWorkspaceRunner`。不过现在它还只是被动等待你逐条下达工具调用；在 [阶段 5：Agent 主循环](/stages/stage-05/01-context-engineering-and-prompt-assembly) 里，我们会把大模型、上下文组装和双队列收件箱接进来，驱动这双手真正自主地“思考 → 调用 → 观察 → 修正”，进化成你的第一版 `Mini-Claude-Code`。
