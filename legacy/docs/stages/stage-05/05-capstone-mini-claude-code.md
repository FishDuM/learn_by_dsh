# 5.5 阶段 5 大作业实战：从零构建『Mini-Claude-Code』

> **项目定位**：这是本教程里第一个能端到端跑起来的编程助手项目。它把前五个阶段的模块——`MiniCordis` 微内核、`Session` 事件日志、`LlmRuntime` 流式协议、`ToolRegistry` 受守卫工具流水线，以及 `SystemPromptService` + `AgentLoopService`——组装成一台可交互、支持实时流式思考与写入审批的 CLI 工具 `Mini-Claude-Code`。
>
> **参考实现目录**：`stages/stage-05-agent-loop/capstone/`
> **快速体验**：`pnpm stage5:capstone`（自动定位并修复沙箱代码 Bug）｜ `pnpm stage5:cli`（启动交互式终端）

---

## 1. 需求规格与系统架构总览

剥离终端界面皮肤后，主流 CLI 编程助手的内核骨架基本一致：插件化的能力装配、可回放的会话日志、受守卫的工具执行管道，以及保护前缀缓存的提示词组装。本项目全部 6 个核心源文件的职责分工如下：

| 模块层级 | 文件名 | 核心职责 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 提示词组装层 | `system-prompt.ts` | 提供 `ctx.systemPrompt` 服务，分离静态 `section()` 与动态 `context()`，支持变量插值、作用域覆盖与 `system-prompt/assemble` waterfall | 5.1 |
| 循环驱动层 | `agent-loop.ts` | 提供 `ctx.agents` 与 `MiniAgent`：`AgentInbox` 双队列、`turn`/`step` 双层状态机、`agent/pre-step`、`agent/request-finish` 原地重试、`agent/turn-stopping` 串行检查点与 `cancel()` 前缀保全 | 5.2～5.4 |
| 总装工厂层 | `coding-agent.ts` | 以纯插件方式组装 Stage 1～5 全部核心插件；自动切换离线多步编程剧本与真实 `DEEPSEEK_API_KEY`；配置静态安全规则与动态 `<runtime-context>` | 5.5 |
| 交互终端层 | `cli.ts` | 基于 `node:readline/promises` 构建交互控制台，实时渲染灰色思考链与正文流，提供 `y/a/n` 工具审批提示与 `/steer`、`/inject`、`/prompt`、`/log` 诊断命令 | 5.5 |
| 自动化演示层 | `demo.ts` | 在系统临时目录创建一个含逻辑 Bug（`return a - b`）的 `math.ts`，运行“列目录 → 读源码 → 改代码 → 磁盘核验”全链路演示 | 5.5 |
| 验收测试层 | `agent-loop.test.ts` | 5 组 Vitest 集成测试，锁定多步 ReAct、取消前缀保全、`pre-step` 拒绝、`request-finish` 原地重试以及真实文件 Bug 修复闭环 | 质量门禁 |

![阶段 5：双队列收件箱与 KV-Cache 友好的提示词布局](/images/stage5-inbox-and-kvcache.svg)

`coding-agent.ts` 里基本没有耦合的业务胶水代码，整台编程助手就是一条插件挂载清单：

```text
MiniContext('root')
 ├── createSessionPlugin(persistDir)             // Stage 2: 事件溯源记忆
 ├── createLlmRuntimePlugin()                    // Stage 3: 统一流式协议 Seam
 ├── createLlmRetryPlugin({ maxRetries: 2 })     // Stage 3: 传输层自动退避重试
 ├── createToolRegistryPlugin()                  // Stage 4: 6 步受守卫工具流水线
 ├── createSpillPolicyPlugin({ maxInlineChars }) // Stage 4: 大输出自动溢写 + read_spill
 ├── createWorkspaceToolsPlugin(workspaceRoot)   // Stage 4: ws_list / ws_read / ws_grep / ws_edit
 ├── createApprovalPolicyPlugin({ riskyTools })  // Stage 4: 高风险写入 y/a/n 三态审批
 ├── createSystemPromptPlugin()                  // Stage 5: 静态段落与动态上下文分离
 └── createAgentLoopPlugin()                     // Stage 5: Turn / Step / Inbox / Cancel 引擎
```

这样切分的直接收益是：后续阶段接入 Skills / MCP / PTC、历史压缩、Goal 续跑、Agent Teams 或 Web Studio 时，只需要新增插件挂载，不用去改 `agent-loop.ts` 的核心驱动逻辑。代价是需要在一开始就把作用域边界和插件默认注册层级（`'root'` vs 私有子作用域）想清楚。

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

从空白目录亲手搭建 `Mini-Claude-Code` 时，建议按下面三个里程碑循序渐进，每完成一关就跑一次红绿测试：

| 里程碑 | 目标与关键文件 | 核心通过标准 |
| :--- | :--- | :--- |
| **V1 最小核心** | 实现 `SystemPromptService`（`section` / `context` 分表）与最小 `AgentInbox` + 单步 ReAct 循环（`system-prompt.ts`、`agent-loop.ts`） | 静态系统提示词与动态 `<runtime-context>` 分离；多步工具调用能自动回填结果并闭环结束 |
| **V2 核心不变量** | 补齐 `followup` / `steer` / `inject` 双队列语义、`agent/pre-step` 零步骤拒绝、`agent/request-finish` 原地重试、`cancel()` 前缀保全与 `turn-stopping` 串行检查点 | 取消时保留文本前缀并剔除残缺 `tool-call`；原地重试后 `user/message` 严格只写 1 次；无可见前缀取消只落盘 `assistant/attempt` |
| **V3 完整实现** | 完成 `coding-agent.ts` 纯插件总装、离线剧本 / 真实 `DEEPSEEK_API_KEY` 切换、交互式 `cli.ts` 与临时目录 `demo.ts` | `demo.ts` 自动定位并把 `math.ts` 的 `return a - b` 修复为 `return a + b`；CLI 支持 `/prompt`、`/steer`、`/inject`、`/log` 与 `y/a/n` 审批 |

**`starter/` 红绿测试实操命令**：

```bash
# 运行本阶段 starter 脚手架红绿测试，按 V1 -> V2 -> V3 逐个把红灯变绿
pnpm test:starter stages/stage-05-agent-loop/starter

# 全部手写完成后，运行 capstone 全量验收测试
pnpm test stages/stage-05-agent-loop
```

---

## 3. 分 6 步从零实现复盘

如果你打算从空白目录逐文件敲出完整项目，建议按以下依赖顺序推进，每完成一步都可以单独核对核心不变式。

### Step 1：先搭 KV-Cache 友好的提示词组装器（`system-prompt.ts`）

动手前先确认三个设计点：
1. **分表存储 `section()` 与 `context()`**：静态段落构成开头的 `system/message`，长期不动以保住 Prefix Caching；动态上下文渲染成 `<runtime-context>`，只在内容真正变化时作为 `user/message` 追加在历史末尾。
2. **默认注册到 `'root'` 而不是 `this.ctx.scopeId`**：经 `ctx.plugin()` 安装时，插件内部的 `this.ctx` 是子作用域（例如 `root/plugin:system-prompt`）。如果默认写进这个子作用域，业务 Agent 在作用域链上回溯时就会漏掉全局段落。
3. **未提供变量时保留原始占位符**：避免漏传变量被静默替换成空串，方便在 `/prompt` 中排查。

同时在 `assemble()` 末尾保留 `system-prompt/assemble` waterfall，供后续阶段动态注入目录规则、技能列表或裁剪工具 Schema。

### Step 2：实现双队列收件箱与双层状态机（`agent-loop.ts`）

`agent-loop.ts` 可以拆成两块来看：

- **第一块：`AgentInbox` 双队列状态机**
  - `nextTurn` 存放 `followup()` 写入的普通消息，每次 `turn/start` 只认领队首 1 条（`shift()`）；
  - `nextStep` 存放 `steer()` 与 `inject()` 写入的消息，认领时整批取光（`splice(0)`）；
  - `followup()` 和 `steer()` 会唤醒驱动器，`inject()` 只入队不唤醒。

- **第二块：`MiniAgent` 的 `Turn` → `Step` 控制流**
  1. 写 `turn/start` 并认领本轮初始输入；
  2. 检查 `maxStepsPerTurn`，避免模型陷入死循环；
  3. 调用 `systemPrompt.assemble()` 获取静态系统提示词、动态 `<runtime-context>` 与当前作用域可见的 `toolSchemas`；
  4. 经过 `agent/pre-step` waterfall，允许改写消息、提前触发压缩或直接拒绝进入步骤；
  5. 写入 `step/start`，仅在内容变更或 `surfaceGeneration` 推进后写入系统提示词与动态上下文；
  6. 进入内层 `while (true)` 请求循环：派生历史 → 流式调用 `ctx.llm.stream()` 并广播瞬态帧 `agent/assistant-stream` → 经过 `agent/request-finish` waterfall 决定 `keep` 或原地 `retry`；
  7. 取消时保留可见 `text` / `reasoning` 前缀并标记 `interrupted: true`，过滤掉未派发的残缺 `tool-call`；无可见输出时只写 `assistant/attempt`；
  8. 存在 `tool-call` 时交给 `ctx.tools.executeBatch()` 执行并按模型原序写回 `tool/result`，然后进入下一 `Step`；
  9. 无工具调用且 `nextStep` 为空时，触发串行检查点 `agent/turn-stopping`；若外部插件调用了 `agent.inject()`，继续下一 `Step`。

![阶段 5：Turn 与 Step 完整时序图（准入边界与结算分流）](/images/stage5-turn-step-sequence.svg)

沿着这张时序图继续往生产级推进时，还会补齐四个细化点：在 `system-prompt/assemble` 前先捕获 `ToolStep` 并在重试间保留；在 `step/start` 后经过 `agent/request` 和 `prepareCall(config, signal)` 异步准备，期间取消不会提交 `system/message` 或 `user/message`；`assistant/message` 嵌入精确的紧凑带时间 stream；收件箱通过 `agent/inbox/spliced` 与 `agent/inbox/claimed` 保持投影同步。

### Step 3：以纯插件模式总装 `Mini-Claude-Code`（`coding-agent.ts`）

`coding-agent.ts` 大约 170 行，做了四件事：
1. **零 API Key 离线剧本 `defaultCodingMockResponder`**：根据 `req.messages` 中已有的 `tool-result` 数量与内容推进 4 步 ReAct 闭环——列目录 `ws_list`、读源码 `ws_read`、替换 `return a - b` 为 `return a + b` 的 `ws_edit`，以及最终修复总结。
2. **直连真实 DeepSeek 模型**：环境变量存在 `DEEPSEEK_API_KEY` 时，自动注册 `OpenAICompatibleAdapter`（默认模型 `deepseek-reasoner`，可用 `DEEPSEEK_MODEL` 覆盖）。
3. **默认高风险审批保护**：`ws_edit` 被列为 `riskyTools: ['ws_edit']`，未注入真实审批服务时默认 fail-closed 拒绝执行。
4. **静态与动态提示词分层**：`persona` 与 `safety` 放进 `section()`，工作区路径与当前模型路由放进 `context()`。

### Step 4：交互终端与实时观测（`cli.ts`）

基于 `node:readline/promises` 实现了四项基本能力：
- **双色实时流**：监听 `agent/assistant-stream`，灰色打印 `reasoning-delta`，正常色打印 `text-delta`。
- **工具状态回显**：监听 `tools/result`，立即打印工具结果摘要或安全拦截错误码。
- **交互式三态审批**：模型调用 `ws_edit` 时提示 `[y]仅本次 / [a]本会话总是允许 / [n]拒绝`。
- **诊断斜杠命令**：`/steer <纠偏>`、`/inject <背景>`、`/prompt`（检查静态段落与动态上下文是否隔离）以及 `/log`（查看 `Session` 不可变事件轨迹）。

### Step 5：临时沙箱端到端演示（`demo.ts`）

`demo.ts` 通过 `fs.mkdtempSync()` 在系统临时目录创建包含 `return a - b;` Bug 的 `math.ts`，跑完修复流程后直接从磁盘读回核验 `return a + b;`，最后在 `finally` 里清理临时目录，不污染当前仓库。

### Step 6：运行演示、测试与交互终端

```bash
# 1. 全自动端到端 Bug 修复演示（无需 API Key）
pnpm stage5:capstone

# 2. 阶段 5 全部 5 组 Vitest 验收测试
pnpm test stages/stage-05-agent-loop

# 3. 交互式 Mini-Claude-Code（传入 DEEPSEEK_API_KEY 即可连真实模型）
pnpm stage5:cli
```

启动 `pnpm stage5:cli` 后，可以依次输入这 4 条命令观察内部状态：

```text
coder > /prompt
coder > /inject 我正在使用 TypeScript 5.7 严格模式
coder > 请检查并修复工作区里的问题
coder > /log
```

---

## 4. 验收自检清单

进入阶段 6 前，确认以下各项均已通过：

- [ ] `pnpm stage5:ex1` ～ `pnpm stage5:ex4` 全部跑通，能解释 KV-Cache 分层、`followup`/`steer`/`inject` 语义区别，以及 `agent/request-finish` 原地重试与 `llm-retry` 的层次差异
- [ ] `pnpm stage5:capstone` 打印修复前 `return a - b;` → 调用 `ws_list`、`ws_read`、`ws_edit`（经审批放行）→ 修复后磁盘内容变为 `return a + b;`
- [ ] `pnpm test stages/stage-05-agent-loop` 显示 `5 passed (5)`，覆盖多步 ReAct、`cancel()` 前缀保全、`pre-step` 零步骤拒绝、`request-finish` 原地重试（且 `user/message` 仅 1 条）和文件 Bug 修复
- [ ] 在 `pnpm stage5:cli` 中 `/prompt` 能看到静态段落与 `<runtime-context>` 分离；`/log` 能看到严格的 `turn/start` → `step/start` → `tool/call` → `tool/result` → `assistant/message` → `turn/end` 序列
- [ ] 清楚 `coding-agent.ts` 中为什么 `approvalHandler` 是可注入回调，以及未注入审批服务时高风险工具为什么默认 fail-closed

---

## 5. 常见排雷指南

| 现象 | 根本原因 | 排查与解决方法 |
| :--- | :--- | :--- |
| 提示 `工具 "ws_edit" 不存在或在当前作用域不可见` | 插件里的 `ToolRegistry.register()` 默认用了插件子作用域而非 `'root'` | 检查 `tool-pipeline.ts` 中未传 `scopeCtx` 时是否注册到 `'root'` |
| `systemPrompt.assemble()` 拼出来是空字符串 | `section()` 或 `context()` 误注册到了插件私有子作用域 | 确认 `system-prompt.ts` 的默认 `scopeId` 为 `'root'` |
| 取消后日志里残留孤立 `tool-call`，下一轮报配对错误 | 取消路径未过滤残缺工具调用或未补齐 `ABORTED_BEFORE_DISPATCH` | 检查 `agent-loop.ts` 中 `isAborted` 分支是否执行了 `filter((b) => b.type !== 'tool-call')` |
| `request-finish` 重试后 `user/message` 出现两条 | 把重试写在了外层 `step` 循环，每次重发都重新 `append('user/message')` | 重试必须位于 `step/start` 与 `user/message` 写入之后的内层 `while (true)` 循环 |
| 真实 DeepSeek 模式只回答文字不调工具 | API Key 无效、模型名不支持工具调用，或提示词未明确说明可用工具 | 检查 `DEEPSEEK_MODEL`（建议 `deepseek-chat` 或支持 tool-calls 的最新 `deepseek-reasoner`），并用 `/prompt` 核对配置 |

---

## 6. 进阶拓展与下一阶段衔接

如果你准备在 `Mini-Claude-Code` 上继续打磨，可以优先尝试以下四项拓展：

1. **接入 `LSP` 诊断回灌**：在 `ws_edit` 完成后，于 `tools/post-execute` 钩子里调用 TypeScript Compiler API 提取当前文件报错，通过 `runCtx.addAdditionalContext()` 附带回模型，让它在下一步自动修正类型错误（完整实现见 [阶段 10.3](/stages/stage-10/03-lsp-diagnostics-and-attachments)）。
2. **增加 `/undo` 文件快照与隔离工作区**：配合 `Session` 事件保存写入前快照；进阶的多任务隔离 `git worktree` 与 `ctx.planMode` 计划模式见 [阶段 10.4](/stages/stage-10/04-git-worktrees-and-plan-mode)。
3. **多文件 + 单元测试闭环**：往临时沙箱加入 `math.test.ts` 并提供受守卫的 `ws_test` 工具，让 Agent 跑测试、看报错、修复后再复测。
4. **`SIGINT` 优雅取消**：监听 `SIGINT`，在 `handle.agent.status === 'running'` 时调用 `handle.agent.cancel('sigint')` 保留已流出前缀并回到 `coder >` 提示符；仅在空闲时再次 Ctrl+C 才退出 CLI。

在接下来的 **阶段 6** 中，我们会把能力边界扩展到 **Agent Skills 渐进式披露、MCP（Model Context Protocol）JSON-RPC 协议，以及 PTC（Programmatic Tool Calling）程序化工具调用**。

---

---

<!-- BEGIN FULL-SOURCE:stage5-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`Mini-Claude-Code`** 的全部 **6 个完整源文件**，没有任何省略！

#### 文件 1/6：提示词与动态上下文服务 system-prompt.ts

完整文件：`stages/stage-05-agent-loop/capstone/system-prompt.ts`

```ts
/**
 * 阶段 5 大作业模块 1：系统提示词与动态上下文组装 (SystemPrompt Seam)
 *
 * 对应 dsh 源码：
 * - packages/core/system-prompt/src/index.ts
 * - packages/core/system-prompt/src/admission.ts
 * - packages/core/agent-loop/src/runtime-context.ts
 *
 * 核心工程智慧（KV Cache 友好设计！）：
 * 1. 静态段落（PromptSection）按 `order` 排序拼接，支持 `{{变量}}` 插值与作用域覆盖。
 *    稳定不变的 System Prompt 放在对话最开头，最大限度命中大模型 KV Cache（Prefix Cache）！
 * 2. 动态运行时上下文（PromptContextItem，例如当前时间、工作目录、TODO 清单）绝不改写开头 System Prompt，
 *    而是独立渲染成 `user/message` 快照并在变化时才追加到历史尾部！
 * 3. 默认注册到 `'root'` 全局作用域，避免插件私有子作用域导致其他 Agent 看不见全局规则。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ToolSchema } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * 组装提示词时的输入参数。
 * - `scopeId`: 目标 Agent 或子代理的作用域路径（如 `'root'` 或 `'root/code-reviewer'`），用于按作用域链继承与覆盖。
 * - `variables`: 可选模板变量字典，供 `{{var}}` 插值及动态 `text(input)` 函数读取。
 */
export interface AssembleInput {
  readonly scopeId: string
  readonly variables?: Record<string, string>
}

/**
 * 静态系统提示词段落（PromptSection）。
 * 适用内容：长期稳定不变的人设、安全守则、编码规范、工具使用指引。
 * 渲染位置：对话最开头的 `system/message`，是命中大模型 KV Cache 的核心前缀。
 */
export interface PromptSection {
  /** 段落唯一标识；子作用域注册同名 `name` 会覆盖父作用域中的段落 */
  readonly name: string
  /** 排序权重：数值越小越靠前；相同 order 按 `name` 字典序兜底，保证跨启动顺序 100% 确定 */
  readonly order: number
  /** 支持纯静态字符串，也支持按本次 `AssembleInput` 惰性计算的函数 */
  readonly text: string | ((input: AssembleInput) => string)
  /** 是否启用 `{{变量}}` 模板插值；默认开启（设为 `false` 可原样保留字面量双花括号） */
  readonly interpolate?: boolean
}

/**
 * 动态运行时上下文条目（PromptContextItem）。
 * 适用内容：会随运行过程变化的信息，如工作目录 `cwd`、当前模型路由、TODO 任务看板、活跃子代理状态。
 * 渲染位置：独立打包进 `<runtime-context>...</runtime-context>`，以 `user/message`（source='context'）追加在历史尾部，
 * 绝不修改开头的 System Prompt，从而保护 KV Cache 前缀不被抖动破坏！
 */
export interface PromptContextItem {
  /** 上下文条目标识；同样支持子作用域同名覆盖，渲染时会作为 `[name]` 小标题显示 */
  readonly name: string
  /** 排序权重：数值越小越靠前；相同 order 按 `name` 字典序稳定排列 */
  readonly order: number
  /** 支持静态模板字符串或每次组装时动态求值的函数 */
  readonly text: string | ((input: AssembleInput) => string)
  /** 是否启用 `{{变量}}` 插值；包含模板源码或用户文本时建议显式设为 `false` */
  readonly interpolate?: boolean
}

/**
 * 单次 `assemble()` 的完整输出快照。
 * 将静态系统文本、动态上下文文本以及当前作用域可见的 `toolSchemas` 一次性原子打包，
 * 防止在同一步内先组装提示词、后查工具列表时因并发卸载出现不一致。
 */
export interface PromptAssembly {
  /** 拼接后的静态 System Prompt 正文；空字符串表示当前没有任何生效段落 */
  readonly systemText: string
  /** 包裹在 `<runtime-context>` 标签中的动态上下文快照；无条目时为空字符串 */
  readonly runtimeContextText: string
  /** 当前 `scopeId` 实际可见的工具 JSON Schema 快照，随本次模型请求一并发送 */
  readonly toolSchemas: ToolSchema[]
}

/**
 * 执行简单的 `{{key}}` 占位符替换。
 * - 若 `vars` 中存在对应键值（哪怕是空字符串），则替换为该值；
 * - 若 `vars` 中未提供该键，则原样保留 `{{key}}`，方便开发者在调试 `/prompt` 时一眼发现漏传的变量。
 */
function interpolateVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? `{{${key}}}`)
}

/**
 * 系统提示词与运行时上下文组装服务（挂载为 `ctx.systemPrompt`）。
 *
 * 核心不变式：
 * 1. 静态段落（`sections`）与动态上下文（`contexts`）严格分表存储，互不污染；
 * 2. 两条注册 API 都绑定到 `owner.effect(...)`，作用域销毁时自动精准撤销对应条目；
 * 3. 排序与作用域回溯完全确定性，确保插件乱序挂载时拼出的提示词前缀依然字节级一致。
 */
export class SystemPromptService {
  /** 插件激活时注入的宿主上下文（注意：经 `ctx.plugin()` 安装时，它可能是插件子作用域） */
  private readonly ctx: MiniContext
  /** 静态段落注册表：scopeId -> Map<sectionName, PromptSection> */
  private readonly sections = new Map<string, Map<string, PromptSection>>()
  /** 动态上下文注册表：scopeId -> Map<contextName, PromptContextItem> */
  private readonly contexts = new Map<string, Map<string, PromptContextItem>>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 注册静态系统提示词段落。
   *
   * 关键踩坑防护（`'root'` 默认作用域陷阱）：
   * - 插件调用 `sp.section(def)` 时通常不传 `scopeCtx`；
   * - 此时 `this.ctx` 其实是 `root/plugin:...` 私有子作用域，若直接用 `this.ctx.scopeId` 作为键，
   *   其他业务 Agent（如 `root/agent-1`）在作用域链上回溯时将永远找不到该段落！
   * - 因此未传 `scopeCtx` 时必须显式归入 `'root'` 全局可见层；传入 `scopeCtx` 时才做局部覆盖。
   *
   * 销毁语义：返回的 `Disposer` 挂在 `owner` 上，且仅当表内条目仍是当前 `def` 引用时才删除，
   * 防止后来注册的同名新段落被旧插件的清理函数误删。
   */
  section(def: PromptSection, scopeCtx?: MiniContext): Disposer {
    // 1. 决定清理钩子的生命周期宿主与存储作用域键
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'

    // 2. 惰性创建该作用域对应的段落 Map 并写入当前定义
    let map = this.sections.get(scopeId)
    if (!map) {
      map = new Map()
      this.sections.set(scopeId, map)
    }
    map.set(def.name, def)

    // 3. 注册引用校验式卸载逻辑：仅移除自己写入的那一份对象，并在 Map 清空后回收外层键
    return owner.effect(() => {
      const current = this.sections.get(scopeId)
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.sections.delete(scopeId)
      }
    })
  }

  /**
   * 注册动态运行时上下文条目（独立渲染为尾部 `user/message` 快照，保护 KV Cache）。
   *
   * 参数与作用域规则与 `section()` 完全对称：
   * - 未传 `scopeCtx` 时注册到 `'root'` 全局可见；
   * - 传入 `scopeCtx` 时仅对该作用域及其子作用域生效，并覆盖父级同名条目。
   */
  context(def: PromptContextItem, scopeCtx?: MiniContext): Disposer {
    // 1. 确定生命周期宿主与目标作用域（默认 `'root'` 全局可见）
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'

    // 2. 惰性建表并登记动态上下文定义
    let map = this.contexts.get(scopeId)
    if (!map) {
      map = new Map()
      this.contexts.set(scopeId, map)
    }
    map.set(def.name, def)

    // 3. 绑定自动卸载逻辑，确保子代理销毁后零残留污染
    return owner.effect(() => {
      const current = this.contexts.get(scopeId)
      if (current?.get(def.name) === def) {
        current.delete(def.name)
        if (current.size === 0) this.contexts.delete(scopeId)
      }
    })
  }

  /**
   * 按作用域链从根到子收集生效的段落与上下文，打包当前可见工具 Schema，
   * 并经由 `system-prompt/assemble` waterfall 交由外部插件做最后微调。
   *
   * 返回值保证：
   * - 相同配置与变量下多次调用结果字节级完全一致（保护 Prefix Cache）；
   * - 空白文本段落会被自动过滤，不会产生多余空行或空的 `<runtime-context>` 标签。
   */
  assemble(input: AssembleInput): PromptAssembly {
    // 1. 准备插值变量字典，并构建从 'root' 到目标 scopeId 的继承链
    const vars = input.variables ?? {}
    const chain = buildScopeChain(input.scopeId)

    // 2. 从父到子遍历作用域链合并 Map：越靠近子作用域的同名定义会覆盖父级，未重名的自动继承
    const effectiveSections = new Map<string, PromptSection>()
    const effectiveContexts = new Map<string, PromptContextItem>()
    for (const s of chain) {
      for (const [k, v] of this.sections.get(s)?.entries() ?? []) effectiveSections.set(k, v)
      for (const [k, v] of this.contexts.get(s)?.entries() ?? []) effectiveContexts.set(k, v)
    }

    // 3. 静态段落按 `order` 升序 + `name` 字典序确定性排列，渲染并过滤空串
    const sortedSections = [...effectiveSections.values()].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    )
    const renderedSections: string[] = []
    for (const sec of sortedSections) {
      const raw = typeof sec.text === 'function' ? sec.text(input) : sec.text
      const text = (sec.interpolate === false ? raw : interpolateVars(raw, vars)).trim()
      if (text) renderedSections.push(text)
    }

    // 4. 动态上下文按同样规则稳定排序，每项加上 `[name]` 小标题以便模型区分信息来源
    const sortedContexts = [...effectiveContexts.values()].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    )
    const renderedContexts: string[] = []
    for (const item of sortedContexts) {
      const raw = typeof item.text === 'function' ? item.text(input) : item.text
      const text = (item.interpolate === false ? raw : interpolateVars(raw, vars)).trim()
      if (text) renderedContexts.push(`[${item.name}]\n${text}`)
    }

    // 5. 若工具服务已挂载，同时拍下当前作用域可见工具的 Schema 快照
    const toolSchemas = this.ctx.hasService('tools')
      ? this.ctx.getService<ToolRegistry>('tools').listSchemas(input.scopeId)
      : []

    // 6. 构造基础组装结果：静态段落用空行分隔，动态上下文包裹在显式 XML 风格边界标签中
    const baseAssembly: PromptAssembly = {
      systemText: renderedSections.join('\n\n'),
      runtimeContextText: renderedContexts.length > 0 ? `<runtime-context>\n${renderedContexts.join('\n\n')}\n</runtime-context>` : '',
      toolSchemas,
    }

    // 7. 经过 waterfall 扩展点，允许插件动态追加目录规范（如 AGENTS.md）、技能目录或裁剪工具列表
    return this.ctx.waterfall<PromptAssembly>('system-prompt/assemble', [baseAssembly, input], (a: PromptAssembly) => a)
  }
}

/**
 * 将作用域路径拆解为从根到叶的有序查找链。
 * 例如 `'root/agent/sub'` -> `['root', 'root/agent', 'root/agent/sub']`；
 * 若路径不以 `'root'` 开头（如 `'code-reviewer'`），会自动在队首补上 `'root'`，确保全局段落始终可见。
 */
function buildScopeChain(scopeId: string): string[] {
  const parts = scopeId.split('/')
  const chain: string[] = []
  for (let i = 0; i < parts.length; i++) {
    chain.push(parts.slice(0, i + 1).join('/'))
  }
  if (chain[0] !== 'root') chain.unshift('root')
  return chain
}

/**
 * 创建并导出 SystemPrompt 插件定义。
 * 向当前上下文提供 `'systemPrompt'` 服务实例，供 AgentLoop 与业务插件注入使用。
 */
export function createSystemPromptPlugin(): PluginDefinition {
  return {
    name: 'system-prompt',
    apply(ctx) {
      ctx.provide('systemPrompt', new SystemPromptService(ctx))
    },
  }
}
```

#### 文件 2/6：ReAct 智能体循环驱动器 agent-loop.ts

完整文件：`stages/stage-05-agent-loop/capstone/agent-loop.ts`

```ts
/**
 * 阶段 5 大作业模块 2：ReAct 智能体循环驱动器 (Agent & AgentLoop)
 *
 * 对应 dsh 源码：
 * - packages/core/agent/src/types.ts
 * - packages/core/agent-loop/src/agent.ts
 * - packages/core/agent-loop/src/inbox.ts
 * - docs/agent-lifecycle.zh.md
 *
 * 完整还原 DeepSeek Harness 的轮次（Turn）与步骤（Step）生命周期：
 *
 *   User -> followup / steer / inject -> Inbox 双队列
 *     └─> 唤醒 Driver -> turn/start
 *           ├─ 认领本步输入（nextStep 整批 + 1 条 nextTurn 排队消息）
 *           ├─ SystemPrompt 组装 + ToolSchema 快照
 *           ├─ agent/pre-step waterfall（可改写消息、触发压缩或拒绝进入步骤）
 *           ├─ step/start -> 仅在变更或压缩后写入 system/message 与动态上下文快照 -> 写入 user/message
 *           ├─ session.deriveMessages() 纯函数派生不可变历史
 *           ├─ ctx.llm.stream() 流式调用 -> 广播瞬态事件 agent/assistant-stream
 *           ├─ agent/request-finish waterfall（keep | retry，支持溢出压缩后原地重试且不重复写入 user/message）
 *           ├─ 写入 assistant/message（取消时保留可见前缀并带 interrupted: true）
 *           ├─ 若模型调用了工具 -> ctx.tools.executeBatch() -> 写入 tool/result
 *           ├─ step/end
 *           ├─ 若执行了工具 或 inbox.nextStep 非空 -> 进入下一步！
 *           └─ 否则触发 agent/turn-stopping (serial) 检查点 -> 无新消息则 turn/end -> idle
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  Session,
  type SessionMeta,
  type SessionService,
  type ToolCallBlock,
  type UserMessage,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  assembleStream,
  type AssembledResponse,
  type LlmCallConfig,
  type LlmRuntime,
  type StreamChunk,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from './system-prompt.ts'

/** Agent 对外暴露的粗粒度运行状态：`'idle'` 表示驱动协程静止，`'running'` 表示正在消化轮次 */
export type AgentStatus = 'idle' | 'running'

/**
 * 单个 Agent 实例的模型调用与循环保护配置。
 * 每次模型请求都会从中读取最新采样参数，循环保险丝用于防止失控的死循环烧穿预算。
 */
export interface AgentOptions {
  /** 模型服务商路由标识（如 `'mock'`、`'deepseek'`） */
  readonly provider: string
  /** 目标模型名称（如 `'deepseek-reasoner'`、`'mock-coder-v1'`） */
  readonly model: string
  /** 可选采样温度，未指定时交由适配器默认值处理 */
  readonly temperature?: number
  /** 可选单次响应最大输出 Token 上限 */
  readonly maxTokens?: number
  /** 单轮（Turn）允许执行的最大步骤数（Step），默认 12；触顶后以 `reason: 'error'` 熔断 */
  readonly maxStepsPerTurn?: number
  /** 单步内并发安全工具的最大并行度，透传给 `ToolRegistry.executeBatch()` */
  readonly maxParallelToolCalls?: number
}

/**
 * `agent/pre-step` waterfall 钩子的返回值契约。
 * 触发时机在 `step/start` 与 `user/message` 落盘之前，因此拦截插件可无痕改写或拒绝本步输入：
 * - `{ action: 'enter', messages }`: 允许进入步骤，并提交（可能已被改写或裁剪的）`messages`；
 * - `{ action: 'reject', reason }`: 拒绝进入步骤；若发生在 `step === 0`，则会关闭一个零步骤空轮次。
 */
export type PreStepDecision =
  | { readonly action: 'enter'; readonly messages: UserMessage[] }
  | { readonly action: 'reject'; readonly reason?: string }

/**
 * `agent/request-finish` waterfall 钩子的返回值契约。
 * 触发时机在流式请求刚刚聚合完成、尚未写入 `assistant/message` 之前，且仍处于当前开放步骤内：
 * - `{ kind: 'keep' }`: 接受本次响应，继续落盘并进入后续工具执行或收尾流程；
 * - `{ kind: 'retry', reason }`: 记录 `assistant/attempt { status: 'retried' }` 后在同一开放步骤原地重试，
 *   典型场景是检测到 `CONTEXT_OVERFLOW` 后先压缩 `Session` 表层再重算历史重发（最多重试至第 3 次尝试）。
 */
export type RequestFinishDecision =
  | { readonly kind: 'keep' }
  | { readonly kind: 'retry'; readonly reason?: string }

/**
 * 基于能力所有权（Capability-based Ownership）的 Agent 控制句柄。
 * 只有 `agents.create()` 的创建者会拿到含 `dispose()` 的句柄，其他观测插件通过 `agents.get(id)` 只拿到裸 `MiniAgent`。
 */
export interface AgentHandle {
  readonly agent: MiniAgent
  /** 安全销毁该 Agent：取消运行中任务、等待完全空闲、销毁独立作用域并广播 `agent/disposed` */
  dispose(): Promise<void>
}

/** `AgentLoopService.create()` 的创建请求参数 */
export interface CreateAgentOptions {
  /** 可选自定义会话 ID；若同时传了 `existingSession`，则优先复用其 ID */
  readonly sessionId?: string
  /** 可选已有 Session 实例（用于恢复历史会话或挂载预置事件日志） */
  readonly existingSession?: Session
  /** 创建新 Session 时写入的元数据（如工作目录 `cwd`、人类可读标签 `label`） */
  readonly meta?: SessionMeta
  /** 模型与循环护栏配置 */
  readonly options: AgentOptions
  /** 可选初始化钩子，在独立 `agentScope` 中注册 Agent 私有工具/权限/提示词；抛错时自动回滚作用域 */
  readonly setup?: (agentCtx: MiniContext, agent: MiniAgent) => void | Promise<void>
}

let msgSeq = 0
/** 生成进程内单调递增的消息 ID，避免同一毫秒内连续投递消息发生 ID 冲突 */
function nextMessageId(): string {
  msgSeq += 1
  return `msg_${Date.now()}_${msgSeq}`
}

/**
 * 双队列异步收件箱（Inbox）：严格区分“下一轮排队消息”与“下一步插队消息”。
 *
 * 两个队列的消费语义：
 * - `nextTurn`: 存放普通用户消息（`followup()`）。每开启新 Turn **严格只认领队首 1 条**（`shift()`），
 *   确保连续提交的多条任务各自拥有独立的 `turn/start ... turn/end` 边界，不互相混杂。
 * - `nextStep`: 存放中途引导（`steer()`）与静默上下文（`inject()`）。每次认领时**整批全部取走**（`splice(0)`），
 *   让模型在紧邻的下一个 Step 边界立刻看到完整的新世界视图。
 *
 * 唤醒语义汇总：
 * - `followup()`: 进 `nextTurn` + 唤醒驱动器
 * - `steer()`: 进 `nextStep` + 唤醒驱动器（运行中可在下一步立即纠偏）
 * - `inject()`: 进 `nextStep` + **不唤醒**空闲 Agent（静默上下文，等下次自然唤醒一并带入）
 */
class AgentInbox {
  /** 排队等待开启新 Turn 的普通用户消息 FIFO 队列 */
  readonly nextTurn: UserMessage[] = []
  /** 等待在最近一个 Step 边界整批注入的纠偏与背景消息队列 */
  readonly nextStep: UserMessage[] = []

  /** 检查任一队列是否仍有待消费消息，用于决定驱动循环是否继续运行或重新唤醒 */
  hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  /**
   * 为新 Turn 的首次步骤认领初始消息批次：
   * 1. 先整批领走所有积攒在 `nextStep` 中的静默背景与中途引导；
   * 2. 再仅从 `nextTurn` 队首取出 1 条普通用户消息（若有）。
   */
  claimForTurnStart(): UserMessage[] {
    const batch: UserMessage[] = []
    if (this.nextStep.length > 0) {
      batch.push(...this.nextStep.splice(0))
    }
    if (this.nextTurn.length > 0) {
      batch.push(this.nextTurn.shift()!)
    }
    return batch
  }

  /** 为同一 Turn 内的下一个 Step 整批领走期间到达的 `steer` / `inject` 消息 */
  claimForNextStep(): UserMessage[] {
    if (this.nextStep.length === 0) return []
    return this.nextStep.splice(0)
  }

  /** 清空两个队列中的全部待处理消息（默认 `cancel()` 时调用） */
  clear(): void {
    this.nextTurn.length = 0
    this.nextStep.length = 0
  }
}

/**
 * 单个智能体 Actor 实例：封装单消费者驱动协程、双队列收件箱与 KV-Cache 去重状态。
 *
 * 并发不变式：
 * - 任意时刻最多只有一个 `drainLoop()` 协程运行（由 `driverPromise` 互斥保证）；
 * - 即使多个来源同时调用 `followup()` / `steer()`，也不会并发写入同一个 `Session` 日志；
 * - 静态 `systemText` 与动态 `runtimeContextText` 仅在首次、内容变化或发生历史压缩（`surfaceGeneration` 变化）时写入。
 */
export class MiniAgent {
  /** Agent 全局唯一 ID，同时也是其对应 `Session` 的 ID */
  readonly id: string
  /** 底层仅追加事件溯源日志 */
  readonly session: Session
  /** 该 Agent 的独立作用域上下文（挂载的私有工具/权限/提示词随销毁自动回收） */
  readonly ctx: MiniContext
  /** 模型调用参数与单轮护栏配置 */
  readonly options: AgentOptions

  /** 创建 Agent 时所在的宿主根上下文，用于获取全局服务与广播生命周期事件 */
  private readonly rootCtx: MiniContext
  /** 内部双队列收件箱 */
  private readonly inbox = new AgentInbox()
  /** 当前运行状态缓存，用于状态变化去重通知 */
  private _status: AgentStatus = 'idle'
  /** 是否已被销毁；销毁后拒绝所有新消息投递与重新唤醒 */
  private _disposed = false
  /** 当前活跃驱动协程的 Promise；为 `null` 表示驱动器静止 */
  private driverPromise: Promise<void> | null = null
  /** 当前正在执行轮次的取消控制器，供 `cancel()` 精确中止模型流与工具批次 */
  private activeAbort: AbortController | null = null
  /** 上一次写入日志的静态系统提示词，用于防重复写入以保护 KV Cache */
  private lastSystemText: string | null = null
  /** 上一次写入日志的动态运行时上下文快照，仅内容变动时才追加新快照 */
  private lastRuntimeContextText: string | null = null
  /** 上一次同步时的表层代际号（`session.surfaceGeneration`），变化意味着发生过压缩重塑 */
  private lastSurfaceGen = 0

  constructor(id: string, session: Session, agentCtx: MiniContext, rootCtx: MiniContext, options: AgentOptions) {
    this.id = id
    this.session = session
    this.ctx = agentCtx
    this.rootCtx = rootCtx
    this.options = options
    // 初始化时对齐当前表层代际，避免刚创建就误判为“发生过压缩”
    this.lastSurfaceGen = session.surfaceGeneration
  }

  /** 读取当前 Agent 运行状态（`'idle'` 或 `'running'`） */
  get status(): AgentStatus {
    return this._status
  }

  /** 判断当前 Agent 是否已完成销毁 */
  get disposed(): boolean {
    return this._disposed
  }

  /**
   * 提交普通用户消息：排入 `nextTurn` 队尾并立即尝试唤醒驱动器。
   * 不直接返回答案 Promise，因为该消息可能在运行前被 `cancel()` 清空或被中途 `steer()` 改向。
   */
  followup(text: string): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source: 'user',
      content: [{ type: 'text', text }],
    }
    this.inbox.nextTurn.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    this.wake()
    return msg
  }

  /**
   * 中途引导（Steering）：排入 `nextStep` 队列并立即唤醒。
   * - 若 Agent 正在运行：不强杀当前工具，而是在紧邻的下一个 Step 边界立刻插队纠偏；
   * - 若 Agent 处于空闲：直接开启新轮次处理该引导。
   */
  steer(text: string): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source: 'steer',
      content: [{ type: 'text', text }],
    }
    this.inbox.nextStep.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    this.wake()
    return msg
  }

  /**
   * 静默上下文注入：排入 `nextStep` 队列，但**绝不主动唤醒**空闲的 Agent。
   * 适用于文件变更通知、子代理后台结果、质检反馈等场景，避免无意义的 Token 消耗。
   */
  inject(text: string, source: UserMessage['source'] = 'context'): UserMessage {
    this.assertAlive()
    const msg: UserMessage = {
      role: 'user',
      id: nextMessageId(),
      source,
      content: [{ type: 'text', text }],
    }
    this.inbox.nextStep.push(msg)
    this.rootCtx.emit('agent/inbox/inserted', this, msg)
    return msg
  }

  /**
   * 取消当前正在运行的轮次。
   * - 默认（`keepInbox` 未设为 `true`）会同时清空 `nextTurn` 与 `nextStep` 待办队列，符合用户点“停止”的直觉；
   * - 若传入 `{ keepInbox: true }`（例如想打断当前慢步骤以便让刚发来的 `steer()` 立即生效），则保留收件箱并仅中止当前 `AbortController`。
   */
  cancel(reason = 'user-cancelled', options?: { keepInbox?: boolean }): void {
    if (!options?.keepInbox) {
      this.inbox.clear()
    }
    this.activeAbort?.abort(reason)
  }

  /**
   * 等待当前 Agent 彻底进入完全静止的 `idle` 状态。
   * 使用 `while` 而非 `if`：防止旧驱动器刚结束、收尾 `finally` 中又接班唤醒了新驱动器时出现过早返回。
   */
  async whenIdle(): Promise<void> {
    while (this.driverPromise) {
      await this.driverPromise
    }
  }

  /**
   * 幂等唤醒单消费者驱动循环：
   * 若已销毁、已有驱动器在跑或收件箱为空，则直接短路返回；
   * 在 `finally` 中清理 `driverPromise` 并检查收尾瞬间是否又有新消息涌入，若有则自动续唤。
   */
  wake(): void {
    if (this._disposed || this.driverPromise || !this.inbox.hasPending()) return
    this.driverPromise = this.drainLoop().finally(() => {
      this.driverPromise = null
      this.setStatus('idle')
      // 若收尾瞬间又有新消息进来，继续唤醒确保没有“遗漏唤醒”
      if (!this._disposed && this.inbox.hasPending()) {
        this.wake()
      }
    })
  }

  /** @internal 由 `AgentLoopService` 销毁句柄时调用：置位销毁标记 -> 取消 -> 等待空闲 -> 释放作用域 */
  async _internalDispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    this.cancel('agent-disposed')
    await this.whenIdle()
    this.ctx.dispose()
  }

  /** 守卫方法：禁止向已销毁的 Agent 投递新消息 */
  private assertAlive(): void {
    if (this._disposed) {
      throw new Error(`Agent "${this.id}" 已销毁`)
    }
  }

  /** 状态机跃迁辅助函数：仅当状态真正改变时广播 `agent/status` */
  private setStatus(status: AgentStatus): void {
    if (this._status === status) return
    this._status = status
    this.rootCtx.emit('agent/status', this, status)
  }

  /** 主驱动循环（外层 Turn 循环）：只要未销毁且收件箱非空，就逐轮串行消费 */
  private async drainLoop(): Promise<void> {
    this.setStatus('running')
    while (!this._disposed && this.inbox.hasPending()) {
      await this.runSingleTurn()
    }
  }

  /**
   * 执行单个完整轮次（Turn）：内部包含 0 个或多个连续步骤（Step）。
   * 无论正常完成、被 `pre-step` 拒绝、被中途取消还是抛错，都会在 `finally` 中配对写入 `turn/end`。
   */
  private async runSingleTurn(): Promise<void> {
    const turn = this.session.currentTurnNumber() + 1
    const abort = new AbortController()
    this.activeAbort = abort
    const maxSteps = this.options.maxStepsPerTurn ?? 12

    this.session.append('turn/start', { turn })
    let turnReason: 'completed' | 'cancelled' | 'error' = 'completed'
    let turnDetail: string | undefined

    try {
      let step = 0
      // 初始输入一次性认领：nextStep 整批 + 最多 1 条 nextTurn
      let pendingMessages = this.inbox.claimForTurnStart()

      // 内层 Step 循环：一次模型请求 + 它请求的一批工具执行构成一个 Step
      while (true) {
        if (abort.signal.aborted) {
          turnReason = 'cancelled'
          turnDetail = String(abort.signal.reason ?? 'aborted')
          break
        }
        if (step >= maxSteps) {
          turnReason = 'error'
          turnDetail = `超过单轮最大步骤上限 (${maxSteps})`
          break
        }

        // 1. 组装系统提示词、动态上下文与当前作用域可见的工具 Schema 快照
        const promptSvc = this.rootCtx.getService<SystemPromptService>('systemPrompt')
        const assembly = promptSvc.assemble({
          scopeId: this.ctx.scopeId,
          variables: {
            provider: this.options.provider,
            model: this.options.model,
            cwd: this.session.meta.cwd ?? process.cwd(),
            agentId: this.id,
          },
        })

        // 2. 触发 agent/pre-step waterfall（位于 step/start 与 user/message 之前！）
        //    压缩插件、安全检查、消息改写可在此介入，拒绝时不污染 Session 历史
        const preDecision = await this.rootCtx.waterfall<Promise<PreStepDecision> | PreStepDecision>(
          'agent/pre-step',
          [this, pendingMessages, { turn, step: step + 1 }],
          (_agent: MiniAgent, msgs: UserMessage[]) => ({ action: 'enter' as const, messages: msgs }),
        )

        if (preDecision.action === 'reject') {
          if (step === 0) {
            // 首次认领即被拒绝：不写入 step/start，直接关闭一个“零步骤轮次”
            turnDetail = preDecision.reason
            break
          }
          break
        }

        // 若首步经改写后没有任何待发消息，同样优雅关闭空轮次
        if (step === 0 && preDecision.messages.length === 0) {
          break
        }

        // 正式迈入本步骤并落盘 step/start
        step += 1
        this.session.append('step/start', { turn, step })

        // 3. KV-Cache 与压缩感知：若 Session 表层代际号发生变化（发生过压缩），
        //    清空去重缓存，确保本步重新发送最新的静态系统提示词与动态运行时上下文
        const compactedSinceLastStep = this.session.surfaceGeneration !== this.lastSurfaceGen
        if (compactedSinceLastStep) {
          this.lastSystemText = null
          this.lastRuntimeContextText = null
          this.lastSurfaceGen = this.session.surfaceGeneration
        }

        // 4. 提交静态系统提示词：仅首次、内容真正变化或压缩后才写入，最大限度保护 KV Cache！
        if (assembly.systemText && assembly.systemText !== this.lastSystemText) {
          this.session.append('system/message', {
            turn,
            step,
            message: {
              role: 'system',
              content: [{ type: 'text', text: assembly.systemText }],
            },
          })
          this.lastSystemText = assembly.systemText
        }

        // 5. 提交动态运行时上下文快照：独立于 System Prompt，仅在变化时作为 user/message 追加到尾部
        if (assembly.runtimeContextText && assembly.runtimeContextText !== this.lastRuntimeContextText) {
          this.session.append('user/message', {
            turn,
            step,
            message: {
              role: 'user',
              id: nextMessageId(),
              source: 'context',
              content: [{ type: 'text', text: assembly.runtimeContextText }],
            },
          })
          this.lastRuntimeContextText = assembly.runtimeContextText
        }

        // 6. 提交本步认领的用户 / 引导（steer）/ 注入（inject）消息
        for (const msg of preDecision.messages) {
          this.session.append('user/message', { turn, step, message: msg })
        }

        // 7. 发起模型流式请求（内层重试循环：支持 agent/request-finish 原地重试！）
        //    注意：该 while 循环位于 user/message 落盘之后，因此压缩重试绝不会重复写入 user/message！
        const llm = this.rootCtx.getService<LlmRuntime>('llm')
        let assembled: AssembledResponse | null = null
        let attemptCount = 0

        while (true) {
          attemptCount += 1
          const callConfig: LlmCallConfig = {
            provider: this.options.provider,
            model: this.options.model,
            temperature: this.options.temperature,
            maxTokens: this.options.maxTokens,
          }

          // 每次尝试都重新从仅追加日志纯函数派生历史（这样压缩插件改写表层后能立刻生效）
          const derivedHistory = this.session.deriveMessages()
          const stream = llm.stream(
            {
              config: callConfig,
              messages: derivedHistory,
              tools: assembly.toolSchemas,
            },
            abort.signal,
          )

          // 实时广播瞬态推流帧（不写进持久 Session 日志，兼顾毫秒级 UI 体验与存储精简）
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'start', turn, step, attempt: attemptCount })
          const result = await assembleStream(stream, (chunk: StreamChunk) => {
            this.rootCtx.emit('agent/assistant-stream', this, { type: 'chunk', turn, step, chunk })
          })

          // agent/request-finish waterfall（例如检测到 CONTEXT_OVERFLOW 时先压缩再返回 retry）
          const finishDecision = await this.rootCtx.waterfall<Promise<RequestFinishDecision> | RequestFinishDecision>(
            'agent/request-finish',
            [this, result, { turn, step, attempt: attemptCount }],
            () => ({ kind: 'keep' as const }),
          )

          // 最多允许 2 次原地重试（即总共 3 次尝试），且已取消时不再重试，防止死循环
          if (finishDecision.kind === 'retry' && attemptCount < 3 && !abort.signal.aborted) {
            this.session.append('assistant/attempt', {
              turn,
              step,
              status: 'retried',
              error: finishDecision.reason,
            })
            this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
            continue
          }

          assembled = result
          break
        }

        // 8. 结算模型输出
        //    8a. 发生不可恢复错误：仅写入审计用的 assistant/attempt，不污染模型对话历史
        if (assembled.finishReason.kind === 'error') {
          this.session.append('assistant/attempt', {
            turn,
            step,
            status: 'failed',
            error: assembled.finishReason.failure.message,
          })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
          this.session.append('step/end', { turn, step })
          turnReason = 'error'
          turnDetail = assembled.finishReason.failure.message
          break
        }

        //    8b. 处理取消路径：保留已流出的可见 text/reasoning 前缀并标记 interrupted: true，
        //        但坚决剔除未派发的残缺 tool-call，守住 tool/call <-> tool/result 严格配对不变式！
        const isAborted = assembled.finishReason.kind === 'aborted' || abort.signal.aborted
        const committedBlocks = isAborted
          ? assembled.blocks.filter((b) => b.type !== 'tool-call')
          : assembled.blocks

        if (committedBlocks.length > 0 || !isAborted) {
          this.session.append('assistant/message', {
            turn,
            step,
            message: {
              role: 'assistant',
              content: committedBlocks,
              provider: this.options.provider,
              model: this.options.model,
            },
            ...(assembled.usage ? { usage: assembled.usage } : {}),
            ...(isAborted ? { interrupted: true as const } : {}),
          })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'message' })
        } else {
          // 没有任何可见前缀就被取消：仅记录取消审计事件，避免在历史上留空消息
          this.session.append('assistant/attempt', { turn, step, status: 'cancelled' })
          this.rootCtx.emit('agent/assistant-stream', this, { type: 'end', turn, step, committed: 'attempt' })
        }

        if (isAborted) {
          this.session.append('step/end', { turn, step })
          turnReason = 'cancelled'
          turnDetail = String(abort.signal.reason ?? 'aborted')
          break
        }

        // 9. 若模型发出了工具调用请求，交给 ToolRegistry 执行完整批次流水线
        const toolCalls = assembled.blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
        if (toolCalls.length > 0) {
          const tools = this.rootCtx.getService<ToolRegistry>('tools')
          const batchResult = await tools.executeBatch({
            calls: toolCalls,
            session: this.session,
            turn,
            step,
            scopeId: this.ctx.scopeId,
            maxParallelToolCalls: this.options.maxParallelToolCalls,
            signal: abort.signal,
          })

          // 若工具通过 additionalContexts 返回了补充上下文（如诊断信息），统一附在整批结果末尾
          for (const extra of batchResult.additionalContexts) {
            this.session.append('user/message', {
              turn,
              step,
              message: {
                role: 'user',
                id: nextMessageId(),
                source: 'context',
                content: [{ type: 'text', text: extra }],
              },
            })
          }

          this.session.append('step/end', { turn, step })
          // 工具结果已落盘，同时领取执行期间到达的 steer/inject 消息，进入下一步让模型继续观察与思考
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 10. 本步无工具调用：先关闭当前步骤，再依次检查收件箱与串行终局检查点
        this.session.append('step/end', { turn, step })

        if (this.inbox.nextStep.length > 0) {
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 串行终局检查点（必须是 serial 而非同步 emit！）：
        // 外部插件（如 Goal 长期目标、自动测试门禁）可在此 await 校验并调用 agent.inject()/steer() 延长当前轮次
        await this.rootCtx.serial('agent/turn-stopping', this, { turn, step })
        if (this.inbox.nextStep.length > 0) {
          pendingMessages = this.inbox.claimForNextStep()
          continue
        }

        // 没有任何待办输入且无插件要求续跑，自然结束当前轮次
        break
      }
    } catch (err) {
      turnReason = 'error'
      turnDetail = err instanceof Error ? err.message : String(err)
    } finally {
      // 无论经由哪个分支退出，确保清空 activeAbort 并成对写入 turn/end 事件
      this.activeAbort = null
      this.session.append('turn/end', {
        turn,
        reason: turnReason,
        ...(turnDetail ? { detail: turnDetail } : {}),
      })
    }
  }
}

// ===================== AgentLoopService（提供 ctx.agents 服务） =====================

/**
 * 智能体生命周期注册表服务（挂载为 `ctx.agents`）。
 * 负责创建并托管所有活跃 `AgentHandle`，确保每个 Agent 拥有独立作用域与明确的销毁所有权。
 */
export class AgentLoopService {
  private readonly ctx: MiniContext
  /** 当前活跃的句柄映射：agentId -> AgentHandle */
  private readonly active = new Map<string, AgentHandle>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 创建并启动一个新的 `MiniAgent`，返回拥有销毁权的 `AgentHandle`。
   *
   * 关键设计细节：
   * - 使用 `this.ctx.rootContext.scope(id)` 而非 `this.ctx.scope(id)` 创建独立作用域，
   *   避免多出一层 `root/plugin:agent-loop` 前缀导致工具权限与提示词覆盖错位；
   * - 若 `setup()` 抛错，立即回滚 `agentScope.dispose()`，绝不遗留半初始化的孤儿监听器。
   */
  async create(req: CreateAgentOptions): Promise<AgentHandle> {
    // 1. 确定唯一 ID 并校验未重复创建
    const id = req.existingSession?.id ?? req.sessionId ?? `agent_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    if (this.active.has(id)) {
      throw new Error(`Agent "${id}" 已存在`)
    }

    // 2. 创建或复用底层 Session 并确保已在 SessionService 中登记
    const sessions = this.ctx.getService<SessionService>('sessions')
    const session = req.existingSession ?? sessions.create(id, req.meta)
    if (req.existingSession && !sessions.get(id)) {
      sessions.register(session)
    }

    // 3. 在根上下文下为该 Agent 划分独立作用域
    const agentScope = this.ctx.rootContext.scope(id)
    const agent = new MiniAgent(id, session, agentScope, this.ctx, req.options)

    // 4. 执行可选的局部初始化回调；失败时立刻回收作用域
    try {
      if (req.setup) {
        await req.setup(agentScope, agent)
      }
    } catch (err) {
      agentScope.dispose()
      throw err
    }

    // 5. 封装具备幂等销毁能力的句柄（仅创建者持有 dispose 权限）
    const handle: AgentHandle = {
      agent,
      dispose: async () => {
        if (!this.active.has(id)) return
        this.active.delete(id)
        await agent._internalDispose()
        this.ctx.emit('agent/disposed', agent)
      },
    }

    // 6. 登记句柄并串行通知所有插件 `agent/created`
    this.active.set(id, handle)
    await this.ctx.serial('agent/created', agent)
    return handle
  }

  /** 按 ID 查询活跃 Agent 实例（只读暴露裸 `MiniAgent`，不授予销毁权限） */
  get(id: string): MiniAgent | undefined {
    return this.active.get(id)?.agent
  }

  /** 返回当前所有活跃 Agent 实例快照 */
  list(): MiniAgent[] {
    return [...this.active.values()].map((h) => h.agent)
  }

  /** 按创建逆序优雅销毁所有活跃 Agent（宿主退出时自动调用） */
  async disposeAll(): Promise<void> {
    const handles = [...this.active.values()].reverse()
    for (const h of handles) {
      await h.dispose()
    }
  }
}

/**
 * 创建并导出 AgentLoop 插件定义。
 * 显式声明依赖 `'sessions'`, `'llm'`, `'tools'`, `'systemPrompt'` 四个基础服务，
 * 并在插件卸载时注册 `disposeAll()` 清理钩子。
 */
export function createAgentLoopPlugin(): PluginDefinition {
  return {
    name: 'agent-loop',
    inject: ['sessions', 'llm', 'tools', 'systemPrompt'],
    apply(ctx) {
      const svc = new AgentLoopService(ctx)
      ctx.provide('agents', svc)
      ctx.effect(() => {
        void svc.disposeAll()
      })
    },
  }
}
```

#### 文件 3/6：Mini-Claude-Code 总装器 coding-agent.ts

完整文件：`stages/stage-05-agent-loop/capstone/coding-agent.ts`

```ts
/**
 * 阶段 5 完整独立项目：Mini-Claude-Code（全功能 CLI 编程助手核心装配器）
 *
 * 100% 通过插件方式拼装阶段 1 ～ 阶段 5 全部能力：
 * - Stage 1: MiniCordis 插件微内核（装配、作用域隔离、事件总线）
 * - Stage 2: Session 事件溯源与可选 JSONL 持久化
 * - Stage 3: LlmRuntime 流式协议 + Retry 中间件 + Mock/DeepSeek 双适配器
 * - Stage 4: ToolRegistry + SpillPolicy + ApprovalPolicy + WorkspaceTools（含 Read-Before-Edit & 单调守卫）
 * - Stage 5: SystemPromptService（KV Cache 友好布局）+ AgentLoopService（Turn/Step/Inbox/Cancel）
 */

import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, type SessionService } from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRequest,
  type LlmRuntime,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createApprovalPolicyPlugin, type ApprovalPromptHandler } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from './agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from './system-prompt.ts'

/**
 * `createMiniClaudeCode()` 装配器的配置选项。
 * 不传 `apiKey` 时自动进入离线 Mock 剧本模式，传入 `apiKey` 时直连 OpenAI 兼容端点（默认 DeepSeek）。
 */
export interface MiniClaudeCodeOptions {
  /** 允许工作区工具访问的根目录，会被规范化为绝对路径 */
  readonly workspaceRoot: string
  /** 可选 Session JSONL 持久化目录；未传时仅在内存运行 */
  readonly persistDir?: string
  /** 可选 Spill 超长工具输出落盘目录；默认放在工作区下的 `.mini-dsh-spills` */
  readonly spillDir?: string
  /** 可选真实模型 API Key（如 `process.env.DEEPSEEK_API_KEY`） */
  readonly apiKey?: string
  /** 可选自定义兼容网关 Base URL */
  readonly baseUrl?: string
  /** 可选模型名；在线模式默认 `deepseek-reasoner`，离线模式默认 `mock-coder-v1` */
  readonly model?: string
  /** 可选高风险工具（如 `ws_edit`）审批回调；未传时默认按会话自动放行以便自动化运行 */
  readonly approvalHandler?: ApprovalPromptHandler
  /** 可选自定义离线剧本函数，便于编写特定场景的测试或演示 */
  readonly customMockResponder?: (req: LlmRequest, callIndex: number) => MockScriptedTurn
}

/**
 * 装配完成后对外暴露的应用门面对象，聚合核心服务引用与会话 Agent 创建入口。
 */
export interface MiniClaudeCodeApp {
  /** 根插件上下文，可用于挂载额外扩展或订阅 `agent/assistant-stream`、`tools/result` 等事件 */
  readonly ctx: MiniContext
  /** 当前启用的模型服务商标识（`'mock'` 或 `'deepseek'`） */
  readonly provider: string
  /** 当前启用的模型名称 */
  readonly model: string
  /** 会话管理服务 */
  readonly sessions: SessionService
  /** 受守卫工具注册表服务 */
  readonly tools: ToolRegistry
  /** KV-Cache 友好提示词组装服务 */
  readonly systemPrompt: SystemPromptService
  /** 智能体循环托管服务 */
  readonly agents: AgentLoopService
  /** 创建一个绑定当前工作区与模型路由的编程助手 Agent 句柄 */
  createSessionAgent(sessionId?: string): Promise<AgentHandle>
  /** 优雅销毁所有活跃 Agent 并释放根上下文资源 */
  dispose(): Promise<void>
}

/**
 * 离线多步自主编程剧本：
 * 根据请求历史中已有的 `tool-result` 数量与内容状态机式推进，
 * 自动完成 “列目录 -> 读源码 -> 发现 Bug 并调用 ws_edit 修复 -> 输出总结” 完整 4 步 ReAct 闭环！
 */
function defaultCodingMockResponder(req: LlmRequest): MockScriptedTurn {
  // 1. 统计历史中已返回的 tool-result 数量，并取出最新一条结果文本用于决定下一步动作
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  const count = toolResults.length
  const lastResultText =
    count > 0 ? (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? '' : ''

  // 2. 第 1 步（尚未调过工具）：先列出工作区目录了解文件结构
  if (count === 0) {
    return {
      reasoning: '先列出工作区文件，了解项目结构。',
      toolCalls: [{ id: 'cc_1', name: 'ws_list', arguments: { path: '.' } }],
      chunkDelayMs: 4,
    }
  }
  // 3. 第 2 步（已看到目录）：遵循 Read-Before-Edit 铁律先读取 math.ts 源码
  if (count === 1) {
    return {
      reasoning: '看到目录中有 math.ts，遵循 Read-Before-Edit 铁律，先读取 math.ts 的内容。',
      toolCalls: [{ id: 'cc_2', name: 'ws_read', arguments: { path: 'math.ts', maxLines: 50 } }],
      chunkDelayMs: 4,
    }
  }
  // 4. 第 3 步（已读源码且发现减法 Bug）：精准调用 ws_edit 将 `a - b` 修复为 `a + b`
  if (count === 2 && lastResultText.includes('a - b')) {
    return {
      reasoning: '发现 Bug：add(a, b) 函数错误地写成了 `return a - b`，现在调用 ws_edit 精准修复！',
      toolCalls: [
        {
          id: 'cc_3',
          name: 'ws_edit',
          arguments: { path: 'math.ts', findText: 'return a - b', replaceText: 'return a + b' },
        },
      ],
      chunkDelayMs: 4,
    }
  }
  // 5. 第 4 步（编辑已完成并拿到结果）：不再发起工具调用，输出最终总结以自然关闭 Turn
  return {
    reasoning: '所有修改已通过工具完成并拿到 Diff 结果，可以向用户总结。',
    text: `已完成代码排查与修复！最新工具结果：\n${lastResultText}`,
    chunkDelayMs: 4,
  }
}

/**
 * 以纯插件装配方式构建完整可运行的 `Mini-Claude-Code` 应用实例。
 *
 * 装配顺序说明：
 * 1. 先创建 `root` 上下文并依次挂载 Stage 2～5 的 9 个正交插件；
 * 2. 注册静态 `section()`（保护 KV Cache）与动态 `context()`（尾部快照）；
 * 3. 按是否存在 `apiKey` 自动切换在线 DeepSeek 适配器或离线 Mock 剧本；
 * 4. 返回封装好的服务门面与 `createSessionAgent()` 工厂方法。
 */
export function createMiniClaudeCode(options: MiniClaudeCodeOptions): MiniClaudeCodeApp {
  // 1. 规范化工作区路径与默认 Spill 溢写目录
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const spillDir = options.spillDir ?? path.join(workspaceRoot, '.mini-dsh-spills')

  // 2. 创建根微内核并挂载 Stage 2～5 全部核心插件（万物皆插件，无硬编码业务耦合）
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin(options.persistDir))
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1500, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())

  // 3. 注册提示词：静态规则放 section() 稳住 Prefix Cache；动态环境放 context() 尾部按需追加
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'persona',
    order: 100,
    text: '你是 Mini-Claude-Code，一名严谨的 AI 编程助手。修改任何文件前必须先调用 ws_read 读取确认内容，优先使用最小精准编辑（ws_edit）。',
  })
  systemPrompt.section({
    name: 'safety',
    order: 200,
    text: '绝不访问工作区之外的文件或 .env 密钥文件。若遇超长 Spill 输出，请调用 read_spill 按行查阅。',
  })
  systemPrompt.context({
    name: 'runtime-env',
    order: 100,
    text: '工作区: {{cwd}} | 路由: {{provider}}/{{model}}',
  })

  // 4. 解析模型路由并按需挂载在线 OpenAI 兼容适配器或离线多步 Mock 适配器
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-reasoner' : 'mock-coder-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(options.customMockResponder ?? defaultCodingMockResponder, 'mock'))
  }

  // 5. 返回对外应用门面对象，方便 CLI、Demo 与测试统一消费
  const agents = ctx.getService<AgentLoopService>('agents')

  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    systemPrompt,
    agents,
    createSessionAgent(sessionId = 'coder-lead') {
      return agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'mini-claude-code' },
        options: { provider, model, maxStepsPerTurn: 12, maxParallelToolCalls: 4 },
      })
    },
    async dispose() {
      // 先优雅结束并销毁所有活跃 Agent，再回收根上下文上的全部插件副作用
      await agents.disposeAll()
      ctx.dispose()
    },
  }
}
```

#### 文件 4/6：交互式编程助手终端 cli.ts

完整文件：`stages/stage-05-agent-loop/capstone/cli.ts`

```ts
/**
 * 阶段 5 完整独立项目：Mini-Claude-Code 交互式 CLI 编程助手
 *
 * 职责：
 * - 基于 `node:readline/promises` 构建轻量终端 REPL；
 * - 将 `agent/assistant-stream` 瞬态帧实时渲染为双色流（灰色思考链 + 正常正文）；
 * - 将高风险工具（如 `ws_edit`）的审批请求转为 `[y/a/n]` 交互确认；
 * - 提供 `/steer`、`/inject`、`/prompt`、`/log`、`/quit` 五个内省与控制命令。
 *
 * 运行方式：
 *   pnpm stage5:cli
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage5:cli
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'

/**
 * CLI 主入口：装配应用 -> 订阅瞬态流与工具事件 -> 创建会话 Agent -> 运行 REPL 交互循环。
 */
async function main(): Promise<void> {
  // 1. 解析目标工作区目录（默认当前终端目录），并创建交互式 readline 接口
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const rl = readline.createInterface({ input, output })

  // 2. 构建 Mini-Claude-Code 应用实例，并注入交互式三态审批回调
  const app = createMiniClaudeCode({
    workspaceRoot,
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
    approvalHandler: async (env, reason) => {
      console.log(`\n\x1b[33m⚠️ 审批请求: 工具=${env.name} 参数=${JSON.stringify(env.arguments)} (${reason})\x1b[0m`)
      const ans = (await rl.question('   允许执行？[y]仅本次 / [a]本会话总是允许 / [n]拒绝 > ')).trim().toLowerCase()
      if (ans === 'a') return 'allow-session'
      if (ans === 'y') return 'allow-once'
      return 'deny'
    },
  })

  // 3. 订阅瞬态流事件：灰色输出思考过程（reasoning-delta），默认色输出正文（text-delta）
  app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
    if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
      process.stdout.write(`\x1b[90m${frame.chunk.text}\x1b[0m`)
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      process.stdout.write(frame.chunk.text)
    }
    if (frame.type === 'end') {
      process.stdout.write('\n')
    }
  })

  // 4. 订阅工具结果事件，实时打印每个工具的完成状态或错误码
  app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
    console.log(`\x1b[36m  🔧 [${out.toolName}] ${out.isError ? `❌ ${out.errorCode}` : '✅ 完成'}\x1b[0m`)
  })

  // 5. 创建默认会话 Agent 并打印启动横幅与可用命令提示
  const handle = await app.createSessionAgent('coder-cli')
  console.log('======================================================')
  console.log(`💻 Mini-Claude-Code (${app.provider}/${app.model})`)
  console.log(`   工作区: ${workspaceRoot}`)
  console.log('命令: /steer <纠偏>  /inject <背景>  /prompt  /log  /quit')
  console.log('======================================================\n')

  // 6. REPL 主循环：在 finally 中确保关闭 readline 并优雅销毁整个应用
  try {
    while (true) {
      const line = (await rl.question('\x1b[32mcoder > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 6a. /steer：进入 nextStep 队列并唤醒 Agent（纠偏指令）
      if (line.startsWith('/steer ')) {
        handle.agent.steer(line.slice(7).trim())
        await handle.agent.whenIdle()
        continue
      }
      // 6b. /inject：进入 nextStep 队列但不唤醒空闲 Agent（静默背景上下文）
      if (line.startsWith('/inject ')) {
        handle.agent.inject(line.slice(8).trim())
        console.log('ℹ️ 已静默注入背景上下文（等待下次唤醒一并发送）。')
        continue
      }
      // 6c. /prompt：即时查看 KV-Cache 友好的静态 System Prompt 与动态 Runtime Context 拆分结果
      if (line === '/prompt') {
        const asm = app.systemPrompt.assemble({
          scopeId: handle.agent.ctx.scopeId,
          variables: { cwd: workspaceRoot, provider: app.provider, model: app.model },
        })
        console.log('--- 静态 System Prompt ---\n' + asm.systemText)
        console.log('--- 动态 Runtime Context ---\n' + asm.runtimeContextText)
        continue
      }
      // 6d. /log：按 seq 顺序打印当前 Session 的全部不可变事件类型轨迹
      if (line === '/log') {
        for (const ev of handle.agent.session.events()) {
          console.log(`  seq=${ev.seq} [${ev.type}]`)
        }
        continue
      }

      // 6e. 普通输入：作为 followup 排入 nextTurn 并等待本次驱动彻底进入 idle
      handle.agent.followup(line)
      await handle.agent.whenIdle()
    }
  } finally {
    rl.close()
    await app.dispose()
  }
}

// 仅当本文件被直接作为入口执行时才启动 REPL，避免被导入时误触发
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 5/6：自动修复 Bug 端到端演示 demo.ts

完整文件：`stages/stage-05-agent-loop/capstone/demo.ts`

```ts
/**
 * 阶段 5 完整独立项目演示：Mini-Claude-Code 自动定位并修复真实沙箱代码 Bug！
 *
 * 运行方式：pnpm stage5:capstone
 * 演示效果：在系统临时目录创建一个包含 `return a - b;` Bug 的 `math.ts`，
 * 完整展示 “列目录 -> 读源码 -> 审批高风险编辑 -> 落盘修复 -> 磁盘内容核验” 的闭环过程，
 * 结束后自动清理临时目录，绝不污染仓库。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'

async function main(): Promise<void> {
  // 1. 创建隔离临时沙箱并写入含逻辑 Bug 的 math.ts（add 错误写成了减法）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-claude-code-demo-'))
  const mathFile = path.join(sandbox, 'math.ts')
  fs.writeFileSync(mathFile, 'export function add(a: number, b: number): number {\n  return a - b;\n}\n', 'utf8')

  try {
    console.log('=== 修复前 math.ts 内容 ===')
    console.log(fs.readFileSync(mathFile, 'utf8').trim())

    // 2. 装配 Mini-Claude-Code（离线模式自动启用 4 步 ReAct 修复剧本，审批回调打印提示并放行本会话）
    const app = createMiniClaudeCode({
      workspaceRoot: sandbox,
      approvalHandler: async (env) => {
        console.log(`  🙋 [审批] 允许高风险编辑工具 "${env.name}" (allow-session)`)
        return 'allow-session' as const
      },
    })

    // 3. 监听瞬态流式输出与工具执行结果，便于直观观察每一步 ReAct 推进过程
    app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
        process.stdout.write(frame.chunk.text)
      }
      if (frame.type === 'end') {
        process.stdout.write('\n')
      }
    })
    app.ctx.on('tools/result', (out: { toolName: string; isError: boolean }) => {
      console.log(`  🔧 [Tool] ${out.toolName} => ${out.isError ? '失败' : '成功 ✅'}`)
    })

    // 4. 创建会话 Agent、投递修复指令并等待整个多步轮次自然收敛到 idle
    const handle = await app.createSessionAgent('demo-fix')
    console.log('\n=== 启动 Mini-Claude-Code 自主修复任务 ===')
    handle.agent.followup('请检查工作区里的 math.ts 并修复其中的逻辑 Bug。')
    await handle.agent.whenIdle()

    // 5. 直接读取真实磁盘文件验证修复效果，并打印持久事件总数
    console.log('\n=== 修复后 math.ts 真实磁盘内容 ===')
    console.log(fs.readFileSync(mathFile, 'utf8').trim())
    console.log('总持久日志事件数:', handle.agent.session.length)

    // 6. 优雅销毁应用与所有活跃 Agent
    await app.dispose()
  } finally {
    // 7. 无论成功与否，彻底删除临时沙箱目录
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
```

#### 文件 6/6：完整 Vitest 验收测试 agent-loop.test.ts

完整文件：`stages/stage-05-agent-loop/capstone/agent-loop.test.ts`

```ts
/**
 * 阶段 5 大作业验收测试：覆盖 ReAct 多步循环、取消前缀保全、零步骤拒绝、
 * 开放步骤原地重试，以及 Mini-Claude-Code 端到端真实文件 Bug 修复闭环。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService, type MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'
import { createSystemPromptPlugin, type SystemPromptService } from './system-prompt.ts'

describe('Stage 5 Capstone: Mini-Claude-Code & Agent Loop', () => {
  /**
   * 组装最小可用的 Stage 1～5 内核测试夹具（不挂工作区工具与审批策略），
   * 返回常用服务引用以便各用例聚焦验证单一循环不变式。
   */
  function setupApp() {
    const ctx = new MiniContext('root')
    ctx.plugin(createSessionPlugin())
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSystemPromptPlugin())
    ctx.plugin(createAgentLoopPlugin())
    return {
      ctx,
      sp: ctx.getService<SystemPromptService>('systemPrompt'),
      tools: ctx.getService<ToolRegistry>('tools'),
      llm: ctx.getService<LlmRuntime>('llm'),
      agents: ctx.getService<AgentLoopService>('agents'),
    }
  }

  /**
   * 不变式：单次 `followup()` 在模型发出工具调用时必须自动驱动多步 ReAct 循环：
   * `turn/start` -> Step 1（调工具）-> Step 2（基于 tool-result 给出最终答案）-> `turn/end`。
   */
  it('完成多步 ReAct 循环：工具调用 -> 结果写回 -> 二次推理 -> turn/end', async () => {
    // Arrange：注册静态段落、确定性 double 工具及两步 Mock 剧本
    const { ctx, sp, tools, llm, agents } = setupApp()
    sp.section({ name: 'base', order: 1, text: 'Helper on {{model}}' })

    tools.register(
      defineTool<{ x: number }>({
        name: 'double',
        description: '翻倍',
        parameters: { x: { type: 'number', required: true } },
        isConcurrencySafe: true,
        async execute(args) {
          return args.x * 2
        },
      }),
    )

    llm.registerAdapter(
      new MockLlmAdapter((req) => {
        const tr = req.messages.find((m) => m.role === 'tool-result')
        if (!tr) {
          return { toolCalls: [{ id: 'tc1', name: 'double', arguments: { x: 21 } }] }
        }
        return { text: `答案是 ${(tr.content[0] as { text: string }).text}` }
      }),
    )

    // Act：投递问题并等待整个多步轮次收敛至 idle
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('21 翻倍是多少')
    await handle.agent.whenIdle()

    // Assert：验证恰好 2 个 Step、工具调用/结果均已落盘，且最终派生消息正确包含计算结果 42
    const types = handle.agent.session.events().map((e) => e.type)
    expect(types[0]).toBe('turn/start')
    expect(types.at(-1)).toBe('turn/end')
    expect(types.filter((t) => t === 'step/start')).toHaveLength(2)
    expect(types).toContain('tool/call')
    expect(types).toContain('tool/result')

    const lastMsg = handle.agent.session.deriveMessages().at(-1)
    expect((lastMsg?.content[0] as { text: string }).text).toBe('答案是 42')

    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式：流式输出中途调用 `cancel()` 时，轮次必须以 `reason: 'cancelled'` 结束，
   * 且已经吐出的可见文本前缀要以 `interrupted: true` 落盘，供后续轮次准确接续上下文。
   */
  it('支持中途 cancel() 并保留已流出的 interrupted 前缀', async () => {
    // Arrange：配置慢速逐块输出的 Mock 流（每块 25ms），确保 40ms 时已流出部分可见前缀
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        text: '这是一段很长很长很长很长很长很长很长很长很长的流式输出内容',
        chunkDelayMs: 25,
      })),
    )

    // Act：启动流式生成，40ms 后发起取消并等待完全收尾
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('讲个长故事')
    await new Promise((r) => setTimeout(r, 40))
    handle.agent.cancel('user-stop')
    await handle.agent.whenIdle()

    // Assert：验证 turn/end 标记 cancelled，且 assistant/message 保留了 interrupted 前缀
    const events = handle.agent.session.events()
    const turnEnd = events.at(-1)
    expect(turnEnd?.type).toBe('turn/end')
    expect((turnEnd?.data as { reason: string }).reason).toBe('cancelled')

    const assistantEv = events.find((e) => e.type === 'assistant/message')
    expect(assistantEv).toBeDefined()
    expect((assistantEv?.data as { interrupted?: boolean }).interrupted).toBe(true)

    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式：`agent/pre-step` 返回 `{ action: 'reject' }` 时，
   * 循环必须在 `step/start` 与 `user/message` 落盘前短路，关闭只含 `['turn/start', 'turn/end']` 的零步骤轮次。
   */
  it('agent/pre-step 可以拒绝进入步骤，关闭零步骤轮次', async () => {
    // Arrange：注册必然拒绝的 pre-step 拦截钩子
    const { ctx, llm, agents } = setupApp()
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: '不应该被调用' })))

    ctx.on('agent/pre-step', () => ({ action: 'reject', reason: '维护中' }))

    // Act：提交消息并等待轮次关闭
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('你好')
    await handle.agent.whenIdle()

    // Assert：严格零步骤、零 user/message、零模型调用
    const types = handle.agent.session.events().map((e) => e.type)
    expect(types).toEqual(['turn/start', 'turn/end'])
    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式：`agent/request-finish` 返回 `{ kind: 'retry' }` 时，
   * 重试必须发生在同一个已打开的步骤内：模型被调用 2 次、审计记录 1 条 `assistant/attempt`，
   * 但 `user/message` 严格只落盘 1 次（不会像重启整步那样重复写入用户提问）。
   */
  it('agent/request-finish 支持在开放步骤内原地 retry 且不重复写入 user/message', async () => {
    // Arrange：第 1 次模拟 CONTEXT_OVERFLOW 失败，拦截钩子触发一次原地 retry，第 2 次返回成功
    const { ctx, llm, agents } = setupApp()
    let calls = 0
    llm.registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) return { failWith: { code: 'CONTEXT_OVERFLOW', message: 'overflow', retryable: false } }
        return { text: 'retried-ok' }
      }),
    )

    let didRetry = false
    ctx.on('agent/request-finish', (_a: MiniAgent, _r: unknown, _m: unknown, next: () => unknown) => {
      if (!didRetry) {
        didRetry = true
        return { kind: 'retry', reason: 'recover' }
      }
      return next()
    })

    // Act：投递请求并等待原地重试完成
    const handle = await agents.create({ options: { provider: 'mock', model: 'm1' } })
    handle.agent.followup('test retry')
    await handle.agent.whenIdle()

    // Assert：模型调用 2 次、user/message 严格 1 条、assistant/attempt 审计 1 条
    expect(calls).toBe(2)
    expect(handle.agent.session.events().filter((e) => e.type === 'user/message')).toHaveLength(1)
    expect(handle.agent.session.events().filter((e) => e.type === 'assistant/attempt')).toHaveLength(1)
    await handle.dispose()
    ctx.dispose()
  })

  /**
   * 不变式（端到端集成）：完整装配的 `Mini-Claude-Code` 能在隔离临时沙箱中，
   * 自主串联 `ws_list` -> `ws_read` -> `ws_edit` 完成对真实磁盘文件 Bug 的精准修复。
   */
  it('Mini-Claude-Code 端到端集成：自主列目录 -> 读源码 -> 修复真实 Bug 文件', async () => {
    // Arrange：创建临时沙箱目录并写入含减法 Bug 的 math.ts
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-cc-test-'))
    const mathFile = path.join(sandbox, 'math.ts')
    fs.writeFileSync(mathFile, 'export function add(a: number, b: number) { return a - b; }\n', 'utf8')
    try {
      // Act：启动完整 Mini-Claude-Code 并下达修复指令
      const app = createMiniClaudeCode({ workspaceRoot: sandbox })
      const handle = await app.createSessionAgent('fix-test')
      handle.agent.followup('请修复 math.ts 的 bug')
      await handle.agent.whenIdle()

      // Assert：直接检查真实磁盘文件内容已从 `a - b` 精准替换为 `a + b`
      const updated = fs.readFileSync(mathFile, 'utf8')
      expect(updated).toContain('return a + b')
      expect(updated).not.toContain('return a - b')
      await app.dispose()
    } finally {
      // 无论断言成败都清理临时沙箱目录，避免残留测试垃圾
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
```

<!-- END FULL-SOURCE:stage5-capstone-all -->

---

## 下一站：给 `Mini-Claude-Code` 插上可热插拔的技能与生态

恭喜你，现在你手里已经有一个能列目录、读源码、修真实 Bug、还支持随时插话和取消的 `Mini-Claude-Code` 了。接下来的真实问题是：团队里有几十份规范文档和各式各样的外部服务，不可能全都硬编码进主循环里。我们这就走进 [阶段 6：Skills、MCP 与 PTC 扩展](/stages/stage-06/01-agent-skills-progressive-disclosure)，用渐进式披露、标准协议桥接和代码编排沙箱，把它升级成可自由扩展的 `DSH-Ext Workbench`。
