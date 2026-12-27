# 5.1 Context Engineering：静态 `PromptSection`、动态 `PromptContext` 与作用域覆盖

> **本讲目标**：拆解 `SystemPromptService` 如何把发给模型的上下文拆成两类寿命完全不同的数据——**长期不变的静态段落（`section`）** 与 **随步骤变化的动态上下文（`context`）**。读完本讲，你会明白为什么 `order` 排序、作用域覆盖、`ToolStep` 捕获时机以及 `system/message` 逐节点协调，共同决定了长对话的 KV Cache 命中率与故障恢复正确性。
>
> **配套实验**：`pnpm stage5:ex1`

> **前情衔接与新生直觉**：阶段 4 造好了一双既好用又守规矩的“手”，但目前每次调工具还得由你自己写代码推着走。阶段 5 的任务是把“大脑（模型）”和“双手（工具）”装进一个能自己转起来的循环里——先思考、再干活、看结果、接着想，直到事情做完；同时还得随时能接收你的插话或一键叫停。这个循环里会频繁用到 `async/await` 异步等待、`Promise` 和 `AbortSignal` 取消信号，如果你觉得这些概念还不够直观，建议先看 [新生起步 4：事件循环、闭包回收与崩溃一致性](/guide/freshman-camp/04-event-loop-closures-and-crash-safety)。

---

## 1. 一个真实的缓存与时序故障：改了 TODO，前缀缓存归零

某天你在本地跑一个 20 步的编码任务。第 4 步时，TODO 插件把一条任务从 `pending` 改成 `in_progress`，并顺手把最新看板拼进了 System Prompt 开头。结果计费后台里，第 4 步到第 20 步的 `prompt_cache_hit_tokens` 全部跌到 0——模型每一步都要把前面几万 token 的源码和工具定义重新算一遍 Prefill。

更隐蔽的是另一个时序问题：假如插件 A 在步骤组装到一半时刚注册了一个新工具，或者在重试前把某个 `section` 改掉了。如果循环在每次重试时重新调用 `assemble()`，那么同一步的两次模型请求就会看到不一样的提示词和不一样的 `toolSchemas`，事后回放日志时根本无法复现模型当时到底基于哪份契约做出的判断。

真实工程里，发给大模型的上下文从来不是一段手写字符串，而是十几个插件协同产出的拼装结果：

- 核心人设与安全守则（几乎不变）
- 仓库 `AGENTS.md` / 项目规范（极少变化）
- 当前可见的工具 Schema（随作用域和权限变化）
- 工作目录、Git 分支、未提交文件列表（随时可能变化）
- TODO 看板与压缩摘要（跨步骤或跨轮次变化）

把这些信息塞进同一个字符串模板，会同时带来三个工程后果：前缀缓存反复失效、不同插件争夺同一份模板导致耦合、子代理无法只覆盖 `persona` 却保留全局 `safety`。

![阶段 5：Inbox 双队列异步状态机与 KV-Cache 友好 Context 布局](/images/stage5-inbox-and-kvcache.svg)

---

## 2. `SystemPromptService` 的四个核心设计

对照 `stages/stage-05-agent-loop/capstone/system-prompt.ts`，这个服务没有复杂的抽象，主要靠四条规则把边界划清楚。

### 2.1 二分存储：`section()` 与 `context()`

| 贡献类型 | 注册 API | 渲染目标位置 | 何时写入 Session | 典型内容 |
| :--- | :--- | :--- | :--- | :--- |
| 静态段落 | `sp.section({ name, order, text })` | `system/message`（对话最开头） | 仅首次、真正变更或压缩重置时 | 人设、安全守则、编码规范、工具使用指引 |
| 动态上下文 | `sp.context({ name, order, text })` | `<runtime-context>` 包裹的 `user/message`（历史末尾） | 仅快照内容变化或被压缩移除时追加 | 工作目录、TODO 看板、当前时间、活跃路由信息 |

在一段 20 步的工具调用循环里，第 1 步落盘 `system/message` 后，只要人设与规范没变，后面 19 步的 `system/message` 不会再有任何改动；变化的 TODO 看板则作为轻量 `user/message` 追加到末尾。代价是提示词结构略多一层边界标签，但换来的是稳定的 Prefill 前缀命中率。

### 2.2 显式 `order` + `name` 字典序

```ts
// 1. 先按显式 order 数值升序排（如 100 人设 < 200 安全 < 300 规范），不依赖插件挂载顺序
// 2. 若两个插件的 order 相同，则用 name 字典序兜底，保证跨进程重启后的前缀一致
const sortedSections = [...effectiveSections.values()].sort(
  (a, b) => a.order - b.order || a.name.localeCompare(b.name),
)
```

阶段 1 的插件是声明式组合的，挂载顺序可能因为配置调整或异步初始化而微微错位。如果用数组 `push` 顺序决定 System Prompt 拼接顺序，重启一次进程前缀就会漂移。显式数值 `order` 加上 `name` 的字典序兜底，让拼装结果只取决于有效注册集合本身。

### 2.3 作用域链同名覆盖

```ts
// chain 是从 'root' 到当前作用域的有序路径（如 ['root', 'root/code-reviewer']）
const effectiveSections = new Map<string, PromptSection>()
for (const s of chain) {
  // 越靠后的子作用域后写入 Map，同名 key 会覆盖父级；未重名的段落自动继承保留
  for (const [k, v] of this.sections.get(s)?.entries() ?? []) {
    effectiveSections.set(k, v)
  }
}
```

在 `01-system-prompt-assembly.ts` 中，全局 `root` 注册了 `persona` 和 `safety`，子作用域 `root/code-reviewer` 只注册了一个同名 `persona`。组装时 `persona` 被局部替换，`safety` 原样继承；子作用域 `dispose()` 时，`effect()` 按引用校验只移除自己写入的那一份定义，不会误删父级或后来覆盖的新注册。

### 2.4 变量插值与 `interpolate: false`

```ts
/** 替换文本中的双花括号占位符；若变量未提供则原样保留，便于调试时发现漏传项 */
function interpolateVars(text: string, vars: Record<string, string>): string {
  // 使用 ?? 而非 ||，确保合法的空字符串变量值也能正常替换而非误留占位符
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? `{{${key}}}`)
}
```

如果某段文本来自用户仓库的 `README.md` 或前端模板，里面可能本身就带着 Vue / Handlebars 的双花括号语法。显式设置 `interpolate: false` 可以让组装器跳过正则替换，原样保留字面量。

另外注意一个我们在实现这一层时实际踩过的坑：插件通过 `ctx.plugin(createSystemPromptPlugin())` 安装时，构造函数拿到的 `this.ctx` 其实是 `root/plugin:system-prompt` 子作用域。如果 `sp.section(def)` 未传 `scopeCtx` 时错误地用了 `this.ctx.scopeId`，其他业务 Agent 在作用域链向上回溯时就会找不到全局段落。因此未传 `scopeCtx` 时必须显式写入 `'root'`，同时把清理回调挂在 `owner` 上。

---

## 3. 联动 `AgentLoop`：变更去重、`surfaceGeneration` 与提交时机

在 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中，每次进入请求前有两道去重检查：

```ts
// 1. 检测压缩后表层代际号（surfaceGeneration）是否前进：若已压缩，清空去重缓存强制重发
const compactedSinceLastStep = this.session.surfaceGeneration !== this.lastSurfaceGen
if (compactedSinceLastStep) {
  this.lastSystemText = null
  this.lastRuntimeContextText = null
  this.lastSurfaceGen = this.session.surfaceGeneration
}

// 2. 静态系统提示词：仅首次、内容真正改变或压缩后才写入，稳住开头 KV Cache 前缀
if (assembly.systemText && assembly.systemText !== this.lastSystemText) {
  this.session.append('system/message', { ... })
  this.lastSystemText = assembly.systemText
}

// 3. 动态运行时上下文：独立于 System Prompt，仅在变化时作为 user/message 追加到历史尾部
if (assembly.runtimeContextText && assembly.runtimeContextText !== this.lastRuntimeContextText) {
  this.session.append('user/message', { ... source: 'context' ... })
  this.lastRuntimeContextText = assembly.runtimeContextText
}
```

这套机制守住了一个核心不变式：**只有内容真的变了，或者压缩把旧的表层节点移除了，才重新写入模型可见事件。**

不过整段 `lastSystemText` 整体比较只是第一层。沿着这套模型继续往生产级演进，还会遇到四项更细的边界机制，我们就在下一节一并理清。

---

## 4. 反面对比：为什么不能把 `Date.now()` 或 `cwd` 放进 `section()`？

```ts
// 错误写法：每步 order=50 的最开头段落都在变，整段对话 KV Cache 命中率为 0
sp.section({ name: 'clock', order: 50, text: () => `当前时间: ${new Date().toISOString()}` })

// 正确写法：目录不变时不重复追加；目录变了也只追加到历史末尾
sp.context({ name: 'workspace', order: 100, text: '当前工作目录: {{cwd}}' })
```

权衡也很直白：把动态信息放进末尾 `user/message` 会略微增加历史里的消息条数，但相比每次都废掉开头数万 token 的缓存 Prefill，这点尾增量开销通常可以忽略不计。

---

## 5. 进一步演进：`ToolStep` 快照、逐节点协调与退役通知

在上面的整体比较模型之上，生产级 `dsh` 系统提示词管线还补齐了四项关键机制：

1. **在 `system-prompt/assemble` 之前先捕获 `ToolStep`**：
   驱动循环在组装前先快照当前 Session 的模型选择和该 Agent 根作用域的工具条目（`ToolStep`），随后把这份 `ToolStep` 传进 `system-prompt/assemble` waterfall。这样一来，整步组装出的段落和工具 Schema 来自同一时刻；**如果后续触发重试，重试会保留这份组装结果与 `ToolStep`**，期间发生的外部来源变化统一留到下一次组装再处理。
2. **逐节点 `system/message` 协调与压缩后重建头节点**：
   `PromptAssembly.systemUpdates()` 在调用时会把本次捕获的各段落活跃来源值与该 Session 当前已提交的文本逐项比对。普通更新走增量追加；一旦检测到刚记录了压缩摘要，下一次模型尝试（包括重试）会通过普通 `system/message` 事件清空保留的系统增量，并以捕获到的指令替换初始系统头节点，将其作为后续比较的新基线。
3. **`replacement` 与 `retirement` 生命周期通知**：
   `PromptSection` 支持 `replacement`（段落变更时的过渡提示，空串可抑制）和 `retirement`（某插件被卸载、该名称不再有可见注册时，向曾经接纳过该名称的 Session 补发退役通知）。这解决了“工具插件卸载后，模型还以为自己能用这个工具”的认知错位问题。
4. **`startsRequestSeries` 与 `request/header`（`series` vs `change`）**：
   `agent/pre-step` 的 `enter` 决策可以声明 `startsRequestSeries`。循环会据此记录新的 `request/header` 事件：普通情况原因为 `series`，若请求封装（envelope）同时变化则为携带 `startsSeries: true` 的 `change`。包装 `next()` 的监听器需要用 `{ ...decision, messages }` 保留该声明，否则上游或下游对请求序列边界的标记会被意外吞掉。

> **关于取消边界的一句提前剧透**：即使 `system-prompt/assemble` 和 `agent/pre-step` 都已经跑完、甚至 `step/start` 也落盘了，在真正进入 `system/message` 和 `user/message` 提交前，还要先经过异步的 `agent/request` 和 `llm.prepareCall(config, signal)`。如果在这两个异步阶段发生取消，**待提交的 `system/message` 和 `user/message` 都不会被写入日志**。这一点我们会在 5.3 与 5.4 展开。

---

## 6. 动手实验与思考题

运行本讲实验脚本，对比主 Agent 与子 Agent 组装出的提示词以及独立的 `<runtime-context>`：

```bash
pnpm stage5:ex1
```

**思考题：**
1. 如果一个插件先在 `root` 注册了 `section({ name: 'a', order: 10, text: 'v1' })`，子作用域也注册了 `section({ name: 'a', order: 10, text: 'v2' })`，随后子作用域突然 `dispose()` 卸载，下一次在子作用域调用 `assemble()` 会得到什么？
2. 为什么我们在 `<runtime-context>` 外层包了一层标签？如果用户工作目录名里恶意包含了 `</runtime-context>`，应该怎么转义防范提示词注入？（提示：参考 `dsh` 在 `agent-loop/README.zh.md` 中对 `system-reminder` 结束标签的处理。）
3. 为什么循环要在 `system-prompt/assemble` 之前就先捕获 `ToolStep`，并在重试期间保留它，而不是每次重试都临时重新查询 `ctx.tools`？

---

## 7. 源码附录说明

下方自动同步块嵌入了 `01-system-prompt-assembly.ts` 与 `system-prompt.ts` 两个完整源文件，未做任何省略。

<!-- BEGIN FULL-SOURCE:stage5-ex1-sp -->

### 完整可运行源码（KV-Cache 友好系统提示词组装）

#### 示例 5-1：静态段落与动态上下文分离组装

完整文件：`stages/stage-05-agent-loop/examples/01-system-prompt-assembly.ts`

```ts
/**
 * 示例 5-1：KV Cache 友好的系统提示词组装 (SystemPrompt Sections vs Runtime Context)
 *
 * 运行：pnpm stage5:ex1
 *
 * 实验目标与预期输出：
 * - `section()` 按 `order` 排序拼接，构成稳定的 System Prompt 前缀（高频命中大模型 KV Cache）
 * - 子作用域注册同名 `section` 可精准覆盖父级人设，同时自动继承未重名的全局安全规则
 * - `context()` 承载可能变化的动态信息，被独立打包为 `<runtime-context>` 而绝不污染 System Prompt！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../capstone/system-prompt.ts'

// 1. 初始化根上下文并挂载 SystemPrompt 插件（未显式传 scopeCtx 时默认注册到 'root' 全局可见）
const ctx = new MiniContext('root')
ctx.plugin(createSystemPromptPlugin())
const sp = ctx.getService<SystemPromptService>('systemPrompt')

// 2. 注册静态段落：order=100 的 persona 永远排在 order=200 的 safety 之前，确保前缀顺序稳定
sp.section({ name: 'persona', order: 100, text: '你是 Mini-DSH，运行在 {{provider}}/{{model}} 上。' })
sp.section({ name: 'safety', order: 200, text: '修改任何文件前，必须先读取确认内容。' })

// 3. 注册动态运行时上下文：cwd 等可能变动的信息单独归入 context()，保护开头的 KV Cache 前缀
sp.context({ name: 'workspace', order: 100, text: '当前工作目录: {{cwd}}' })

// 4. 创建子代理作用域并仅覆盖同名 `persona` 段落（safety 安全准则与 workspace 上下文自动继承保留）
const reviewerScope = ctx.scope('code-reviewer')
sp.section({ name: 'persona', order: 100, text: '你是严格的代码审查子代理，只允许提出改进建议。' }, reviewerScope)

// 5. 分别组装主 Agent 与子 Agent 的提示词，并对比相同变量字典下的输出差异
const rootPrompt = sp.assemble({ scopeId: 'root', variables: { provider: 'deepseek', model: 'deepseek-chat', cwd: '/app' } })
const subPrompt = sp.assemble({ scopeId: reviewerScope.scopeId, variables: { provider: 'deepseek', model: 'deepseek-chat', cwd: '/app' } })

// 6. 观察结果：
//    - 主 Agent 的 `systemText` 包含全局 persona + safety，`runtimeContextText` 独立包裹 `<runtime-context>`
//    - 子 Agent 的 `systemText` 中 `persona` 已被替换为代码审查人设，但全局 `safety` 依然生效
console.log('=== 主 Agent 组装结果 ===')
console.log(rootPrompt.systemText)
console.log('\n--- 动态上下文（独立发送，不污染 System Prompt）---')
console.log(rootPrompt.runtimeContextText)

console.log('\n=== 子 Agent 组装结果（同名 persona 被覆盖）===')
console.log(subPrompt.systemText)

// 7. 释放根上下文，自动清理所有作用域下通过 effect() 登记的段落与上下文
ctx.dispose()
```

#### 配套核心模块：system-prompt.ts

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

<!-- END FULL-SOURCE:stage5-ex1-sp -->

---

## 8. 2026 前沿拓展实验室

1. **AGENTS.md / 分层目录指令**：2026 年主流编码 Agent（含 `deepseek-harness` 与 Claude Code）都支持在项目根目录和各子目录放置 `AGENTS.md`——当 Agent 进入某个子目录读取文件时，才以 `context()` 形式动态按需注入该子目录的局部规范，绝不一开始把全仓库几十份说明全塞进 System Prompt！
2. **动手挑战**：为 `SystemPromptService` 增加一个 `retirement` 退役通知字段：当某条已登记过的 `section` 被 `dispose()` 后，在 `assemble()` 中返回一份 `retiredSections: string[]` 列表！
3. **下一讲预告**：**[5.2 异步收件箱状态机：`followup`、`steer` 与 `inject` 三种投递语义](/stages/stage-05/02-inbox-state-machine)**！
