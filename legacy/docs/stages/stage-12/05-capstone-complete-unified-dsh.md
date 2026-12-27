# 12.5 终极总装大作业：从零验收完整 `my-dsh` 与你的毕业指南

从 Stage 0 第一行 SSE 流解析开始，到 Stage 11 跨端协议与多端表面，再到这一章把十二层引擎全部焊进同一个 `MiniContext` 根宿主——你已经亲手走完了绝大多数开发者一辈子都只会“黑盒调用”的完整旅程。

这一节是 Stage 12 的终极总装大作业，也是整本书的收官验收章。我们不会再引入任何新概念，而是把目标聚焦在一件事上：用清晰的需求规格、分阶段里程碑（V1 → V2 → V3）、可重复执行的 TDD 测试与验收清单，带你把完整的 `my-dsh` 亲手拼出来、跑起来、验证到最后一条断言全绿。

## 需求、架构与目录规格

这个大作业的交付物由两部分组成：一个统一运行时装配核心 `unified-runtime.ts`（含内置的 `SlashCommandRegistry`、`createLocalRuntimeToolsPlugin()` 与纸墨风 Web Studio），以及一个零内核修改的全栈第三方插件 `code-review-plugin.ts`。配合 `cli.ts`、`demo.ts` 和 `unified-dsh.test.ts`，构成完整的终极交付目录：

```text
stages/stage-12-unified-dsh-and-extensions/
├── capstone/
│   ├── unified-runtime.ts           # createUnifiedDsh() 十二层总装与 Web Studio
│   ├── plugins/
│   │   └── code-review-plugin.ts    # 6 大扩展点全栈第三方审查插件
│   ├── cli.ts                       # 统一 `dsh` CLI 入口（支持 5 种 Profile 与 YAML Patch）
│   ├── demo.ts                      # 12 层端到端全链路演示脚本
│   └── unified-dsh.test.ts          # 12 项完整集成验收测试
├── examples/
│   ├── 01-unified-boot-and-trace.ts
│   ├── 02-stage10-tools-in-agent-loop.ts
│   ├── 03-extension-points-tour.ts
│   └── 04-custom-plugin-live.ts
└── starter/
    ├── unified-runtime.ts           # 你的练习骨架（V1–V3 TDD）
    ├── custom-plugin.ts             # 你的第三方插件练习骨架
    └── starter.test.ts              # 6 项红->绿 TDD 验收测试
```

核心需求必须同时满足五条硬指标：

1. **单一根宿主总装**：`createUnifiedDsh()` 在同一个 `MiniContext` 中装配并暴露全部 **30 个核心服务**，支持 `web`、`cli`、`desktop`、`sdk`、`sdk-minimal` 五种 Profile 与 YAML `patchYaml` 分层覆盖。
2. **真实全链路执行**：一条 `runPrompt()` 调用必须穿过 `AgentLoop`、`LlmRuntime`、`ToolRegistry`（含 `.env*` 单调安全守卫与 `PlanModeController` 只读拦截）、Stage 10 `ts_diagnostics` / `run_shell`、Stage 9 `session.v2.jsonl.gz` 持久化落盘与只读重加载、独立双视图 `ui-chat` / `ui-trajectory`，以及 `SessionReadStateStore` 未读角标。
3. **零内核修改全栈扩展**：`createCodeReviewPlugin()` 通过 `useExtension()` 动态挂载，一次打通工具、系统提示词、自定义投影、`studio.panels` 插槽、`review.listFindings` Typert lookup、`/review` 斜杠命令与 GitHub PR Webhook。
4. **内嵌 Web Studio 与统一 CLI**：支持 `GET /`、`GET /api/state`、`GET /api/trace`、`POST /api/chat`、`POST /api/mark-read`；CLI 支持 `--profile`、`--patch`、`--dump-config`、`--web`、`--port`、`--prompt`、`--with-review-plugin`、`--workspace`。
5. **对称幂等关机**：无论是单个扩展插件的 `disposePlugin()` 还是整机的 `dsh.dispose()`，都必须干净回收工具、插槽、命令、Typert resolver、HTTP 端口、定时器、文件锁与编译器服务，且重复调用 `dispose()` 不抛出异常。

## 里程碑：按 V1 → V2 → V3 节奏闯关

先运行一次练习骨架测试，体验经典的红灯起点：

```bash
pnpm test:starter stages/stage-12-unified-dsh-and-extensions/starter
```

你会看到 `starter.test.ts` 的 6 项测试全部提示 `TODO: 请按本阶段教程完成实现`。接着按下面三个里程碑逐步翻绿：

### 里程碑 V1：根宿主启动、配置合成与幂等关机

目标是通过 `starter.test.ts` 的第 1、2、6 项测试：

- 在 `starter/unified-runtime.ts` 中创建 `new MiniContext('root')`；
- 接入 Stage 9 `composeProfileConfig()` 与 `dumpComposedConfig()`，把 `profile` 和 `patchYaml` 合成 JSON；
- 至少挂载核心服务（如 `persistence`、`sessionProjections`、`sessions`、`llm`、`tools`、`systemPrompt`、`agents`、`slots`、`slashCommands`、`readStates`），并确保 `dispose()` 用 `disposed` 标志保证幂等且最终调用 `ctx.dispose()`。

### 里程碑 V2：打通 `runPrompt()` 全链路与 gzip 落盘

目标是通过 `starter.test.ts` 的第 3 项测试：

- 接入 Stage 2 `Session` 与 Stage 9 `ProductionSessionStore`，用串行 `mirrorWriteChain` 把持久事件镜像写入 `session.v2.jsonl.gz`；
- 接入 Stage 10 的 `createLocalRuntimeToolsPlugin()`（至少注册 `ts_diagnostics` 与 `run_shell`），配置 Mock 或真实 LLM Adapter；
- 在 `runPrompt()` 结束时依次执行 `await agent.whenIdle()`、`await mirrorWriteChain`、`await persistHandle.flush()`，并调用 `readStates.recordTurnCompleted(sessionId, turn)` 更新 `unreadCount`。

### 里程碑 V3：零内核修改挂载全栈插件与 `/review` 命令

目标是通过 `starter.test.ts` 的第 4、5 项测试：

- 在 `starter/unified-runtime.ts` 中实现 `useExtension(plugin)` 直接委托 `ctx.plugin(plugin)` 并返回 `Disposer`，实现 `executeSlashCommand()`；
- 在 `starter/custom-plugin.ts` 中实现 `createStarterCodeReviewPlugin()`，逐步接入工具、系统提示词、投影、插槽、Typert lookup、`/review` 斜杠命令和 Webhook，并把每个清理函数都注册进 `ctx.effect()`。

当 `pnpm test:starter stages/stage-12-unified-dsh-and-extensions/starter` 的 6 项测试全部变绿时，你不仅看懂了 Stage 12，而是真正亲手造出了一台属于自己的 `my-dsh`。

## 一键运行演示与全栈 Web 工作台

完成骨架练习（或直接检验成品）后，强烈建议你依次跑一遍这两条命令，亲眼看看自己造出的系统有多鲜活：

### 1. 运行 12 层端到端演示脚本

```bash
pnpm stage12:capstone
```

你会看到完整的 7 步输出：从 `Profile: web | 已注册核心服务: 30 个` 开始，依次经过 `ts_diagnostics`（`Chat 气泡数: 2 | Trajectory 步骤数: 5`）、`run_shell`、`code-review-plugin` 六大扩展点（`Typert review.listFindings 条数: 3`、`Slot studio.panels 数量: 1`、`code-review-summary` 投影）、`session.v2.jsonl.gz` 只读重加载（`12` 条事件）、Web Studio `/api/state`（`unreadCount=1, traceCount=33`），最后打印最近 8 条 12 层生命周期 Trace 并由 `dispose()` 优雅释放全部句柄。

### 2. 启动带代码审查插件的纸墨风 Web Studio

```bash
pnpm dsh --web --with-review-plugin
```

命令会在本地自动分配端口并打印 `my-dsh Web Studio 已启动: http://127.0.0.1:<port>`。在浏览器打开这个地址，你可以：

- 输入“请运行 ts 类型诊断”体验 Stage 10 真实 TypeScript Compiler API 诊断；
- 输入“请 review 当前变更并记录审查发现”触发 `code-review-plugin`；
- 在右上角自由切换 `ui-chat` 精简对话视图和 `ui-trajectory` 完整工程轨迹视图；
- 在右侧卡片实时查看 `planMode`、`persistedPath`、`slots`、`projections` 与 `slashCommands` 快照。

如果你手头有 DeepSeek 或其他 OpenAI 兼容接口的 API Key，只需在启动前设置环境变量 `DEEPSEEK_API_KEY`（或 `OPENAI_API_KEY`），`cli.ts` 就会自动从离线智能 Mock 切换到真实流式模型调用。

## 完整项目源码清单

Stage 12 大作业的全部实现由以下 **5 个完整源文件**组成，没有任何截断或隐藏模块（运行 `pnpm docs:sync-code` 后，完整字节级源码将自动同步嵌入到本节下方）：

1. `stages/stage-12-unified-dsh-and-extensions/capstone/unified-runtime.ts`：统一 12 层 `createUnifiedDsh()` 装配工厂、`SlashCommandRegistry`、`createLocalRuntimeToolsPlugin()`、智能 Mock、事件镜像、双视图转换与内嵌 Web Studio HTTP 服务。
2. `stages/stage-12-unified-dsh-and-extensions/capstone/plugins/code-review-plugin.ts`：零内核修改、同时接入 6 个官方扩展点的全栈第三方代码审查插件 `createCodeReviewPlugin()`。
3. `stages/stage-12-unified-dsh-and-extensions/capstone/cli.ts`：支持 5 种 Profile、YAML Patch、`--dump-config`、`--web`、`--prompt` 与 `--with-review-plugin` 的统一 `dsh` 命令行入口。
4. `stages/stage-12-unified-dsh-and-extensions/capstone/demo.ts`：完整串起全部 12 层与 HTTP API 验证的端到端演示脚本。
5. `stages/stage-12-unified-dsh-and-extensions/capstone/unified-dsh.test.ts`：覆盖服务装配、TS 诊断、Shell、`.env` 安全红线、Plan 只读模式、6 大扩展点、Web Studio HTTP、CLI 配置覆盖与插件干净卸载的 **12 项验收测试**。

## 验收清单

在给自己签发“毕业证书”前，请逐项勾选以下验收标准：

- [ ] 运行 `pnpm typecheck` 零类型错误通过；
- [ ] 运行 `pnpm test stages/stage-12-unified-dsh-and-extensions/capstone/unified-dsh.test.ts` 全部 **12 项测试**通过；
- [ ] 运行 `pnpm test:starter stages/stage-12-unified-dsh-and-extensions/starter` 完成自己的 V1 → V2 → V3 实现并通过全部 **6 项 TDD 测试**；
- [ ] 运行 `pnpm stage12:ex1`、`pnpm stage12:ex2`、`pnpm stage12:ex3`、`pnpm stage12:ex4` 与 `pnpm stage12:capstone` 均正常退出且输出与源码一致；
- [ ] 运行 `pnpm dsh --profile sdk-minimal --dump-config` 能看到合成后的配置 JSON 与分层 `traces`；
- [ ] 运行 `pnpm dsh --web --with-review-plugin` 能在浏览器打开工作台、发送指令并切换 `ui-chat` / `ui-trajectory` 双视图；
- [ ] 确认在 `code-review-plugin.ts` 实现全部 6 个扩展点过程中，Stage 1–11 内核源码修改行数为 **0**；
- [ ] 确认插件卸载（`disposePlugin()`）后工具、插槽、斜杠命令与 Typert resolver 均被干净回收，仅保留 Typert 契约声明。

## 毕业寄语：从 `my-dsh` 出发，走向真正的工程世界

能一路坚持读到这里、并且亲手把代码跑通的同学，请先给自己一点实实在在的掌声。

回想一下刚翻开本书第一页的自己：那时候大模型可能还只是一个神奇的聊天黑盒，工具调用、流式 SSE、上下文压缩、事件溯源、沙箱隔离、MCP、Typert RPC 这些词听起来像是另一个世界的黑话。而今天，你不仅能用自己的话把每一层的职责讲清楚，还能亲手把 30 个核心服务装进同一个微内核、追踪一条真实请求的完整生命周期、并且在不改一行内核代码的前提下插拔全栈第三方插件。

最重要的是，你学会了一种**比某个具体框架更值钱的能力**：遇到再庞大的系统，也懂得把它拆成单向依赖的小模块、划清稳定内核与可变扩展的边界、用不可变事件留住真相、用 `dispose()` 收拾好自己申请的每一份资源。

如果你还想继续往前走，这里有三条非常踏实的下一步路线：

1. **探索真实的 `deepseek-harness` 代码库**：对照你在 12 个阶段里亲手造出的模块，去读真实工程里的包结构、错误处理、权限边界和跨端测试，你会惊喜地发现很多设计决策你已经提前理解了八九成。
2. **用 `my-dsh` 写一个真正解决自己痛点的插件**：不必宏大，哪怕是一个帮你自动总结 Git 提交的 `/commit-note` 插件、一个检查作业 README 规范的评审插件，或者一个对接课程日程的 Cron 提醒插件——用真实需求逼自己把 `ToolRegistry`、`SystemPromptService`、`SlotRegistry` 和 `ctx.effect()` 串一遍，你的成长速度会比单纯看书快十倍。
3. **坚持写测试与最小复现**：今后无论你在实习、科研还是开源贡献里遇到多棘手的 Bug，都别忘了 Stage 12 教给你的老朋友——先写一条能稳定复现问题的最小测试，再沿着 Trace 一站一站定位，修完后亲手验证资源有没有干净释放。

山高水长，代码常青。祝你在智能体工程的世界里，造出越来越酷、也越来越稳的东西。

---

<!-- BEGIN FULL-SOURCE:stage12-capstone-all -->

## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）

> 下面附带终极总装项目 **`Unified DSH`** 的全部 **5 个完整源文件**，没有任何省略。

#### 文件 1/5：unified-runtime.ts

完整文件：`stages/stage-12-unified-dsh-and-extensions/capstone/unified-runtime.ts`

```ts
/**
 * 阶段 12 大作业核心：统一可运行的 my-dsh 运行时（unified-runtime.ts）
 *
 * 本模块将阶段 1–11 的所有核心子系统真正焊接到同一个 `MiniContext` 根宿主中：
 * - Stage 1: `MiniContext` 插件微内核（统一生命周期、依赖注入与可逆副作用回收）
 * - Stage 9: `composeProfileConfig` / `dumpComposedConfig`、`ProductionSessionStore`（gzip 落盘）、
 *            `SessionProjectionRegistry`、`DeepSeekLlmApiExtensionRegistry`
 * - Stage 2: `createSessionPlugin`（不可变事件溯源日志，并实时镜像到 Stage 9 gzip 持久化）
 * - Stage 3: `createLlmRuntimePlugin` + `createLlmRetryPlugin`（支持真实 OpenAI/DeepSeek SSE 与智能 Mock）
 * - Stage 4: `createToolRegistryPlugin`、`createApprovalPolicyPlugin`、`createSpillPolicyPlugin`、
 *            `createWorkspaceToolsPlugin`（含 `.env*` 单调安全红线与 Read-Before-Edit）
 * - Stage 10: `createLocalRuntimeToolsPlugin`（封装沙箱、Shell、真实 TypeScript Compiler LSP、Plan 模式、Worktree）
 * - Stage 5: `createSystemPromptPlugin` + `createAgentLoopPlugin`（ReAct 循环与 KV-Cache 友好提示词）
 * - Stage 6: `createSkillsPlugin` + 可选 Loopback `createMcpPlugin`
 * - Stage 7: `createCompactionPlugin` + `createGoalPlugin` + `createSubagentPlugin` + `createAgentTeamPlugin`
 * - Stage 11: `StatefulPtcRuntime`、`ScheduleService`、`WebhookRuntime`、`TypertRegistry`、`TypertGateway`、
 *             `SessionReferenceManager`、`SessionReadStateStore`、`SlotRegistry`、
 *             独立双视图 `buildChatView` / `buildTrajectoryView` 以及内嵌纸墨风 Web Studio HTTP 服务。
 */

import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  MiniContext,
  type Disposer,
  type PluginDefinition,
} from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  createSessionPlugin,
  type Session,
  type SessionEvent,
  type SessionEventMap,
  type SessionService,
  type ToolCallBlock,
} from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  type LlmRequest,
  type LlmRuntime,
  type MockResponder,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import {
  createApprovalPolicyPlugin,
  type ApprovalChoice,
} from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import {
  createToolRegistryPlugin,
  defineTool,
  type ToolExecutionEnvelope,
  type ToolRegistry,
} from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import {
  createAgentLoopPlugin,
  type AgentHandle,
  type AgentLoopService,
  type MiniAgent,
} from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import {
  createSystemPromptPlugin,
  type SystemPromptService,
} from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  LoopbackMcpTransport,
  createMcpPlugin,
  type McpClientManager,
} from '../../stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts'
import { createSampleMcpHandler } from '../../stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts'
import {
  InMemorySkillProvider,
  createSkillsPlugin,
  type SkillRegistry,
} from '../../stage-06-skills-mcp-ptc/capstone/skills-registry.ts'
import { createAgentTeamPlugin } from '../../stage-07-teams-and-goals/capstone/agent-team.ts'
import { createCompactionPlugin } from '../../stage-07-teams-and-goals/capstone/compaction.ts'
import { createGoalPlugin } from '../../stage-07-teams-and-goals/capstone/goal-engine.ts'
import { createSubagentPlugin } from '../../stage-07-teams-and-goals/capstone/subagent.ts'
import {
  composeProfileConfig,
  dumpComposedConfig,
  type ComposedProfileConfig,
  type DshBundleConfig,
  type DshProfileConfig,
  type YamlObject,
} from '../../stage-09-boot-storage-and-wire/capstone/config-loader.ts'
import {
  ProductionSessionStore,
  asSessionId,
  generationFileName,
  type ProductionSessionEvent,
  type SessionHandle,
} from '../../stage-09-boot-storage-and-wire/capstone/production-persistence.ts'
import {
  SessionProjectionRegistry,
  type ProjectableSession,
  type ProjectionSnapshot,
} from '../../stage-09-boot-storage-and-wire/capstone/session-projections.ts'
import { DeepSeekLlmApiExtensionRegistry } from '../../stage-09-boot-storage-and-wire/capstone/wire-extensions.ts'
import { TypeScriptCompilerLspProvider } from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts'
import { LocalShellExecutor } from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts'
import {
  LocalSandboxProvider,
  LocalSubprocessService,
  SandboxPolicyService,
} from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts'
import {
  PlanModeController,
  WorktreeService,
  type PlanModeValue,
} from '../../stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts'
import {
  ScheduleService,
  WebhookRuntime,
} from '../../stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  type ChatViewModel,
  type DshProfileName,
  type RawSessionLogEntry,
  type TrajectoryViewModel,
} from '../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import { StatefulPtcRuntime } from '../../stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts'
import {
  SessionReadStateStore,
  SessionReferenceManager,
  TypertGateway,
  TypertRegistry,
} from '../../stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts'

// ===================== 1. 公共类型契约 =====================

/** 12 层统一运行时生命周期跟踪事件（用于端到端可观测排障） */
export interface TraceEvent {
  readonly index: number
  readonly layer:
    | 'stage-01-kernel'
    | 'stage-02-session'
    | 'stage-03-llm'
    | 'stage-04-tools'
    | 'stage-05-agent-loop'
    | 'stage-06-skills-mcp'
    | 'stage-07-goals-team'
    | 'stage-09-boot-storage'
    | 'stage-10-local-runtime'
    | 'stage-11-protocols-ui'
    | 'stage-12-extension'
  readonly stage: string
  readonly message: string
  readonly timestamp: number
  readonly data?: Record<string, unknown>
}

/** 斜杠命令执行结果 */
export interface SlashCommandResult {
  readonly handled: boolean
  readonly command: string
  readonly output: string
  readonly data?: unknown
}

/** 斜杠命令处理器签名 */
export type SlashCommandHandler = (
  args: string,
  runtimeCtx: { session: Session; trace: (layer: TraceEvent['layer'], stage: string, message: string, data?: Record<string, unknown>) => void },
) => Promise<SlashCommandResult | string> | SlashCommandResult | string

/** 斜杠命令注册中心服务（供第三方插件通过 `ctx.getService('slashCommands')` 挂载命令） */
export class SlashCommandRegistry {
  private readonly handlers = new Map<string, SlashCommandHandler>()

  register(name: string, handler: SlashCommandHandler): Disposer {
    const normalized = name.startsWith('/') ? name.slice(1).toLowerCase() : name.toLowerCase()
    this.handlers.set(normalized, handler)
    return () => {
      if (this.handlers.get(normalized) === handler) {
        this.handlers.delete(normalized)
      }
    }
  }

  has(name: string): boolean {
    const normalized = name.startsWith('/') ? name.slice(1).toLowerCase() : name.toLowerCase()
    return this.handlers.has(normalized)
  }

  list(): string[] {
    return [...this.handlers.keys()].sort().map((k) => `/${k}`)
  }

  async execute(
    input: string,
    runtimeCtx: { session: Session; trace: (layer: TraceEvent['layer'], stage: string, message: string, data?: Record<string, unknown>) => void },
  ): Promise<SlashCommandResult> {
    const trimmed = input.trim()
    if (!trimmed.startsWith('/')) {
      return { handled: false, command: trimmed, output: '不是有效的斜杠命令' }
    }
    const spaceIdx = trimmed.indexOf(' ')
    const rawCmd = spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)
    const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()
    const key = rawCmd.toLowerCase()
    const handler = this.handlers.get(key)
    if (!handler) {
      return {
        handled: false,
        command: `/${key}`,
        output: `未注册的斜杠命令: /${key}。可用命令: ${this.list().join(', ') || '(无)'}`,
      }
    }
    const result = await handler(args, runtimeCtx)
    if (typeof result === 'string') {
      return { handled: true, command: `/${key}`, output: result }
    }
    return result
  }
}

/** 统一 `my-dsh` 运行时启动配置 */
export interface UnifiedDshOptions {
  /** 运行画像（复用 Stage 11 的 5 种官方 Profile） */
  readonly profile?: DshProfileName
  /** 工作区根目录（用于 Stage 4 文件工具、Stage 10 Shell/LSP/Worktree） */
  readonly workspaceDir?: string
  /** gzip 会话持久化根目录（默认临时目录） */
  readonly persistDir?: string
  /** Spill 溢写目录（默认 `<persistDir>/spills`） */
  readonly spillDir?: string
  /** 主会话 ID（默认 `'unified-main'`） */
  readonly sessionId?: string
  /** 若提供真实 API Key，则切换为 `OpenAICompatibleAdapter` */
  readonly apiKey?: string
  /** 自定义 OpenAI 兼容接口地址 */
  readonly baseUrl?: string
  /** 模型名（默认 `'mock-dsh-v1'` 或 `'deepseek-chat'`） */
  readonly model?: string
  /** 分层覆盖补丁（YAML 字符串或对象） */
  readonly patchYaml?: string | YamlObject
  /** 是否挂载 Stage 6 Loopback MCP 示例服务（默认 `true`） */
  readonly enableMcpLoopback?: boolean
  /** 审批决策回调（默认自动 `allow-session`，测试可自定义拒绝） */
  readonly approvalHandler?: (env: Readonly<ToolExecutionEnvelope>, reason: string) => Promise<ApprovalChoice> | ApprovalChoice
  /** 自定义 Mock 剧本（仅在未提供 `apiKey` 时生效） */
  readonly mockResponder?: MockResponder
  /** 初始 Plan 模式（默认 `'off'`） */
  readonly initialPlanMode?: PlanModeValue
  /** 额外在启动阶段挂载的扩展插件列表 */
  readonly extensions?: readonly PluginDefinition[]
}

/** `runPrompt()` 返回的完整结构化结果 */
export interface RunPromptResult {
  readonly reply: string
  readonly turn: number
  readonly trace: TraceEvent[]
  readonly chatView: ChatViewModel
  readonly trajectoryView: TrajectoryViewModel
  readonly persistedPath: string
  readonly unreadCount: number
  readonly projections: ProjectionSnapshot
}

/** `/api/state` 与 `getState()` 返回的运行时全景快照 */
export interface UnifiedRuntimeState {
  readonly profile: DshProfileName
  readonly sessionId: string
  readonly planMode: PlanModeValue
  readonly persistedPath: string
  readonly unreadCount: number
  readonly eventCount: number
  readonly services: string[]
  readonly slashCommands: string[]
  readonly chatView: ChatViewModel
  readonly trajectoryView: TrajectoryViewModel
  readonly slots: Record<string, unknown[]>
  readonly projections: ProjectionSnapshot
  readonly traceCount: number
}

/** 统一 `my-dsh` 运行时实例句柄 */
export interface UnifiedDshInstance {
  readonly ctx: MiniContext
  readonly profile: DshProfileName
  readonly composedConfig: ComposedProfileConfig
  readonly sessionId: string
  readonly session: Session
  readonly agent: MiniAgent
  readonly persistence: ProductionSessionStore
  readonly projections: SessionProjectionRegistry
  readonly wireExtensions: DeepSeekLlmApiExtensionRegistry
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly lsp: TypeScriptCompilerLspProvider
  readonly planMode: PlanModeController
  readonly worktrees: WorktreeService
  readonly ptc: StatefulPtcRuntime
  readonly schedules: ScheduleService
  readonly webhooks: WebhookRuntime
  readonly typertRegistry: TypertRegistry
  readonly typertGateway: TypertGateway
  readonly sessionRefs: SessionReferenceManager
  readonly readStates: SessionReadStateStore
  readonly slots: SlotRegistry
  readonly slashCommands: SlashCommandRegistry
  readonly trace: TraceEvent[]
  dumpConfig(): string
  useExtension(plugin: PluginDefinition): Disposer
  registerSlashCommand(name: string, handler: SlashCommandHandler): Disposer
  executeSlashCommand(input: string): Promise<SlashCommandResult>
  runPrompt(prompt: string): Promise<RunPromptResult>
  reloadPersistedSession(sessionId?: string): Promise<ProductionSessionEvent[]>
  getState(): UnifiedRuntimeState
  startWebServer(port?: number, host?: string): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

// ===================== 2. Stage 10 本地运行时工具插件 =====================

export interface LocalRuntimePluginOptions {
  readonly workspaceDir: string
  readonly sessionId: string
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly lsp: TypeScriptCompilerLspProvider
  readonly planMode: PlanModeController
  readonly worktrees: WorktreeService
  readonly recordTrace: (
    layer: TraceEvent['layer'],
    stage: string,
    message: string,
    data?: Record<string, unknown>,
  ) => void
}

/** 需要被 Plan 模式只读策略拦截的写/副作用工具集合 */
const PLAN_MODE_MUTATING_TOOLS = new Set([
  'ws_edit',
  'run_shell',
  'record_review_finding',
])

/**
 * 将 Stage 10 核心服务（沙箱、Shell、真实 TS Compiler LSP、Plan 模式、Worktree）
 * 封装为标准的 Stage 1 `MiniContext` 插件，并把受守卫的工具注册进 Stage 4 `ToolRegistry`。
 */
export function createLocalRuntimeToolsPlugin(options: LocalRuntimePluginOptions): PluginDefinition {
  const { workspaceDir, sessionId, sandbox, shell, lsp, planMode, worktrees, recordTrace } = options

  return {
    name: 'stage-10-local-runtime-tools',
    inject: ['tools', 'systemPrompt'],
    provides: ['sandbox', 'shell', 'lsp', 'planMode', 'worktrees'],
    apply(ctx: MiniContext) {
      // 1. 将 Stage 10 核心能力正式暴露为 MiniContext 服务，供其他插件依赖注入
      ctx.provide('sandbox', sandbox)
      ctx.provide('shell', shell)
      ctx.provide('lsp', lsp)
      ctx.provide('planMode', planMode)
      ctx.provide('worktrees', worktrees)

      const tools = ctx.getService<ToolRegistry>('tools')
      const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')

      // 2. Plan 模式静态政策段（固定 order: 50，保护 KV-Cache）
      systemPrompt.section({
        name: 'plan:policy',
        order: 50,
        text: () => planMode.buildPolicySection(sessionId).content,
      })

      // 3. 在 Stage 4 tools/pre-execute 瀑布流前置挂载 Plan 模式只读守卫
      ctx.on(
        'tools/pre-execute',
        (env: ToolExecutionEnvelope, next: () => unknown) => {
          if (planMode.get(sessionId) === 'plan' && PLAN_MODE_MUTATING_TOOLS.has(env.name)) {
            recordTrace('stage-10-local-runtime', 'plan-mode-deny', `Plan 只读模式拦截变更工具: ${env.name}`)
            return {
              action: 'deny' as const,
              reason: `Plan 模式只读保护：当前禁止执行变更工具 "${env.name}"，请先切换为 off 或提交计划审批`,
            }
          }
          return next()
        },
        { prepend: true },
      )

      // 4. 注册受守卫的 `run_shell` 工具（复用 Stage 10 LocalShellExecutor + 环境变量净化）
      tools.register(
        defineTool<{ command: string; timeoutMs?: number }>({
          name: 'run_shell',
          description: '在受环境变量净化的本地 Shell 中执行命令（受 Plan 模式与审批策略约束）',
          parameters: {
            command: { type: 'string', description: '要执行的 Shell 命令', required: true },
            timeoutMs: { type: 'integer', description: '超时毫秒数，默认 5000' },
          },
          isConcurrencySafe: false,
          timeoutMs: 10_000,
          async execute(args) {
            recordTrace('stage-10-local-runtime', 'run_shell', `执行 Shell: ${args.command}`)
            const res = await shell.run({
              command: args.command,
              cwd: workspaceDir,
              timeoutMs: args.timeoutMs ?? 5000,
            })
            return {
              exitCode: res.exitCode,
              stdout: res.stdout.trim(),
              stderr: res.stderr.trim(),
              timedOut: res.timedOut,
              aborted: res.aborted,
              durationMs: res.durationMs,
            }
          },
        }),
      )

      // 5. 注册真实 TypeScript Compiler API 语义诊断工具 `ts_diagnostics`
      tools.register(
        defineTool<{ filePath: string; code?: string }>({
          name: 'ts_diagnostics',
          description: '使用真实 TypeScript LanguageService 对指定文件或代码片段执行语义诊断（只读并发安全）',
          parameters: {
            filePath: { type: 'string', description: '相对或绝对 TypeScript 文件路径', required: true },
            code: { type: 'string', description: '可选：待直接诊断的内存 TypeScript 源码' },
          },
          isConcurrencySafe: true,
          timeoutMs: 8000,
          async execute(args) {
            const fullPath = path.resolve(workspaceDir, args.filePath)
            if (args.code !== undefined) {
              lsp.updateFile(fullPath, args.code)
            } else if (!fs.existsSync(fullPath)) {
              return { filePath: args.filePath, diagnostics: [], note: '文件不存在，未执行诊断' }
            }
            const diagnostics = lsp.getDiagnostics(fullPath)
            recordTrace('stage-10-local-runtime', 'ts_diagnostics', `TS 诊断完成: ${args.filePath}`, {
              count: diagnostics.length,
            })
            return {
              filePath: args.filePath,
              diagnosticCount: diagnostics.length,
              diagnostics,
            }
          },
        }),
      )

      // 6. 注册 `plan_mode` 工具（查询/切换/退出审批）
      tools.register(
        defineTool<{ action: 'get' | 'set' | 'exit'; mode?: PlanModeValue; planMarkdown?: string }>({
          name: 'plan_mode',
          description: '查询或切换 Plan 只读规划模式，或提交以 # 开头的 Markdown 计划文档',
          parameters: {
            action: { type: 'string', enum: ['get', 'set', 'exit'], required: true },
            mode: { type: 'string', enum: ['off', 'plan'] },
            planMarkdown: { type: 'string' },
          },
          isConcurrencySafe: false,
          async execute(args) {
            if (args.action === 'get') {
              return { mode: planMode.get(sessionId), pending: planMode.getPending(sessionId) }
            }
            if (args.action === 'set') {
              const target = args.mode ?? 'plan'
              const status = planMode.set(sessionId, target)
              return { mode: planMode.get(sessionId), status }
            }
            return planMode.exitPlanMode(sessionId, args.planMarkdown ?? '', { action: 'approve' })
          },
        }),
      )
    },
  }
}

// ===================== 3. Profile 默认配置构建与智能 Mock =====================

/** 各 Profile 对应的 Stage 9 Bundle 声明 */
const PROFILE_BUNDLES: Record<DshProfileName, DshBundleConfig[]> = {
  web: [
    {
      name: 'core',
      defaults: { surface: 'web', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
    {
      name: 'web-studio',
      defaults: { web: { host: '127.0.0.1', port: 0, views: ['ui-chat', 'ui-trajectory'] } },
      plugins: [{ name: 'ui-slots' }, { name: 'typert-gateway' }],
    },
  ],
  cli: [
    {
      name: 'core',
      defaults: { surface: 'cli', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
  ],
  desktop: [
    {
      name: 'core',
      defaults: { surface: 'desktop', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
    {
      name: 'desktop-host',
      defaults: { desktop: { isolatedProfile: true, ipc: 'node-ipc' } },
      plugins: [{ name: 'ui-slots' }, { name: 'typert-gateway' }],
    },
  ],
  sdk: [
    {
      name: 'core',
      defaults: { surface: 'sdk', persistence: { format: 'v2-gzip' }, sandbox: { mode: 'workspace-write' } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }, { name: 'tool-registry' }],
    },
  ],
  'sdk-minimal': [
    {
      name: 'minimal',
      defaults: { surface: 'sdk-minimal', persistence: { format: 'v2-gzip' }, features: { ptc: false, mcp: false } },
      plugins: [{ name: 'session-service' }, { name: 'llm-runtime' }],
    },
  ],
}

/** 根据最后一条用户消息生成确定性的多步工具调用剧本 */
function createDefaultSmartMockResponder(): MockResponder {
  const stepTracker = new Map<string, number>()

  return (request: LlmRequest): MockScriptedTurn => {
    const messages = request.messages
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.source === 'user')
    const userText =
      lastUser?.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join(' ') ?? ''
    const hasTool = (name: string) => Boolean(request.tools?.some((t) => t.name === name))

    const key = lastUser && lastUser.role === 'user' ? lastUser.id : 'default'
    const turnStage = stepTracker.get(key) ?? 0
    stepTracker.set(key, turnStage + 1)

    // 场景 1：显式请求审查并记录发现（配合 code-review-plugin）
    if (/(review|审查|评审)/i.test(userText) && hasTool('record_review_finding')) {
      if (turnStage === 0) {
        return {
          reasoning: '先检查当前类型诊断，再记录一条结构化代码审查结论。',
          toolCalls: [
            {
              id: `call_review_${turnStage}`,
              name: 'record_review_finding',
              arguments: {
                file: 'src/demo.ts',
                line: 1,
                severity: 'warning',
                summary: `自动审查完成：针对请求「${userText.slice(0, 40)}」建议补充边界校验`,
              },
            },
          ],
        }
      }
      return {
        text: '已完成代码审查并通过 `record_review_finding` 记录了 1 条 warning 级发现，请查看 `code-review-summary` 投影或 `review-findings-panel` 插槽。',
      }
    }

    // 场景 2：触发 Stage 10 TypeScript 诊断工具
    if (/(ts|type|诊断|diagnostic|类型)/i.test(userText) && hasTool('ts_diagnostics')) {
      if (turnStage === 0) {
        return {
          reasoning: '调用 Stage 10 的真实 TypeScript Compiler API 语义诊断工具检查示例代码。',
          toolCalls: [
            {
              id: `call_ts_${turnStage}`,
              name: 'ts_diagnostics',
              arguments: {
                filePath: '__virtual_check.ts',
                code: 'const count: number = "oops"; console.log(count);',
              },
            },
          ],
        }
      }
      return {
        text: '已通过 Stage 10 `ts_diagnostics` 完成真实 TypeScript 编译器诊断，并已将结果写入不可变会话日志与 gzip 存储。',
      }
    }

    // 场景 3：触发 Stage 10 run_shell 工具
    if (/(shell|echo|命令|终端)/i.test(userText) && hasTool('run_shell')) {
      if (turnStage === 0) {
        return {
          reasoning: '调用受环境变量净化的 run_shell 工具验证执行链路。',
          toolCalls: [
            {
              id: `call_sh_${turnStage}`,
              name: 'run_shell',
              arguments: { command: 'echo unified-dsh-shell-ok' },
            },
          ],
        }
      }
      return {
        text: '已通过 Stage 10 `run_shell` 完成命令执行，所有输出均已按 Stage 2/9/11 管线同步记录。',
      }
    }

    // 场景 4：访问 .env 安全红线演示
    if (/\.env/i.test(userText) && hasTool('ws_read')) {
      if (turnStage === 0) {
        return {
          toolCalls: [
            {
              id: `call_env_${turnStage}`,
              name: 'ws_read',
              arguments: { path: '.env' },
            },
          ],
        }
      }
      return {
        text: '尝试读取 `.env` 已被 Stage 4 单调安全守卫（Monotonic Guard）拒绝，凭据文件受到绝对保护。',
      }
    }

    // 场景 5：默认全链路演示（列目录 -> 执行一次 TS 诊断 -> 总结）
    if (turnStage === 0 && hasTool('ts_diagnostics')) {
      return {
        reasoning: '先调用 Stage 10 TypeScript 诊断工具验证全栈工具流水线。',
        toolCalls: [
          {
            id: `call_diag_${key}`,
            name: 'ts_diagnostics',
            arguments: {
              filePath: '__unified_probe.ts',
              code: 'const answer: number = 42; console.log(answer);',
            },
          },
        ],
      }
    }

    const lastToolResult = [...messages].reverse().find((m) => m.role === 'tool-result')
    const toolNote = lastToolResult ? `（已执行工具 ${lastToolResult.toolName}）` : ''
    return {
      text: `my-dsh 已完成处理${toolNote}：收到指令「${userText}」。事件已写入不可变日志并持久化为 gzip 代际文件。`,
    }
  }
}

// ===================== 4. 事件转换辅助函数 =====================

/** 将 Stage 2 会话事件投影为 Stage 9 生产级持久化事件载荷（用于 gzip 落盘） */
function toProductionEventDraft(
  ev: SessionEvent,
): Omit<ProductionSessionEvent, 'seq' | 'ts'> | null {
  if (ev.type === 'user/message') {
    const data = ev.data as SessionEventMap['user/message']
    if (data.message.source === 'context') return null
    const text = data.message.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
    return { type: 'user/message', data: { text } }
  }
  if (ev.type === 'assistant/message') {
    const data = ev.data as SessionEventMap['assistant/message']
    return {
      type: 'assistant/message',
      data: {
        content: data.message.content,
        provider: data.message.provider,
        model: data.message.model,
        stream: [],
      },
    }
  }
  if (ev.type === 'assistant/attempt') {
    const data = ev.data as SessionEventMap['assistant/attempt']
    return {
      type: 'assistant/attempt',
      data: {
        attemptIndex: data.step,
        provider: 'unified-dsh',
        model: data.status,
        errorMessage: data.error ?? data.status,
        durationMs: 0,
      },
    }
  }
  if (ev.type === 'tool/call') {
    const data = ev.data as SessionEventMap['tool/call']
    return {
      type: 'developer/message',
      data: {
        change: 'tool-addition',
        toolName: data.name,
        detail: data.arguments,
      },
    }
  }
  return null
}

/** 将 Stage 2 会话事件转换为 Stage 11 双视图共同消费的原始日志条目 */
function toRawLogEntries(events: readonly SessionEvent[]): RawSessionLogEntry[] {
  const entries: RawSessionLogEntry[] = []
  for (const ev of events) {
    if (ev.type === 'system/message') {
      const data = ev.data as SessionEventMap['system/message']
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({ id: `ev-${ev.seq}`, type: 'system', text, timestamp: ev.time })
    } else if (ev.type === 'user/message') {
      const data = ev.data as SessionEventMap['user/message']
      if (data.message.source === 'context') continue
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({ id: `ev-${ev.seq}`, type: 'user', text, timestamp: ev.time })
    } else if (ev.type === 'tool/call') {
      const data = ev.data as SessionEventMap['tool/call']
      let parsed: unknown = data.arguments
      try {
        parsed = JSON.parse(data.arguments || '{}')
      } catch {
        parsed = data.arguments
      }
      entries.push({
        id: `ev-${ev.seq}`,
        type: 'tool_call',
        toolName: data.name,
        input: parsed,
        timestamp: ev.time,
      })
    } else if (ev.type === 'tool/result') {
      const data = ev.data as SessionEventMap['tool/result']
      const text = data.message.content.map((c) => ('text' in c ? c.text : '')).join('\n')
      entries.push({
        id: `ev-${ev.seq}`,
        type: 'tool_result',
        toolName: data.message.toolName,
        output: { isError: Boolean(data.message.isError), text },
        timestamp: ev.time,
      })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as SessionEventMap['assistant/message']
      const text = data.message.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n')
      if (text) {
        entries.push({ id: `ev-${ev.seq}`, type: 'assistant', text, timestamp: ev.time })
      }
    }
  }
  return entries
}

// ===================== 5. 纸墨风 Web Studio HTML 渲染 =====================

function renderUnifiedWebStudioHtml(profile: DshProfileName, sessionId: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>my-dsh Unified Studio (${profile})</title>
  <style>
    :root {
      --paper: #faf6f0;
      --surface: #fffdf9;
      --ink: #1f2428;
      --muted: #5c636a;
      --border: #e6dfd3;
      --accent: #b45309;
      --accent-soft: #fef3c7;
      --badge: #b91c1c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-serif, Georgia, "Songti SC", "PingFang SC", system-ui, sans-serif;
      background: var(--paper);
      color: var(--ink);
      line-height: 1.55;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand h1 { font-size: 18px; margin: 0; letter-spacing: 0.01em; }
    .pill {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--paper);
      color: var(--muted);
    }
    .badge {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--badge);
      color: #fff;
    }
    .tabs button {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--ink);
      padding: 6px 14px;
      border-radius: 6px;
      cursor: pointer;
      margin-left: 6px;
      font-size: 13px;
    }
    .tabs button.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    main {
      display: grid;
      grid-template-columns: 1fr 320px;
      gap: 20px;
      max-width: 1180px;
      margin: 20px auto;
      padding: 0 20px 32px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .composer { display: flex; gap: 8px; margin-bottom: 14px; }
    .composer input {
      flex: 1;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--paper);
      color: var(--ink);
      font-size: 14px;
    }
    .composer button {
      background: var(--accent);
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 0 18px;
      cursor: pointer;
      font-weight: 600;
    }
    pre {
      background: #f5efe6;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      max-height: 460px;
      margin: 0;
    }
    h2 { font-size: 14px; margin: 0 0 10px; color: var(--accent); }
    .bubble { padding: 10px 12px; border-radius: 8px; margin-bottom: 10px; border: 1px solid var(--border); }
    .bubble.user { background: var(--accent-soft); }
    .bubble.assistant { background: #fff; }
    .meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; margin-bottom: 4px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>my-dsh 统一工作台</h1>
      <span class="pill">profile: ${profile}</span>
      <span class="pill">session: ${sessionId}</span>
      <span id="unread-badge" class="badge">未读 0</span>
    </div>
    <div class="tabs">
      <button id="btn-chat" class="active" onclick="switchView('chat')">ui-chat</button>
      <button id="btn-traj" onclick="switchView('trajectory')">ui-trajectory</button>
    </div>
  </header>
  <main>
    <section class="card">
      <div class="composer">
        <input id="prompt-input" type="text" placeholder="输入指令，例如：运行 ts 诊断 / 审查代码" />
        <button onclick="sendPrompt()">发送</button>
      </div>
      <div id="panel-chat"></div>
      <pre id="panel-traj" style="display:none"></pre>
    </section>
    <aside class="card">
      <h2>插槽与投影快照</h2>
      <pre id="panel-meta">加载中...</pre>
    </aside>
  </main>
  <script>
    function switchView(mode) {
      document.getElementById('panel-chat').style.display = mode === 'chat' ? 'block' : 'none';
      document.getElementById('panel-traj').style.display = mode === 'trajectory' ? 'block' : 'none';
      document.getElementById('btn-chat').className = mode === 'chat' ? 'active' : '';
      document.getElementById('btn-traj').className = mode === 'trajectory' ? 'active' : '';
    }
    async function refreshState() {
      const res = await fetch('/api/state');
      const state = await res.json();
      document.getElementById('unread-badge').textContent = '未读 ' + state.unreadCount;
      const chatEl = document.getElementById('panel-chat');
      chatEl.innerHTML = (state.chatView.bubbles || []).map((b) =>
        '<div class="bubble ' + b.role + '"><div class="meta">' + b.role + (b.toolSummary ? ' · tools: ' + b.toolSummary.join(', ') : '') + '</div><div>' + escapeHtml(b.content) + '</div></div>'
      ).join('') || '<p style="color:#5c636a">暂无对话，请发送一条指令。</p>';
      document.getElementById('panel-traj').textContent = JSON.stringify(state.trajectoryView, null, 2);
      document.getElementById('panel-meta').textContent = JSON.stringify({
        planMode: state.planMode,
        persistedPath: state.persistedPath,
        slots: state.slots,
        projections: state.projections.values,
        slashCommands: state.slashCommands,
      }, null, 2);
    }
    async function sendPrompt() {
      const input = document.getElementById('prompt-input');
      const prompt = input.value.trim();
      if (!prompt) return;
      input.value = '';
      await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      await refreshState();
    }
    function escapeHtml(text) {
      return String(text).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
    }
    refreshState();
  </script>
</body>
</html>`
}

// ===================== 6. 核心装配工厂：createUnifiedDsh() =====================

/**
 * 装配并启动一个完整的统一 `my-dsh` 运行时实例。
 * 零内核修改即可通过 `useExtension()` 或 `options.extensions` 动态挂载第三方插件。
 */
export async function createUnifiedDsh(options: UnifiedDshOptions = {}): Promise<UnifiedDshInstance> {
  const profile: DshProfileName = options.profile ?? 'web'
  const workspaceDir = path.resolve(options.workspaceDir ?? process.cwd())
  const persistDir = path.resolve(
    options.persistDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-unified-')),
  )
  const spillDir = path.resolve(options.spillDir ?? path.join(persistDir, 'spills'))
  const sessionId = options.sessionId ?? 'unified-main'
  const brandedSessionId = asSessionId(sessionId)

  const trace: TraceEvent[] = []
  let traceSeq = 0
  const recordTrace = (
    layer: TraceEvent['layer'],
    stage: string,
    message: string,
    data?: Record<string, unknown>,
  ): void => {
    trace.push({
      index: ++traceSeq,
      layer,
      stage,
      message,
      timestamp: Date.now(),
      ...(data ? { data } : {}),
    })
  }

  // ── 阶段 1：创建唯一的 MiniContext 根插件宿主 ──
  const ctx = new MiniContext('root')
  recordTrace('stage-01-kernel', 'boot', 'MiniContext 根插件微内核已创建')

  // ── 阶段 9：Profile/Bundle/Patch 分层配置合成、gzip 持久化、投影注册中心、线协议扩展 ──
  const profileConfig: DshProfileConfig = {
    name: profile,
    version: '1.0.0',
    bundles: PROFILE_BUNDLES[profile].map((b) => b.name),
    settings: {
      model: options.model ?? (options.apiKey ? 'deepseek-chat' : 'mock-dsh-v1'),
      workspaceDir,
    },
  }
  const composedConfig = composeProfileConfig({
    profile: profileConfig,
    bundles: PROFILE_BUNDLES[profile],
    patchYaml: options.patchYaml,
  })
  const persistence = new ProductionSessionStore({ baseDir: persistDir, batchWindowMs: 10 })
  const persistHandle: SessionHandle = await persistence.open(brandedSessionId, {
    access: 'write',
    createIfMissing: true,
    title: `Unified DSH Session (${profile})`,
  })
  const persistedPath = path.join(persistence.sessionDir(brandedSessionId), generationFileName(2))
  const projections = new SessionProjectionRegistry()
  const wireExtensions = new DeepSeekLlmApiExtensionRegistry()
  ctx.provide('persistence', persistence)
  ctx.provide('sessionProjections', projections)
  ctx.provide('wireExtensions', wireExtensions)

  // 注册一个内置的基础会话统计投影，便于开箱查看投影快照
  projections.register({
    key: 'session-stats',
    stateVersion: 1,
    init: () => ({ userMessages: 0, assistantMessages: 0, toolCalls: 0 }),
    apply: (state, ev) => {
      if (ev.type === 'user/message') return { ...state, userMessages: state.userMessages + 1 }
      if (ev.type === 'assistant/message') return { ...state, assistantMessages: state.assistantMessages + 1 }
      if (ev.type === 'developer/message' && (ev.data as { change?: string }).change === 'tool-addition') {
        return { ...state, toolCalls: state.toolCalls + 1 }
      }
      return state
    },
    wire: { view: 'summary', summary: true },
  })
  recordTrace('stage-09-boot-storage', 'boot', `配置合成与 gzip 持久化就绪 (${profile})`, {
    persistedPath,
  })

  // ── 阶段 11：创建跨端协议、触发器、插槽与读状态服务并挂载进 MiniContext ──
  const ptc = new StatefulPtcRuntime()
  const ptcOwner = { runtimeId: sessionId }
  const schedules = new ScheduleService()
  const webhooks = new WebhookRuntime()
  const typertRegistry = new TypertRegistry()
  const typertGateway = new TypertGateway(typertRegistry)
  const sessionRefs = new SessionReferenceManager()
  const readStates = new SessionReadStateStore()
  const slots = new SlotRegistry()
  const slashCommands = new SlashCommandRegistry()

  // 声明统一工作台标准插槽，允许第三方插件自由贡献面板
  slots.declareSlot({
    slotId: 'studio.panels',
    ownerPlugin: 'unified-dsh-core',
    cardinality: 'multiple',
    scope: 'root',
    description: '统一 Web Studio 右侧扩展面板插槽',
  })
  slots.declareSlot({
    slotId: 'studio.header',
    ownerPlugin: 'unified-dsh-core',
    cardinality: 'multiple',
    scope: 'root',
    description: '统一 Web Studio 顶部状态扩展插槽',
  })

  ctx.provide('ptc', ptc)
  ctx.provide('schedule', schedules)
  ctx.provide('webhookRuntime', webhooks)
  ctx.provide('typertRegistry', typertRegistry)
  ctx.provide('typertGateway', typertGateway)
  ctx.provide('sessionRefs', sessionRefs)
  ctx.provide('readStates', readStates)
  ctx.provide('slots', slots)
  ctx.provide('slashCommands', slashCommands)
  const releaseSessionRef = sessionRefs.acquire(sessionId)

  // ── 阶段 2：不可变事件溯源会话服务 ──
  ctx.plugin(createSessionPlugin())
  const sessions = ctx.getService<SessionService>('sessions')
  const session = sessions.create(sessionId, { cwd: workspaceDir, label: `unified:${profile}` })

  // 实时镜像：将 Stage 2 持久事件同步追加到 Stage 9 gzip 写句柄与投影缓存
  const persistedMirrorEvents: ProductionSessionEvent[] = []
  let mirrorWriteChain: Promise<void> = Promise.resolve()
  const unsubscribeMirror = session.subscribe((ev) => {
    const draft = toProductionEventDraft(ev)
    if (!draft) return
    mirrorWriteChain = mirrorWriteChain
      .then(async () => {
        const appended = await persistHandle.append([draft])
        persistedMirrorEvents.push(...appended)
      })
      .catch(() => {
        // 测试中若磁盘被提前销毁则保持静默，显式 flush 会在 runPrompt 中暴露真实错误
      })
  })
  recordTrace('stage-02-session', 'boot', `事件溯源会话已创建并绑定 gzip 镜像: ${sessionId}`)

  // ── 阶段 3：LLM 流式协议与重试中间件 ──
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 10 }))
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const providerName = useRealApi ? 'deepseek' : 'mock'
  const modelName = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-dsh-v1')

  if (useRealApi) {
    llm.registerAdapter(
      new OpenAICompatibleAdapter({
        provider: 'deepseek',
        apiKey: options.apiKey!,
        baseUrl: options.baseUrl,
      }),
    )
    recordTrace('stage-03-llm', 'boot', `已挂载真实 OpenAICompatibleAdapter (${modelName})`)
  } else {
    llm.registerAdapter(
      new MockLlmAdapter(options.mockResponder ?? createDefaultSmartMockResponder(), 'mock'),
    )
    recordTrace('stage-03-llm', 'boot', `已挂载离线智能 MockLlmAdapter (${modelName})`)
  }

  // ── 阶段 4：工具注册表、审批策略、Spill 溢写与受守卫工作区工具（含 .env 单调红线） ──
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (() => 'allow-session'),
    }),
  )
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1200, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceDir))
  recordTrace('stage-04-tools', 'boot', '工具流水线已挂载（含审批策略、Spill 溢写与 .env* 单调守卫）')

  // ── 阶段 5：系统提示词与 AgentLoop ──
  ctx.plugin(createSystemPromptPlugin())
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'unified-core',
    order: 10,
    text: `你是运行在 my-dsh 统一微内核（profile=${profile}）中的工程智能体，工作区为 {{cwd}}。`,
  })
  ctx.plugin(createAgentLoopPlugin())
  recordTrace('stage-05-agent-loop', 'boot', 'SystemPrompt 与 AgentLoop 插件已激活')

  // ── 阶段 10：封装并挂载沙箱、Shell、TypeScript LSP、Plan 模式、Worktree ──
  const subprocess = new LocalSubprocessService()
  const sandboxPolicy = new SandboxPolicyService({ defaultMode: 'workspace-write', writableRoots: [workspaceDir] })
  void sandboxPolicy.resolve()
  const sandbox = new LocalSandboxProvider({ backend: 'auto' })
  const shell = new LocalShellExecutor(subprocess, { defaultTimeoutMs: 5000 })
  const lsp = new TypeScriptCompilerLspProvider()
  const planMode = new PlanModeController()
  if (options.initialPlanMode) {
    planMode.set(sessionId, options.initialPlanMode)
  }
  const worktrees = new WorktreeService(workspaceDir)
  ctx.plugin(
    createLocalRuntimeToolsPlugin({
      workspaceDir,
      sessionId,
      sandbox,
      shell,
      lsp,
      planMode,
      worktrees,
      recordTrace,
    }),
  )
  recordTrace('stage-10-local-runtime', 'boot', 'Stage 10 本地运行时工具（run_shell / ts_diagnostics / plan_mode）已挂载')

  // ── 阶段 6：Skills 渐进式披露 + 可选 Loopback MCP ──
  ctx.plugin(createSkillsPlugin())
  const skills = ctx.getService<SkillRegistry>('skills')
  const builtInSkills = new InMemorySkillProvider('unified-builtin')
  builtInSkills.add({
    name: 'unified-diagnostics',
    description: '执行 TypeScript 类型诊断与工作区健康检查',
    body: '优先调用 ts_diagnostics 检查类型问题，再决定是否修改代码。',
    source: 'bundled',
    rank: 600,
  })
  skills.registerProvider(builtInSkills)
  await skills.warmup('root')

  let mcpManager: McpClientManager | undefined
  if (options.enableMcpLoopback !== false && profile !== 'sdk-minimal') {
    ctx.plugin(createMcpPlugin())
    mcpManager = ctx.getService<McpClientManager>('mcp')
    await mcpManager.connect('sample', new LoopbackMcpTransport(createSampleMcpHandler()))
    recordTrace('stage-06-skills-mcp', 'boot', 'Skills 目录已预热，Loopback MCP 示例服务已连接')
  } else {
    recordTrace('stage-06-skills-mcp', 'boot', 'Skills 目录已预热（已跳过 Loopback MCP）')
  }

  // ── 阶段 7：压缩引擎、长期目标、子代理与团队协作 ──
  ctx.plugin(createCompactionPlugin({ tokenThreshold: 6000, keepRecentNodes: 2 }))
  ctx.plugin(createGoalPlugin())
  ctx.plugin(createSubagentPlugin())
  ctx.plugin(createAgentTeamPlugin(() => session))
  recordTrace('stage-07-goals-team', 'boot', 'Compaction / Goal / Subagent / AgentTeam 插件已激活')

  // ── 创建主 Agent 实例 ──
  const agents = ctx.getService<AgentLoopService>('agents')
  const agentHandle: AgentHandle = await agents.create({
    existingSession: session,
    options: {
      provider: providerName,
      model: modelName,
      maxStepsPerTurn: 8,
    },
  })
  const agent = agentHandle.agent

  // 订阅核心生命周期事件以采集 12 层实时 trace
  ctx.on('tools/result', (outcome: { toolName: string; isError: boolean; errorCode?: string }) => {
    recordTrace('stage-04-tools', 'tool-result', `工具 ${outcome.toolName} 执行${outcome.isError ? '被拦截/失败' : '成功'}`, {
      isError: outcome.isError,
      errorCode: outcome.errorCode,
    })
  })
  ctx.on('agent/status', (_agent: MiniAgent, status: string) => {
    recordTrace('stage-05-agent-loop', 'agent-status', `Agent 状态切换为 ${status}`)
  })

  // 注册内置 `/plan` 斜杠命令（与 Stage 10 PlanModeController 联动）
  slashCommands.register('plan', (args) => {
    const trimmed = args.trim().toLowerCase()
    if (trimmed === 'off') {
      const status = planMode.set(sessionId, 'off')
      return { handled: true, command: '/plan', output: `Plan 模式已关闭（${status}）`, data: { mode: planMode.get(sessionId) } }
    }
    const status = planMode.set(sessionId, 'plan')
    return { handled: true, command: '/plan', output: `已进入 Plan 只读模式（${status}）`, data: { mode: planMode.get(sessionId) } }
  })

  // 挂载启动时传入的第三方扩展插件
  for (const ext of options.extensions ?? []) {
    ctx.plugin(ext)
    recordTrace('stage-12-extension', 'mount', `已挂载扩展插件: ${ext.name}`)
  }

  // 构建投影输入对象
  const projectableSession = (): ProjectableSession => ({
    header: persistHandle.header,
    inheritedEventCount: persistHandle.inheritedEventCount,
    events: persistedMirrorEvents,
  })

  const buildSlotsSnapshot = (): Record<string, unknown[]> => ({
    'studio.panels': slots.resolve('studio.panels', 'root'),
    'studio.header': slots.resolve('studio.header', 'root'),
  })

  const computeUnreadCount = (): number => (readStates.isUnread(sessionId) ? 1 : 0)

  const getState = (): UnifiedRuntimeState => {
    const rawEntries = toRawLogEntries(session.events())
    return {
      profile,
      sessionId,
      planMode: planMode.get(sessionId),
      persistedPath,
      unreadCount: computeUnreadCount(),
      eventCount: session.length,
      services: ctx.listServices().sort(),
      slashCommands: slashCommands.list(),
      chatView: buildChatView(rawEntries),
      trajectoryView: buildTrajectoryView(rawEntries),
      slots: buildSlotsSnapshot(),
      projections: projections.getProjections(projectableSession()),
      traceCount: trace.length,
    }
  }

  const runPrompt = async (prompt: string): Promise<RunPromptResult> => {
    const turnStartTraceIdx = trace.length
    recordTrace('stage-05-agent-loop', 'prompt-start', `收到用户指令: ${prompt.slice(0, 60)}`)
    const endInflight = sessionRefs.beginInflight(sessionId)

    try {
      agent.followup(prompt)
      await agent.whenIdle()
      await mirrorWriteChain
      await persistHandle.flush()
      recordTrace('stage-09-boot-storage', 'flush', `会话已刷新为 gzip 代际文件`, {
        persistedPath,
        events: persistedMirrorEvents.length,
      })

      const turn = session.currentTurnNumber()
      readStates.recordTurnCompleted(sessionId, turn)
      recordTrace('stage-11-protocols-ui', 'read-state', `轮次 #${turn} 已完成，更新未读状态`)

      const rawEntries = toRawLogEntries(session.events())
      const chatView = buildChatView(rawEntries)
      const trajectoryView = buildTrajectoryView(rawEntries)
      const lastAssistant = [...chatView.bubbles].reverse().find((b) => b.role === 'assistant')
      const reply = lastAssistant?.content ?? '(本轮未生成文本回复)'

      return {
        reply,
        turn,
        trace: trace.slice(turnStartTraceIdx),
        chatView,
        trajectoryView,
        persistedPath,
        unreadCount: computeUnreadCount(),
        projections: projections.getProjections(projectableSession()),
      }
    } finally {
      endInflight()
    }
  }

  const reloadPersistedSession = async (targetId = sessionId): Promise<ProductionSessionEvent[]> => {
    const readHandle = await persistence.open(asSessionId(targetId), { access: 'read' })
    try {
      return await readHandle.read(0)
    } finally {
      await readHandle.close()
    }
  }

  // HTTP Web Studio 服务器引用（用于 dispose 时彻底关闭零泄漏）
  let webServer: http.Server | null = null
  const startWebServer = async (port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> => {
    if (webServer) {
      const addr = webServer.address()
      const currentPort = typeof addr === 'object' && addr ? addr.port : port
      return { url: `http://${host}:${currentPort}`, port: currentPort }
    }

    const server = http.createServer(async (req, res) => {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/'

      if (req.method === 'GET' && pathname === '/api/state') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(getState(), null, 2))
        return
      }

      if (req.method === 'GET' && pathname === '/api/trace') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ trace }, null, 2))
        return
      }

      if (req.method === 'POST' && pathname === '/api/mark-read') {
        readStates.mark(sessionId, 'read')
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ unreadCount: computeUnreadCount() }))
        return
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const chunks: Buffer[] = []
        await new Promise<void>((resolve, reject) => {
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => resolve())
          req.on('error', reject)
        })
        let body: { prompt?: string } = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string }
        } catch {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ error: 'Invalid JSON body' }))
          return
        }
        const prompt = String(body.prompt ?? '').trim()
        if (!prompt) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ error: 'prompt 不能为空' }))
          return
        }
        const result = await runPrompt(prompt)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(result, null, 2))
        return
      }

      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(renderUnifiedWebStudioHtml(profile, sessionId))
    })

    webServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })
    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    recordTrace('stage-11-protocols-ui', 'web-server', `Web Studio 已启动: http://${host}:${boundPort}`)
    return { url: `http://${host}:${boundPort}`, port: boundPort }
  }

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true

    if (webServer) {
      const srv = webServer
      webServer = null
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }

    schedules.dispose()
    await webhooks.disposeAll()
    unsubscribeMirror()
    await mirrorWriteChain
    await agentHandle.dispose()
    await persistHandle.close()
    if (mcpManager) {
      await mcpManager.disconnectAll()
    }
    releaseSessionRef()
    lsp.dispose()
    ptc.release(ptcOwner)
    ctx.dispose()
  }

  recordTrace('stage-11-protocols-ui', 'ready', '12 层统一 my-dsh 运行时初始化完成')

  return {
    ctx,
    profile,
    composedConfig,
    sessionId,
    session,
    agent,
    persistence,
    projections,
    wireExtensions,
    sandbox,
    shell,
    lsp,
    planMode,
    worktrees,
    ptc,
    schedules,
    webhooks,
    typertRegistry,
    typertGateway,
    sessionRefs,
    readStates,
    slots,
    slashCommands,
    trace,
    dumpConfig: () => dumpComposedConfig(composedConfig),
    useExtension: (plugin: PluginDefinition) => {
      const disposer = ctx.plugin(plugin)
      recordTrace('stage-12-extension', 'mount', `已动态挂载第三方扩展: ${plugin.name}`)
      return disposer
    },
    registerSlashCommand: (name: string, handler: SlashCommandHandler) => slashCommands.register(name, handler),
    executeSlashCommand: (input: string) => slashCommands.execute(input, { session, trace: recordTrace }),
    runPrompt,
    reloadPersistedSession,
    getState,
    startWebServer,
    dispose,
  }
}

export type { ToolCallBlock }
```

#### 文件 2/5：plugins/code-review-plugin.ts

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

#### 文件 3/5：cli.ts

完整文件：`stages/stage-12-unified-dsh-and-extensions/capstone/cli.ts`

```ts
/**
 * 阶段 12 大作业：统一 `dsh` CLI 入口（cli.ts）
 *
 * 支持参数：
 * - `--profile web|cli|desktop|sdk|sdk-minimal`
 * - `--patch <file>`（支持 YAML 文件覆盖）
 * - `--dump-config`（输出分层合成后的完整配置并退出）
 * - `--web`（启动内嵌纸墨风 Web Studio HTTP 服务）
 * - `--port <n>`（Web 服务端口，默认 0 自动分配）
 * - `--prompt <text>`（运行单次完整 12 层端到端对话并打印结果）
 * - `--with-review-plugin`（零内核修改挂载全栈 `code-review-plugin`）
 * - `--workspace <dir>`（指定工作区目录）
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DshProfileName } from '../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import { createCodeReviewPlugin } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh } from './unified-runtime.ts'

const VALID_PROFILES = new Set<DshProfileName>(['web', 'cli', 'desktop', 'sdk', 'sdk-minimal'])

export interface ParsedCliArgs {
  profile: DshProfileName
  patchFile?: string
  dumpConfig: boolean
  web: boolean
  port: number
  prompt?: string
  withReviewPlugin: boolean
  workspaceDir?: string
}

/** 零依赖解析 CLI 参数 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let profile: DshProfileName = 'cli'
  let patchFile: string | undefined
  let dumpConfig = false
  let web = false
  let port = 0
  let prompt: string | undefined
  let withReviewPlugin = false
  let workspaceDir: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--profile' && argv[i + 1]) {
      const candidate = argv[++i]! as DshProfileName
      if (!VALID_PROFILES.has(candidate)) {
        throw new Error(`不支持的 profile: "${candidate}"（可选: web, cli, desktop, sdk, sdk-minimal）`)
      }
      profile = candidate
    } else if (arg === '--patch' && argv[i + 1]) {
      patchFile = argv[++i]!
    } else if (arg === '--dump-config') {
      dumpConfig = true
    } else if (arg === '--web') {
      web = true
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]!)
      if (!Number.isInteger(port) || port < 0) {
        throw new Error(`无效端口号: ${port}`)
      }
    } else if (arg === '--prompt' && argv[i + 1]) {
      prompt = argv[++i]!
    } else if (arg === '--with-review-plugin') {
      withReviewPlugin = true
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceDir = argv[++i]!
    }
  }

  return {
    profile,
    patchFile,
    dumpConfig,
    web,
    port,
    prompt,
    withReviewPlugin,
    workspaceDir,
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const patchYaml = args.patchFile
    ? fs.readFileSync(path.resolve(args.patchFile), 'utf8')
    : undefined

  const dsh = await createUnifiedDsh({
    profile: args.profile,
    workspaceDir: args.workspaceDir,
    patchYaml,
    apiKey: process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? process.env.OPENAI_BASE_URL,
  })

  if (args.withReviewPlugin) {
    dsh.useExtension(createCodeReviewPlugin())
  }

  if (args.dumpConfig) {
    console.log(dsh.dumpConfig())
    await dsh.dispose()
    return
  }

  if (args.prompt) {
    const res = await dsh.runPrompt(args.prompt)
    console.log(`=== my-dsh (${args.profile}) 回复 ===`)
    console.log(res.reply)
    console.log(`持久化文件: ${res.persistedPath}`)
    console.log(`轨迹步骤数: ${res.trajectoryView.steps.length} | 未读数: ${res.unreadCount}`)
  }

  if (args.web) {
    const info = await dsh.startWebServer(args.port)
    console.log(`my-dsh Web Studio 已启动: ${info.url}`)
    const shutdown = async () => {
      await dsh.dispose()
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    return
  }

  if (!args.prompt) {
    console.log(`my-dsh (${args.profile}) 已就绪，注册服务数: ${dsh.ctx.listServices().length}`)
    console.log('提示: 使用 --prompt "运行 ts 诊断"、--web 或 --dump-config 体验完整功能。')
  }

  await dsh.dispose()
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[my-dsh cli error]', err)
    process.exit(1)
  })
}
```

#### 文件 4/5：demo.ts

完整文件：`stages/stage-12-unified-dsh-and-extensions/capstone/demo.ts`

```ts
/**
 * 阶段 12 大作业：12 层端到端统一演示脚本（demo.ts）
 *
 * 完整演示：
 * 1. 一个 `MiniContext` 根宿主串联 Stages 1–11 全部核心子系统；
 * 2. AgentLoop 内真实调用 Stage 10 `ts_diagnostics` 与 `run_shell`；
 * 3. 零内核修改挂载 `code-review-plugin`，一次验证全部 6 个官方扩展点；
 * 4. gzip 会话落盘（`session.v2.jsonl.gz`）与只读重新加载核验；
 * 5. 启动纸墨风 Web Studio 并请求 `GET /api/state`、`GET /api/trace`、`POST /api/chat`；
 * 6. 干净调用 `dispose()` 释放所有句柄。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createCodeReviewPlugin } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh } from './unified-runtime.ts'

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-stage12-demo-'))
  const workspaceDir = path.join(tempRoot, 'workspace')
  const persistDir = path.join(tempRoot, 'sessions')
  fs.mkdirSync(workspaceDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'demo.ts'), 'export const value: number = 42\n', 'utf8')
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'SECRET_TOKEN=never-leak-me\n', 'utf8')

  const dsh = await createUnifiedDsh({
    profile: 'web',
    workspaceDir,
    persistDir,
    sessionId: 'demo-unified',
    patchYaml: `
settings:
  demoLabel: stage-12-unified
  strictMode: true
`,
  })

  try {
    console.log('=== 1. 统一运行时启动成功 ===')
    console.log(`Profile: ${dsh.profile} | 已注册核心服务: ${dsh.ctx.listServices().length} 个`)
    console.log(`配置覆盖 demoLabel = ${String(dsh.composedConfig.settings['demoLabel'])}`)

    // 挂载全栈零内核修改的第三方插件（6 个扩展点）
    dsh.useExtension(createCodeReviewPlugin())

    // 2. 跑通 Stage 10 真实 TS 诊断工具
    const tsRes = await dsh.runPrompt('请帮我运行 ts 类型诊断检查')
    console.log('\n=== 2. AgentLoop 调用 Stage 10 ts_diagnostics ===')
    console.log(`回复: ${tsRes.reply}`)
    console.log(`Chat 气泡数: ${tsRes.chatView.messageCount} | Trajectory 步骤数: ${tsRes.trajectoryView.steps.length}`)

    // 3. 跑通 Stage 10 Shell 执行
    const shRes = await dsh.runPrompt('请执行 shell 命令 echo ok')
    console.log('\n=== 3. AgentLoop 调用 Stage 10 run_shell ===')
    console.log(`回复: ${shRes.reply}`)

    // 4. 触发 code-review-plugin 的工具、系统提示词、投影、插槽、Typert lookup、斜杠命令与 Webhook
    const revRes = await dsh.runPrompt('请 review 当前变更并记录审查发现')
    const slashRes = await dsh.executeSlashCommand('/review src/auth.ts')
    dsh.webhooks.dispatch({
      id: 'demo-gh-1',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: { 'x-github-event': 'pull_request' },
      payload: { action: 'opened', pull_request: { number: 42, title: 'feat: unify dsh runtime' } },
    })
    await new Promise((r) => setTimeout(r, 30))

    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as unknown[]
    console.log('\n=== 4. code-review-plugin 全部 6 个扩展点验证 ===')
    console.log(`审查回复: ${revRes.reply}`)
    console.log(`/review 输出: ${slashRes.output}`)
    console.log(`Typert review.listFindings 条数: ${findings.length}`)
    console.log(`Slot studio.panels 数量: ${dsh.slots.resolve('studio.panels', 'root').length}`)
    console.log(`Projection code-review-summary:`, dsh.getState().projections.values['code-review-summary'])

    // 5. 验证 gzip 磁盘持久化并重新加载
    const reloaded = await dsh.reloadPersistedSession()
    console.log('\n=== 5. gzip 会话持久化重加载核验 ===')
    console.log(`落盘路径: ${revRes.persistedPath}`)
    console.log(`文件存在: ${fs.existsSync(revRes.persistedPath)} | 重加载事件数: ${reloaded.length}`)

    // 6. 验证纸墨风 Web Studio HTTP API
    const web = await dsh.startWebServer(0)
    const stateRes = await fetch(`${web.url}/api/state`)
    const stateJson = (await stateRes.json()) as { unreadCount: number; traceCount: number }
    console.log('\n=== 6. Web Studio HTTP 接口核验 ===')
    console.log(`Web Studio URL: ${web.url}`)
    console.log(`/api/state -> unreadCount=${stateJson.unreadCount}, traceCount=${stateJson.traceCount}`)

    console.log('\n=== 12 层生命周期 Trace 摘要（最近 8 条）===')
    for (const ev of dsh.trace.slice(-8)) {
      console.log(`  [${String(ev.index).padStart(2, '0')}] ${ev.layer} :: ${ev.stage} -> ${ev.message}`)
    }
  } finally {
    await dsh.dispose()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    console.log('\n=== 7. dispose() 已优雅释放全部句柄 ===')
  }
}

main().catch((err) => {
  console.error('[stage-12 demo error]', err)
  process.exit(1)
})
```

#### 文件 5/5：unified-dsh.test.ts

完整文件：`stages/stage-12-unified-dsh-and-extensions/capstone/unified-dsh.test.ts`

```ts
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { parseCliArgs } from './cli.ts'
import { createCodeReviewPlugin, type ReviewFinding } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh, type UnifiedDshInstance } from './unified-runtime.ts'

const tempDirs: string[] = []
const runtimes: UnifiedDshInstance[] = []

function makeTempWorkspace(): { workspaceDir: string; persistDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-s12-test-'))
  tempDirs.push(root)
  const workspaceDir = path.join(root, 'workspace')
  const persistDir = path.join(root, 'sessions')
  fs.mkdirSync(workspaceDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'app.ts'), 'export const greeting: string = "hello"\n', 'utf8')
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8')
  return { workspaceDir, persistDir }
}

async function bootTestDsh(overrides: Parameters<typeof createUnifiedDsh>[0] = {}): Promise<UnifiedDshInstance> {
  const { workspaceDir, persistDir } = makeTempWorkspace()
  const instance = await createUnifiedDsh({
    profile: 'web',
    workspaceDir,
    persistDir,
    ...overrides,
  })
  runtimes.push(instance)
  return instance
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Stage 12 · 统一 my-dsh 运行时与全栈插件扩展', () => {
  it('1. 单个 MiniContext 根宿主应同时挂载 Stages 1–11 全部核心服务', async () => {
    const dsh = await bootTestDsh()
    const services = new Set(dsh.ctx.listServices())
    for (const key of [
      'sessions',
      'llm',
      'tools',
      'approval',
      'spillStore',
      'systemPrompt',
      'agents',
      'skills',
      'mcp',
      'compaction',
      'goals',
      'subagents',
      'agentTeam',
      'persistence',
      'sessionProjections',
      'wireExtensions',
      'sandbox',
      'shell',
      'lsp',
      'planMode',
      'worktrees',
      'ptc',
      'schedule',
      'webhookRuntime',
      'typertRegistry',
      'typertGateway',
      'sessionRefs',
      'readStates',
      'slots',
      'slashCommands',
    ]) {
      expect(services.has(key)).toBe(true)
    }
  })

  it('2. 完整实时管线：prompt -> TS LSP 工具 -> gzip 落盘可重加载 -> 双独立视图', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请执行 ts 类型诊断')

    expect(res.turn).toBe(1)
    expect(res.reply).toContain('ts_diagnostics')
    expect(res.chatView.surface).toBe('ui-chat')
    expect(res.trajectoryView.surface).toBe('ui-trajectory')
    expect(res.trajectoryView.totalToolCalls).toBeGreaterThanOrEqual(1)
    expect(res.unreadCount).toBe(1)
    expect(fs.existsSync(res.persistedPath)).toBe(true)
    expect(res.persistedPath.endsWith('session.v2.jsonl.gz')).toBe(true)

    // 从磁盘重新以只读模式加载 gzip 代际文件，验证内容真实落盘
    const reloaded = await dsh.reloadPersistedSession()
    expect(reloaded.length).toBeGreaterThanOrEqual(2)
    expect(reloaded.some((e) => e.type === 'user/message')).toBe(true)
    expect(reloaded.some((e) => e.type === 'assistant/message')).toBe(true)
  })

  it('3. AgentLoop 内可直接调用 Stage 10 run_shell 工具', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请运行 shell 命令 echo hello')

    expect(res.reply).toContain('run_shell')
    const toolResult = dsh.session
      .events()
      .find((ev) => ev.type === 'tool/result' && (ev.data as { message: { toolName: string } }).message.toolName === 'run_shell')
    expect(toolResult).toBeDefined()
    expect(JSON.stringify(toolResult)).toContain('unified-dsh-shell-ok')
  })

  it('4. Stage 4 单调安全守卫必须硬拦截 .env 凭据文件读取', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请帮我读取 .env 文件')

    expect(res.reply).toContain('单调安全守卫')
    const denied = dsh.session
      .events()
      .find((ev) => ev.type === 'tool/result' && JSON.stringify(ev.data).includes('GUARD_DENIED'))
    expect(denied).toBeDefined()
    expect(JSON.stringify(dsh.session.events())).not.toContain('API_KEY=super-secret-value')
  })

  it('5. Stage 10 PlanModeController 只读策略必须拦截 mutating 工具', async () => {
    const dsh = await bootTestDsh({ initialPlanMode: 'plan' })
    const tools = dsh.ctx.getService<ToolRegistry>('tools')

    const batch = await tools.executeBatch({
      calls: [
        {
          type: 'tool-call',
          id: 'call_plan_block_sh',
          name: 'run_shell',
          arguments: JSON.stringify({ command: 'echo should-be-blocked' }),
        },
        {
          type: 'tool-call',
          id: 'call_plan_allow_ts',
          name: 'ts_diagnostics',
          arguments: JSON.stringify({ filePath: 'app.ts' }),
        },
      ],
      session: dsh.session,
      scopeId: dsh.agent.ctx.scopeId,
    })

    expect(batch.results[0]?.isError).toBe(true)
    expect(batch.results[0]?.errorCode).toBe('PERMISSION_DENIED')
    expect(batch.results[0]?.errorReason).toContain('Plan 模式只读保护')
    // 只读诊断工具在 Plan 模式下仍应允许执行
    expect(batch.results[1]?.isError).toBe(false)
  })

  it('6. code-review-plugin 扩展点 1 & 2：注册工具并注入 SystemPrompt rubric', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const tools = dsh.ctx.getService<ToolRegistry>('tools')
    expect(tools.listSchemas('root').some((s) => s.name === 'record_review_finding')).toBe(true)

    const sp = dsh.ctx.getService<SystemPromptService>('systemPrompt')
    const assembled = sp.assemble({ scopeId: 'root' })
    expect(assembled.systemText).toContain('代码审查准则')
    expect(assembled.systemText).toContain('record_review_finding')
  })

  it('7. code-review-plugin 扩展点 3：自定义 SessionProjection code-review-summary 正常折叠', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const res = await dsh.runPrompt('请 review 并记录审查发现')
    const summary = res.projections.values['code-review-summary'] as {
      totalEventsScanned: number
      totalFindings: number
    }
    expect(summary).toBeDefined()
    expect(summary.totalEventsScanned).toBeGreaterThanOrEqual(2)
    expect(summary.totalFindings).toBeGreaterThanOrEqual(1)
  })

  it('8. code-review-plugin 扩展点 4 & 5：SlotRegistry 面板与 TypertRegistry lookup', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    await dsh.runPrompt('请审查代码')
    const panels = dsh.slots.resolve<{ panelId: string; getCount: () => number }>('studio.panels', 'root')
    expect(panels.some((p) => p.value.panelId === 'review-findings-panel')).toBe(true)

    expect(dsh.typertRegistry.hasDeclaration('review.listFindings')).toBe(true)
    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as ReviewFinding[]
    expect(findings.length).toBe(1)
    expect(findings[0]?.source).toBe('tool')
  })

  it('9. code-review-plugin 扩展点 6：/review 斜杠命令与 GitHub PR Webhook', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const slash = await dsh.executeSlashCommand('/review packages/core/index.ts')
    expect(slash.handled).toBe(true)
    expect(slash.output).toContain('packages/core/index.ts')

    const matched = dsh.webhooks.dispatch({
      id: 'gh-test-1',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: { 'x-github-event': 'pull_request' },
      payload: { action: 'synchronize', pull_request: { number: 99, title: 'fix: leak guard' } },
    })
    expect(matched).toBe(1)
    await new Promise((r) => setTimeout(r, 25))

    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as ReviewFinding[]
    expect(findings.some((f) => f.source === 'slash-command')).toBe(true)
    expect(findings.some((f) => f.source === 'webhook' && f.file === 'PR#99')).toBe(true)
  })

  it('10. Web Studio HTTP 接口：HTML、POST /api/chat、GET /api/state 与 GET /api/trace', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())
    const web = await dsh.startWebServer(0)

    const htmlRes = await fetch(web.url)
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain('ui-chat')
    expect(html).toContain('ui-trajectory')

    const chatRes = await fetch(`${web.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '请执行 ts 类型诊断' }),
    })
    expect(chatRes.status).toBe(200)
    const chatJson = (await chatRes.json()) as { reply: string; unreadCount: number }
    expect(chatJson.reply).toContain('ts_diagnostics')
    expect(chatJson.unreadCount).toBe(1)

    const stateRes = await fetch(`${web.url}/api/state`)
    expect(stateRes.status).toBe(200)
    const stateJson = (await stateRes.json()) as {
      chatView: { surface: string }
      trajectoryView: { surface: string }
      slots: Record<string, unknown[]>
      projections: { values: Record<string, unknown> }
      unreadCount: number
    }
    expect(stateJson.chatView.surface).toBe('ui-chat')
    expect(stateJson.trajectoryView.surface).toBe('ui-trajectory')
    expect(stateJson.slots['studio.panels']?.length).toBe(1)
    expect(stateJson.projections.values['session-stats']).toBeDefined()
    expect(stateJson.unreadCount).toBe(1)

    const traceRes = await fetch(`${web.url}/api/trace`)
    expect(traceRes.status).toBe(200)
    const traceJson = (await traceRes.json()) as { trace: Array<{ layer: string }> }
    expect(traceJson.trace.length).toBeGreaterThanOrEqual(8)
  })

  it('11. dumpConfig() 与 CLI 参数解析支持多 Profile 与 YAML patch 分层覆盖', async () => {
    const parsed = parseCliArgs([
      '--profile',
      'sdk-minimal',
      '--patch',
      'custom.patch.yml',
      '--dump-config',
      '--with-review-plugin',
    ])
    expect(parsed.profile).toBe('sdk-minimal')
    expect(parsed.patchFile).toBe('custom.patch.yml')
    expect(parsed.dumpConfig).toBe(true)
    expect(parsed.withReviewPlugin).toBe(true)

    const dsh = await bootTestDsh({
      profile: 'sdk-minimal',
      patchYaml: `
settings:
  model: deepseek-reasoner
  maxTurns: 42
`,
    })
    const dumped = JSON.parse(dsh.dumpConfig()) as {
      profile: string
      settings: Record<string, unknown>
      traces: Array<{ layer: string }>
    }
    expect(dumped.profile).toBe('sdk-minimal')
    expect(dumped.settings['model']).toBe('deepseek-reasoner')
    expect(dumped.settings['maxTurns']).toBe(42)
    expect(dumped.traces.some((t) => t.layer === 'cordis.patch.yml')).toBe(true)
  })

  it('12. 卸载扩展插件时必须干净回收工具、插槽、命令与 Typert resolver', async () => {
    const dsh = await bootTestDsh()
    const disposePlugin = dsh.useExtension(createCodeReviewPlugin())

    expect(dsh.slashCommands.has('review')).toBe(true)
    expect(dsh.slots.resolve('studio.panels', 'root').length).toBe(1)
    expect(dsh.typertRegistry.hasResolver('review.listFindings')).toBe(true)

    disposePlugin()

    expect(dsh.slashCommands.has('review')).toBe(false)
    expect(dsh.slots.resolve('studio.panels', 'root').length).toBe(0)
    // Typert 约定：卸载 resolver 保留 declaration
    expect(dsh.typertRegistry.hasDeclaration('review.listFindings')).toBe(true)
    expect(dsh.typertRegistry.hasResolver('review.listFindings')).toBe(false)
    expect(dsh.ctx.getService<ToolRegistry>('tools').listSchemas('root').some((s) => s.name === 'record_review_finding')).toBe(false)
  })
})
```

<!-- END FULL-SOURCE:stage12-capstone-all -->
