# 12.2 一条真实请求的全链路追踪：从 `POST /api/chat` 到双视图与未读红点

前一节我们把十二层发动机全部焊进了同一个 `MiniContext`，并且确认了 30 个核心服务已经整齐就位。但对于刚接触大型工程的大一同学来说，静态的“架构模块图”往往还差一口气——真正让人豁然开朗的时刻，是把**一条真实的请求**放到显微镜下，亲眼看着它像一列列车一样穿过每一站、改写哪些数据、触发哪道安全门、最后把结果送到用户眼前。

这一节，我们就跟着一条真实的编码请求，从用户点击纸墨风 Web Studio 的“发送”按钮发出 `POST /api/chat` 开始，一路追踪到 `AgentLoop`、`LlmGateway`、`ToolRegistry`、Stage 10 的 `ts_diagnostics` / `run_shell`、Stage 9 的 `session.v2.jsonl.gz` 磁盘落盘、`SessionProjectionRegistry` 增量折叠、彼此独立的 `ui-chat` 与 `ui-trajectory` 双视图，以及右上角那颗小小的未读红点 `SessionReadStateStore`。

![Stage 12 一条真实请求的全链路追踪](/images/stage12-request-lifecycle-trace.svg)

## 第一站：入口接入、`SessionReferenceManager` 与 `TypertGateway`

假设用户在浏览器里输入了“请执行 ts 类型诊断”并点击发送。Web Studio 内置的前端脚本会立刻向 `unified-runtime.ts` 启动的 HTTP 服务发出请求：

```http
POST /api/chat
Content-Type: application/json

{"prompt":"请执行 ts 类型诊断"}
```

服务端路由解析并校验 `prompt` 非空后，直接调用 `runPrompt(prompt)`。如果你是通过远程客户端或桌面端 IPC 调用宿主能力，同样的会话状态查询与扩展 lookup 还会经过 Stage 11 的 `TypertGateway`（配合 `TypertRegistry` 完成类型安全路由与调用代际校验）。

进入 `runPrompt()` 的第一件事，并不是急着去调大模型，而是做两件“保命动作”：

1. 记录一条 `stage-05-agent-loop :: prompt-start` 生命周期 Trace，把本次请求的起始位置 `turnStartTraceIdx` 记下来，方便回合结束后精确切出“只属于这一轮”的追踪切片；
2. 调用 `const endInflight = sessionRefs.beginInflight(sessionId)`，并在 `finally` 块里保证调用 `endInflight()`。

为什么要在执行前加一个“在途引用计数”？你可以把它想象成图书馆关门前的清场登记：只要还有哪怕一个请求正在 `runPrompt()` 里跑，系统就知道这个会话此刻处于活跃态，不能被后台垃圾回收或热卸载任务误杀；哪怕中途抛了异常，`finally` 也会准时把计数减回去。

## 第二站：`AgentLoop` 唤醒与 `SystemPromptService` 组装

接下来，`runPrompt()` 调用 `agent.followup(prompt)` 把用户消息投递进主智能体的收件箱，然后 `await agent.whenIdle()` 挂起等待。此时，Stage 5 的 `AgentLoop` 被唤醒，状态事件触发：

- `stage-05-agent-loop :: agent-status -> Agent 状态切换为 running`

在这一刻，Stage 2 的 `Session` 不可变日志会追加一条 `user/message` 事件。而我们在总装阶段挂载的 `session.subscribe()` 监听器会立刻嗅到这条事件，通过 `toProductionEventDraft()` 把它翻译成持久化格式，压入串行的 `mirrorWriteChain` 队列，准备写入 `session.v2.jsonl.gz`。

在真正把请求发给大模型之前，主循环还会调用 `SystemPromptService.assemble()` 把各个阶段贡献的提示词段落按 `order` 排序拼接：

- `order: 10`：`unified-core` 核心身份说明（包含当前 `profile` 与 `{{cwd}}`）；
- `order: 50`：`plan:policy`（来自 Stage 10 `PlanModeController` 的只读策略提示）；
- `order: 250`：第三方插件注入的段落（例如下一章会写的 `code-review-plugin` 的代码审查准则）。

按固定 `order` 稳定排序的目的非常明确：静态段落永远排在前面，动态上下文排在后面，这样每次多轮对话发给模型时，前缀字节序列高度稳定，能够最大化复用大模型的 KV-Cache，既省钱又降延迟。

## 第三站：`LlmRuntime` 流式推理与工具调用意图

组装完消息与当前可用工具的 JSON Schema 列表后，`AgentLoop` 通过 `LlmRuntime`（Stage 3）发出流式请求。

- 如果启动时提供了 `DEEPSEEK_API_KEY` 或 `OPENAI_API_KEY`，请求会穿过重试中间件 `createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 10 })`，经由 `OpenAICompatibleAdapter` 发送到真实模型接口，逐块解析 SSE 流；
- 在离线演示或单元测试里，`MockLlmAdapter` 会根据用户指令的意图，确定性地吐出与真实模型完全一致的结构化流式事件——包括 `reasoning` 思考摘要与 `toolCalls` 工具调用意图。

对于“请执行 ts 类型诊断”这条请求，模型第一轮并不会直接瞎猜答案，而是返回一条工具调用：

```json
{
  "name": "ts_diagnostics",
  "arguments": {
    "filePath": "__virtual_check.ts",
    "code": "const count: number = \"oops\"; console.log(count);"
  }
}
```

`AgentLoop` 收到完整的工具调用块后，把 `tool/call` 写入不可变会话日志，然后把整批调用交给 Stage 4 的 `ToolRegistry.executeBatch()` 去执行。

## 第四站：安全关卡与 Stage 10 工具真正落地

工具执行绝不是“拿到函数名就直接调”。在 `my-dsh` 里，每一笔工具调用在真正碰触文件系统或 Shell 之前，都必须连续闯过几道独立的安全关卡：

1. **Plan 模式只读守卫（Stage 10）**：我们在 `createLocalRuntimeToolsPlugin()` 中通过 `ctx.on('tools/pre-execute', ..., { prepend: true })` 挂载了前置守卫。如果当前处于 `'plan'` 只读模式，且工具名落在 `PLAN_MODE_MUTATING_TOOLS`（`ws_edit`、`run_shell`、`record_review_finding`）中，守卫立刻返回 `action: 'deny'`，最终工具结果会带有 `errorCode: 'PERMISSION_DENIED'` 与中文原因“Plan 模式只读保护”。而像 `ts_diagnostics` 这种只读诊断工具则直接放行。
2. **单调安全守卫（Stage 4 `.env*` 红线）**：如果模型试图用 `ws_read` 读取 `.env` 等敏感凭据文件，Stage 4 的单调守卫会直接硬拦截，返回 `GUARD_DENIED`，绝不把 `API_KEY=super-secret-value` 漏进会话日志或模型上下文。这一行为在 `unified-dsh.test.ts` 的第 4 条用例中有严格断言。
3. **高危审批策略（Stage 4）**：像 `ws_edit` 这类写文件操作会被 `createApprovalPolicyPlugin({ riskyTools: ['ws_edit'] })` 拦截并交由 `approvalHandler` 决定放行或拒绝。
4. **Spill 大输出溢写（Stage 4）**：如果工具返回结果超过 `maxInlineChars: 1200`，溢写策略会把完整正文落盘到 `<persistDir>/spills`，只把前 `200` 字符的预览送回模型，避免一次超长输出撑爆上下文窗口。

闯关成功后，不同工具各显神通：

- `ts_diagnostics` 调用 `TypeScriptCompilerLspProvider.updateFile()` 与 `getDiagnostics()`，跑的是货真价实的 TypeScript `LanguageService` 语义诊断，能准确揪出 `"oops"` 无法赋值给 `number` 的类型错误；
- `run_shell` 调用 `LocalShellExecutor.run()`，在经过环境变量净化、带 `timeoutMs: 5000` 超时保护的本地子进程中执行命令，返回 `exitCode`、`stdout`、`stderr`、`timedOut` 与 `durationMs`。

执行完毕后，`tools/result` 事件被记录进 Trace：

- `stage-04-tools :: tool-result -> 工具 ts_diagnostics 执行成功`

结果随即以 `tool/result` 事件写回不可变日志，并喂回 `AgentLoop` 进行下一轮推理。模型看到诊断结果后，生成最终的文本总结，写回 `assistant/message`，状态切换回 `idle`。

## 第五站：gzip 持久化落盘与 `SessionProjectionRegistry` 折叠

此时 `await agent.whenIdle()` 返回，但我们的工作还没有结束。`runPrompt()` 紧接着执行两步收尾：

1. `await mirrorWriteChain`：等待本轮订阅回调里所有尚未落盘的 `ProductionSessionEvent` 依次追加完成；
2. `await persistHandle.flush()`：强制把压缩缓冲区刷新进磁盘上的 `session.v2.jsonl.gz` 代际文件。

随后 Trace 会记下：

- `stage-09-boot-storage :: flush -> 会话已刷新为 gzip 代际文件`

如果你想验证这些数据是不是“真的写进了硬盘而不是留在内存里”，`unified-runtime.ts` 专门提供了 `reloadPersistedSession()` 方法：它会用只读权限重新打开同一个 `sessionId` 对应的 `session.v2.jsonl.gz`，把事件从头读回来。在 `pnpm stage12:capstone` 的实际输出里，3 轮对话结束后落盘文件确实存在，只读重新加载回来的事件数是 **12 条**。

紧接着，`projections.getProjections(projectableSession())` 会把当前会话的持久事件流交给 Stage 9 的 `SessionProjectionRegistry`。内置的 `session-stats` 投影会折叠出 `userMessages`、`assistantMessages`、`toolCalls`；而第三方插件注册的投影（比如 `code-review-summary`）也会在同一个纯函数折叠管线里同步产出自己的统计视图。

> [!NOTE]
> 这里有一个很值得留意的架构细节：`toProductionEventDraft()` 只把持久事件镜像进 `persistedMirrorEvents` 并推进投影折叠。如果某个插件只在自己的内存数组里 push 了一条记录，却没有产生新的会话事件，那么 `SessionProjectionRegistry` 在下一条持久事件到来之前不会主动重算。你在跑 `pnpm stage12:capstone` 时，会亲眼看到 `Typert review.listFindings` 是 3 条，而当时快照里的 `code-review-summary.totalFindings` 还是 1 条——这正好说明了“投影是事件流的派生视图”这一核心铁律。

## 第六站：双独立视图 `ui-chat` 与 `ui-trajectory` 以及未读红点

在 `runPrompt()` 返回前，还有最后一个非常精彩的动作：

```ts
const turn = session.currentTurnNumber()
readStates.recordTurnCompleted(sessionId, turn)
```

这行代码告诉 Stage 11 的 `SessionReadStateStore`：“第 `turn` 轮已经跑完了，如果用户还没点过已读，就把这个会话标记为未读！”于是 `computeUnreadCount()` 立刻从 `0` 变成 `1`，Trace 记录：

- `stage-11-protocols-ui :: read-state -> 轮次 #1 已完成，更新未读状态`

与此同时，`toRawLogEntries(session.events())` 会把内存里这一份**单一事实来源（Single Source of Truth）**翻译成原始日志条目，分别喂给 Stage 11 的两个纯函数：

1. `buildChatView(rawEntries)` -> 产出 `surface: 'ui-chat'` 的精简对话气泡视图（在首轮 `ts_diagnostics` 场景下是 **2 个气泡**：1 条用户消息 + 1 条助手最终回复）；
2. `buildTrajectoryView(rawEntries)` -> 产出 `surface: 'ui-trajectory'` 的完整工程轨迹视图（同样一轮对话，它保留了系统提示词、用户消息、工具调用、工具返回和助手回复共 **5 个步骤**）。

两者共用同一份底层事件日志，却返回完全独立的视图模型对象，互不污染。用户在纸墨风 Web Studio 里点击 `ui-chat` / `ui-trajectory` 标签切换视图时，不需要重新请求模型，也不必担心调试视图里的原始 JSON 弄脏聊天界面。

当浏览器收到 `POST /api/chat` 的响应后，前端再拉取一次 `GET /api/state`，顶部立刻把红色角标更新为 `未读 1`，右侧“插槽与投影快照”面板也会同步刷新当前的 `planMode`、`persistedPath`、`slots`、`projections` 与 `slashCommands`。用户看完回复后调用 `POST /api/mark-read`，未读角标就会干净地归零。

## 动手实验与思考题

**动手实验 1：验证 Stage 10 工具与 Plan 模式只读拦截**
运行 `pnpm stage12:ex2`（对应 `stages/stage-12-unified-dsh-and-extensions/examples/02-stage10-tools-in-agent-loop.ts`），观察 `run_shell` 和 `ts_diagnostics` 在正常模式下都能成功执行；切换到 `/plan` 只读模式后，`run_shell` 会被拦截并返回 `PERMISSION_DENIED`，而 `ts_diagnostics` 的 `isError` 依然是 `false`。

**动手实验 2：通过 Web Studio 真实接口观察全链路数据**
运行：

```bash
pnpm dsh --web --port 4321
```

在浏览器打开 `http://127.0.0.1:4321`，发送一条“请执行 shell 命令 echo ok”，然后分别切换 `ui-chat` 和 `ui-trajectory` 标签，最后在另一个终端请求 `curl http://127.0.0.1:4321/api/trace`，看看你能否把每一条 Trace 的 `layer` 与本节的六个车站一一对号入座。

**思考题：**
1. 在 `runPrompt()` 中，如果去掉 `endInflight()` 所在的 `finally` 块，当某次工具调用抛出未捕获异常时，会对 `SessionReferenceManager` 造成什么后果？
2. 为什么 `ui-chat` 和 `ui-trajectory` 不直接把同一份数组传给前端渲染，而是要通过两个独立的纯函数各自构造视图模型？如果某个未来版本需要给终端 TUI 增加一个“极简纯文本视图”，需要修改 `Session` 的存储格式吗？
3. 在 `pnpm stage12:capstone` 输出里，`code-review-summary.totalFindings` 是 `1` 而 `Typert review.listFindings` 是 `3`。如果你希望 `/review` 和 Webhook 触发后投影也立刻反映最新条数，最符合事件溯源精神的做法是什么？

<!-- BEGIN FULL-SOURCE:stage12-ex2 -->

### 完整可运行源码（AgentLoop 内驱动 Stage 10 工具链）

#### 示例 12-2：端到端请求穿过 LSP/Shell/PlanMode 与 Gzip 存储

完整文件：`stages/stage-12-unified-dsh-and-extensions/examples/02-stage10-tools-in-agent-loop.ts`

```ts
/**
 * 示例 02：在 AgentLoop 内直接调用 Stage 10 的 TypeScript 诊断与 Shell 工具，
 * 并演示 PlanModeController 的只读拦截策略。
 */

import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'cli',
    sessionId: 'example-02-stage10',
  })

  try {
    // 1. 正常执行 TS 诊断与 Shell 命令
    const tsRes = await dsh.runPrompt('请运行 ts 类型诊断')
    console.log('TS 诊断回复:', tsRes.reply)

    const shRes = await dsh.runPrompt('请执行 shell 命令 echo ok')
    console.log('Shell 回复:', shRes.reply)

    // 2. 切换至 Plan 只读模式后，验证 run_shell 被拦截而 ts_diagnostics 仍放行
    console.log('进入 Plan 模式:', await dsh.executeSlashCommand('/plan'))
    const tools = dsh.ctx.getService<ToolRegistry>('tools')
    const check = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c1', name: 'run_shell', arguments: JSON.stringify({ command: 'echo blocked' }) },
        { type: 'tool-call', id: 'c2', name: 'ts_diagnostics', arguments: JSON.stringify({ filePath: '__inline.ts', code: 'const x: number = 1;' }) },
      ],
      session: dsh.session,
      scopeId: dsh.agent.ctx.scopeId,
    })
    console.log('run_shell 在 Plan 模式下:', check.results[0]?.errorCode, check.results[0]?.errorReason)
    console.log('ts_diagnostics 在 Plan 模式下 isError =', check.results[1]?.isError)
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

<!-- END FULL-SOURCE:stage12-ex2 -->

---

## 前沿拓展

当一个智能体系统真正投入生产后，仅仅在终端打印 `console.log` 是远远不够的。本节里我们手动维护的 `TraceEvent[]` 已经具备了现代可观测性系统的雏形——它记录了时间戳、层级归属、阶段名称与结构化载荷。

在真实的多用户云端部署中，这套全链路追踪通常会沿着三个方向继续进化：第一，为每一次 `POST /api/chat` 分配全局唯一的 `traceId` 和父子 `spanId`，让模型耗时、工具耗时与磁盘 flush 耗时能够画成直观的火焰图（Waterfall）；第二，在 `ui-chat` / `ui-trajectory` 之外引入基于 Server-Sent Events（SSE）的增量推送，让每个 Token 和工具进度都能边跑边上屏，而不是等 `await agent.whenIdle()` 才一次性返回；第三，为 `session.v2.jsonl.gz` 增加定期归档与快照点（Snapshot），即使一个会话持续半年产生上万条事件，冷启动重放也依然能控制在几十毫秒内。
