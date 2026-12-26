# 12.3 扩展点全景与插件契约：不改一行内核代码，也能无限生长

如果你把前两节读通了，可能会产生一个非常自然的疑问：“现在 `my-dsh` 已经把 30 个服务都装好了，那如果下周老板或者实验室师兄让我加一个全新的功能——比如自动化代码审查、安全合规扫描，或者接入公司内部的工单系统——我是不是又要去改 `unified-runtime.ts`？”

答案是：**完全不用**。

一个优秀的内核和一个只能交差一次的课程大作业，最本质的分水岭就在这里：大作业每加一个新功能都要把核心文件剖开重缝；而真正为长期演进设计的宿主内核，会事先把所有“将来一定会变化的地方”抽象成清晰的**扩展点（Extension Points）**，并且和插件之间签下严格的契约。内核只负责稳定地守住底座和契约，插件则像乐高积木一样自由插拔——插上去立刻获得全栈能力，拔下来不留半点垃圾。

![Stage 12 扩展点架构与插件契约](/images/stage12-extension-architecture.svg)

## 九大扩展点速查：什么时候该用哪一个？

在 `my-dsh` 的统一运行时里，从底层模型推理到最上层人类交互，一共有 **9 类**常用扩展能力。初学者最容易犯的错是“手里只有一把锤子，看什么都像钉子”——比如把本该写成工具的逻辑硬塞进系统提示词，或者把本该由 Webhook 触发的外部事件写成斜杠命令。下面这张“选型对照表”就是为你准备的导航仪：

| 扩展点 | 所在层级与服务名 | 适用场景（什么时候用它？） | 不适合干什么 |
| :--- | :--- | :--- | :--- |
| **工具注册** | Stage 4 `ToolRegistry` (`tools`) | 让大模型主动决定何时调用的结构化动作（查诊断、改文件、记录审查发现） | 纯静态规则文本、不需要模型参与的 UI 按钮 |
| **提示词段落** | Stage 5 `SystemPromptService` (`systemPrompt`) | 注入稳定角色约束、评分准则、安全红线（按固定 `order` 排序保护 KV-Cache） | 动辄几万字的临时手册（应改用 Skills 渐进披露） |
| **会话投影** | Stage 9 `SessionProjectionRegistry` (`sessionProjections`) | 把不可变事件流纯函数折叠为统计摘要、审查看板等只读派生状态 | 产生网络请求或写文件的副作用操作 |
| **UI 插槽** | Stage 11 `SlotRegistry` (`slots`) | 向 Web Studio 声明区域（如 `studio.panels`、`studio.header`）贡献面板或状态组件 | 直接操作 DOM 篡改其它插件的面板 |
| **Typert RPC** | Stage 11 `TypertRegistry` (`typertRegistry`) | 向前端、桌面端或 SDK 暴露类型安全的远程查询（`declareLookup` + `registerResolver`） | 绕过审批机制偷偷执行高危本地命令 |
| **Webhook 规则** | Stage 11 `WebhookRuntime` (`webhookRuntime`) | 响应来自 GitHub PR、CI 流水线、工单系统等外部世界的异步事件推送 | 需要人类在输入框手动敲入的快捷指令 |
| **斜杠命令** | Stage 12 `SlashCommandRegistry` (`slashCommands`) | 提供给用户直接触发的确定性快捷动作（如 `/plan`、`/review`、`/wc`） | 复杂多步自主推理（应交给 `AgentLoop`） |
| **Skills 技能** | Stage 6 `SkillRegistry` (`skills`) | 渐进式披露长篇领域 SOP 或操作手册，平时只暴露标题与摘要，按需加载正文 | 每次对话都必须强制生效的底层安全规则 |
| **MCP 桥接** | Stage 6 `McpClientManager` (`mcp`) | 接入外部独立进程或远端服务提供的工具集（隔离崩溃与语言栈差异） | 极高频、强依赖宿主内存对象的小工具 |

你看，这九个扩展点正好把“**模型想怎么做事**（Tool / Prompt / Skill / MCP）”、“**状态怎么衍生与展示**（Projection / Slot / Typert）”以及“**外界怎么唤醒系统**（SlashCommand / Webhook）”三个正交维度严丝合缝地覆盖掉了。

## 好插件的铁律：隔离、声明式依赖与“走的时候把灯关掉”

理解了有哪些扩展点之后，下一步是学会写一个**守规矩的插件**。在 `MiniContext` 的契约体系里，一个高质量插件至少要满足四条简单好记的原则：

### 1. 用 `inject` 显式声明依赖，拒绝“全局暗度陈仓”

在 `PluginDefinition` 中，插件应当通过 `inject` 配列出自己需要用到的服务键名，例如：

```ts
export function createWordCountPlugin(): PluginDefinition {
  return {
    name: 'word-count-plugin',
    inject: ['tools', 'slashCommands'],
    apply(ctx) {
      const tools = ctx.getService<ToolRegistry>('tools')
      const slashCommands = ctx.getService<SlashCommandRegistry>('slashCommands')
      // ...
    },
  }
}
```

这样做有两个直接好处：第一，读代码的人看一眼文件头就知道这个插件碰了内核的哪几块能力；第二，宿主能在启动或测试时校验依赖是否齐备，避免跑到半夜才爆出一个莫名其妙的 `Cannot read properties of undefined`。

### 2. 永远不要把插件自己的私有状态塞进内核对象

比如一个代码审查插件需要保存 `findings: ReviewFinding[]`，它应该把这个数组作为闭包变量放在自己的 `apply(ctx)` 内部，然后通过 `TypertRegistry` lookup 和 `SlotRegistry` 面板的只读 getter 向外暴露副本（例如 `findings.slice()`）。这样既防止了外部代码无意中篡改插件内部数组，也让多个插件之间天然井水不犯河水。

### 3. 注册什么，就把它的清理函数交给 `ctx.effect()`

这是新手最容易漏掉、也是线上内存泄漏的头号元凶。几乎所有注册 API 都会返回一个 `Disposer`（无参清理函数）或带 `dispose()` 方法的句柄：

- `tools.register(...)` -> 返回 `disposeTool`
- `systemPrompt.section(...)` -> 返回 `disposeSection`
- `projections.register(...)` -> 返回 `projectionHandle`（调用 `projectionHandle.dispose()`）
- `slots.contribute(...)` -> 返回 `disposeSlot`
- `typertRegistry.registerResolver(...)` -> 返回 `disposeResolver`
- `slashCommands.register(...)` -> 返回 `disposeSlash`
- `webhooks.register(...)` -> 返回 `disposeWebhook`

在 `apply(ctx)` 里每注册一项资源，就立刻补上一句 `ctx.effect(() => disposeXxx())`。当宿主调用 `disposePlugin()`（或者整机 `dsh.dispose()`）时，`MiniContext` 会自动按后进先出（LIFO）的顺序把这些清理函数全部执行一遍。

你可以对照一下 `unified-dsh.test.ts` 的第 12 条测试用例，感受一下什么叫“真正的干净卸载”：

- 插件挂载时：`/review` 命令存在、`studio.panels` 插槽有 1 个面板、`review.listFindings` 的 resolver 存在、`record_review_finding` 工具可见；
- 调用 `disposePlugin()` 后：`/review` 消失、`studio.panels` 归零、`review.listFindings` 的 resolver 被移除、`record_review_finding` 工具从 `listSchemas('root')` 中彻底消失。

> [!IMPORTANT]
> 仔细留意 `typertRegistry` 的一条非常克制的语义约定：卸载插件时，`disposeResolver()` 会移除**实现（resolver）**，但保留**契约声明（declaration）**。也就是说 `typertRegistry.hasDeclaration('review.listFindings')` 依然是 `true`，而 `typertRegistry.hasResolver('review.listFindings')` 变成了 `false`。这是因为类型契约本身属于接口协议，热重载替换新版本插件时保留声明可以避免引用方瞬时丢失 Schema 定义。

### 4. 用“最小权限”思考扩展边界

既然插件和内核运行在同一个 `MiniContext` 里，那是不是意味着插件可以为所欲为？在工程设计上我们要时刻保持清醒：

- 对于只需要只读分析的工具，务必把 `isConcurrencySafe` 设为 `true`，让工具流水线能并行调度、提升响应速度；
- 对于会产生写入、改状态或外部请求的工具，务必把 `isConcurrencySafe` 设为 `false`，让它们在排他批次中安全执行，并接受 Stage 10 `PlanModeController` 的只读策略保护；
- 对于来自不可信第三方的能力，不要直接以进程内插件形式加载，而是优先走 Stage 6 的 **MCP 子进程/HTTP 协议**或 Stage 11 的 **ACP 独立代理桥接**，把故障域和权限边界彻底隔离开。

## 真实对比：25 行最小插件长什么样？

光讲大道理容易让人觉得“写插件是不是很重”。其实恰恰相反，得益于统一的契约设计，在 `my-dsh` 里写一个真正有用的插件只需要大约 25 行代码。你可以在 `stages/stage-12-unified-dsh-and-extensions/examples/04-custom-plugin-live.ts` 中看到 `createWordCountPlugin()` 的完整实现：

- 它只注入 `['tools', 'slashCommands']` 两个服务；
- 注册了一个并发安全的 `count_words` 工具，统计字符数与单词数；
- 注册了一个 `/wc` 斜杠命令，并在最后用 `ctx.effect(() => disposeCmd())` 挂好清理钩子。

当你运行 `pnpm stage12:ex4` 并看到 `/wc hello unified deepseek harness` 立刻返回 `字符数: 32 | 单词数: 4` 时，那种“内核纹丝不动，能力随手就长出来”的手感，就是插件化微内核架构最迷人的地方。

> [!TIP]
> 在写 `examples/04-custom-plugin-live.ts` 这类最小工具插件时，别忘了也把 `tools.register(...)` 的返回值交给 `ctx.effect()`——示例里我们故意保持了最短篇幅只演示了斜杠命令回收，在生产插件里把**每一项**注册都放进 `ctx.effect()` 才是最稳妥的习惯。

## 动手实验与思考题

**动手实验 1：运行 6 大扩展点巡礼**
在终端执行：

```bash
pnpm stage12:ex3
```

对照 `stages/stage-12-unified-dsh-and-extensions/examples/03-extension-points-tour.ts`，一步步观察工具/提示词、投影、插槽、Typert lookup、`/review` 命令与 Webhook 依次生效，并在最后一行确认 `disposeReview()` 之后 `/review` 是否立即变成了 `false`。

**动手实验 2：亲手写一个并挂载你的自定义插件**
运行 `pnpm stage12:ex4`，然后试着复制 `examples/04-custom-plugin-live.ts` 里的 `createWordCountPlugin()`，为它补充：
1. 把 `tools.register(...)` 的返回值也用 `ctx.effect()` 回收；
2. 额外注入 `systemPrompt` 并注册一段 `order: 300` 的静态说明；
3. 验证调用 `disposePlugin()` 后，`count_words` 工具是否真的从 `tools.listSchemas('root')` 中消失。

**思考题：**
1. 为什么 `SkillRegistry`（渐进式披露）和 `SystemPromptService`（常驻系统提示词）不能互相替代？如果你把 50 份长篇代码规范全都塞进 `SystemPromptService`，会对成本和模型注意力造成什么影响？
2. 在 `SlotRegistry` 中，为什么 `studio.panels` 插槽要设置 `cardinality: 'multiple'`，而某些位置（比如输入框右侧的主按钮）更适合设为 `'single'`？如果两个第三方插件同时向同一个插槽贡献内容，宿主靠什么字段决定顺序？
3. 假如一个第三方插件只注册了 `ctx.effect()` 但没有把 `disposeTool()` 放进去，在热重载两次插件之后，用户看到的工具列表和行为会出现什么异常？

<!-- BEGIN FULL-SOURCE:stage12-ex3 -->

### 完整可运行源码（扩展点全景巡礼）

#### 示例 12-3：零改内核挂载工具、提示词、投影、插槽与 RPC

完整文件：`stages/stage-12-unified-dsh-and-extensions/examples/03-extension-points-tour.ts`

```ts
/**
 * 示例 03：零内核修改全栈扩展点巡礼（6 大扩展点逐一验证）
 */

import { createCodeReviewPlugin } from '../capstone/plugins/code-review-plugin.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'web',
    sessionId: 'example-03-extensions',
  })

  try {
    const disposeReview = dsh.useExtension(createCodeReviewPlugin())

    // 触发工具、系统提示词、投影
    const res = await dsh.runPrompt('请 review 本次改动并记录发现')
    console.log('1. 工具/提示词回复:', res.reply)
    console.log('2. 自定义投影 code-review-summary:', res.projections.values['code-review-summary'])

    // 触发 Slot 与 Typert lookup
    console.log('3. Slot studio.panels:', dsh.slots.resolve('studio.panels', 'root').length, '个面板')
    console.log('4. Typert lookup 存在:', dsh.typertRegistry.hasDeclaration('review.listFindings'))

    // 触发斜杠命令与 Webhook
    console.log('5. /review 命令:', (await dsh.executeSlashCommand('/review src/main.ts')).output)
    dsh.webhooks.dispatch({
      id: 'ex3-wh',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: {},
      payload: { action: 'opened', pull_request: { number: 7, title: 'docs: add stage 12' } },
    })
    await new Promise((r) => setTimeout(r, 25))
    console.log('6. Webhook 后累计发现条数:', (dsh.typertRegistry.resolveLookup('review.listFindings') as unknown[]).length)

    // 卸载插件并验证资源全部回收
    disposeReview()
    console.log('卸载后 /review 存在:', dsh.slashCommands.has('review'))
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

<!-- END FULL-SOURCE:stage12-ex3 -->

---

## 前沿拓展

今天主流的智能体框架与 IDE 平台都在把“扩展点契约”当作核心护城河。你会发现本节讨论的 9 个扩展点，几乎可以在开源与商业生态里找到清晰的镜像：Claude/DeepSeek 工具调用协议对应 `ToolRegistry` 与 `MCP`；Cursor/VS Code 的 Rules 与 Skills 对应 `SystemPromptService` 与 `SkillRegistry`；GitHub Copilot Extensions 与 CI Bots 对应 `WebhookRuntime` 与 `SlashCommandRegistry`；而 VS Code 的 `contributes.views` 声明式扩展点，则与我们的 `SlotRegistry` 异曲同工。

当你未来深入研究真正的生产级平台时，还会遇到两项让扩展生态更加稳固的进阶机制：第一是 **Capability Token（能力令牌）**，让插件清单在安装前就声明“我只读工作区、不访问网络”，由用户显式授权；第二是 **Out-of-Process 扩展宿主**（类似独立 Worker 或子进程），即使某个第三方插件发生死循环或内存溢出，也绝不会把主工作台一起拖垮。
