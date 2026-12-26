# 5.1 Context Engineering：静态 `PromptSection`、动态 `PromptContext` 与作用域覆盖

> **本讲目标**：正式踏入 2026 年 AI Agent 工程的最高频核心词——**Context Engineering（上下文工程）**。读完本讲，你将掌握 `SystemPromptService` 如何把提示词拆分成**保护 KV Cache 的静态段落（`section`）** 与 **按需追加的动态上下文（`context`）**，学会用 `order` 稳定排序、用作用域链精准覆盖同名段落，以及用 `system-prompt/assemble` waterfall 保留最后一道扩展口。
>
> **配套实验**：`pnpm stage5:ex1`

---

## 1. 从 Prompt Engineering 到 Context Engineering：2026 年的分水岭

在 2023 年，大家谈论的大多是 **Prompt Engineering**——怎么把一段字符串写得更有说服力（“深呼吸”、“逐步思考”、“奖励你 200 美元”）。

但在 2026 年的真实工程系统中，发给大模型的早已不是一段静态文本，而是由 **十几个独立插件共同拼装出来的一份动态信息流**：
- 核心人设与安全守则（几乎永不变）
- 仓库 `AGENTS.md` / 项目规范（极少变化）
- 当前可用工具 Schema（随权限过滤变化）
- 当前工作目录、Git 分支、未提交文件列表（随时可能变）
- TODO 任务看板（每 2 步就会变一次！）
- 历史压缩摘要与 `Spill` 溢写提示（跨轮次变化）

**如果把这些东西胡乱拼成一个大字符串塞在 System Prompt 里，你会立刻同时撞上 3 个灾难：**
1. **KV Cache 彻底崩溃**：TODO 看板改了一个状态，第 0 号 `system/message` 就变了 → 整段历史缓存命中率归零（回顾阶段 0.3！）；
2. **职责严重耦合**：TODO 插件、目录插件、子代理插件全都要去修改主循环的提示词模板字符串，一改就冲突；
3. **子代理无法局部定制**：代码审查子代理想换一套“只读审查员”人设，却不想丢掉全局的安全守则——字符串模板根本做不到精准覆盖！

![阶段 5：Inbox 双队列异步状态机与 KV-Cache 友好 Context 布局](/images/stage5-inbox-and-kvcache.svg)

---

## 2. 拆解 `SystemPromptService` 的 4 大优雅设计

打开 `stages/stage-05-agent-loop/capstone/system-prompt.ts`：

### 2.1 严格二分：`section()` vs `context()`

| 贡献类型 | 注册 API | 渲染目标位置 | 何时写入 Session | 典型内容 |
| :--- | :--- | :--- | :--- | :--- |
| **静态段落** | `sp.section({ name, order, text })` | `system/message`（最开头前缀） | 仅首次或真正改变时 | 人设、安全守则、编码规范、工具使用指引 |
| **动态上下文** | `sp.context({ name, order, text })` | `<runtime-context>` 包裹的 `user/message`（末尾） | **仅内容变化时追加！** | 当前工作目录、TODO 看板、当前时间、活跃路由信息 |

**请体会这两条规则的协同威力**：
在一段长达 20 步的工具调用循环里，第 1 步写下 `system/message` 后，只要人设与规范没变，后面 **19 步** 的 `system/message` 永远纹丝不动；而随时变化的 TODO 看板只会作为轻量 `user/message` 追加在最末尾——**Prefix Cache 命中率稳稳维持在 85%～95%！**

### 2.2 `order` 数值 + `name` 字典序：打造 100% 确定性拼接顺序

```ts
// 1. 先按显式 order 数值升序排（如 100 人设 < 200 安全 < 300 规范），绝不依赖插件挂载顺序
// 2. 若两个插件的 order 相同，则用 name 字典序兜底，保证跨进程重启后的前缀 100% 一致
const sortedSections = [...effectiveSections.values()].sort(
  (a, b) => a.order - b.order || a.name.localeCompare(b.name),
)
```

为什么不能只靠“插件挂载顺序”决定段落顺序？
因为阶段 1 的插件是**乱序声明式激活**的！如果两次启动顺序差了一点点，拼出来的 System Prompt 顺序就会变，**缓存前缀瞬间失配**！用显式 `order` 数值（例如 `100` 人设、`200` 安全、`300` 规范）加 `name` 字典序兜底，**从数学上保证了无论插件怎么乱序挂载，拼出来的提示词永远比特级一致！**

### 2.3 作用域链同名覆盖：优雅的子代理定制

```ts
// chain 是从 'root' 到当前作用域的有序路径（如 ['root', 'root/code-reviewer']）
const effectiveSections = new Map<string, PromptSection>()
for (const s of chain) {
  // 越靠后的子作用域后写入 Map，同名 key 会精准覆盖父级；未重名的段落自动继承保留
  for (const [k, v] of this.sections.get(s)?.entries() ?? []) {
    effectiveSections.set(k, v)
  }
}
```

看看 `01-system-prompt-assembly.ts` 里的实战效果：
- 全局 `root` 注册了 `persona`（`"你是 Mini-DSH..."`）和 `safety`（`"修改文件前必须先读..."`）；
- 子作用域 `root/code-reviewer` 只需要再注册一个同名 **`persona`**（`"你是严格的代码审查子代理..."`）；
- 组装时，**`persona` 被精准替换为审查员人设，而 `safety` 安全守则自动继承保留！** 子作用域销毁时，`effect()` 自动清理覆盖，零残留污染！

### 2.4 变量插值与 `interpolate: false` 安全逃生阀

```ts
/** 替换文本中的双花括号占位符；若变量未提供则原样保留，便于调试时一眼发现漏传项 */
function interpolateVars(text: string, vars: Record<string, string>): string {
  // 使用 ?? 而非 ||，确保合法的空字符串变量值也能正常替换而非误留占位符
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? `{{${key}}}`)
}
```

如果某段文本来自用户仓库里的 `README.md` 或模板源码，里面正好包含字面量双花括号（例如 Vue/Handlebars 语法），**务必设置 `interpolate: false`** 原样保留字面量，防止被误替换！

---

## 3. 联动 `AgentLoop`：只有内容真的变了才追加！

在 `stages/stage-05-agent-loop/capstone/agent-loop.ts` 中，每次 `step/start` 后都有两道“防重复护栏”：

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

**三者（`SystemPromptService` + `surfaceGeneration` + `last*Text` 去重）严丝合缝咬合在一起**，这就是工业级 Context Engineering 的典范！

---

## 4. 反面踩坑对比：为什么不能把 `cwd` 或 `Date.now()` 塞进 `section()`？

```ts
// ❌ 反面教材：
sp.section({ name: 'clock', order: 50, text: () => `当前时间: ${new Date().toISOString()}` })
// 后果：每一步 order=50 的最开头段落都变了 -> 整个会话每一轮 KV Cache 0% 命中！

// ✅ 正确做法：
sp.context({ name: 'workspace', order: 100, text: '当前工作目录: {{cwd}}' })
// 目录不变时不重复追加；目录变了也只追加到历史最末尾，前面的大段缓存 100% 命中！
```

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/subsystems/system-prompt.zh.md` 与 `packages/core/system-prompt/src/admission.ts`：
- 官方为常用段落集中管理了 `PromptSectionOrderName` 与 `PromptContextOrderName` 常量（避免不同插件自己乱拍数字撞车！）；
- 官方支持 `replacement`（变更过渡通知）与 `retirement`（某插件被卸载后向曾经见过该段落的会话补发一条“此能力已退役”通知！）——真正做到了插件生命周期与模型认知状态严格同步！
- 每次组装同样会携带可见的 `toolSchemas` 并经由 `system-prompt/assemble` waterfall 供插件最后微调。

---

## 6. 动手实验与思考题

运行本讲实验脚本，亲眼看主 Agent 与子 Agent 组装出的差异化提示词与独立 `<runtime-context>`：

```bash
pnpm stage5:ex1
```

**思考题：**
1. 如果一个插件先在 `root` 注册了 `section({ name: 'a', order: 10, text: 'v1' })`，后来子作用域也注册了 `section({ name: 'a', order: 10, text: 'v2' })`，此时子作用域突然 `dispose()` 卸载了，下一次在子作用域调用 `assemble()` 会得到什么？
2. 为什么我们在 `<runtime-context>` 包装外层加上了尖括号标签？在真实产品里如果用户目录名里恶意包含了 `</runtime-context>`（提示词注入！），你会怎么防？（提示：参考 `dsh` 在 `agent-loop/README.zh.md` 中对 `system-reminder` 结束标签的转义处理！）
3. 为什么 `assemble()` 里顺手把 `toolSchemas` 也一起返回了，而不是等调用 `llm.stream()` 时再去临时查 `ctx.tools.listSchemas()`？

---

## 7. 源码附录说明

下方自动同步块完整嵌入了 `01-system-prompt-assembly.ts` 与 `system-prompt.ts` 两个完整源文件，零省略可直接跟着敲运行。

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
