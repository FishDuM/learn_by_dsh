# 8.1 Profile / Bundle 插件化总装：让 CLI、Web 与评测共用同一宿主

> **本讲目标**：把阶段 1～7 的 16 个核心插件装配进统一的 `StudioHost`，弄清为什么 CLI、Web Studio 和自动化评测必须共享同一个宿主实例，并用 6 层单向依赖规则守住自己的包边界。
>
> **配套实验**：`pnpm stage8:ex1`

---

> **前情衔接与新生直觉**：在阶段 1～7 里，你已经亲手把一个终端版编程助手从微内核一路搭到了多代理协作；到了阶段 8，我们要解决的是一个很朴素的日常问题——**“同一套大脑，能不能同时接上浏览器界面和自动评分器，而不是把代码抄三份？”** 本阶段会首次启动本地 HTTP 服务并用 **端口 `0`**（让操作系统自动分配空闲端口，避免和已有服务冲突）以及 **SSE 流式推送**（服务器像打字机一样逐段把回复推给浏览器）。如果这两个词还觉得陌生，可以先花 3 分钟翻一下[新生起步 2：网络、HTTP、SSE 流式响应与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)，再回来读这一讲会顺畅很多。

## 1. 一个真实的分叉事故：修好了 CLI，Web 却还留着漏洞

做完能跑在终端里的编程助手之后，团队往往会收到下一个需求：“再加个浏览器界面。”最省事的做法是把 `agent-loop.ts` 复制一份改叫 `web-agent-loop.ts`——把 `readline` 审批换成 `Promise` 队列，把 `console.log` 换成 SSE 推流。

两周之内一切顺畅。三个月后，线上开始出现各种难以解释的不一致：

- CLI 已经修好了 `Read-Before-Edit` 的路径越界问题，Web 端那份拷贝忘了同步，同一份代码在浏览器里仍然能绕过检查；
- Web 端加了 `fork()` 分支和 Goal 续跑，CLI 成了无人维护的二等公民；
- 写自动化评测脚本（Evals）时，为了省掉启动终端的麻烦，又抄出第三份简化版循环——CI 全绿，一上线才发现真实宿主的审批钩子和压缩策略根本没被测到。

解决分叉只有一个可靠办法：**核心引擎永远只有一份，运行形态的差异只由 `Profile` 和注入的交互插件决定。**

![阶段 8：Mini-DSH Studio 全栈架构（CLI 与 Web 共用同一宿主）](/images/stage8-studio-architecture.svg)

---

## 2. 6 层边界与单向依赖规则

在动手看 `studio-host.ts` 之前，先划清桌面/Web 前后端的职责边界。整套 `dsh` 应用被拆成 6 层（其中远端 RPC 网关与 `ui-slots` 组合层会在[阶段 11.3](/stages/stage-11/03-typert-rpc-gateway-and-read-state) 和[阶段 11.4](/stages/stage-11/04-ui-slots-desktop-ipc-and-sdk) 展开）：

| 层 | 主要 owner | 职责 |
| :--- | :--- | :--- |
| Host 应用 | 业务 service 与 `packages/api/*-controller` Host entry | 拥有权威状态、持久化、mutation 顺序、访问策略与 stream 生产 |
| 传输与 API assembly | `client/connection`、`api/gateway`、`api/remotes` | 建立 Client generation，暴露生成的 `ctx.remote` 方法与 stream，转发选定 Cordis 事件，承载取消和结果 |
| Client model | `api/session-controller/client`、`api/workspace-controller/client` | 维护不依赖 React 的 Host 状态镜像，处理 stream/unary 竞态，拥有对象 identity 与订阅，暴露收窄后的 command service |
| UI adapter | `client/ui-session`、`client/ui-workspace` | 把 model observable 转换为 Slot source，拥有视图级导航与状态策略 |
| Conversation 数据 | `client/ui-conversation`、`ui-chat`、`ui-trajectory` | 把标准事件与紧凑的 Assistant 历史批次组装成相互独立的 target snapshot，维护共享壳与输入流程 |
| 组合与渲染 | `client/ui-slots`、`client/ui-renderer`、`client/ui-layout`、各 UI 功能包 | 声明扩展位置、推导 props、用 `useSyncExternalStore` 绑定 observable 并挂载最终组件树 |

依赖方向被锁死为一条单向链条：

```text
Host 状态 → Remote 传输 → Client model → UI adapter → Conversation / presentation → Slots → React
```

用户操作只能通过 callback 反向进入注入的 Client service 或生成的 Remote namespace。展示层组件绝不接收 Cordis `ctx`、传输对象或其他功能插件的实现类。

本仓库的 `Mini-DSH Studio` 是这套分层的小规模可运行版：`StudioHost` 承担 **Host 应用** 这一层的核心职责，`studio-server.ts` 里的 REST + SSE 路由承担精简的 **Remote 传输**，而浏览器端的 `STUDIO_HTML` 则只消费纯 JSON 快照。这样一来，浏览器永远不会长出“第二份业务真相”。

---

## 3. `createMiniDshStudio()` 的 16 插件装配清单

打开 `stages/stage-08-studio-and-evals/capstone/studio-host.ts`，整套能力只靠 16 行插件挂载拼装出来：

```text
MiniContext('root')
 ├── 1. createSessionPlugin(persistDir)          // 记忆：不可变事件溯源日志
 ├── 2. createLlmRuntimePlugin()                 // 大脑：统一流式协议 Seam
 ├── 3. createLlmRetryPlugin()                   // 弹性：传输层自动退避重试
 ├── 4. createToolRegistryPlugin()               // 双手：6 步受守卫流水线
 ├── 5. createSpillPolicyPlugin()                // 减负：大输出溢写 + read_spill
 ├── 6. createWorkspaceToolsPlugin(root)         // 能力：ws_list / read / grep / edit
 ├── 7. createApprovalPolicyPlugin(...)          // 安全：统一审批回调 -> requestApproval()
 ├── 8. createSystemPromptPlugin()               // 提示：静态段落 + 动态快照保护 KV Cache
 ├── 9. createSkillsPlugin()                     // 生态：Skills 渐进式披露
 ├──10. createMcpPlugin()                        // 生态：MCP JSON-RPC 2.0 桥接
 ├──11. createPtcRuntimePlugin()                 // 生态：node:vm 程序化工具调用
 ├──12. createAgentLoopPlugin()                  // 引擎：Turn / Step / Inbox / Cancel
 ├──13. createCompactionPlugin()                 // 长时：配对平衡压缩 + 溢出重试
 ├──14. createGoalPlugin()                       // 自主：Goal CAS + turn-stopping 续跑
 ├──15. createSubagentPlugin()                   // 协作：最小权限子代理命名树
 └──16. createAgentTeamPlugin(...)               // 协作：无环 DAG 共享任务板
```

这 16 个插件彼此只通过 **Capability Seams**（`ctx.sessions`、`ctx.llm`、`ctx.tools`、`ctx.skills`、`ctx.mcp`、`ctx.ptcRuntime`、`ctx.agents`、`ctx.goals`、`ctx.subagents`、`ctx.agentTeam`）和事件总线协作，没有循环直接导入。

### 为什么 `hostRef` 要用闭包延迟读取？

装配顺序里有一个常见的小鸡生蛋问题：`createApprovalPolicyPlugin` 和 `createAgentTeamPlugin` 必须在 `new StudioHost(...)` **之前**挂载到 `ctx` 上，但它们的回调函数又需要调用宿主实例上的 `requestApproval()` 和 `getPrimarySession()`。

这里没有为了这个需求引入重量级的容器循环解析，而是用了最朴素的 `let hostRef: StudioHost | undefined`：回调执行时一定晚于 `createMiniDshStudio()` 返回，所以闭包读取 `hostRef` 总能拿到已就绪的实例。

**权衡取舍**：这种写法简单、零抽象成本，但在“初始化期间同步触发回调”的场景下会拿到 `undefined`（所以 `askHandler` 里仍显式写了 `if (!hostRef) return 'deny'` 兜底）。如果插件数量继续增长、出现多处相互延迟引用，再把 `ApprovalService` 拆成独立于宿主外壳的 Cordis 服务。

---

## 4. 三种 `Profile` 与统一的审批挂起队列

`StudioHostOptions` 用 `profile: 'cli' | 'web' | 'eval'` 和 `autoApprove` 控制运行形态，底层工具流水线完全不感知自己正跑在哪里：

| 运行形态（`profile`） | 审批策略（`askHandler`） | 输出消费方 | 典型场景 |
| :--- | :--- | :--- | :--- |
| `cli` | 挂起 `requestApproval()`，终端弹出 `[y/a/n]` 提示 | `cli.ts` 订阅 `live-chunk` 实时打印 stdout | 本地终端开发与排障 |
| `web` | 挂起 `requestApproval()`，推送 `approval-changed` 渲染卡片 | `studio-server.ts` 经 SSE 推给浏览器 UI | 可视化工作台与远程审批 |
| `eval` | `autoApprove: true` 跳过人工弹窗（单调守卫依然生效） | `eval-harness.ts` 读取 `session.events()` 打分 | CI 回归与基准评测 |

关键在于**把审批交互抽象成挂起的 `Promise<ApprovalChoice>`**。`requestApproval()` 只做两件事：分配一个 `approvalId` 存进 `pendingApprovals`，然后广播 `approval-changed` 帧。无论用户在终端敲下 `y` 回车，还是在浏览器点击“允许本次”发出 `POST /api/approvals/:id`，最终收敛到同一个入口：`host.resolveApproval(approvalId, choice)`。

---

## 5. 常见反模式对照

| 反面做法 | 后果 | 正确做法（`studio-host.ts`） |
| :--- | :--- | :--- |
| 在 `cli.ts` 和 `studio-server.ts` 里各维护一份插件挂载清单 | 两个入口的工具集和安全守卫逐渐漂移 | 统一经过 `createMiniDshStudio()` 装配 |
| `eval` 模式为了图省事直接关掉 `ToolRegistry` 安全守卫 | 评测全绿，上线后 `.env` 泄漏 | 只设 `autoApprove: true`，单调守卫保持开启 |
| `dispose()` 直接调 `ctx.dispose()`，忽略挂起中的审批 | 卡在 `await requestApproval()` 的 Promise 永久挂起 | 先遍历 `pendingApprovals` 统一 `resolve('deny')` 再销毁作用域 |
| 把 Cordis `ctx` 或 `StudioHost` 直接塞进前端状态对象 | UI 层可以随意调内部方法，包边界彻底失效 | 只暴露只读快照和明确的命令入口 |

---

## 6. 动手实验与思考题

运行配套实验 `pnpm stage8:ex1`，确认一次性装配后 `root` 作用域可见全部 **16 个工具**：
`read_spill, ws_list, ws_read, ws_grep, ws_edit, skill, run_code, goal_set, goal_update, goal_status, team_task_create, team_task_list, mcp_demo_kv_set, mcp_demo_kv_get, mcp_demo_math_stats, mcp_demo_server_info`。

**自测思考题：**
1. 当 `options.autoApprove` 为 `true` 时，模型尝试读取 `.env` 为什么依然会被拦截？请指出具体经过了哪一层检查。
2. 如果团队要新增第 4 种形态 `profile: 'slack-bot'`，需要改动 `agent-loop.ts` 或 `tool-pipeline.ts` 吗？真正需要写哪些胶水代码？
3. 在 `StudioHost.dispose()` 里，如果把 `this.agents.disposeAll()` 放在清理 `pendingApprovals` 之前，会发生什么？

---

## 7. 前沿拓展实验室

1. **声明式 Profile 配置**：沿用 Profile/Bundle/Overlay 分层，从 `studio.profile.json` 读取启用的插件列表与参数，做到无需重编译即可裁剪工具集（第 9 阶段会进一步落地 YAML Profile 与热重载）。
2. **多工作区与独立环境**：把单一 `workspaceRoot` 扩展为类似 `ctx.workspaces` 的模型，每个工作区携带独立环境标识与归档/置顶状态。
3. **局域网访问与远程鉴权**：当 `studio-server.ts` 不再只监听 `127.0.0.1` 时，补充 Bearer Token 校验、Origin 检查与精确下载路由。

---

<!-- BEGIN FULL-SOURCE:stage8-ex1-host -->

### 完整可运行源码（Profile/Bundle 纯插件化总装宿主）

#### 示例 8-1：Profile/Bundle 总装验证

完整文件：`stages/stage-08-studio-and-evals/examples/01-profile-and-bundle-assembly.ts`

```ts
/**
 * 示例 8-1：Profile / Bundle 纯插件化总装（CLI 与 Web 共用同一套 StudioHost）
 *
 * 运行：pnpm stage8:ex1
 *
 * 实验目标与预期输出：
 * - 通过单个 `createMiniDshStudio({ profile: 'cli', enableLoopbackMcp: true })` 一次性装配全部 16 个插件；
 * - 终端应打印出当前 profile、模型适配器信息、16 个完整工具清单（含 `read_spill`、`ws_*`、`skill`、`run_code`、`goal_*`、`team_task_*` 与 4 个 `mcp_demo_*`）、内置 Skill 以及已连接的回环 MCP 服务。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createMiniDshStudio } from '../capstone/studio-host.ts'

async function main(): Promise<void> {
  // 1. 创建隔离临时目录作为工作区根目录，避免示例运行污染当前仓库。
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ex1-'))
  // 2. 以 cli profile 装配完整 StudioHost，并开启内置回环 MCP 演示服务。
  const host = await createMiniDshStudio({ workspaceRoot: sandbox, profile: 'cli', enableLoopbackMcp: true })
  try {
    // 3. 检查运行形态与模型适配器（无 DEEPSEEK_API_KEY 时自动回退到 mock）。
    console.log('Profile:', host.profile, '| Provider/Model:', `${host.provider}/${host.model}`)
    // 4. 列出 root 作用域下所有对模型可见的工具 Schema，验证 16 个工具已无缝汇总到同一注册表。
    console.log('已装配工具总数:', host.tools.listSchemas('root').length)
    console.log('工具清单:', host.tools.listSchemas('root').map((t) => t.name).join(', '))
    // 5. 核验内置 Skills 预热结果与 MCP 回环服务连接状态（含该服务注册的工具数量）。
    console.log('已装配技能:', (await host.skills.list()).map((s) => s.name))
    console.log('已连接 MCP:', host.mcp.listConnections().map((c) => `${c.serverId}(${c.toolNames.length})`))
  } finally {
    // 6. 按标准顺序销毁宿主并清理临时目录，确保零句柄泄漏。
    await host.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
```

#### 配套核心模块：studio-host.ts

完整文件：`stages/stage-08-studio-and-evals/capstone/studio-host.ts`

```ts
/**
 * 阶段 8 大作业模块 2：Profile / Bundle 纯插件化总装宿主（StudioHost）
 *
 * 真正落实 DeepSeek Harness 终极架构思想：
 * **CLI 终端与 Web Studio 共享同一个 StudioHost 内核实例，零重复业务逻辑！**
 * 一次性集成 Stage 1 ～ Stage 7 全部能力：
 *   MiniCordis + Session + LlmRuntime/Retry + Guarded Tools + Spill + WorkspaceTools
 *   + ApprovalPolicy + SystemPrompt + Skills + MCP(可选) + PTC + AgentLoop
 *   + Compaction + Goal + Subagents + AgentTeam
 */

import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  createSessionPlugin,
  type Session,
  type SessionEvent,
  type SessionService,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRequest,
  type LlmRuntime,
  type MockScriptedTurn,
  type StreamChunk,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createApprovalPolicyPlugin, type ApprovalChoice } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService, type MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  createMcpPlugin,
  LoopbackMcpTransport,
  type McpClientManager,
} from '../../stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts'
import { createPtcRuntimePlugin } from '../../stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts'
import { createSampleMcpHandler } from '../../stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts'
import { createSkillsPlugin, InMemorySkillProvider, type SkillRegistry } from '../../stage-06-skills-mcp-ptc/capstone/skills-registry.ts'
import { AgentTeamService, createAgentTeamPlugin } from '../../stage-07-teams-and-goals/capstone/agent-team.ts'
import { createCompactionPlugin } from '../../stage-07-teams-and-goals/capstone/compaction.ts'
import { createGoalPlugin, GoalService } from '../../stage-07-teams-and-goals/capstone/goal-engine.ts'
import { createSubagentPlugin, SubagentManager } from '../../stage-07-teams-and-goals/capstone/subagent.ts'
import {
  applyLiveChunk,
  projectFromSession,
  type ConversationSnapshot,
  type LiveStreamDraft,
  type PendingApprovalView,
} from './conversation-projector.ts'

/**
 * `Session-Follow` 实时推流协议的帧判别联合类型。
 *
 * 将不同可靠性与频率的数据拆分为 5 类帧，避免“每个 token 落盘”或“断网丢失历史”：
 * - `baseline`：订阅建立/重连时的首帧权威快照，用于原子覆盖本地视图；
 * - `event`：已落盘的持久事件（带严格递增 seq）及更新后快照，支持 `?afterSeq=N` 精确追帧；
 * - `live-chunk`：高频低延迟的瞬态思考/正文增量，绝不写入持久 Session 日志；
 * - `live-end`：当前步流式生成结束信号，驱动宿主清理 `liveDraft` 防止与持久消息重复渲染；
 * - `approval-changed`：挂起审批列表变更通知，多终端/多标签页可同步弹出或收起审批卡片。
 */
export type FollowFrame =
  | { readonly type: 'baseline'; readonly snapshot: ConversationSnapshot }
  | { readonly type: 'event'; readonly event: SessionEvent; readonly snapshot: ConversationSnapshot }
  | { readonly type: 'live-chunk'; readonly turn: number; readonly step: number; readonly chunk: StreamChunk }
  | { readonly type: 'live-end'; readonly turn: number; readonly step: number }
  | { readonly type: 'approval-changed'; readonly pendingApprovals: readonly PendingApprovalView[] }

/**
 * `createMiniDshStudio()` 的装配配置项。
 *
 * 通过 `profile` 与交互开关驱动不同运行形态，而无需复制 Agent 循环逻辑：
 * - `'cli'`：终端交互模式，配合 `autoApprove: false` 弹出 `[y/a/n]` 人工审批；
 * - `'web'`：浏览器工作台模式，经 SSE 推流与 REST 审批按钮协同；
 * - `'eval'`：自动化评测模式，通常设 `autoApprove: true` 跳过人工弹窗，但单调安全守卫仍 100% 强制生效。
 */
export interface StudioHostOptions {
  /** Agent 可访问的工作区根目录（所有文件工具均被严格限制在此目录内） */
  readonly workspaceRoot: string
  /** 可选 Session JSONL 持久化目录；未传时仅驻留内存 */
  readonly persistDir?: string
  /** 运行形态标识，用于区分元数据标签与默认行为 */
  readonly profile?: 'cli' | 'web' | 'eval'
  /** 是否自动放行需要人工确认的风险工具（如 `ws_edit`）；不影响单调安全守卫拦截 `.env` */
  readonly autoApprove?: boolean
  /** 是否自动连接内置回环演示 MCP Server（提供 `mcp_demo_*` 工具） */
  readonly enableLoopbackMcp?: boolean
  /** 可选真实 DeepSeek API Key；未提供时自动回退到离线 `MockLlmAdapter` */
  readonly apiKey?: string
  /** 可选兼容 OpenAI 协议的自定义网关地址 */
  readonly baseUrl?: string
  /** 可选模型名（未传时真实模式默认 `deepseek-chat`，Mock 模式默认 `mock-studio-v1`） */
  readonly model?: string
  /** 可选自定义 Mock 脚本响应器（便于评测与测试注入特定轨迹） */
  readonly customMockResponder?: (req: LlmRequest, callIndex: number) => MockScriptedTurn
}

/**
 * 宿主内部维护的挂起审批记录：同时保存可序列化视图与用于唤醒工具流水线的 Promise resolve。
 */
interface PendingApprovalEntry {
  /** 对外广播给 UI/CLI 的只读展示视图 */
  readonly view: PendingApprovalView
  /** 调用后立即恢复被挂起的 `approval-policy` 钩子执行 */
  resolve(choice: ApprovalChoice): void
}

/**
 * 内置确定性 Mock 模型脚本响应器（无 `DEEPSEEK_API_KEY` 时开箱即用）。
 *
 * 按最新用户输入关键词与已收到的工具结果数量模拟三类典型轨迹：
 * 1. 提到 `.env`：发起 `ws_read('.env')`，用于演示 Stage 4 单调安全守卫拦截；
 * 2. 提到“修复/bug/Bug”：严格遵循 `ws_list -> ws_read -> ws_edit -> 汇总回复` 流程；
 * 3. 其他输入：直接流式输出问候回复。
 */
function defaultStudioMockResponder(req: LlmRequest): MockScriptedTurn {
  const userMessages = req.messages.filter((m) => m.role === 'user' && m.source === 'user')
  const latestUser = userMessages.at(-1)?.content.map((c) => ('text' in c ? c.text : '')).join('') ?? ''
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  const lastToolText = toolResults.length > 0 ? (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? '' : ''

  // 场景 A：安全红线演示——尝试读取敏感凭据文件 .env。
  if (latestUser.includes('.env') && toolResults.length === 0) {
    return {
      reasoning: '尝试读取用户提到的 .env 文件（预计会被 Stage 4 单调安全守卫拦截）。',
      toolCalls: [{ id: 'st_env', name: 'ws_read', arguments: { path: '.env' } }],
      chunkDelayMs: 6,
    }
  }

  // 场景 B：标准 Bug 修复多步工具流（先探索、再读取、后编辑、最后汇总）。
  if (latestUser.includes('修复') || latestUser.includes('bug') || latestUser.includes('Bug')) {
    if (toolResults.length === 0) {
      return {
        reasoning: '先列出工作区文件了解项目结构。',
        toolCalls: [{ id: 'st_1', name: 'ws_list', arguments: { path: '.' } }],
        chunkDelayMs: 6,
      }
    }
    if (toolResults.length === 1) {
      return {
        reasoning: '遵循 Read-Before-Edit 原则，读取 math.ts 源码。',
        toolCalls: [{ id: 'st_2', name: 'ws_read', arguments: { path: 'math.ts', maxLines: 50 } }],
        chunkDelayMs: 6,
      }
    }
    if (toolResults.length === 2 && lastToolText.includes('a - b')) {
      return {
        reasoning: '定位到逻辑 Bug：return a - b 应改为 return a + b，发起 ws_edit（将触发审批流）。',
        toolCalls: [
          {
            id: 'st_3',
            name: 'ws_edit',
            arguments: { path: 'math.ts', findText: 'return a - b', replaceText: 'return a + b' },
          },
        ],
        chunkDelayMs: 6,
      }
    }
    return {
      reasoning: '全部工具步骤已完成，向用户汇总结果。',
      text: `已完成排查与处理！最新工具状态：\n${lastToolText}`,
      chunkDelayMs: 6,
    }
  }

  // 场景 C：已有工具结果但非 bug 修复指令时，简要回显工具输出。
  if (toolResults.length > 0) {
    return {
      text: `工具执行结果已收到：\n${lastToolText}`,
      chunkDelayMs: 6,
    }
  }

  // 场景 D：常规问答，直接流式回复问候与能力简介。
  return {
    reasoning: '用户发起常规问答，直接流式回复。',
    text: `你好！我是 Mini-DSH Studio（profile=${req.config.model}）。我已集成 Skills、MCP、PTC、Goal 与 Agent Teams。`,
    chunkDelayMs: 6,
  }
}

/**
 * 统一宿主控制器（StudioHost）：CLI、Web Server 与 Evals 共享的唯一业务真相源。
 *
 * 职责边界：
 * - 持有 `MiniContext` 微内核及全部已装配核心服务引用；
 * - 管理活跃会话句柄（`handles`）、瞬态流草稿（`liveDrafts`）、订阅者（`followers`）与挂起审批队列（`pendingApprovals`）；
 * - 对外暴露统一的 `Session-Follow` 订阅协议与控制操作（发送、纠偏、取消、Fork、审批裁决、优雅销毁）。
 */
export class StudioHost {
  readonly ctx: MiniContext
  readonly profile: 'cli' | 'web' | 'eval'
  readonly provider: string
  readonly model: string
  readonly sessions: SessionService
  readonly tools: ToolRegistry
  readonly skills: SkillRegistry
  readonly mcp: McpClientManager
  readonly goals: GoalService
  readonly team: AgentTeamService
  readonly subagents: SubagentManager
  readonly agents: AgentLoopService

  /** sessionId -> Agent 运行句柄映射表 */
  private readonly handles = new Map<string, AgentHandle>()
  /** sessionId -> 正在生成的瞬态草稿（仅内存态，`live-end` 时必须立即删除防双重渲染） */
  private readonly liveDrafts = new Map<string, LiveStreamDraft>()
  /** sessionId -> 当前订阅该会话 `FollowFrame` 的监听器集合 */
  private readonly followers = new Map<string, Set<(frame: FollowFrame) => void>>()
  /** approvalId -> 挂起中的人工审批条目（包含 Promise resolve） */
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  /** 单调递增的审批编号计数器 */
  private approvalSeq = 0
  /** 首个创建的会话，作为 `agentTeam` 插件读取共享任务板事件的默认主会话 */
  private primarySession: Session | undefined

  /**
   * 从已挂载全部插件的 `MiniContext` 中解析核心服务，并挂接瞬态流式事件转发。
   */
  constructor(ctx: MiniContext, options: StudioHostOptions, provider: string, model: string) {
    this.ctx = ctx
    this.profile = options.profile ?? 'web'
    this.provider = provider
    this.model = model
    // 1. 通过 Capability Seam 一次性获取 Stage 2~7 注册的全部服务引用。
    this.sessions = ctx.getService<SessionService>('sessions')
    this.tools = ctx.getService<ToolRegistry>('tools')
    this.skills = ctx.getService<SkillRegistry>('skills')
    this.mcp = ctx.getService<McpClientManager>('mcp')
    this.goals = ctx.getService<GoalService>('goals')
    this.team = ctx.getService<AgentTeamService>('agentTeam')
    this.subagents = ctx.getService<SubagentManager>('subagents')
    this.agents = ctx.getService<AgentLoopService>('agents')

    // 2. 监听瞬态流帧并广播给实时 Follow 订阅者（不写入持久 Session 日志）。
    ctx.on(
      'agent/assistant-stream',
      (agent: MiniAgent, frame: { type: string; turn: number; step: number; chunk?: StreamChunk }) => {
        if (frame.type === 'chunk' && frame.chunk) {
          // 累积当前步骤的实时草稿，并广播低延迟 live-chunk 帧。
          const nextDraft = applyLiveChunk(this.liveDrafts.get(agent.id), frame.turn, frame.step, frame.chunk)
          this.liveDrafts.set(agent.id, nextDraft)
          this.broadcast(agent.id, { type: 'live-chunk', turn: frame.turn, step: frame.step, chunk: frame.chunk })
        } else if (frame.type === 'end') {
          // 关键不变式：end 帧到达时完整 assistant/message 已落盘，必须立即删除 liveDraft，
          // 否则后续 projectFromSession() 会在末尾把同一段内容再渲染一遍！
          this.liveDrafts.delete(agent.id)
          this.broadcast(agent.id, { type: 'live-end', turn: frame.turn, step: frame.step })
        }
      },
    )
  }

  /** 返回主会话引用（供 `createAgentTeamPlugin` 延迟回调查询共享任务板） */
  getPrimarySession(): Session | undefined {
    return this.primarySession
  }

  /**
   * 注册一次挂起审批请求并广播 `approval-changed` 帧（供 CLI 或 Web UI 弹出允许/拒绝操作）。
   *
   * @returns 在人类（或 `dispose()`）调用裁决后兑现的 `Promise<ApprovalChoice>`
   */
  requestApproval(sessionId: string, toolName: string, args: Record<string, unknown>, reason: string): Promise<ApprovalChoice> {
    this.approvalSeq += 1
    const approvalId = `apr_${this.approvalSeq}`
    const view: PendingApprovalView = {
      approvalId,
      sessionId,
      toolName,
      argumentsText: JSON.stringify(args),
      reason,
    }
    return new Promise<ApprovalChoice>((resolve) => {
      // 将 resolve 句柄存入 Map 挂起工具流水线，直到收到远程/终端决策或宿主销毁。
      this.pendingApprovals.set(approvalId, { view, resolve })
      this.broadcastApprovals(sessionId)
    })
  }

  /**
   * 裁决指定审批请求，恢复挂起的工具执行并同步广播最新挂起列表。
   *
   * @returns 命中并成功裁决返回 `true`；若审批 ID 不存在或已被处理返回 `false`
   */
  resolveApproval(approvalId: string, choice: ApprovalChoice): boolean {
    const entry = this.pendingApprovals.get(approvalId)
    if (!entry) return false
    // 先从 Map 删除再 resolve，防止重复点击或广播期间仍显示已处理卡片。
    this.pendingApprovals.delete(approvalId)
    entry.resolve(choice)
    this.broadcastApprovals(entry.view.sessionId)
    return true
  }

  /** 过滤出归属指定会话的挂起审批视图列表 */
  private pendingFor(sessionId: string): PendingApprovalView[] {
    return [...this.pendingApprovals.values()].filter((e) => e.view.sessionId === sessionId).map((e) => e.view)
  }

  /** 向指定会话的全部订阅者广播最新的挂起审批列表（多标签页即时同步） */
  private broadcastApprovals(sessionId: string): void {
    this.broadcast(sessionId, { type: 'approval-changed', pendingApprovals: this.pendingFor(sessionId) })
  }

  /** 向订阅某会话的全部监听器 fan-out 发送一帧 `FollowFrame` */
  private broadcast(sessionId: string, frame: FollowFrame): void {
    const set = this.followers.get(sessionId)
    if (!set) return
    for (const cb of set) cb(frame)
  }

  /**
   * 创建或挂载一个会话，并把该会话的持久事件流接入 `FollowFrame` 广播通道。
   *
   * @param sessionId 可选自定义会话 ID；若传入 `existingSession` 则优先复用其 ID
   * @param existingSession 可选已有会话（如 `forkSession()` 派生出的分支会话）
   */
  async createSession(sessionId?: string, existingSession?: Session): Promise<AgentHandle> {
    const id = existingSession?.id ?? sessionId ?? `studio_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
    const handle = await this.agents.create({
      sessionId: id,
      existingSession,
      meta: { label: `studio:${this.profile}` },
      options: { provider: this.provider, model: this.model, maxStepsPerTurn: 12 },
    })
    this.handles.set(handle.agent.id, handle)
    // 记录首个创建的会话为 primarySession，供团队共享任务板投影使用。
    if (!this.primarySession) this.primarySession = handle.agent.session

    // 每落盘一条持久事件，就立刻附带最新权威快照广播给所有在线订阅者。
    handle.agent.session.subscribe((ev) => {
      this.broadcast(handle.agent.id, {
        type: 'event',
        event: ev,
        snapshot: this.getSnapshot(handle.agent.id)!,
      })
    })
    return handle
  }

  /** 列出当前宿主管理的全部会话摘要（用于侧边栏渲染与 `/sessions` 命令） */
  listSessions(): Array<{ id: string; status: 'idle' | 'running'; events: number; lastSeq: number }> {
    return [...this.handles.values()].map((h) => ({
      id: h.agent.id,
      status: h.agent.status,
      events: h.agent.session.length,
      lastSeq: h.agent.session.length - 1,
    }))
  }

  /** 根据会话 ID 获取对应的 `MiniAgent` 运行时实例 */
  getAgent(sessionId: string): MiniAgent | undefined {
    return this.handles.get(sessionId)?.agent
  }

  /** 实时派生指定会话的完整 `ConversationSnapshot`（合并持久事件、草稿与挂起审批） */
  getSnapshot(sessionId: string): ConversationSnapshot | undefined {
    const agent = this.getAgent(sessionId)
    if (!agent) return undefined
    return projectFromSession(agent.session, {
      liveDraft: this.liveDrafts.get(sessionId),
      status: agent.status,
      pendingApprovals: this.pendingFor(sessionId),
    })
  }

  /** 向指定会话的 followup 队列投递一条普通用户指令 */
  sendPrompt(sessionId: string, text: string): boolean {
    const agent = this.getAgent(sessionId)
    if (!agent) return false
    agent.followup(text)
    return true
  }

  /** 在 Agent 运行中途向 steer 队列注入纠偏指令 */
  steer(sessionId: string, text: string): boolean {
    const agent = this.getAgent(sessionId)
    if (!agent) return false
    agent.steer(text)
    return true
  }

  /** 优雅取消指定会话正在执行的轮次（保留已完成前缀） */
  cancel(sessionId: string, reason = 'user-cancelled'): boolean {
    const agent = this.getAgent(sessionId)
    if (!agent) return false
    agent.cancel(reason)
    return true
  }

  /** 基于现有会话无损 Fork 出一条带着完整历史前缀的新分支会话 */
  async forkSession(sessionId: string, newId?: string): Promise<AgentHandle | undefined> {
    const agent = this.getAgent(sessionId)
    if (!agent) return undefined
    const forked = agent.session.fork(newId ?? `${sessionId}_fork_${Date.now().toString(36)}`)
    return this.createSession(forked.id, forked)
  }

  /**
   * 订阅指定会话的 `baseline` + 增量持久事件 + 瞬态流分块。
   *
   * 断线重连语义：当传入 `afterSeq` 时，先推送一次权威 `baseline` 原子校正整体状态，
   * 再按序重放 `ev.seq > afterSeq` 的持久事件，实现不丢不重追帧。
   *
   * @returns 幂等的退订函数，断开连接或组件卸载时必须调用以防内存泄漏
   */
  subscribeFollow(sessionId: string, listener: (frame: FollowFrame) => void, afterSeq?: number): () => void {
    const snap = this.getSnapshot(sessionId)
    if (snap) {
      const agent = this.getAgent(sessionId)
      if (afterSeq !== undefined && agent) {
        // 断线重连补帧模式：先给权威 baseline，再仅重放 afterSeq 之后的新持久事件。
        listener({ type: 'baseline', snapshot: snap })
        for (const ev of agent.session.events()) {
          if (ev.seq > afterSeq) {
            listener({ type: 'event', event: ev, snapshot: snap })
          }
        }
      } else {
        // 首次订阅：直接推送当前权威 baseline 快照。
        listener({ type: 'baseline', snapshot: snap })
      }
    }

    // 登记订阅回调，并在退订时若 Set 已空则回收键，避免僵尸会话键驻留内存。
    let set = this.followers.get(sessionId)
    if (!set) {
      set = new Set()
      this.followers.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.followers.delete(sessionId)
    }
  }

  /**
   * 优雅销毁宿主：先拒绝全部挂起审批防止 Promise 泄漏，再依次释放 Agent、MCP 与微内核作用域。
   */
  async dispose(): Promise<void> {
    // 1. 关键清理：若仍有工具协程卡在 `await requestApproval()`，统一 resolve('deny') 让其安全退出。
    for (const [, entry] of this.pendingApprovals.entries()) {
      entry.resolve('deny')
    }
    this.pendingApprovals.clear()
    // 2. 清空全部跟随订阅者，停止后续广播。
    this.followers.clear()
    // 3. 销毁所有活跃 Agent 循环与 MCP 长连接，最后释放 MiniContext 副作用。
    await this.agents.disposeAll()
    await this.mcp.disconnectAll()
    this.ctx.dispose()
  }
}

/**
 * 纯插件化工厂函数：一次性装配 Stage 1~7 全部 16 个核心插件并返回统一 `StudioHost`。
 *
 * 为什么用 `let hostRef: StudioHost | undefined` 延迟闭包？
 * - `createApprovalPolicyPlugin` 与 `createAgentTeamPlugin` 必须在 `new StudioHost(...)` 之前挂载；
 * - 但它们的回调函数需要访问尚未构造出来的宿主实例（`requestApproval` / `getPrimarySession`）；
 * - 借助闭包延迟读取 `hostRef`，既消除了循环初始化依赖，又保持了插件的纯粹装配顺序。
 */
export async function createMiniDshStudio(options: StudioHostOptions): Promise<StudioHost> {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const ctx = new MiniContext('root')
  let hostRef: StudioHost | undefined

  // --- 以下 16 个插件彼此仅通过 Capability Seams 与事件总线协作，无循环直接依赖 ---
  // 1. 记忆层：不可变事件溯源日志（可选持久化到 persistDir）
  ctx.plugin(createSessionPlugin(options.persistDir))
  // 2. 大脑层：统一流式 LLM 网关
  ctx.plugin(createLlmRuntimePlugin())
  // 3. 弹性层：传输异常指数退避重试
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  // 4. 双手层：6 步受守卫工具执行流水线
  ctx.plugin(createToolRegistryPlugin())
  // 5. 减负层：超大工具输出溢写磁盘并提供 read_spill 按需翻阅
  ctx.plugin(createSpillPolicyPlugin({ spillDir: path.join(workspaceRoot, '.mini-dsh-spills'), maxInlineChars: 2000 }))
  // 6. 能力层：受工作区边界与单调守卫保护的文件工具集（ws_list/read/grep/edit）
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  // 7. 安全审批层：拦截风险工具（ws_edit），通过 hostRef 延迟闭包接入统一审批挂起队列
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: async (env, reason) => {
        if (options.autoApprove) return 'allow-session'
        if (!hostRef) return 'deny'
        return hostRef.requestApproval(env.scopeId.split('/').at(-1) ?? env.scopeId, env.name, env.arguments, reason)
      },
    }),
  )
  // 8. 提示层：静态段落与动态上下文分层拼接，保护 KV Cache 命中率
  ctx.plugin(createSystemPromptPlugin())
  // 9. 生态层：Agent Skills 渐进式披露注册中心
  ctx.plugin(createSkillsPlugin())
  // 10. 生态层：MCP JSON-RPC 2.0 桥接管理器
  ctx.plugin(createMcpPlugin())
  // 11. 生态层：node:vm 沙箱程序化工具调用（PTC）运行时
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 3000 }))
  // 12. 引擎层：Turn/Step/Inbox/Cancel 自主代理循环
  ctx.plugin(createAgentLoopPlugin())
  // 13. 长时层：工具配对平衡上下文压缩
  ctx.plugin(createCompactionPlugin({ tokenThreshold: 1200, keepRecentNodes: 2 }))
  // 14. 自主层：Goal CAS 状态机与 turn-stopping 自动续跑
  ctx.plugin(createGoalPlugin())
  // 15. 协作层：最小权限子代理命名树
  ctx.plugin(createSubagentPlugin())
  // 16. 协作层：无环 DAG 共享任务板（经 hostRef 延迟读取主会话）
  ctx.plugin(createAgentTeamPlugin(() => hostRef?.getPrimarySession()))

  // 注册系统提示词的静态人设段落与动态环境上下文。
  const sp = ctx.getService<SystemPromptService>('systemPrompt')
  sp.section({
    name: 'studio-persona',
    order: 100,
    text: '你是 Mini-DSH Studio 全栈 AI 编程平台。修改任何文件前必须先调用 ws_read，严禁触碰 .env 凭据文件。',
  })
  sp.context({
    name: 'studio-env',
    order: 100,
    text: '工作区: {{cwd}} | Profile: ' + (options.profile ?? 'web'),
  })

  // 注入内置示例 Skill 并执行预热，使 skill 工具开箱可用。
  const skills = ctx.getService<SkillRegistry>('skills')
  const bundled = new InMemorySkillProvider('studio-bundled')
  bundled.add({
    name: 'bug-fix-checklist',
    description: '定位并最小化修复代码 Bug 的标准流程',
    body: '1. 列目录；2. 读取目标文件；3. 最小精准修改；4. 输出修改摘要。',
  })
  skills.registerProvider(bundled)
  await skills.warmup('root')

  // 可选连接内置回环 MCP 示例服务，自动把 mcp_demo_* 工具桥接到 ToolRegistry。
  if (options.enableLoopbackMcp) {
    await ctx.getService<McpClientManager>('mcp').connect('demo', new LoopbackMcpTransport(createSampleMcpHandler()))
  }

  // 根据是否提供 API Key 自动切换真实 OpenAI 兼容适配器或确定性 Mock 适配器。
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-studio-v1')
  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(options.customMockResponder ?? defaultStudioMockResponder, 'mock'))
  }

  // 在所有插件就绪后构造 StudioHost 并回填 hostRef，使此前注册的延迟闭包立即可用。
  hostRef = new StudioHost(ctx, options, provider, model)
  return hostRef
}
```

<!-- END FULL-SOURCE:stage8-ex1-host -->
