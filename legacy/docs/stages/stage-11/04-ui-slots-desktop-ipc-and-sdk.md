# 11.4 插件化 `ui-slots`、独立双视图、桌面 IPC 与多端 SDK

> **本讲目标**：完成 `dsh` 多端平台的用户可见层与启动器总装——用 **`SlotRegistry`（`ui-slots`）** 实现带归属权与基数约束的界面插槽扩展，用完全独立的 **`buildChatView`（`ui-chat`）** 与 **`buildTrajectoryView`（`ui-trajectory`）** 渲染面向不同角色的视图，通过 **`DesktopHostIpcCoordinator`** 模拟 Electron Node IPC 生命周期，并把 `web | cli | desktop | sdk | sdk-minimal` 五种 Profile 统一收敛进 **`DshLauncher` & `DshSdkClient`**。
>
> **配套实验**：`pnpm stage11:ex4` · `pnpm dsh --profile web --dump-config`

---

## 1. 为什么同一个 Agent 既需要 Chat 气泡，又需要 Trajectory 轨迹？

做到最后一步时，产品团队往往会遇到一个经典撕裂：

- **终端用户**想看干净的对话流：我发了一句话，助手调用了几个工具（折叠成一行轻量摘要即可），最后给出简洁答案；
- **研发与排障工程师**想看毫厘不差的执行轨迹：第 1 步是哪个 `prompt`，第 2 步调了什么工具、入参 JSON 是什么、耗时多少毫秒，第 3 步返回了什么原始结果，哪条 `system` 注释注入了约束。

很多系统图省事，会造一个“大而全”的混合消息对象，然后在 React 组件里塞满 `if (viewMode === 'debug')` 的条件分支。用不了两个版本，面向用户的气泡组件就会和面向排障的 span 面板死死缠在一起，改一处样式崩两处界面。

![阶段 11：dsh 完整多端平台架构（ui-slots / 双视图 / Desktop IPC / 五种 Profile）](/images/stage11-complete-dsh-multi-surface.svg)

`stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts` 给出了干净得多的分层答案。

---

## 2. `SlotRegistry`（`ui-slots`）：声明归属权、基数与优先级

在微内核架构下，UI 同样应该是插件化的——核心布局插件只声明“这里有一个可扩展位置（Slot）”，具体的功能插件只负责往里投放贡献（Contribution）。

`SlotRegistry` 用四个约束把界面扩展做得井井有条：

### 一、声明归属权（`ownerPlugin`）

调用 `declareSlot({ slotId, ownerPlugin, cardinality, scope })` 时，如果某个 `slotId` 已经被另一插件声明，注册表会直接抛错拒绝抢占。同时，卸载方法也严格核对归属权：只有声明方能撤掉插槽本身，贡献方只能撤回自己的贡献条目；调用 `disposeOwner(ownerPlugin)` 可以一键清空某个热卸载插件名下的全部声明与贡献，不留僵尸按钮。

### 二、基数约束（`single` vs `multiple`）

- `cardinality: 'single'`：适用于标题栏主标题、主题渲染器等只能存在一个实现的位置。`resolve()` 排序后自动只返回优先级最高的那一条（`filtered.slice(0, 1)`）；
- `cardinality: 'multiple'`：适用于侧边栏菜单、工具栏操作按钮等允许多插件协同追加的位置。

### 三、作用域隔离（`scope`）与稳定排序

调用 `resolve(slotId, scope)` 时，先按 `scope` 过滤（例如 `'global'` 与特定会话视图互不干扰），然后执行稳定排序：

```ts
filtered.sort((a, b) => {
  if (b.priority !== a.priority) return b.priority - a.priority
  return a.order - b.order
})
```

`priority` 数值越大越靠前；同优先级时，严格遵循单调递增序号 `order` 的注册顺序。这种确定性规则消除了“谁先 import 谁显示在前面”的隐蔽渲染抖动。

---

## 3. 独立的 `buildChatView` 与 `buildTrajectoryView`

`dsh-platform.ts` 里定义了两个纯函数：`buildChatView(entries)` 与 `buildTrajectoryView(entries)`。它们唯一的共同输入是不可变的原始会话日志 `RawSessionLogEntry[]`，**但彼此绝不共享任何最终显示对象**。

| 维度 | `ui-chat`（`buildChatView`） | `ui-trajectory`（`buildTrajectoryView`） |
| :--- | :--- | :--- |
| 面向角色 | 终端对话用户 | 研发、评测与排障工程师 |
| 顶层标识 | `surface: 'ui-chat'` | `surface: 'ui-trajectory'` |
| `tool_call` 处理 | 暂存入 `pendingTools`，折叠进下一条 `assistant` 气泡的 `toolSummary` 数组 | 生成独立 `tool-span` 步骤，保留 `label: call:<name>`、`durationMs` 与 `detail`（原始入参） |
| `tool_result` / `system` | 直接跳过，保持对话阅读连贯 | 分别生成 `tool-span`（`result:<name>`）与 `system-note` 步骤 |
| 聚合统计 | `messageCount`（气泡数） | `totalToolCalls` 与 `totalDurationMs` |

这种“**一份权威原始日志，多份彼此隔离的只读投影**”设计，直接根除了双视图耦合问题。哪怕哪天产品要求在 `ui-chat` 里把工具调用渲染成动画进度条，或者要求在 `ui-trajectory` 里导出 OpenTelemetry Span，`buildChatView` 与 `buildTrajectoryView` 都可以各自独立演进而互不惊动。

---

## 4. `DesktopHostIpcCoordinator`：模拟 Electron Node IPC 生命周期

桌面客户端（如 Electron）与纯 Web 服务的本质差异在于进程所有权：用户双击图标打开窗口时，桌面主进程需要**亲手拉起内嵌的 Node Host**，并在关闭窗口时确保端口和临时目录被干净回收。

`DesktopHostIpcCoordinator` 继承自 `EventEmitter`，完整模拟了四段 IPC 状态机：

1. **`boot-inject`**：在 `os.tmpdir()` 下创建按 `pid` 与时间戳隔离的桌面 Profile 目录 `profileDir`，记录 `boot-inject` 消息并注入环境变量；
2. **`ready`**：使用操作系统临时端口 **`0`**（`server.listen(0, '127.0.0.1')`）启动本地 HTTP Host，避免和用户机器上其他服务抢占固定端口（如 `3000`），随后广播包含真实绑定 `port`、`url` 和 `pid` 的 `ready` 消息；
3. **`fatal`**：如果内嵌 Host 初始化失败或发生不可恢复异常，通过 `reportFatal(message)` 切换状态到 `'fatal'` 并广播事件，让主进程得以弹出友好错误对话框而非白屏假死；
4. **`shutdown`**：发出 `shutdown` 排空通知，调用 `srv.closeAllConnections?.()` 强制断开残留 Keep-Alive 连接并等待 `srv.close()`，最后 `fs.rmSync(this.profileDir, { recursive: true, force: true })` 清理临时目录，状态收敛至 `'stopped'`。

---

## 5. `DshLauncher`、`DshSdkClient` 与五种统一 Profile

如果说前面所有阶段都是在造引擎零件，那么 `DshLauncher` 就是站在最前面的总装开关。它通过统一的 `BASE_CONFIGS` 表管理五种运行形态（`DshProfileName`）：

| Profile | 启用的 Surface | 核心特性开关 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `web` | `web: true` | 全部 7 项能力全开 | 完整浏览器工作台与调试 |
| `cli` | `cli: true` | PTC / MCP HTTP / ACP 开启；关闭 Schedule / Webhook / Typert / UI Slots | 轻量本地终端编程助手 |
| `desktop` | `web: true, desktop: true` | 全部 7 项能力全开 | Electron 桌面端内嵌宿主 |
| `sdk` | `sdk: true` | 除 UI Slots 外全部开启 | 嵌入其他 TypeScript 后端服务 |
| `sdk-minimal` | `sdk: true` | 仅保留 `typertGateway: true` | 极简依赖、受限环境或单测集成 |

### 分层 `--patch` 与 `--dump-config`

在 `DshLauncher` 构造函数里，配置加载遵循不可变克隆 + 递归深合并流程：先 `structuredClone(base)` 避免污染全局默认表，再按顺序把每个 `--patch` JSON 文件经 `deepMerge()` 叠加上去，同时把文件名或标签记入 `patchesApplied` 数组。

配套的统一 CLI 入口 `stages/stage-11-protocols-and-multi-surface/capstone/cli.ts` 支持四个实用参数：

- `--profile <web|cli|desktop|sdk|sdk-minimal>`：切换运行形态（默认 `web`）；
- `--patch <file>`：可重复传入多个 JSON 补丁文件，按序覆盖；
- `--dump-config`：打印最终规范化的 JSON 配置后立刻退出，方便在 CI 或部署脚本里审查最终生效值；
- `--web`：强制启动内嵌 HTML Web Studio 服务（包含 `/api/config`、`/api/views` 接口，以及带 `ui-chat` / `ui-trajectory` 双视图切换按钮和 `#unread-badge` 角标的页面）。

最后，面向希望把 `dsh` 作为库引入自身项目的开发者，`DshSdkClient` 封装了最小生命周期接口：`connect()`、`getConfig()`、`buildViews(entries)` 与 `dispose()`，不需要碰任何 CLI 参数或 HTTP 端口就能直接消费双视图投影与配置系统。

---

## 6. 动手实验与思考题

在仓库根目录执行以下命令观察真实输出：

1. `pnpm dsh --profile web --dump-config`：查看 `web` 形态下 7 项特性全开的规范化配置；
2. `pnpm dsh --profile sdk-minimal --dump-config`：对比观察除 `typertGateway` 外其余特性均已裁剪为 `false`；
3. `pnpm stage11:ex4`：观察 `SlotRegistry` 依据 `priority` 输出 `['High', 'Low']`，以及同一组 3 条原始日志分别投影为 `ui-chat 气泡数: 2` 与 `ui-trajectory 步骤数: 3`。

**自测思考题：**
1. 如果在 `SlotRegistry` 中把 `sidebar.item` 的 `cardinality` 从 `'multiple'` 改成 `'single'`，并先后贡献 `priority: 1` 的 `'Low'` 和 `priority: 100` 的 `'High'`，`resolve('sidebar.item')` 会返回什么？如果再贡献一个同样 `priority: 100` 的 `'High-2'` 呢？
2. 为什么 `DesktopHostIpcCoordinator.boot()` 选择监听临时端口 `0`，而不是约定一个固定端口（如 `18080`）？
3. 在 `deepMerge()` 中，为什么数组字段（`Array.isArray(val)`）被直接覆盖而不是递归合并？如果在 `--patch` 里遇到对象键被设为 `null` 或 `false`，当前实现会怎么处理？

---

## 7. 2026 前沿拓展实验室

围绕 `dsh` 多端平台的展示与分发层，还有三个值得探索的工程演进方向：

- **可校验的配置 Schema 与环境变量注入**：当前 `--patch` 直接接收 JSON 文件并深合并。生产级平台可以在 `DshLauncher` 中接入 JSON Schema / Zod 校验与 `--patch` 来源溯源（标出每个字段最终是被哪一层补丁覆写的），并在 `--dump-config` 时自动对密钥字段脱敏。
- **动态远程 UI Slot 与沙箱微前端**：`SlotRegistry` 目前托管进程内对象/值。若希望支持第三方插件提供可视化面板，可以将贡献项扩展为受 CSP（内容安全策略，限制脚本与资源来源）约束的 iframe 或 Web Component 协议，继续沿用 `ownerPlugin` 归属权与 `priority` 排序规则。
- **Web / Desktop 同构离线缓存**：把 `buildChatView` 与 `buildTrajectoryView` 放入前端 Worker 或共享包中，配合 IndexedDB 保存历史会话快照与 `SessionReadStateStore` 游标，使桌面端在断网启动时也能毫秒级呈现上次浏览位置。

---

<!-- BEGIN FULL-SOURCE:stage11-platform -->

### 完整可运行源码（ui-slots、双视图、Desktop IPC 与 SDK 启动器）

#### 配套核心模块：dsh-platform.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · dsh 多端平台与统一启动器
 * ----------------------------------------------------------------------------
 * 本模块完成 12 阶段 `dsh` 工程书的最终端到端拼装：
 * 1. `SlotRegistry` (`ui-slots`)：声明归属权、基数约束（`single` / `multiple`）、
 *    作用域隔离与优先级排序。
 * 2. 独立的 `buildChatView(entries)` (`ui-chat`) 与 `buildTrajectoryView(entries)`
 *    (`ui-trajectory`)：两者消费同一份原始日志，但**绝不共享最终显示模型**。
 * 3. `DesktopHostIpcCoordinator`：模拟 Electron Node IPC 消息生命周期
 *    (`boot-inject` -> `ready` -> 临时端口 `0` -> `fatal` -> `shutdown` 排空)
 *    与隔离的桌面 Profile 目录。
 * 4. `DshLauncher` & `DshSdkClient`：统一支持 `web | cli | desktop | sdk | sdk-minimal`
 *    五种 Profile、分层 `--patch`、`--dump-config`，并内嵌支持 Chat / Trajectory
 *    双视图切换与实时未读角标的 HTML Web Studio。
 * ============================================================================
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { SessionReadStateStore } from './typert-gateway.ts'

// ============================================================================
// 一、ui-slots 插件化插槽注册表
// ============================================================================

export type SlotCardinality = 'single' | 'multiple'

export interface SlotDeclaration {
  slotId: string
  ownerPlugin: string
  cardinality: SlotCardinality
  scope: string
  description?: string
}

export interface SlotContribution<T = unknown> {
  id: string
  slotId: string
  ownerPlugin: string
  scope: string
  priority: number
  order: number
  value: T
}

/**
 * UI 插槽注册表（`ui-slots`）
 *
 * - 支持声明归属权：插件只能卸载自己拥有的插槽与贡献；
 * - 强制基数约束：`single` 插槽自动保留最高优先级条目；
 * - 按 `scope` 过滤并按 `priority` 降序（同优先级按注册顺序）排序。
 */
export class SlotRegistry {
  private readonly declarations = new Map<string, SlotDeclaration>()
  private readonly contributions = new Map<string, SlotContribution[]>()
  private seq = 0

  declareSlot(decl: SlotDeclaration): () => void {
    const existing = this.declarations.get(decl.slotId)
    if (existing && existing.ownerPlugin !== decl.ownerPlugin) {
      throw new Error(
        `Slot "${decl.slotId}" is already declared by plugin "${existing.ownerPlugin}"`,
      )
    }
    this.declarations.set(decl.slotId, { ...decl })
    return () => {
      if (this.declarations.get(decl.slotId)?.ownerPlugin === decl.ownerPlugin) {
        this.declarations.delete(decl.slotId)
        this.contributions.delete(decl.slotId)
      }
    }
  }

  contribute<T>(input: {
    id: string
    slotId: string
    ownerPlugin: string
    scope?: string
    priority?: number
    value: T
  }): () => void {
    const decl = this.declarations.get(input.slotId)
    if (!decl) {
      throw new Error(`Slot "${input.slotId}" is not declared`)
    }

    const entry: SlotContribution<T> = {
      id: input.id,
      slotId: input.slotId,
      ownerPlugin: input.ownerPlugin,
      scope: input.scope ?? decl.scope,
      priority: input.priority ?? 0,
      order: ++this.seq,
      value: input.value,
    }

    const list = this.contributions.get(input.slotId) ?? []
    list.push(entry)
    this.contributions.set(input.slotId, list)

    return () => {
      const current = this.contributions.get(input.slotId)
      if (!current) return
      const idx = current.findIndex((item) => item.id === entry.id && item.ownerPlugin === entry.ownerPlugin)
      if (idx >= 0) current.splice(idx, 1)
    }
  }

  /** 解析指定插槽在特定作用域下的有序贡献列表 */
  resolve<T = unknown>(slotId: string, scope?: string): SlotContribution<T>[] {
    const decl = this.declarations.get(slotId)
    if (!decl) return []
    const list = this.contributions.get(slotId) ?? []
    const filtered = scope ? list.filter((item) => item.scope === scope) : list.slice()

    filtered.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority
      return a.order - b.order
    })

    if (decl.cardinality === 'single') {
      return filtered.slice(0, 1) as SlotContribution<T>[]
    }
    return filtered as SlotContribution<T>[]
  }

  /** 卸载某个插件拥有的全部插槽声明与贡献 */
  disposeOwner(ownerPlugin: string): void {
    for (const [slotId, decl] of this.declarations) {
      if (decl.ownerPlugin === ownerPlugin) {
        this.declarations.delete(slotId)
        this.contributions.delete(slotId)
      }
    }
    for (const [slotId, list] of this.contributions) {
      this.contributions.set(
        slotId,
        list.filter((item) => item.ownerPlugin !== ownerPlugin),
      )
    }
  }
}

// ============================================================================
// 二、独立的 ui-chat 与 ui-trajectory 双视图构建器
// ============================================================================

/** 原始会话日志条目（两个视图的唯一共同输入） */
export interface RawSessionLogEntry {
  id: string
  type: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'system'
  text?: string
  toolName?: string
  input?: unknown
  output?: unknown
  durationMs?: number
  timestamp: number
}

/** `ui-chat` 专属气泡模型（面向终端用户对话体验） */
export interface ChatBubble {
  bubbleId: string
  role: 'user' | 'assistant'
  content: string
  toolSummary?: string[]
  timestamp: number
}

export interface ChatViewModel {
  surface: 'ui-chat'
  bubbles: ChatBubble[]
  messageCount: number
}

/** `ui-trajectory` 专属轨迹步骤模型（面向工程排障与审计） */
export interface TrajectoryStep {
  stepId: string
  index: number
  kind: 'prompt' | 'response' | 'tool-span' | 'system-note'
  label: string
  durationMs: number
  detail: unknown
  timestamp: number
}

export interface TrajectoryViewModel {
  surface: 'ui-trajectory'
  steps: TrajectoryStep[]
  totalToolCalls: number
  totalDurationMs: number
}

/**
 * 构建 `ui-chat` 视图模型（独立纯函数，不与 Trajectory 共享任何显示对象）
 */
export function buildChatView(entries: RawSessionLogEntry[]): ChatViewModel {
  const bubbles: ChatBubble[] = []
  let pendingTools: string[] = []

  for (const entry of entries) {
    if (entry.type === 'tool_call') {
      pendingTools.push(entry.toolName ?? 'unknown')
      continue
    }
    if (entry.type === 'tool_result' || entry.type === 'system') {
      continue
    }
    if (entry.type === 'user') {
      bubbles.push({
        bubbleId: `chat-${entry.id}`,
        role: 'user',
        content: entry.text ?? '',
        timestamp: entry.timestamp,
      })
      continue
    }
    if (entry.type === 'assistant') {
      const bubble: ChatBubble = {
        bubbleId: `chat-${entry.id}`,
        role: 'assistant',
        content: entry.text ?? '',
        timestamp: entry.timestamp,
      }
      if (pendingTools.length > 0) {
        bubble.toolSummary = pendingTools
        pendingTools = []
      }
      bubbles.push(bubble)
    }
  }

  return {
    surface: 'ui-chat',
    bubbles,
    messageCount: bubbles.length,
  }
}

/**
 * 构建 `ui-trajectory` 视图模型（独立纯函数，不与 Chat 共享任何显示对象）
 */
export function buildTrajectoryView(entries: RawSessionLogEntry[]): TrajectoryViewModel {
  const steps: TrajectoryStep[] = []
  let totalToolCalls = 0
  let totalDurationMs = 0

  entries.forEach((entry, idx) => {
    const duration = entry.durationMs ?? 0
    totalDurationMs += duration

    if (entry.type === 'tool_call') {
      totalToolCalls += 1
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'tool-span',
        label: `call:${entry.toolName ?? 'unknown'}`,
        durationMs: duration,
        detail: entry.input,
        timestamp: entry.timestamp,
      })
      return
    }
    if (entry.type === 'tool_result') {
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'tool-span',
        label: `result:${entry.toolName ?? 'unknown'}`,
        durationMs: duration,
        detail: entry.output,
        timestamp: entry.timestamp,
      })
      return
    }
    if (entry.type === 'system') {
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'system-note',
        label: 'system',
        durationMs: duration,
        detail: entry.text,
        timestamp: entry.timestamp,
      })
      return
    }

    steps.push({
      stepId: `traj-${entry.id}`,
      index: idx,
      kind: entry.type === 'user' ? 'prompt' : 'response',
      label: entry.type,
      durationMs: duration,
      detail: entry.text,
      timestamp: entry.timestamp,
    })
  })

  return {
    surface: 'ui-trajectory',
    steps,
    totalToolCalls,
    totalDurationMs,
  }
}

// ============================================================================
// 三、DesktopHostIpcCoordinator（模拟 Electron Node IPC）
// ============================================================================

export type DesktopIpcMessage =
  | { type: 'boot-inject'; profileDir: string; port: number; env: Record<string, string> }
  | { type: 'ready'; port: number; url: string; pid: number }
  | { type: 'fatal'; message: string }
  | { type: 'shutdown'; reason: string }

/**
 * 桌面端宿主 IPC 协调器
 *
 * 模拟 Electron 主进程与内嵌 Node Host 之间的消息握手：
 * - 分配隔离的桌面 Profile 目录；
 * - 使用临时端口 `0` 启动本地服务；
 * - 支持 `boot-inject` -> `ready`、`fatal` 上报与 `shutdown` 优雅排空。
 */
export class DesktopHostIpcCoordinator extends EventEmitter {
  readonly profileDir: string
  readonly messages: DesktopIpcMessage[] = []
  private state: 'idle' | 'booting' | 'ready' | 'fatal' | 'stopped' = 'idle'
  private server: http.Server | null = null
  private port = 0

  constructor(baseDir = os.tmpdir()) {
    super()
    this.profileDir = path.join(baseDir, `dsh-desktop-profile-${process.pid}-${Date.now()}`)
  }

  get currentState() {
    return this.state
  }

  get boundPort() {
    return this.port
  }

  private record(msg: DesktopIpcMessage): void {
    this.messages.push(msg)
    this.emit(msg.type, msg)
  }

  /** 发送 `boot-inject` 并拉起临时端口 `0` 的本地 Host */
  async boot(env: Record<string, string> = {}): Promise<{ port: number; url: string; profileDir: string }> {
    if (this.state === 'ready' && this.server) {
      return {
        port: this.port,
        url: `http://127.0.0.1:${this.port}`,
        profileDir: this.profileDir,
      }
    }

    this.state = 'booting'
    fs.mkdirSync(this.profileDir, { recursive: true })
    this.record({
      type: 'boot-inject',
      profileDir: this.profileDir,
      port: 0,
      env,
    })

    const server = http.createServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, surface: 'desktop-host', profileDir: this.profileDir }))
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })

    const addr = server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    const url = `http://127.0.0.1:${this.port}`
    this.state = 'ready'
    this.record({ type: 'ready', port: this.port, url, pid: process.pid })

    return { port: this.port, url, profileDir: this.profileDir }
  }

  /** 上报致命错误并转入 fatal 状态 */
  reportFatal(message: string): void {
    this.state = 'fatal'
    this.record({ type: 'fatal', message })
  }

  /** 执行 shutdown 排空并清理监听端口与隔离 Profile 目录 */
  async shutdown(reason = 'user-exit'): Promise<void> {
    if (this.state === 'stopped') return
    this.record({ type: 'shutdown', reason })

    if (this.server) {
      const srv = this.server
      this.server = null
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }

    this.state = 'stopped'
    fs.rmSync(this.profileDir, { recursive: true, force: true })
  }
}

// ============================================================================
// 四、DshLauncher（统一多 Profile 启动器）与 DshSdkClient
// ============================================================================

export type DshProfileName = 'web' | 'cli' | 'desktop' | 'sdk' | 'sdk-minimal'

export interface DshResolvedConfig {
  profile: DshProfileName
  version: string
  model: string
  surfaces: {
    web: boolean
    cli: boolean
    desktop: boolean
    sdk: boolean
  }
  features: {
    statefulPtc: boolean
    mcpHttp: boolean
    acpBridge: boolean
    schedule: boolean
    webhook: boolean
    typertGateway: boolean
    uiSlots: boolean
  }
  server: {
    host: string
    port: number
  }
  patchesApplied: string[]
}

const BASE_CONFIGS: Record<DshProfileName, DshResolvedConfig> = {
  web: {
    profile: 'web',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: true, cli: false, desktop: false, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: true,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  cli: {
    profile: 'cli',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: true, desktop: false, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: false,
      webhook: false,
      typertGateway: false,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  desktop: {
    profile: 'desktop',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: true, cli: false, desktop: true, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: true,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  sdk: {
    profile: 'sdk',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: false, desktop: false, sdk: true },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  'sdk-minimal': {
    profile: 'sdk-minimal',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: false, desktop: false, sdk: true },
    features: {
      statefulPtc: false,
      mcpHttp: false,
      acpBridge: false,
      schedule: false,
      webhook: false,
      typertGateway: true,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
}

/** 简单的递归深合并，用于分层 `--patch` 配置覆盖 */
function deepMerge<T extends Record<string, unknown>>(target: T, source: Record<string, unknown>): T {
  const output: Record<string, unknown> = { ...target }
  for (const [key, val] of Object.entries(source)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      output[key] &&
      typeof output[key] === 'object' &&
      !Array.isArray(output[key])
    ) {
      output[key] = deepMerge(
        output[key] as Record<string, unknown>,
        val as Record<string, unknown>,
      )
    } else {
      output[key] = val
    }
  }
  return output as T
}

/** 渲染内嵌的 HTML Web Studio（含 Chat / Trajectory 双视图切换与未读角标） */
function renderWebStudioHtml(
  config: DshResolvedConfig,
  chatView: ChatViewModel,
  trajectoryView: TrajectoryViewModel,
  unreadCount: number,
): string {
  const chatJson = JSON.stringify(chatView.bubbles, null, 2)
  const trajJson = JSON.stringify(trajectoryView.steps, null, 2)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>dsh Web Studio (${config.profile})</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 24px; background: #0f172a; color: #e2e8f0; }
    header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
    button { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; padding: 6px 14px; border-radius: 6px; cursor: pointer; }
    button.active { background: #2563eb; border-color: #3b82f6; }
    .badge { background: #ef4444; color: #fff; font-size: 12px; padding: 2px 8px; border-radius: 999px; }
    pre { background: #1e293b; padding: 16px; border-radius: 8px; overflow: auto; }
  </style>
</head>
<body>
  <header>
    <h1>dsh Web Studio</h1>
    <span id="unread-badge" class="badge">未读 ${unreadCount}</span>
    <button id="btn-chat" class="active" onclick="show('chat')">ui-chat</button>
    <button id="btn-traj" onclick="show('trajectory')">ui-trajectory</button>
  </header>
  <pre id="panel-chat">${chatJson}</pre>
  <pre id="panel-traj" style="display:none">${trajJson}</pre>
  <script>
    function show(mode) {
      document.getElementById('panel-chat').style.display = mode === 'chat' ? 'block' : 'none';
      document.getElementById('panel-traj').style.display = mode === 'trajectory' ? 'block' : 'none';
      document.getElementById('btn-chat').className = mode === 'chat' ? 'active' : '';
      document.getElementById('btn-traj').className = mode === 'trajectory' ? 'active' : '';
    }
  </script>
</body>
</html>`
}

export interface DshLauncherOptions {
  profile: DshProfileName
  patches?: Array<Record<string, unknown>>
  patchLabels?: string[]
}

/**
 * 统一 `dsh` 启动器
 */
export class DshLauncher {
  readonly config: DshResolvedConfig
  readonly readStateStore = new SessionReadStateStore()
  readonly slots = new SlotRegistry()
  private webServer: http.Server | null = null
  private sampleEntries: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: '检查 Stage 11 构建状态', timestamp: Date.now() - 3000 },
    { id: '2', type: 'tool_call', toolName: 'run_typecheck', input: { strict: true }, durationMs: 120, timestamp: Date.now() - 2500 },
    { id: '3', type: 'tool_result', toolName: 'run_typecheck', output: { ok: true }, durationMs: 20, timestamp: Date.now() - 2300 },
    { id: '4', type: 'assistant', text: '类型检查全部通过。', timestamp: Date.now() - 2000 },
  ]

  constructor(options: DshLauncherOptions) {
    const base = BASE_CONFIGS[options.profile]
    if (!base) {
      throw new Error(`Unknown dsh profile: ${String(options.profile)}`)
    }
    let merged: DshResolvedConfig = structuredClone(base)
    const labels = options.patchLabels ?? []
    for (let i = 0; i < (options.patches ?? []).length; i++) {
      merged = deepMerge(
        merged as unknown as Record<string, unknown>,
        options.patches![i]!,
      ) as unknown as DshResolvedConfig
      merged.patchesApplied.push(labels[i] ?? `patch-${i + 1}`)
    }
    this.config = merged
  }

  /** 返回规范化的 `--dump-config` 快照 */
  dumpConfig(): DshResolvedConfig {
    return structuredClone(this.config)
  }

  /** 启动内嵌 Web Studio HTTP 服务 */
  async startWebServer(port = this.config.server.port, host = this.config.server.host): Promise<{ url: string; port: number }> {
    if (this.webServer) {
      const addr = this.webServer.address()
      const currentPort = typeof addr === 'object' && addr ? addr.port : port
      return { url: `http://${host}:${currentPort}`, port: currentPort }
    }

    const server = http.createServer((req, res) => {
      const pathname = (req.url ?? '/').split('?')[0]
      if (pathname === '/api/config') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(this.dumpConfig(), null, 2))
        return
      }
      if (pathname === '/api/views') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            chat: buildChatView(this.sampleEntries),
            trajectory: buildTrajectoryView(this.sampleEntries),
          }),
        )
        return
      }

      const unreadCount = this.readStateStore.isUnread('default') ? 1 : 0
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(
        renderWebStudioHtml(
          this.config,
          buildChatView(this.sampleEntries),
          buildTrajectoryView(this.sampleEntries),
          unreadCount,
        ),
      )
    })

    this.webServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })

    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    return { url: `http://${host}:${boundPort}`, port: boundPort }
  }

  /** 优雅关闭内嵌 Web 服务 */
  async dispose(): Promise<void> {
    if (!this.webServer) return
    const srv = this.webServer
    this.webServer = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

/**
 * 面向嵌入式 TypeScript 应用的 SDK 客户端
 */
export class DshSdkClient {
  private readonly launcher: DshLauncher
  private connected = false

  constructor(options: { profile?: DshProfileName; patches?: Array<Record<string, unknown>> } = {}) {
    this.launcher = new DshLauncher({
      profile: options.profile ?? 'sdk',
      patches: options.patches,
    })
  }

  get isConnected(): boolean {
    return this.connected
  }

  connect(): DshResolvedConfig {
    this.connected = true
    return this.launcher.dumpConfig()
  }

  getConfig(): DshResolvedConfig {
    return this.launcher.dumpConfig()
  }

  buildViews(entries: RawSessionLogEntry[]): { chat: ChatViewModel; trajectory: TrajectoryViewModel } {
    return {
      chat: buildChatView(entries),
      trajectory: buildTrajectoryView(entries),
    }
  }

  async dispose(): Promise<void> {
    this.connected = false
    await this.launcher.dispose()
  }
}
```

<!-- END FULL-SOURCE:stage11-platform -->
