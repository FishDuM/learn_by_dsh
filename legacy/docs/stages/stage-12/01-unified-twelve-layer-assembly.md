# 12.1 十二层终极总装：把全部核心引擎焊进同一个 `MiniContext`

回望刚刚走完的 Stage 11 大作业，我们其实已经把一座现代化智能体平台的每一台精密发动机都单独造好了：Stage 1 的 `MiniContext` 微内核、Stage 2 的不可变事件溯源日志、Stage 3 的流式模型网关、Stage 4 的工具流水线与 `.env*` 安全守卫、Stage 5 的 ReAct 主循环、Stage 6 的 Skills 与 MCP、Stage 7 的上下文压缩与多智能体协作、Stage 8 的宿主装配/实时流与评测框架、Stage 9 的配置合成与 gzip 代际持久化、Stage 10 的本地沙箱与 TypeScript 编译器诊断，以及 Stage 11 的有状态 PTC、Cron/Webhook、Typert RPC、插槽系统与独立双视图。

但“每一台发动机在试验台上都能转”和“它们装进同一辆车、踩一脚油门就能稳稳跑起来”，中间还隔着最考验架构功力的一步：**总装**。

大一同学第一次写中型项目时，最容易在总装阶段写出两种让人头疼的结构：第一种是“面条式胶水”，每个模块互相 `import`、谁都可以直接改谁的内部数组，最后连启动顺序错一行都会报 `undefined`；第二种是“上帝对象”，把三千行逻辑全塞进一个 `App` 类里，以后想加一个插件只能硬改内核源码。

在 Stage 12 里，我们用 `stages/stage-12-unified-dsh-and-extensions/capstone/unified-runtime.ts` 中的 `createUnifiedDsh()` 给出了第三种答案：把十二层能力全部当作平等的居民，按照**单向依赖顺序**焊进同一个 `MiniContext` 根宿主中。最终启动完成后，这个根宿主里整整齐齐挂着 **30 个核心服务**，而且整套装配流程既能秒级启动、也能用一次 `dispose()` 干净熄火。

![Stage 12 统一 my-dsh 十二层总装架构](/images/stage12-unified-dsh-assembly.svg)

## 为什么必须从“模块集合”走向“单向总装”

设想你要组装一台电脑。电源必须先通电，主板和内存先就位，硬盘才能挂载文件系统，操作系统启动后，最后才会加载浏览器和插件。如果你把电源开关和浏览器窗口写成互相依赖的循环引用，整台机器根本点不亮。

智能体运行时也是一样的道理。我们可以把这 30 个核心服务按“谁先存在、谁依赖谁”清晰地划分为七个装配阶段：

1. **微内核底座（Stage 1）**：`new MiniContext('root')` 是整台机器唯一的主板。它自己不关心什么是模型、什么是文件、什么是网页，只负责三件事：服务注册与依赖查找（`provide` / `getService`）、事件派发（`on` / 瀑布流拦截），以及可逆副作用回收（`effect` / `dispose`）。
2. **配置与存储底座（Stage 9）**：紧接着合成 `composeProfileConfig()`，支持 `web`、`cli`、`desktop`、`sdk`、`sdk-minimal` 五种运行画像，并允许 `patchYaml` 做分层覆盖。随后打开 `ProductionSessionStore` 写入句柄（指向 `session.v2.jsonl.gz`），同时把 `persistence`、`sessionProjections`、`wireExtensions` 三个服务挂上主板。
3. **跨端协议与 UI 注册中心（Stage 11）**：先把 `ptc`、`schedule`、`webhookRuntime`、`typertRegistry`、`typertGateway`、`sessionRefs`、`readStates`、`slots`、`slashCommands` 这些“插座面板”提前装到主板上，并声明 `studio.panels` 与 `studio.header` 两个标准插槽。提前把插座铺好的好处非常实在：后面无论是内置模块还是第三方插件，只要在 `inject` 里声明依赖，就能直接往插座上插组件，不用关心顺序打架。
4. **会话日志与实时镜像（Stage 2）**：调用 `ctx.plugin(createSessionPlugin())` 创建内存里的不可变事件溯源会话，然后立刻订阅 `session.subscribe(...)`，通过一条串行 Promise 链（`mirrorWriteChain`）把每条持久化事件实时翻译并镜像写入 Stage 9 的 gzip 写句柄。
5. **模型网关与工具流水线（Stage 3 & 4）**：挂载 `llm` 运行时与重试中间件（提供 `apiKey` 时走 `OpenAICompatibleAdapter`，离线演示时走内置智能 `MockLlmAdapter`），接着挂载 `tools`、`approval`、`spillStore` 以及带 `.env*` 单调安全守卫的工作区文件工具。
6. **提示词、主循环与本地运行时（Stage 5 & 10）**：挂载 `systemPrompt` 与 `agents` 主循环，紧接着把 Stage 10 的 `LocalSandboxProvider`、`LocalShellExecutor`、`TypeScriptCompilerLspProvider`、`PlanModeController`、`WorktreeService` 封装成一个标准的 `createLocalRuntimeToolsPlugin()` 插件挂载进去。
7. **生态与高级编排（Stage 6 & 7）**：最后挂载 `skills`、可选的 Loopback `mcp`（在 `sdk-minimal` 画像或显式关闭时跳过）、`compaction`、`goals`、`subagents`、`agentTeam`，并创建主 `MiniAgent` 实例、注册内置 `/plan` 斜杠命令、挂载调用方传入的第三方扩展插件。

你有没有发现这套顺序里藏着一条非常克制的工程纪律：**没有任何底层模块反向依赖上层模块**。Stage 2 的会话不知道什么是 Web Studio；Stage 4 的工具流水线不知道什么是 `code-review-plugin`；Stage 10 的 `ts_diagnostics` 工具只通过 `tools` 和 `systemPrompt` 两个标准接口接入主循环。所有的“知道彼此”，都发生在 `createUnifiedDsh()` 这一个总装入口和 `MiniContext` 这块主板上。

## 30 个核心服务全景清点

当 `createUnifiedDsh()` 执行完毕，我们在测试 `unified-dsh.test.ts` 的第 1 条用例里会逐一核验这 30 个服务是否全部就绪。为了方便你在脑海里建立一张完整的“机房接线图”，下面把它们按来源层级整理成一张表：

| 来源层级 | 服务键名（`ctx.listServices()`） | 数量 | 核心职责 |
| :--- | :--- | :---: | :--- |
| Stage 2 会话日志 | `sessions` | 1 | 不可变事件溯源会话与订阅分发 |
| Stage 3 模型网关 | `llm` | 1 | 流式 SSE 协议适配与瀑布流重试 |
| Stage 4 工具流水线 | `tools`、`approval`、`spillStore` | 3 | 工具注册校验、高危审批、大输出溢写与安全守卫 |
| Stage 5 主循环 | `systemPrompt`、`agents` | 2 | KV-Cache 友好提示词拼接与 ReAct 回合调度 |
| Stage 6 能力生态 | `skills`、`mcp` | 2 | 渐进式技能目录与外部 MCP 工具桥接 |
| Stage 7 编排协作 | `compaction`、`goals`、`subagents`、`agentTeam` | 4 | 上下文压缩、长期目标、子代理树与团队 DAG |
| Stage 9 启动与存储 | `persistence`、`sessionProjections`、`wireExtensions` | 3 | gzip 代际落盘、增量视图投影、线协议扩展 |
| Stage 10 本地运行时 | `sandbox`、`shell`、`lsp`、`planMode`、`worktrees` | 5 | 沙箱策略、净化 Shell、TS 编译器诊断、只读计划与隔离工作树 |
| Stage 11 协议与界面 | `ptc`、`schedule`、`webhookRuntime`、`typertRegistry`、`typertGateway`、`sessionRefs`、`readStates`、`slots`、`slashCommands` | 9 | 有状态代码执行、定时与 Webhook、RPC 网关、引用计数、未读状态、UI 插槽与斜杠命令 |

把数量相加：`1 + 1 + 3 + 2 + 2 + 4 + 3 + 5 + 9 = 30`。运行 `pnpm stage12:capstone` 时，终端第一行打印的 `Profile: web | 已注册核心服务: 30 个`，指的就是这 30 个在同一个根宿主下协同工作的服务。

> [!TIP]
> 在 `sdk-minimal` 画像下，`createUnifiedDsh()` 会默认跳过 Loopback MCP 的连接（`options.enableMcpLoopback !== false && profile !== 'sdk-minimal'`），所以最小画像既能复用同一套总装函数，又不会背上多余的外部连接开销。这种“同一套骨架 + Profile 裁剪”的做法，比维护五套分叉代码清爽得多。

## 重点解剖：把 Stage 10 工具稳稳焊进 `AgentLoop`

在 Stages 1–11 各自为战时，Stage 10 的沙箱、Shell 和 TypeScript LanguageService 还是独立导出的类。为了让主循环能像调用普通函数一样调用它们，我们在 `unified-runtime.ts` 里专门设计了一个适配器插件 `createLocalRuntimeToolsPlugin()`。它做了四件非常漂亮的事：

第一，它通过 `inject: ['tools', 'systemPrompt']` 和 `provides: ['sandbox', 'shell', 'lsp', 'planMode', 'worktrees']` 显式声明依赖与产出，把 5 个底层对象正式注册成 `MiniContext` 服务。这样一来，将来哪怕有第三方插件想复用同一个 TypeScript 语言服务做语义分析，也不必重新 `new` 一份编译器实例、白白吃掉几百兆内存。

第二，它向 `systemPrompt` 注册了一段固定序号 `order: 50` 的静态政策段落 `plan:policy`，实时反映当前 `PlanModeController` 的状态说明。把稳定策略放在靠前的固定槽位，能尽量减少前序提示词的抖动，保护大模型的 KV-Cache 命中率。

第三，它在 Stage 4 的 `tools/pre-execute` 瀑布流上，用 `{ prepend: true }` 把 **Plan 模式只读守卫**插在最前面。只要当前会话处于 `'plan'` 模式，任何命中 `PLAN_MODE_MUTATING_TOOLS` 集合（包含 `ws_edit`、`run_shell`、`record_review_finding`）的调用都会被硬性拦截并返回 `{ action: 'deny' }`；而像 `ts_diagnostics` 这样的只读诊断工具依然可以并发放行。

第四，它把 `run_shell`、`ts_diagnostics`、`plan_mode` 三个工具注册进 `ToolRegistry`。其中 `run_shell` 复用 Stage 10 的 `LocalShellExecutor` 做环境变量净化与超时保护，`isConcurrencySafe` 设为 `false`；`ts_diagnostics` 复用真实的 TypeScript Compiler API 做内存或磁盘文件诊断，`isConcurrencySafe` 设为 `true`，可以安全地与其它只读工具并行执行。

## 一条常被忽略的工程底线：镜像写入串行化与对称 `dispose()`

初学者在把内存日志和磁盘 gzip 存储接在一起时，很容易写出这样的 bug：每来一条事件就 `void persistHandle.append([draft])`，不管前一条写完没有。一旦模型一秒内连续吐出五条事件，异步写入就会乱序，甚至在 `runPrompt()` 返回时最后一条事件还没真正落盘，导致用户一重启程序就丢消息。

在 `createUnifiedDsh()` 里，我们用了一条极其朴素但非常可靠的 `mirrorWriteChain`：

- 每次 `session.subscribe()` 触发时，先把事件转成 `ProductionSessionEvent` 草稿（跳过纯上下文注入的 `source === 'context'` 消息），然后通过 `mirrorWriteChain = mirrorWriteChain.then(...)` 串行排队追加到 `persistHandle`。
- 每次 `runPrompt()` 结束前，先 `await agent.whenIdle()` 等待模型和工具全部收工，再 `await mirrorWriteChain` 等镜像队列排空，最后 `await persistHandle.flush()` 强制把 gzip 代际文件刷到磁盘。

与此对称的是总装的另一半：**优雅关机 `dispose()`**。一个只管启动不管收尾的运行时，在测试套件和长驻进程里一定会泄漏 HTTP 端口、定时器、文件锁和子进程句柄。看看 `unified-runtime.ts` 里的关闭顺序，你会发现它几乎是启动顺序的精确镜像：

1. 用 `if (disposed) return; disposed = true` 保证 **幂等性**——重复调用 `dispose()` 不会报错；
2. 先关闭 `webServer`（调用 `closeAllConnections?.()` 防止长连接卡住 `server.close()`）；
3. 停止 `schedules` 定时器与 `webhooks` 处理器；
4. 解绑 `unsubscribeMirror()` 并 `await mirrorWriteChain`，确保不会再有新写入闯进即将关闭的存储句柄；
5. 释放 `agentHandle`、关闭 `persistHandle`（释放 gzip 写锁）、断开 `mcpManager`；
6. 归还 `releaseSessionRef()` 会话引用计数，销毁 `lsp` 编译器服务与 `ptc` 有状态上下文；
7. 最后调用 `ctx.dispose()`，按逆序触发所有插件注册在 `ctx.effect()` 上的清理函数。

这就是“工程感”的具象化：每一份在启动阶段申请的资源，都能在关机清单里找到对应的回收动作，不多也不少。

## 动手实验与思考题

**动手实验 1：亲手观察启动与 12 层实时 Trace**
在仓库根目录运行 `pnpm stage12:ex1`，对照源码 `stages/stage-12-unified-dsh-and-extensions/examples/01-unified-boot-and-trace.ts`，观察终端打印的已注册服务列表与本轮 `res.trace` 中每一条事件的 `layer`、`stage`、`message`。

**动手实验 2：用 `sdk-minimal` 画像裁剪运行时**
试着用 CLI 运行：

```bash
pnpm dsh --profile sdk-minimal --dump-config
```

对比它与 `--profile web --dump-config` 的 JSON 输出，看看 `bundles` 与 `settings` 发生了哪些变化，并验证为什么 `sdk-minimal` 下不会连接 Loopback MCP。

**思考题：**
1. 如果把 `createLocalRuntimeToolsPlugin()` 中的 `tools/pre-execute` 监听去掉 `{ prepend: true }`，可能会发生什么顺序风险？当某个插件已经在瀑布流前面直接返回 `allow` 短路时，Plan 模式的只读保护还会生效吗？
2. 为什么 `dispose()` 里必须把 `unsubscribeMirror()` 和 `await mirrorWriteChain` 放在 `await persistHandle.close()` 之前？如果把这三行顺序调换，可能会出现什么并发报错？
3. 假设你想给 `my-dsh` 增加第 31 个核心服务（例如代码搜索索引 `codeIndex`），按照单向依赖原则，应该把它挂载在总装的哪一个阶段？它的 `dispose()` 清理应该挂在哪里？

<!-- BEGIN FULL-SOURCE:stage12-ex1 -->

### 完整可运行源码（12 层统一宿主总装示例）

#### 示例 12-1：单一 MiniContext 总装 30 个核心服务

完整文件：`stages/stage-12-unified-dsh-and-extensions/examples/01-unified-boot-and-trace.ts`

```ts
/**
 * 示例 01：统一运行时启动与 12 层实时 Trace 观测
 */

import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'cli',
    sessionId: 'example-01-boot',
  })

  try {
    console.log('已注册服务列表:', dsh.ctx.listServices().sort().join(', '))
    const res = await dsh.runPrompt('你好，请汇报当前运行时状态')
    console.log('回复:', res.reply)
    console.log('本轮 Trace 事件:')
    for (const ev of res.trace) {
      console.log(`  [${ev.layer}] ${ev.stage}: ${ev.message}`)
    }
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

<!-- END FULL-SOURCE:stage12-ex1 -->

---

## 前沿拓展

把多个子系统收敛进统一的微内核宿主，并不是玩具项目才有的技巧，而是现代大型智能体底座与开发者平台的共同演进方向。诸如 VS Code 的 Extension Host、Cordis/Koishi 生态的依赖注入树，以及各类多端 AI 工作台，都采用了“**单一根上下文 + 声明式依赖图 + 可逆副作用栈**”的思路，使同一个内核既能作为 CLI 单次运行，也能嵌入 Web 服务或桌面端长期驻留。

更进一步，当系统规模继续扩大到几十个包和上百个服务时，工程团队通常还会引入**拓扑排序启动器**（根据 `inject` / `provides` 自动计算加载顺序，而不是手写装配顺序）、**按作用域隔离的子上下文树**（每个会话或每个工作区拥有独立的 `MiniContext` 子节点，会话销毁时自动回收整棵子树），以及**结构化 OpenTelemetry 链路追踪**，把我们这里的 `TraceEvent[]` 升级为可跨进程、跨网络导出到 Grafana/Jaeger 的标准 Span 树。
