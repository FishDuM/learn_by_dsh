# 12.4 实战指南：零内核修改打造全栈第三方插件 `code-review-plugin`

读完上一节的扩展点全景图，你手里已经有了地图。现在，我们卷起袖子真正造一辆全栈功能车出来。

在这一节里，我们要从零编写 `stages/stage-12-unified-dsh-and-extensions/capstone/plugins/code-review-plugin.ts` 中的 `createCodeReviewPlugin()`。整个过程有一条铁律：**不修改 Stage 1–11 的任何一行内核源码，也不修改 `unified-runtime.ts` 的装配逻辑**。仅仅通过 `dsh.useExtension(createCodeReviewPlugin())` 这一行挂载调用，我们就要让 `my-dsh` 同时长出六项完整能力：

1. 一个可供大模型主动调用的 `record_review_finding` 工具；
2. 一段固定序号注入系统提示词的“代码审查准则”；
3. 一个实时折叠事件流的自定义 `code-review-summary` 会话投影；
4. 一个挂载到 Web Studio `studio.panels` 插槽的 `review-findings-panel` 面板；
5. 一个可供前端/桌面/SDK 查询的 `review.listFindings` Typert RPC lookup；
6. 一条手动触发的 `/review` 斜杠命令，外加一个响应 GitHub `pull_request` 事件的 Webhook 处理器。

你甚至可以把这一节当成今后自己开发任何 `my-dsh` 第三方插件的“标准配方卡”。

## 先设计插件的数据模型与私有状态

动手接线之前，先用 20 秒把领域数据结构想清楚。每一条代码审查发现（`ReviewFinding`）包含 7 个字段：`id`、`file`、`line`、`severity`（`'info' | 'warning' | 'critical'`）、`summary`、`source`（记录它究竟来自 `'tool'`、`'webhook'` 还是 `'slash-command'`）和 `timestamp`。

而折叠后的统计视图 `CodeReviewSummaryState` 只有 4 个只读数字/枚举字段：`totalEventsScanned`、`reviewMentions`、`totalFindings` 和 `lastSeverity`。

最关键的设计决定在存储位置：**不要去内核的 `Session` 或 `MiniContext` 上挂什么私有属性**。我们在 `apply(ctx)` 闭包里维护一个私有数组 `const findings: ReviewFinding[] = []` 和一个自增序号 `let findingSeq = 0`，并封装一个统一的内部辅助函数 `pushFinding()`。以后无论哪条入口（工具、斜杠命令、Webhook）发现了问题，都只通过 `pushFinding()` 写入；对外读取时，一律返回 `findings.slice()` 浅拷贝，彻底杜绝外部误改内部状态。

## 依赖声明：一眼看清插件碰了哪些服务

在 `createCodeReviewPlugin(options)` 返回的 `PluginDefinition` 里，我们先通过 `inject` 精确声明需要的 7 个服务键名：

- `tools`（Stage 4）
- `systemPrompt`（Stage 5）
- `sessionProjections`（Stage 9）
- `slots`（Stage 11）
- `typertRegistry`（Stage 11）
- `webhookRuntime`（Stage 11）
- `slashCommands`（Stage 12）

如果你仔细数一下，这里没有申请 `persistence`、`shell`、`sandbox` 或 `llm`。这就叫克制：插件只拿它真正需要的最小服务集合，绝不越界伸手。

## 六步接线：逐个打通全部官方扩展点

下面我们按照从“模型侧”到“状态侧”再到“入口侧”的顺序，把六大扩展点一一接好，并且每接一条，立刻补上 `ctx.effect()` 回收钩子。

### 第 1 步：向 `ToolRegistry` 注册 `record_review_finding`

我们用 Stage 4 的 `defineTool()` 声明工具名称、描述、JSON 参数 Schema（`file`、`line`、`severity` 枚举与 `summary`）。注意这里把 `isConcurrencySafe` 设为 `false`，因为每次执行都会向 `findings` 数组写入新记录，属于有副作用工具——这样既能避免并发批次乱序，也能自动受到 Stage 10 `PlanModeController` 的只读保护（回顾第 1 节，`record_review_finding` 就在 `PLAN_MODE_MUTATING_TOOLS` 集合里）。

执行完成后，工具返回 `{ ok: true, finding: saved, totalFindings: findings.length }`，并把返回的 `disposeTool` 交给 `ctx.effect(() => disposeTool())`。

### 第 2 步：向 `SystemPromptService` 注入代码审查准则

光有工具还不够，大模型得知道“什么时候该用它、用之前该先看什么”。我们向 `systemPrompt` 注册一个名为 `'code-review-rubric'` 的静态段落，序号选在 `order: 250`——它排在核心身份（`order: 10`）和 Plan 模式策略（`order: 50`）之后，既不破坏最前缀的内核缓存，又能稳定地告诉模型：

1. 优先排查安全边界（凭据泄露、路径穿越、未校验输入）；
2. 关注异步取消、资源释放（`dispose`）与错误收敛是否完整；
3. 每发现一处问题，必须调用 `record_review_finding` 记录文件、行号、严重级别与修复建议。

同样，把 `disposeSection` 注册进 `ctx.effect(() => disposeSection())`。

### 第 3 步：向 `SessionProjectionRegistry` 注册 `code-review-summary` 投影

接下来，我们给 Stage 9 的投影注册中心增加一个自定义投影键 `'code-review-summary'`，`stateVersion: 1`，并声明 `wire: { view: 'code-review', summary: true }`。它的 `init()` 返回全零初始态，`apply(state, event)` 则逐条扫描事件载荷：

- `totalEventsScanned` 加 1；
- 如果事件 JSON 文本匹配 `/review|审查|record_review_finding/i`，则 `reviewMentions` 加 1；
- 同时读取当前 `findings` 的最新条数与最后一条严重级别。

别忘了 `ctx.effect(() => projectionHandle.dispose())`。当插件卸载时，这个投影键也会干干净净地从投影中心移除。

> [!NOTE]
> 这也正好解释了我们在 `12.2` 节观察到的现象：`apply(state, event)` 只在**有新的会话持久事件到达**时被触发。在 `pnpm stage12:capstone` 演示中，第 3 轮对话调用了 `record_review_finding` 工具，所以快照里 `totalFindings` 正确折叠出了 `1`、`totalEventsScanned: 12`、`reviewMentions: 4`、`lastSeverity: 'warning'`；紧接着演示脚本直接调用了 `/review` 命令和 GitHub Webhook，这两者直接写入了插件内存数组 `findings`，所以 `Typert review.listFindings` 立刻变成 `3` 条，而尚未收到新会话事件的投影快照仍停留在 `1`。理解了这个因果关系，你就真正吃透了事件驱动架构的边界！

### 第 4 步：向 `SlotRegistry` 贡献 `review-findings-panel` 面板

为了让 Web Studio 和未来可能接入的桌面端能展示审查结果，我们向内核预先声明好的 `'studio.panels'` 插槽贡献一个条目：

- `id: 'review-findings-panel'`
- `ownerPlugin: pluginName`
- `scope: 'root'`
- `priority: 100`
- `value` 包含 `panelId`、`title: '代码审查发现'` 以及两个只读方法 `getFindings: () => findings.slice()` 和 `getCount: () => findings.length`。

然后补上 `ctx.effect(() => disposeSlot())`。因为我们遵循的是声明式插槽契约，Web Studio 右侧的“插槽与投影快照”面板立刻就能自动发现这个新面板，内核一行 UI 代码都不用改。

### 第 5 步：向 `TypertRegistry` 声明并实现 `review.listFindings`

前端或 SDK 想要拉取全部审查发现列表怎么办？我们在 `typertRegistry` 上分两步走：

1. 调用 `typertRegistry.declareLookup({ name: 'review.listFindings', wireKey: 'review.listFindings', description: '...' })` 声明契约；
2. 调用 `typertRegistry.registerResolver('review.listFindings', () => findings.slice())` 注册实现，并把 `disposeResolver` 交给 `ctx.effect()`。

如此一来，远程客户端只要按契约名称发起查询，就能拿到类型安全、且不会泄露内部引用的发现列表副本。而当插件被卸载时，resolver 会立刻注销，declaration 则按协议约定稳稳保留。

### 第 6 步：同时接入 `/review` 斜杠命令与 GitHub PR Webhook

最后一步，我们把“人主动触发”和“外部事件自动触发”两个入口一并接通：

- **斜杠命令 `/review`**：通过 `slashCommands.register('review', (args, runtimeCtx) => ...)` 注册。当用户输入 `/review src/auth.ts` 时，命令默认把 `target` 作为目标文件写入一条 `source: 'slash-command'` 的记录，并顺手调用 `runtimeCtx.trace('stage-12-extension', 'slash-review', ...)` 在全链路 Trace 里留下一条可观测足迹，最后返回包含 `handled: true` 与当前累计条数的友好回复。
- **GitHub PR Webhook**：通过 ``webhooks.register({ id: `${pluginName}:github-pr`, provider: 'github', event: 'pull_request', handler: async (delivery) => ... })`` 注册。每当收到 GitHub 的 PR 推送（比如 `number: 42, title: 'feat: unify dsh runtime'`），处理器就提取 PR 编号与标题，自动记入一条 `file: 'PR#42'`、`source: 'webhook'` 的审查记录。

两者的清理函数都分别放进 `ctx.effect()`：其中 `disposeWebhook()` 返回的是 Promise，我们在 `ctx.effect(() => { void disposeWebhook() })` 里做干净调用。

## 一键验证：看看 `pnpm stage12:capstone` 的真实战绩

把 `createCodeReviewPlugin()` 写完后，你只需在 `demo.ts` 或 `cli.ts` 里加一行 `dsh.useExtension(createCodeReviewPlugin())`（或者在命令行传入 `--with-review-plugin`），整套全栈审查工作流就立刻活了过来。运行 `pnpm stage12:capstone` 后，第 4 阶段会打印出这些真实数据：

- 模型在审查对话中主动调用 `record_review_finding`，写入 **1 条 `warning` 级发现**；
- 执行 `/review src/auth.ts` 后，累计发现变为 **2 条**；
- 派发 GitHub `pull_request` Webhook（PR#42）后，`Typert review.listFindings` 返回 **3 条**；
- `Slot studio.panels` 解析出 **1 个面板**；
- `Projection code-review-summary` 折叠出 `{ totalEventsScanned: 12, reviewMentions: 4, totalFindings: 1, lastSeverity: 'warning' }`。

从工具、提示词、投影，到 UI 插槽、Typert lookup，再到斜杠命令与 Webhook——**6 个扩展点全部打通，内核修改行数严格等于 0**。

## 动手实验与思考题

**动手实验 1：用 `--with-review-plugin` 启动带审查能力的完整工作台**
在终端运行：

```bash
pnpm dsh --web --with-review-plugin --port 4322
```

打开浏览器 `http://127.0.0.1:4322`，输入“请 review 当前变更并记录审查发现”，观察右侧“插槽与投影快照”面板里是否同时出现了 `review-findings-panel`、`code-review-summary` 以及 `/review` 命令。

**动手实验 2：验证卸载无残留与 Plan 模式联动**
运行 `pnpm test stages/stage-12-unified-dsh-and-extensions/capstone/unified-dsh.test.ts`，重点阅读第 6–9 条和第 12 条用例，看看测试是如何逐个断言 6 大扩展点、并在 `disposePlugin()` 后确认零残留的。

**思考题：**
1. 如果你把 `code-review-plugin` 里的 `record_review_finding` 工具的 `isConcurrencySafe` 改成 `true`，可能会在多发现并发写入或 Plan 模式下带来什么隐患？
2. 为什么 `/review` 命令里我们把 `runtimeCtx.trace(...)` 传进了处理器回调，而不是让插件直接去 `import` 一个全局日志数组？这体现了什么架构原则？
3. 假设你想把 `code-review-plugin` 升级为“真正的 PR 自动审查机器人”：收到 GitHub PR Webhook 后，不只是记一条 `info` 摘要，而是真正把 diff 喂给 `AgentLoop` 并让它调用 `ts_diagnostics` 检查类型错误。你会如何修改 `webhook` 处理器？

<!-- BEGIN FULL-SOURCE:stage12-ex4-plugin -->

### 完整可运行源码（全栈第三方代码审查插件）

#### 示例 12-4：实时挂载与干净卸载 code-review-plugin

完整文件：`stages/stage-12-unified-dsh-and-extensions/examples/04-custom-plugin-live.ts`

```ts
/**
 * 示例 04：快速编写并热挂载你自己的自定义插件（仅需 ~25 行代码）
 */

import type { PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SlashCommandRegistry } from '../capstone/unified-runtime.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

function createWordCountPlugin(): PluginDefinition {
  return {
    name: 'word-count-plugin',
    inject: ['tools', 'slashCommands'],
    apply(ctx) {
      const tools = ctx.getService<ToolRegistry>('tools')
      const slashCommands = ctx.getService<SlashCommandRegistry>('slashCommands')

      tools.register(
        defineTool<{ text: string }>({
          name: 'count_words',
          description: '统计一段文本的字符数与单词数',
          parameters: {
            text: { type: 'string', required: true },
          },
          isConcurrencySafe: true,
          async execute(args) {
            const words = args.text.trim().split(/\s+/).filter(Boolean).length
            return { chars: args.text.length, words }
          },
        }),
      )

      const disposeCmd = slashCommands.register('wc', (args) => {
        const words = args.trim().split(/\s+/).filter(Boolean).length
        return `字符数: ${args.length} | 单词数: ${words}`
      })
      ctx.effect(() => disposeCmd())
    },
  }
}

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({ profile: 'cli', sessionId: 'example-04-custom-plugin' })
  try {
    dsh.useExtension(createWordCountPlugin())
    const cmdRes = await dsh.executeSlashCommand('/wc hello unified deepseek harness')
    console.log(cmdRes.output)
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 完整插件源码：plugins/code-review-plugin.ts

完整文件：`stages/stage-12-unified-dsh-and-extensions/capstone/plugins/code-review-plugin.ts`

```ts
/**
 * 阶段 12 大作业：零内核修改全栈第三方插件（code-review-plugin.ts）
 *
 * 本插件演示如何在完全不修改 Stage 1–11 任何核心源码的前提下，
 * 同时通过 **6 个官方扩展点** 把完整的“代码审查工作流”无缝接入 `my-dsh`：
 *
 * 1. Stage 4 `ToolRegistry`: 注册 `record_review_finding` 结构化审查记录工具；
 * 2. Stage 5 `SystemPromptService`: 注入静态代码审查评分准则段落（rubric，order: 250）；
 * 3. Stage 9 `SessionProjectionRegistry`: 注册自定义 `code-review-summary` 投影；
 * 4. Stage 11 `SlotRegistry`: 向 `studio.panels` 插槽贡献 `review-findings-panel` 面板；
 * 5. Stage 11 `TypertRegistry`: 声明并实现 `review.listFindings` lookup；
 * 6. Stage 11 `WebhookRuntime` + `SlashCommandRegistry`: 注册 `/review` 斜杠命令与 GitHub PR Webhook 规则。
 */

import type { MiniContext, PluginDefinition } from '../../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from '../../../stage-05-agent-loop/capstone/system-prompt.ts'
import type { SessionProjectionRegistry } from '../../../stage-09-boot-storage-and-wire/capstone/session-projections.ts'
import type { WebhookRuntime } from '../../../stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts'
import type { SlotRegistry } from '../../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import type { TypertRegistry } from '../../../stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts'
import type { SlashCommandRegistry } from '../unified-runtime.ts'

/** 单条代码审查发现记录 */
export interface ReviewFinding {
  readonly id: string
  readonly file: string
  readonly line: number
  readonly severity: 'info' | 'warning' | 'critical'
  readonly summary: string
  readonly source: 'tool' | 'webhook' | 'slash-command'
  readonly timestamp: number
}

/** 投影 `code-review-summary` 折叠后的统计视图 */
export interface CodeReviewSummaryState {
  readonly totalEventsScanned: number
  readonly reviewMentions: number
  readonly totalFindings: number
  readonly lastSeverity: ReviewFinding['severity'] | 'none'
}

export interface CodeReviewPluginOptions {
  /** 插件名称（默认 `'code-review-plugin'`） */
  readonly name?: string
  /** 是否在 `/review` 或 Webhook 触发时自动写入一条示例审查项（默认 `true`） */
  readonly autoRecordOnTrigger?: boolean
}

const PLUGIN_DEFAULT_NAME = 'code-review-plugin'

/**
 * 创建全栈零内核修改的第三方代码审查插件。
 */
export function createCodeReviewPlugin(options: CodeReviewPluginOptions = {}): PluginDefinition {
  const pluginName = options.name ?? PLUGIN_DEFAULT_NAME
  const autoRecord = options.autoRecordOnTrigger ?? true

  return {
    name: pluginName,
    inject: [
      'tools',
      'systemPrompt',
      'sessionProjections',
      'slots',
      'typertRegistry',
      'webhookRuntime',
      'slashCommands',
    ],
    apply(ctx: MiniContext) {
      const tools = ctx.getService<ToolRegistry>('tools')
      const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
      const projections = ctx.getService<SessionProjectionRegistry>('sessionProjections')
      const slots = ctx.getService<SlotRegistry>('slots')
      const typertRegistry = ctx.getService<TypertRegistry>('typertRegistry')
      const webhooks = ctx.getService<WebhookRuntime>('webhookRuntime')
      const slashCommands = ctx.getService<SlashCommandRegistry>('slashCommands')

      const findings: ReviewFinding[] = []
      let findingSeq = 0

      const pushFinding = (input: Omit<ReviewFinding, 'id' | 'timestamp'>): ReviewFinding => {
        const entry: ReviewFinding = {
          id: `rf_${++findingSeq}`,
          file: input.file,
          line: input.line,
          severity: input.severity,
          summary: input.summary,
          source: input.source,
          timestamp: Date.now(),
        }
        findings.push(entry)
        return entry
      }

      // ── 扩展点 1：Stage 4 ToolRegistry 注册 `record_review_finding` 工具 ──
      const disposeTool = tools.register(
        defineTool<{
          file: string
          line: number
          severity: 'info' | 'warning' | 'critical'
          summary: string
        }>({
          name: 'record_review_finding',
          description: '记录一条结构化的代码审查发现（包含文件、行号、严重级别与建议摘要）',
          parameters: {
            file: { type: 'string', description: '文件路径', required: true },
            line: { type: 'integer', description: '行号（1-based）', required: true },
            severity: {
              type: 'string',
              enum: ['info', 'warning', 'critical'],
              description: '严重级别',
              required: true,
            },
            summary: { type: 'string', description: '审查发现描述', required: true },
          },
          isConcurrencySafe: false,
          async execute(args) {
            const saved = pushFinding({
              file: args.file,
              line: args.line,
              severity: args.severity,
              summary: args.summary,
              source: 'tool',
            })
            return { ok: true, finding: saved, totalFindings: findings.length }
          },
        }),
      )
      ctx.effect(() => disposeTool())

      // ── 扩展点 2：Stage 5 SystemPromptService 注入静态代码审查准则段落 ──
      const disposeSection = systemPrompt.section({
        name: 'code-review-rubric',
        order: 250,
        text: [
          '### 代码审查准则（由 code-review-plugin 注入）',
          '1. 优先排查安全边界（凭据泄露、路径穿越、未校验输入）。',
          '2. 关注异步取消、资源释放（dispose）与错误收敛是否完整。',
          '3. 每发现一处问题，必须调用 `record_review_finding` 记录文件、行号、严重级别与修复建议。',
        ].join('\n'),
      })
      ctx.effect(() => disposeSection())

      // ── 扩展点 3：Stage 9 SessionProjectionRegistry 注册自定义投影 ──
      const projectionHandle = projections.register<'code-review-summary', CodeReviewSummaryState>({
        key: 'code-review-summary',
        stateVersion: 1,
        init: () => ({
          totalEventsScanned: 0,
          reviewMentions: 0,
          totalFindings: 0,
          lastSeverity: 'none',
        }),
        apply: (state, event) => {
          const text = JSON.stringify(event.data ?? {})
          const mentioned = /review|审查|record_review_finding/i.test(text)
          const latestSeverity = findings.at(-1)?.severity ?? state.lastSeverity
          return {
            totalEventsScanned: state.totalEventsScanned + 1,
            reviewMentions: state.reviewMentions + (mentioned ? 1 : 0),
            totalFindings: findings.length,
            lastSeverity: latestSeverity,
          }
        },
        wire: { view: 'code-review', summary: true },
      })
      ctx.effect(() => projectionHandle.dispose())

      // ── 扩展点 4：Stage 11 SlotRegistry 贡献 `review-findings-panel` 面板 ──
      const disposeSlot = slots.contribute({
        id: 'review-findings-panel',
        slotId: 'studio.panels',
        ownerPlugin: pluginName,
        scope: 'root',
        priority: 100,
        value: {
          panelId: 'review-findings-panel',
          title: '代码审查发现',
          getFindings: () => findings.slice(),
          getCount: () => findings.length,
        },
      })
      ctx.effect(() => disposeSlot())

      // ── 扩展点 5：Stage 11 TypertRegistry 声明并实现 `review.listFindings` lookup ──
      typertRegistry.declareLookup({
        name: 'review.listFindings',
        wireKey: 'review.listFindings',
        description: '返回当前会话中由 code-review-plugin 收集的全部代码审查发现',
      })
      const disposeResolver = typertRegistry.registerResolver('review.listFindings', () => findings.slice())
      ctx.effect(() => disposeResolver())

      // ── 扩展点 6a：SlashCommandRegistry 注册 `/review` 命令 ──
      const disposeSlash = slashCommands.register('review', (args, runtimeCtx) => {
        const target = args || 'workspace'
        let recorded: ReviewFinding | undefined
        if (autoRecord) {
          recorded = pushFinding({
            file: target,
            line: 1,
            severity: 'info',
            summary: `已通过 /review 触发对 ${target} 的审查（当前共 ${findings.length + 1} 条）`,
            source: 'slash-command',
          })
        }
        runtimeCtx.trace('stage-12-extension', 'slash-review', `执行 /review ${target}`, {
          totalFindings: findings.length,
        })
        return {
          handled: true,
          command: '/review',
          output: `代码审查命令已受理：目标="${target}"，当前累计发现 ${findings.length} 条。`,
          data: { target, finding: recorded, totalFindings: findings.length },
        }
      })
      ctx.effect(() => disposeSlash())

      // ── 扩展点 6b：Stage 11 WebhookRuntime 注册 GitHub PR webhook 处理器 ──
      const disposeWebhook = webhooks.register({
        id: `${pluginName}:github-pr`,
        provider: 'github',
        event: 'pull_request',
        handler: async (delivery) => {
          const payload = (delivery.payload ?? {}) as {
            action?: string
            pull_request?: { number?: number; title?: string }
          }
          const prNumber = payload.pull_request?.number ?? 0
          const title = payload.pull_request?.title ?? 'Untitled PR'
          pushFinding({
            file: `PR#${prNumber}`,
            line: 1,
            severity: 'info',
            summary: `收到 GitHub PR (${payload.action ?? 'opened'}): ${title}`,
            source: 'webhook',
          })
        },
      })
      ctx.effect(() => {
        void disposeWebhook()
      })
    },
  }
}
```

<!-- END FULL-SOURCE:stage12-ex4-plugin -->

---

## 前沿拓展

今天你亲手写出的 `code-review-plugin`，其实已经和工业级研发平台里的 AI Code Review 扩展非常神似。无论是 GitHub 上的自动 PR 评审机器人，还是 IDE 侧边栏里的实时审查插件，底层都可以拆解为同样的三件套：**输入触发器（Webhook / Slash Command）+ 规则与工具（SystemPrompt + ToolRegistry + LSP）+ 结果投影与呈现（Projection + UI Slot + RPC）**。

在团队真实落地这类插件时，通常还会进一步补齐两块拼图：第一是 **Webhook 签名验签与幂等去重**（我们在 Stage 11 的 `WebhookRuntime` 已经打好了 HMAC 校验基础，防止伪造请求或网络重试导致重复评论）；第二是 **持久化插件状态**——如果审查插件不只是内存演示，而是需要跨进程重启保留历史审查记录，可以把 `findings` 改造成完全由会话事件驱动的追加日志，或者接入独立数据库，让 `Typert` 与 `SessionProjection` 永远保持 100% 强一致。
