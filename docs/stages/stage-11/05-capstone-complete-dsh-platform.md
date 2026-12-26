# 11.5 Capstone 大作业：完整 `dsh` 协议与多端平台

> **本讲目标**：亲手把有状态 PTC、MCP Streamable HTTP、ACP 子进程桥、Vixie Cron 调度、HMAC-SHA256 Webhook、Typert RPC 网关、独立读状态、`ui-slots`、双视图投影、桌面 IPC 与统一启动器 `DshLauncher` 融为一体，构建完整的协议枢纽与多端平台子系统，为阶段 12 的十二层统一合龙做好准备。
>
> **验证命令**：`pnpm stage11:capstone` · `pnpm test stages/stage-11-protocols-and-multi-surface` · `pnpm dsh --profile web --dump-config`

---

## 1. 需求与架构总览

在进入最终的阶段 12 总装之前，Stage 11 不再只是验证某一个孤立技巧，而是要把“智能体内核”真正交付为一个**可跨协议扩展、可被时间与事件自主唤醒、可多端共享同一份真相**的完整工程平台。

整个平台的最终目录结构清晰地分为四个职责模块、一个示例子进程脚本，以及统一入口与端到端演示：

| 文件路径（相对 `stages/stage-11-protocols-and-multi-surface/capstone/`） | 核心导出 | 职责定位 |
| :--- | :--- | :--- |
| `protocols-hub.ts` | `StatefulPtcRuntime`、`McpStreamableHttpServer`、`McpStreamableHttpClient`、`AcpSubprocessBridge`、`disposeAcpChild` | 底层协议枢纽：有状态 PTC、双帧 MCP HTTP 与 NDJSON ACP 子进程桥 |
| `sample-acp-agent.ts` | 独立 CLI 脚本 | 响应 `initialize` / `ping` / `session/new` / `session/prompt` / `shutdown` 的示例 ACP Agent |
| `automation-triggers.ts` | `parseCron`、`nextCronTime`、`ScheduleService`、`WebhookRuntime`、`GitHubWebhookAdapter`、`verifyGitHubSignature` | 自动化触发层：Vixie Cron 调度与常量时间 HMAC Webhook 运行时 |
| `typert-gateway.ts` | `TypertRegistry`、`TypertGateway`、`createRemoteClient`、`SessionReferenceManager`、`SessionReadStateStore` | 通信控制面：可合并扩展 RPC、连接代次重连、驱逐铁律与独立读状态 |
| `dsh-platform.ts` | `SlotRegistry`、`buildChatView`、`buildTrajectoryView`、`DesktopHostIpcCoordinator`、`DshLauncher`、`DshSdkClient` | 多端平台层：插槽注册表、独立双视图、桌面 IPC 与五种 Profile 启动器 |
| `cli.ts` | `dsh` CLI 入口 | 支持 `--profile`、`--patch`、`--dump-config` 与 `--web` |
| `demo.ts` | 端到端全链路演示 | 依次串联 6 大子系统并在 `finally` 中释放全部资源 |
| `dsh-platform.test.ts` | Vitest 验收测试套件 | 12 项覆盖核心不变量、边界与真实网络/子进程行为的自动化断言 |

在分层关系上，整套系统严格遵守单向依赖与关注点分离：

```text
自动化触发（Cron / Webhook） & 外部协议（MCP HTTP / ACP / PTC）
                          ↓
            Typert RPC 网关 & 会话引用/已读状态
                          ↓
      原始会话日志 RawSessionLogEntry[]（唯一事实源）
               ↙                     ↘
    ui-chat（ChatViewModel）   ui-trajectory（TrajectoryViewModel）
               ↘                     ↙
   ui-slots / Web Studio / Desktop IPC / CLI / SDK（5 种 Profile）
```

没有任何一层需要去“偷看”另一层的内部私有字段，也没有任何一个表面（Surface）需要维护第二份业务状态副本。

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

如果你打算在 `stages/stage-11-protocols-and-multi-surface/starter/` 目录下从头敲完这套多端平台，建议按照下面的三个里程碑逐层推进，每完成一步就运行一次 TDD 验收命令：

```bash
pnpm test:starter stages/stage-11-protocols-and-multi-surface/starter
```

### 里程碑 V1：协议枢纽与自动化触发内核（用例 1～3）

**目标**：先把最容易出错的底层语义与安全边界固化下来。

1. 在 `starter/protocols-hub.ts` 中实现 `StatefulPtcRuntime`：
   - 用 `WeakMap<object, OwnerVmState>` 按对象引用 `stateOwner` 隔离 VM 上下文；
   - 支持 `function-body`、`repl`、`scoped-repl`、`script` 四种形态；
   - 正确输出三维度 `PtcRunSandbox`（`mode` / `denied` / `enforcement`）与 `tool/ptc-dispatch` 审计条目；
   - 实现 `release(owner)` 显式清理并返回布尔值。
2. 在 `starter/automation-triggers.ts` 中实现 `parseCron`、`nextCronTime` 与 `verifyGitHubSignature`：
   - 务必在 `ParsedCronField` 上保留 `wildcard` 布尔字段，确保 `0 9 15 * 1` 这类 `dom`/`dow` 双受限表达式按 **OR** 语义求值（在 `2026-01-04T00:00:00Z` 之后必须命中周一 `2026-01-05T09:00:00.000Z`）；
   - `verifyGitHubSignature()` 必须直接对 `Buffer` 原始字节执行 HMAC-SHA256 计算与 `crypto.timingSafeEqual` 比对，拒绝一切篡改或畸形载荷。

**V1 验收标准**：`starter.test.ts` 中第 1、2、3 项测试全部变绿。

### 里程碑 V2：Typert 注册表、驱逐铁律与独立读状态（用例 4～5）

**目标**：筑牢多端长连接与内存生命周期控制面。

1. 在 `starter/typert-gateway.ts` 中实现 `TypertRegistry`：
   - `declareLookup()` 注册 wire 声明；
   - `registerResolver()` 返回的卸载函数只删除 resolver 执行体（并校验当前引用身份），保留声明本身；
   - 随后补充 `TypertGateway` 的 `openConnection()`（首帧 `ready` + 递增 `generation`）与 `createRemoteClient()` 的逻辑流自动重开。
2. 实现 `SessionReferenceManager`：
   - `acquire()` 与 `beginInflight()` 各自返回幂等释放函数；
   - `evictIdle()` 严格遵守 `refCount === 0 && inflight === 0` 驱逐铁律——只要任一计数大于 0，绝不驱逐。
3. 实现 `SessionReadStateStore`：
   - 维护 `completedTurn`、`readTurn`、`failed`、`manualUnread` 四个字段；
   - 实现 `follow()` 先推 `baseline` 再推 `changed`。

**V2 验收标准**：`starter.test.ts` 中第 4、5 项测试全部变绿。

### 里程碑 V3：多端插槽、独立双视图与统一启动器（用例 6）

**目标**：打通用户可见层与 CLI/SDK 装配入口，达成 6/6 全绿。

1. 在 `starter/dsh-platform.ts` 中实现 `SlotRegistry`：
   - 校验 `ownerPlugin` 声明归属权；
   - 在 `resolve()` 中按 `scope` 过滤、按 `priority` 降序 + `order` 升序排序，并在 `cardinality === 'single'` 时只返回第一项。
2. 实现完全独立的 `buildChatView()` 与 `buildTrajectoryView()`：
   - 分别返回 `surface: 'ui-chat'` 与 `surface: 'ui-trajectory'`，确保两套显示对象零共享引用。
3. 实现 `DshLauncher`：
   - 支持 `web | cli | desktop | sdk | sdk-minimal` 五种 Profile；
   - 通过 `structuredClone` 与 `deepMerge` 应用分层 `--patch`，并输出规范化的 `dumpConfig()`。

**V3 验收标准**：运行 `pnpm test:starter stages/stage-11-protocols-and-multi-surface/starter`，全部 **6/6** 个 starter TDD 用例通过。

---

## 3. 完整运行与实测要点

除了 `starter` TDD 练习之外，Stage 11 的完整参考实现提供了三条日常必跑命令：

1. **运行全链路 Capstone 演示**：`pnpm stage11:capstone`
   - 依次拉起并验证有状态 PTC、真实 `node:http` MCP Streamable HTTP（SSE 帧）、真实 ACP NDJSON 子进程、Vixie Cron + `ScheduleService` + GitHub Webhook、Typert 重连与读状态、以及 `SlotRegistry` + 双视图 + Desktop IPC + `DshSdkClient`；
   - 每个异步资源都在各自的 `try / finally` 中调用 `release`、`close`、`dispose` 或 `shutdown`，脚本打印 `=== Stage 11 Capstone Demo Finished Cleanly ===` 后立刻归零退出。
2. **检查统一 `dsh` 启动器配置**：`pnpm dsh --profile web --dump-config` 与 `pnpm dsh --profile sdk-minimal --dump-config`
   - 可选搭配 `--patch <your-override.json>` 验证分层配置覆写效果，以及 `patchesApplied` 审计记录；
   - 去掉 `--dump-config` 或显式传入 `--web` 即可在临时空闲端口拉起内嵌 HTML Web Studio，直观切换 `ui-chat` 与 `ui-trajectory` 双视图并观察 `#unread-badge` 角标。
3. **运行完整自动化测试套件**：`pnpm test stages/stage-11-protocols-and-multi-surface`
   - 12/12 测试覆盖协议双帧、子进程优雅退出、OR/AND Cron、乐观并发锁、追赶折叠、HMAC 常量时间验签、代次重连、引用计数驱逐、读状态、插槽基数与双视图隔离。

---

## 4. 完整项目源码清单

下面汇总 `Stage 11` 完整参考实现所包含的 **8 个核心源文件**（完整字节级源码由 `pnpm docs:sync-code` 自动注入并与磁盘文件严格校验一致）：

| 序号 | 文件路径 | 核心内容 |
| :--- | :--- | :--- |
| 1 | `stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts` | `StatefulPtcRuntime`、`McpStreamableHttpServer/Client`、`AcpSubprocessBridge`、`disposeAcpChild` |
| 2 | `stages/stage-11-protocols-and-multi-surface/capstone/sample-acp-agent.ts` | 独立 NDJSON ACP 子进程示例脚本 |
| 3 | `stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts` | Vixie Cron 解析求值、`ScheduleService`、`WebhookRuntime`、`GitHubWebhookAdapter` |
| 4 | `stages/stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts` | `TypertRegistry`、`TypertGateway`、`createRemoteClient`、`SessionReferenceManager`、`SessionReadStateStore` |
| 5 | `stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts` | `SlotRegistry`、独立双视图、`DesktopHostIpcCoordinator`、`DshLauncher`、`DshSdkClient` |
| 6 | `stages/stage-11-protocols-and-multi-surface/capstone/cli.ts` | 统一 `dsh` 命令行入口 |
| 7 | `stages/stage-11-protocols-and-multi-surface/capstone/demo.ts` | 6 大子系统端到端串联演示 |
| 8 | `stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.test.ts` | 完整 Vitest 验收测试套件（12 个用例） |

> 在完成以上所有文件后，别忘了回到阶段 1～10 的设计主线回看一眼：从第 0 阶段的一次裸 HTTP SSE 聊天请求，到第 11 阶段具备完整协议生态、自动化触发与五种运行形态的 `dsh` 平台，每一层都由清晰的小接口和可验证的不变量严丝合缝地咬合在一起。

---

## 5. 验收清单

在标记 Stage 11 通关之前，请逐条勾选以下验收项：

- [ ] **有状态 PTC**：不同 `stateOwner` 对象引用之间 VM 状态完全隔离，不向会话日志泄露句柄，`restricted` 模式可拒绝 `process` / `require(` / `child_process` 并上报 `sandbox.denied = true`，每次工具调用均写入 `tool/ptc-dispatch` 审计轨迹。
- [ ] **MCP Streamable HTTP**：单一 `POST /mcp` 端点同时支持 `application/json` 与 `text/event-stream` 双响应帧，完整跑通 `tools/*`、`resources/*` 与 `prompts/*`。
- [ ] **ACP NDJSON 子进程桥**：能正确区分带 `id` 响应帧与无 `id` 异步通知帧，`disposeAcpChild()` 先关 `stdin` 并在宽限期内自然退出，不残留孤儿进程。
- [ ] **Vixie Cron & `ScheduleService`**：`dom` 与 `dow` 同时受限时采用 OR 语义，支持 `Intl.DateTimeFormat` 显式时区、`expectedUpdatedAt` 乐观并发锁（`schedule_conflict`）、最小投递间隔下限与 `catch-up-latest-only`（记录 `missedCount`）。
- [ ] **Webhook 安全与排空**：`GitHubWebhookAdapter` 在 `JSON.parse` 之前对原始字节执行 `crypto.timingSafeEqual` HMAC-SHA256 校验，通过后立即返回 `202`；`WebhookRuntime` 传递 `deepFreeze` 投递对象，单条规则报错隔离，异步 `disposer` 可等待排空所有在途回调。
- [ ] **Typert 网关与读状态**：卸载 resolver 保留 wire lookup 声明；重连自增 `generation`、首帧固定 `ready` 并自动重开逻辑流；`SessionReferenceManager` 严格遵守 `refCount === 0 && inflight === 0` 驱逐铁律；`SessionReadStateStore` 独立于模型历史且 `follow()` 先发 `baseline` 再发 `changed`。
- [ ] **多端平台总装**：`SlotRegistry` 强制归属权、`single`/`multiple` 基数与优先级排序；`buildChatView` 与 `buildTrajectoryView` 共享原始日志但零共享显示对象；`DesktopHostIpcCoordinator` 使用临时端口 `0` 并完整走完 `boot-inject -> ready -> shutdown`；`DshLauncher` 支持五种 Profile、`--patch` 与 `--dump-config`。
- [ ] **全部命令零报错退出**：`pnpm test:starter stages/stage-11-protocols-and-multi-surface/starter`、`pnpm test stages/stage-11-protocols-and-multi-surface`、`pnpm stage11:capstone` 与 `pnpm dsh --profile web --dump-config` 均以退出码 `0` 干净完成。

---

## 6. 下一步：把十二层积木焊成一台统一引擎（Stage 12）

走到这里，从 Stage 0 的第一条 SSE 字节流到 Stage 11 的多端协议平台，十二个独立可测的子系统已经全部就位——但它们目前还各自住在自己的阶段目录里。接下来，我们正式进入全书的真正合龙篇章：[阶段 12.1：十二层统一总装](/stages/stage-12/01-unified-twelve-layer-assembly)。在那里，我们会把这十二块积木严丝合缝地焊进同一台 `my-dsh` 运行时，跑通一条贯穿全部层的真实请求链路，并亲手开发一个全栈第三方插件来验证这套架构的扩展生命力。

---

<!-- BEGIN FULL-SOURCE:stage11-capstone-all -->

## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）

> 下面附带终极平台 **`Complete DSH Platform`** 的全部 **8 个完整源文件**，没有任何省略。

#### 文件 1/8：protocols-hub.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · 协议枢纽（Protocols Hub）
 * ----------------------------------------------------------------------------
 * 本模块汇集 `dsh` 多端平台的三大底层协议能力：
 * 1. `StatefulPtcRuntime`：有状态程序化工具调用（PTC）运行时，支持 4 种程序形态
 *    (`function-body` / `repl` / `scoped-repl` / `script`)、进程内对象身份
 *    `stateOwner` 隔离（永不写入会话日志）、三维度独立沙箱事实 `PtcRunSandbox`，
 *    以及 `tool/ptc-dispatch` 邻接审计轨迹。
 * 2. `McpStreamableHttpServer` & `McpStreamableHttpClient`：基于真实 `node:http`
 *    的 MCP Streamable HTTP 服务端与客户端，支持 `POST /mcp` 的 JSON 与 SSE 双响应
 *    帧格式，并完整实现 `tools/*`、`resources/*`、`prompts/*`。
 * 3. `AcpSubprocessBridge`：通过 `stdin`/`stdout` NDJSON 管道驱动外部 ACP 子进程，
 *    并提供先关 stdin、有限宽限期等待退出的 `disposeAcpChild()` 优雅销毁机制。
 * ============================================================================
 */

import http from 'node:http'
import vm from 'node:vm'
import crypto from 'node:crypto'
import path from 'node:path'
import readline from 'node:readline'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

// ============================================================================
// 一、有状态 PTC 运行时（StatefulPtcRuntime）
// ============================================================================

/** PTC 代码执行形态 */
export type PtcProgramFormat = 'function-body' | 'repl' | 'scoped-repl' | 'script'

/**
 * PTC 单次运行的沙箱事实（三个相互独立的事实维度）
 *
 * 教学要点：
 * 不要用一个布尔值 `sandboxed: boolean` 掩盖关键差异。真实工程中：
 * - `mode` 说明声明了哪一档隔离；
 * - `denied` 说明运行时是否实际拦截了越权行为；
 * - `enforcement` 说明当前宿主环境是否真正具备强制执行能力。
 */
export interface PtcRunSandbox {
  /** 隔离模式 */
  mode: 'none' | 'vm-isolated' | 'restricted'
  /** 本次运行是否实际发生并拒绝了越权操作 */
  denied: boolean
  /** 隔离策略在当前环境中的强制力 */
  enforcement: 'enforced' | 'advisory' | 'unavailable'
}

/** 邻接审计轨迹条目（对应 `tool/ptc-dispatch` 事件） */
export interface PtcDispatchAuditEntry {
  type: 'tool/ptc-dispatch'
  runId: string
  stepIndex: number
  toolName: string
  input: unknown
  output?: unknown
  error?: string
  ok: boolean
  durationMs: number
  timestamp: number
}

/** 可注入 PTC 运行时的宿主工具签名 */
export type PtcToolHandler = (input: unknown) => Promise<unknown> | unknown

/** PTC 执行选项 */
export interface PtcRunOptions {
  /** 进程内对象身份句柄；不同对象引用完全隔离，且绝不会序列化进日志 */
  stateOwner?: object
  /** 程序形态，默认 `function-body` */
  programFormat?: PtcProgramFormat
  /** 单次执行超时时间（毫秒） */
  timeoutMs?: number
  /** 本次运行的沙箱模式声明 */
  sandboxMode?: PtcRunSandbox['mode']
  /** 宿主提供的工具集合 */
  tools?: Record<string, PtcToolHandler>
  /** 自定义审计回调 */
  onDispatch?: (entry: PtcDispatchAuditEntry) => void
}

/** PTC 执行结果 */
export interface PtcRunResult {
  runId: string
  programFormat: PtcProgramFormat
  value: unknown
  logs: string[]
  sandbox: PtcRunSandbox
  auditTrace: PtcDispatchAuditEntry[]
  /** 是否有可复用的内存状态（仅布尔标记，不包含对象身份本身） */
  stateful: boolean
}

interface OwnerVmState {
  context: vm.Context
  scope: Record<string, unknown>
  createdAt: number
}

/** 严格禁止在 `restricted` 模式下出现的危险全局标识 */
const RESTRICTED_DENY_PATTERNS = [
  /\bprocess\b/,
  /\brequire\s*\(/,
  /\bchild_process\b/,
  /\bglobalThis\.process\b/,
]

/**
 * 有状态 PTC 运行时
 *
 * 使用 `WeakMap<object, OwnerVmState>` 保存进程内状态：
 * - 以调用方传入的 `stateOwner` 对象引用作为唯一键；
 * - 既防止跨会话状态泄漏，又避免该句柄被误持久化到会话日志；
 * - 当调用 `release(owner)` 或对象被 GC 回收时，对应 VM 状态自动清理。
 */
export class StatefulPtcRuntime {
  private readonly ownerStates = new WeakMap<object, OwnerVmState>()
  private readonly activeOwners = new Set<object>()
  private readonly auditLog: PtcDispatchAuditEntry[] = []

  /** 获取当前仍在内存中活跃的 `stateOwner` 数量（用于测试与监控） */
  get activeOwnerCount(): number {
    return this.activeOwners.size
  }

  /** 判断指定 `stateOwner` 是否仍持有内存状态 */
  hasState(owner: object): boolean {
    return this.ownerStates.has(owner)
  }

  /**
   * 主动释放指定 `stateOwner` 对应的 VM 状态上下文。
   * 返回 `true` 表示确实释放了已有状态，`false` 表示不存在或已释放。
   */
  release(owner: object): boolean {
    const existed = this.ownerStates.delete(owner)
    this.activeOwners.delete(owner)
    return existed
  }

  /** 返回所有历史 `tool/ptc-dispatch` 审计记录的浅拷贝 */
  getAuditLog(): PtcDispatchAuditEntry[] {
    return this.auditLog.slice()
  }

  /** 清空内部审计缓冲 */
  clearAuditLog(): void {
    this.auditLog.length = 0
  }

  /** 获取或创建与 `stateOwner` 绑定的隔离 VM 状态 */
  private getOrCreateState(owner?: object): OwnerVmState {
    if (owner) {
      const existing = this.ownerStates.get(owner)
      if (existing) return existing
    }

    const scope: Record<string, unknown> = Object.create(null)
    const sandboxGlobals: Record<string, unknown> = {
      __scope: scope,
      Object,
      Array,
      Math,
      JSON,
      String,
      Number,
      Boolean,
      Date,
      RegExp,
      Map,
      Set,
      Promise,
    }
    const context = vm.createContext(sandboxGlobals, {
      name: 'dsh-stateful-ptc-context',
      codeGeneration: { strings: false, wasm: false },
    })

    const state: OwnerVmState = {
      context,
      scope,
      createdAt: Date.now(),
    }

    if (owner) {
      this.ownerStates.set(owner, state)
      this.activeOwners.add(owner)
    }

    return state
  }

  /** 执行一段 PTC 代码并返回结果、三维度沙箱事实与邻接审计轨迹 */
  async run(code: string, options: PtcRunOptions = {}): Promise<PtcRunResult> {
    const runId = `ptc-${crypto.randomUUID().slice(0, 8)}`
    const programFormat: PtcProgramFormat = options.programFormat ?? 'function-body'
    const timeoutMs = options.timeoutMs ?? 2000
    const sandboxMode: PtcRunSandbox['mode'] = options.sandboxMode ?? 'vm-isolated'
    const logs: string[] = []
    const auditTrace: PtcDispatchAuditEntry[] = []
    let stepIndex = 0

    // 计算独立的沙箱事实（mode / denied / enforcement）
    const sandbox: PtcRunSandbox = {
      mode: sandboxMode,
      denied: false,
      enforcement:
        sandboxMode === 'none'
          ? 'unavailable'
          : sandboxMode === 'restricted'
            ? 'enforced'
            : 'advisory',
    }

    // 在 restricted 模式下对危险访问进行前置拒绝检查
    if (sandboxMode === 'restricted') {
      const hit = RESTRICTED_DENY_PATTERNS.some((re) => re.test(code))
      if (hit) {
        sandbox.denied = true
        throw new Error('PTC sandbox denied access to restricted host capability')
      }
    }

    const state = this.getOrCreateState(options.stateOwner)
    const context = state.context

    // 为每次运行绑定最新的 console 捕获和工具分发代理
    const consoleProxy = {
      log: (...args: unknown[]) => {
        logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      },
      warn: (...args: unknown[]) => {
        logs.push(`[warn] ${args.map((a) => String(a)).join(' ')}`)
      },
      error: (...args: unknown[]) => {
        logs.push(`[error] ${args.map((a) => String(a)).join(' ')}`)
      },
    }

    const tools = options.tools ?? {}
    const boundTools: Record<string, (input: unknown) => Promise<unknown>> = Object.create(null)

    for (const [toolName, handler] of Object.entries(tools)) {
      boundTools[toolName] = async (input: unknown): Promise<unknown> => {
        const currentStep = stepIndex++
        const started = Date.now()
        try {
          const output = await handler(input)
          const entry: PtcDispatchAuditEntry = {
            type: 'tool/ptc-dispatch',
            runId,
            stepIndex: currentStep,
            toolName,
            input,
            output,
            ok: true,
            durationMs: Date.now() - started,
            timestamp: started,
          }
          auditTrace.push(entry)
          this.auditLog.push(entry)
          options.onDispatch?.(entry)
          return output
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const entry: PtcDispatchAuditEntry = {
            type: 'tool/ptc-dispatch',
            runId,
            stepIndex: currentStep,
            toolName,
            input,
            error: message,
            ok: false,
            durationMs: Date.now() - started,
            timestamp: started,
          }
          auditTrace.push(entry)
          this.auditLog.push(entry)
          options.onDispatch?.(entry)
          throw err
        }
      }
    }

    context.console = consoleProxy
    context.tools = boundTools
    context.callTool = async (name: string, input: unknown) => {
      const fn = boundTools[name]
      if (!fn) {
        throw new Error(`Unknown PTC tool: ${name}`)
      }
      return fn(input)
    }
    context.state = state.scope

    // 根据程序形态构造 VM 执行源码
    let wrappedCode: string
    switch (programFormat) {
      case 'function-body':
        wrappedCode = `(async () => {\n${code}\n})()`
        break
      case 'repl':
        // repl 模式直接把源码作为顶层脚本求值，使 `var` / 函数声明自然留在上下文中
        wrappedCode = code
        break
      case 'scoped-repl':
        // scoped-repl 模式将 state 显式暴露为顶层作用域，方便跨轮共享显式命名空间
        wrappedCode = `(async (state) => {\n${code}\n})(globalThis.state)`
        break
      case 'script':
        wrappedCode = code
        break
    }

    const script = new vm.Script(wrappedCode, { filename: `ptc-${runId}.${programFormat}.js` })
    const rawValue = script.runInContext(context, { timeout: timeoutMs })
    const value = await Promise.resolve(rawValue)

    return {
      runId,
      programFormat,
      value,
      logs,
      sandbox,
      auditTrace,
      stateful: Boolean(options.stateOwner),
    }
  }
}

// ============================================================================
// 二、MCP Streamable HTTP 服务端与客户端
// ============================================================================

/** MCP 工具定义 */
export interface McpToolDefinition {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

/** MCP 资源定义 */
export interface McpResourceDefinition {
  uri: string
  name: string
  description?: string
  mimeType?: string
  read: () => Promise<string> | string
}

/** MCP Prompt 定义 */
export interface McpPromptDefinition {
  name: string
  description: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
  render: (args: Record<string, string>) => Promise<{
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }> | {
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

/** 读取 HTTP 请求体为 UTF-8 字符串 */
function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * MCP Streamable HTTP 服务端
 *
 * 在 `POST /mcp` 上同时支持：
 * - `application/json` 单帧 JSON 响应；
 * - `text/event-stream` SSE 流式响应（客户端携带 `Accept: text/event-stream` 时自动切换）。
 */
export class McpStreamableHttpServer {
  private readonly tools = new Map<string, McpToolDefinition>()
  private readonly resources = new Map<string, McpResourceDefinition>()
  private readonly prompts = new Map<string, McpPromptDefinition>()
  private server: http.Server | null = null
  private port = 0

  registerTool(def: McpToolDefinition): this {
    this.tools.set(def.name, def)
    return this
  }

  registerResource(def: McpResourceDefinition): this {
    this.resources.set(def.uri, def)
    return this
  }

  registerPrompt(def: McpPromptDefinition): this {
    this.prompts.set(def.name, def)
    return this
  }

  /** 启动 HTTP 服务；传入 port = 0 时自动分配临时空闲端口 */
  async start(port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    if (this.server) {
      return { url: `http://${host}:${this.port}/mcp`, port: this.port }
    }

    this.server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/mcp') {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Not Found' }))
        return
      }

      let rpc: JsonRpcRequest
      try {
        const raw = await readRequestBody(req)
        rpc = JSON.parse(raw) as JsonRpcRequest
      } catch (err) {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Invalid JSON',
            },
          }),
        )
        return
      }

      const rpcResponse = await this.handleRpc(rpc)
      const accept = String(req.headers.accept ?? '')
      const useSse = accept.includes('text/event-stream')

      if (useSse) {
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache')
        res.setHeader('connection', 'keep-alive')
        res.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`)
        res.end()
      } else {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(rpcResponse))
      }
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, host, () => resolve())
    })

    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : port
    return { url: `http://${host}:${this.port}/mcp`, port: this.port }
  }

  /** 分发单条 MCP JSON-RPC 请求 */
  private async handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null
    const params = req.params ?? {}

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'dsh-mcp-streamable-http', version: '1.0.0' },
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
                prompts: { listChanged: false },
              },
            },
          }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: Array.from(this.tools.values()).map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
              })),
            },
          }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = (params.arguments ?? {}) as Record<string, unknown>
          const tool = this.tools.get(name)
          if (!tool) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` },
            }
          }
          const value = await tool.handler(args)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: typeof value === 'string' ? value : JSON.stringify(value),
                },
              ],
              structuredContent: value,
            },
          }
        }

        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: Array.from(this.resources.values()).map((r) => ({
                uri: r.uri,
                name: r.name,
                description: r.description,
                mimeType: r.mimeType ?? 'text/plain',
              })),
            },
          }

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          const resource = this.resources.get(uri)
          if (!resource) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32002, message: `Resource not found: ${uri}` },
            }
          }
          const text = await resource.read()
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: resource.uri,
                  mimeType: resource.mimeType ?? 'text/plain',
                  text,
                },
              ],
            },
          }
        }

        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              prompts: Array.from(this.prompts.values()).map((p) => ({
                name: p.name,
                description: p.description,
                arguments: p.arguments ?? [],
              })),
            },
          }

        case 'prompts/get': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = (params.arguments ?? {}) as Record<string, string>
          const prompt = this.prompts.get(name)
          if (!prompt) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Prompt not found: ${name}` },
            }
          }
          const rendered = await prompt.render(args)
          return { jsonrpc: '2.0', id, result: rendered }
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  /** 优雅关闭 HTTP 服务并强制断开残留长连接，确保测试进程立刻退出 */
  async close(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

/** 从 SSE 文本中解析第一条 `data:` JSON 帧 */
function parseSseJsonFrame(raw: string): JsonRpcResponse {
  const lines = raw.split(/\r?\n/)
  const dataLines = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
  if (dataLines.length === 0) {
    throw new Error(`No SSE data frame found in response: ${raw}`)
  }
  return JSON.parse(dataLines.join('\n')) as JsonRpcResponse
}

/** MCP Streamable HTTP 客户端 */
export class McpStreamableHttpClient {
  private readonly endpointUrl: string
  private seq = 0

  constructor(endpointUrl: string) {
    this.endpointUrl = endpointUrl
  }

  /** 发送单次 MCP JSON-RPC 请求；可指定 `preferSse` 请求 SSE 帧格式 */
  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: { preferSse?: boolean } = {},
  ): Promise<T> {
    const id = ++this.seq
    const accept = options.preferSse
      ? 'text/event-stream, application/json'
      : 'application/json'

    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    })

    if (!res.ok) {
      throw new Error(`MCP HTTP error ${res.status}: ${await res.text()}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    const raw = await res.text()
    const payload = contentType.includes('text/event-stream')
      ? parseSseJsonFrame(raw)
      : (JSON.parse(raw) as JsonRpcResponse)

    if (payload.error) {
      throw new Error(`MCP RPC error (${payload.error.code}): ${payload.error.message}`)
    }

    return payload.result as T
  }

  listTools(options?: { preferSse?: boolean }) {
    return this.request<{ tools: Array<{ name: string; description: string }> }>(
      'tools/list',
      undefined,
      options,
    )
  }

  callTool(name: string, args: Record<string, unknown>, options?: { preferSse?: boolean }) {
    return this.request<{
      content: Array<{ type: 'text'; text: string }>
      structuredContent: unknown
    }>('tools/call', { name, arguments: args }, options)
  }

  listResources(options?: { preferSse?: boolean }) {
    return this.request<{
      resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>
    }>('resources/list', undefined, options)
  }

  readResource(uri: string, options?: { preferSse?: boolean }) {
    return this.request<{
      contents: Array<{ uri: string; mimeType: string; text: string }>
    }>('resources/read', { uri }, options)
  }

  listPrompts(options?: { preferSse?: boolean }) {
    return this.request<{
      prompts: Array<{ name: string; description: string }>
    }>('prompts/list', undefined, options)
  }

  getPrompt(name: string, args: Record<string, string>, options?: { preferSse?: boolean }) {
    return this.request<{
      description?: string
      messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
    }>('prompts/get', { name, arguments: args }, options)
  }
}

// ============================================================================
// 三、ACP NDJSON 子进程桥（AcpSubprocessBridge）
// ============================================================================

interface AcpWireFrame {
  jsonrpc?: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string }
}

export interface AcpNotification {
  method: string
  params?: Record<string, unknown>
}

export interface DisposeAcpChildOptions {
  /** 先关闭 stdin 后等待子进程自然退出的宽限期（毫秒） */
  gracePeriodMs?: number
}

/**
 * 优雅销毁 ACP 子进程
 *
 * 标准退出顺序：
 * 1. 首先关闭 `stdin`，让对端检测 EOF 并主动做收尾；
 * 2. 在 `gracePeriodMs` 宽限期内等待 `exit` 事件；
 * 3. 若超时仍未退出，先发 `SIGTERM`，再等待短时间必要时升级 `SIGKILL`。
 */
export async function disposeAcpChild(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  options: DisposeAcpChildOptions = {},
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; forced: boolean }> {
  const gracePeriodMs = options.gracePeriodMs ?? 1500

  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode, forced: false }
  }

  let forced = false
  const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ exitCode: code, signal }))
    },
  )

  // 第一步：关闭 stdin 触发对端优雅 EOF 退出
  if (!child.stdin.destroyed && child.stdin.writable) {
    child.stdin.end()
  }

  let timer: NodeJS.Timeout | null = null
  const timedOut = await Promise.race([
    exitPromise.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), gracePeriodMs)
    }),
  ])
  if (timer) clearTimeout(timer)

  // 第二步：宽限期超时后升级为 SIGTERM
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    forced = true
    child.kill('SIGTERM')
    let killTimer: NodeJS.Timeout | null = null
    const stillAlive = await Promise.race([
      exitPromise.then(() => false),
      new Promise<boolean>((resolve) => {
        killTimer = setTimeout(() => resolve(true), 500)
      }),
    ])
    if (killTimer) clearTimeout(killTimer)
    if (stillAlive && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }

  const finalStatus = await exitPromise
  return { ...finalStatus, forced }
}

/**
 * ACP NDJSON 子进程桥接器
 *
 * 负责启动并管理外部 ACP Agent 子进程，使用 `stdin`/`stdout` 进行
 * 请求/响应关联与异步通知分发。
 */
export class AcpSubprocessBridge {
  private readonly scriptPath: string
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  private rl: readline.Interface | null = null
  private seq = 0
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  private readonly notificationListeners = new Set<(note: AcpNotification) => void>()

  constructor(scriptPath: string) {
    this.scriptPath = scriptPath
  }

  /** 是否已启动且子进程尚未退出 */
  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null
  }

  /** 订阅子进程发出的无 id 通知帧（如 `session/update`） */
  onNotification(listener: (note: AcpNotification) => void): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  /** 使用当前 Node 与本地 tsx CLI 启动 TypeScript ACP 子进程 */
  async start(): Promise<void> {
    if (this.child) return

    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const child = spawn(process.execPath, [tsxCli, this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    })
    this.rl = rl

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return

      let frame: AcpWireFrame
      try {
        frame = JSON.parse(trimmed) as AcpWireFrame
      } catch {
        return
      }

      // 有 id：匹配挂起的 RPC 请求
      if (frame.id !== undefined) {
        const key = String(frame.id)
        const pending = this.pending.get(key)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pending.delete(key)

        if (frame.error) {
          pending.reject(new Error(`ACP error (${frame.error.code}): ${frame.error.message}`))
        } else {
          pending.resolve(frame.result)
        }
        return
      }

      // 无 id 且有 method：广播异步通知
      if (typeof frame.method === 'string') {
        const note: AcpNotification = { method: frame.method, params: frame.params }
        for (const listener of this.notificationListeners) {
          listener(note)
        }
      }
    })

    child.once('exit', () => {
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error('ACP subprocess exited unexpectedly'))
      }
      this.pending.clear()
    })
  }

  /** 向 ACP 子进程发送 NDJSON 请求并等待匹配响应 */
  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<T> {
    if (!this.child || !this.isRunning) {
      throw new Error('ACP subprocess is not running')
    }

    const id = `req-${++this.seq}`
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP request timeout (${timeoutMs}ms): ${method}`))
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })

      this.child!.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  /** 优雅关闭子进程并清理 readline 与 pending 队列 */
  async dispose(gracePeriodMs = 1500) {
    this.rl?.close()
    this.rl = null

    if (!this.child) {
      return { exitCode: 0, signal: null, forced: false }
    }

    const child = this.child
    this.child = null
    const result = await disposeAcpChild(child, { gracePeriodMs })
    return result
  }
}
```

#### 文件 2/8：sample-acp-agent.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/sample-acp-agent.ts`

```ts
#!/usr/bin/env node
/**
 * ============================================================================
 * Stage 11 · 示例 ACP 子进程代理（NDJSON 协议）
 * ----------------------------------------------------------------------------
 * 本脚本是一个独立运行的轻量级 ACP (Agent Client Protocol) 子进程 responder，
 * 通过标准输入/输出（stdin / stdout）按行收发 NDJSON 消息。
 *
 * 教学要点：
 * 1. 所有协议帧必须是单行 JSON（以 `\n` 结尾），调试日志必须输出到 stderr，
 *    否则会污染协议流导致宿主解析失败。
 * 2. 当 stdin 关闭（EOF）或收到 `shutdown` 请求时，子进程必须主动释放资源并
 *    以退出码 0 优雅退出，避免形成孤儿进程或拖慢 Vitest 退出。
 * ============================================================================
 */

import readline from 'node:readline'

interface AcpRequest {
  jsonrpc?: '2.0'
  id?: string | number
  method: string
  params?: Record<string, unknown>
}

interface AcpResponse {
  jsonrpc: '2.0'
  id?: string | number
  result?: unknown
  error?: { code: number; message: string }
  method?: string
  params?: Record<string, unknown>
}

/** 当前子进程维护的内存会话集合（仅演示会话生命周期） */
const sessions = new Map<string, { cwd: string; turns: number }>()
let sessionSeq = 0

/** 向 stdout 写入单行 NDJSON 帧 */
function sendFrame(frame: AcpResponse): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

/** 处理单条 ACP 请求并返回响应 */
function handleRequest(req: AcpRequest): void {
  const { id, method, params } = req

  if (method === 'initialize') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-01-01',
        agentInfo: {
          name: 'dsh-sample-acp-agent',
          version: '1.0.0',
        },
        capabilities: {
          streaming: true,
          sessions: true,
          tools: true,
        },
      },
    })
    return
  }

  if (method === 'ping') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, pid: process.pid, ts: Date.now() },
    })
    return
  }

  if (method === 'session/new') {
    sessionSeq += 1
    const sessionId = `acp-session-${sessionSeq}`
    const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd()
    sessions.set(sessionId, { cwd, turns: 0 })
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { sessionId, cwd },
    })
    return
  }

  if (method === 'session/prompt') {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
    const prompt = typeof params?.prompt === 'string' ? params.prompt : ''
    const session = sessions.get(sessionId)

    if (!session) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32004, message: `Session not found: ${sessionId}` },
      })
      return
    }

    session.turns += 1

    // 先发送一条通知帧模拟流式输出（不带 id）
    sendFrame({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        turn: session.turns,
        delta: `[acp-agent] received: ${prompt}`,
      },
    })

    // 再返回最终结果帧
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        turn: session.turns,
        stopReason: 'end_turn',
        reply: `Echo(${session.turns}): ${prompt}`,
      },
    })
    return
  }

  if (method === 'shutdown') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, draining: true },
    })
    // 稍微等待 stdout 刷新后优雅退出
    setImmediate(() => {
      rl.close()
      process.exit(0)
    })
    return
  }

  sendFrame({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let parsed: AcpRequest
  try {
    parsed = JSON.parse(trimmed) as AcpRequest
  } catch (err) {
    sendFrame({
      jsonrpc: '2.0',
      error: {
        code: -32700,
        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    })
    return
  }

  if (!parsed || typeof parsed.method !== 'string') {
    sendFrame({
      jsonrpc: '2.0',
      id: parsed?.id,
      error: { code: -32600, message: 'Invalid ACP request frame' },
    })
    return
  }

  handleRequest(parsed)
})

// 宿主关闭 stdin 时立即退出，保证不残留孤儿进程
rl.on('close', () => {
  process.exit(0)
})

process.on('SIGTERM', () => {
  rl.close()
  process.exit(0)
})
```

#### 文件 3/8：automation-triggers.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · 自动化触发层（Automation Triggers）
 * ----------------------------------------------------------------------------
 * 本模块提供宿主级两大自动化触发能力：
 * 1. 零依赖 5 字段 Vixie Cron 解析与求值器（`parseCron` / `nextCronTime`），
 *    完整保留经典 Vixie 语义：当 `dom` 与 `dow` 同时被限制时采用 OR，
 *    任意一方为通配符 `*` 时采用 AND，并支持基于 `Intl.DateTimeFormat` 的显式时区。
 * 2. `ScheduleService` (`ctx.schedule`)：支持 6 种调度类型、乐观并发锁
 *    (`expectedUpdatedAt` -> `schedule_conflict`)、最小投递间隔下限、
 *    追赶仅补最新一次（catch-up-latest-only）、有界投递历史与 JSON 持久化。
 * 3. `WebhookRuntime` (`ctx.webhookRuntime`) + `GitHubWebhookAdapter`：
 *    支持可等待的 disposer（中止并排空在途回调）、按规则故障隔离的即发即弃分发、
 *    冻结的 `VerifiedWebhookDelivery`，以及先对原始字节执行 `timingSafeEqual`
 *    HMAC-SHA256 校验、再解析 JSON 并立即返回 `202` 的 GitHub 适配器。
 * ============================================================================
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

// ============================================================================
// 一、零依赖 5 字段 Vixie Cron 解析与求值器
// ============================================================================

/** 单个 Cron 字段的解析结果 */
export interface ParsedCronField {
  values: Set<number>
  /** 是否为原始通配符 `*`（用于判断 dom/dow 的 OR vs AND 语义） */
  wildcard: boolean
}

/** 完整 5 字段 Vixie Cron 表达式结构 */
export interface ParsedCron {
  raw: string
  minute: ParsedCronField
  hour: ParsedCronField
  dom: ParsedCronField
  month: ParsedCronField
  dow: ParsedCronField
}

/** 解析单个字段（支持 `*`、数字、`a-b`、`*\/n`、`a-b/n`、逗号列表） */
function parseCronField(
  token: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number,
): ParsedCronField {
  const values = new Set<number>()
  const trimmed = token.trim()
  const wildcard = trimmed === '*'

  for (const part of trimmed.split(',')) {
    const piece = part.trim()
    if (!piece) {
      throw new Error(`Empty cron field segment in "${token}"`)
    }

    const slashParts = piece.split('/')
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax: "${piece}"`)
    }

    const rangePart = slashParts[0]!
    const step = slashParts[1] !== undefined ? Number(slashParts[1]) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step value: "${piece}"`)
    }

    let start: number
    let end: number

    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) {
        throw new Error(`Invalid cron range: "${rangePart}"`)
      }
      start = Number(bounds[0])
      end = Number(bounds[1])
    } else {
      start = Number(rangePart)
      end = start
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Cron value out of range [${min}, ${max}]: "${piece}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v)
    }
  }

  return { values, wildcard }
}

/**
 * 解析 5 字段 Vixie Cron 表达式：`minute hour day-of-month month day-of-week`
 *
 * 星期字段支持 `0` 与 `7` 同时映射到周日（`0`）。
 */
export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field Vixie cron expression, got ${parts.length}: "${expression}"`)
  }

  return {
    raw: expression.trim(),
    minute: parseCronField(parts[0]!, 0, 59),
    hour: parseCronField(parts[1]!, 0, 23),
    dom: parseCronField(parts[2]!, 1, 31),
    month: parseCronField(parts[3]!, 1, 12),
    dow: parseCronField(parts[4]!, 0, 7, (v) => (v === 7 ? 0 : v)),
  }
}

interface LocalDateParts {
  year: number
  month: number
  dom: number
  dow: number
  hour: number
  minute: number
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

/** 使用 `Intl.DateTimeFormat` 将时间戳投影为指定时区的本地年月日时分星期 */
function getZonedParts(date: Date, timeZone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  })

  const parts = formatter.formatToParts(date)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }

  const rawHour = Number(map.hour ?? 0)
  return {
    year: Number(map.year ?? 1970),
    month: Number(map.month ?? 1),
    dom: Number(map.day ?? 1),
    dow: WEEKDAY_MAP[map.weekday ?? 'Sun'] ?? 0,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map.minute ?? 0),
  }
}

/**
 * 判断某个本地时间切片是否匹配 Vixie Cron 表达式
 *
 * 经典 Vixie 规则：
 * - 当 `dom` 与 `dow` 都不是 `*` 时，采用 **OR**（满足其一即触发）；
 * - 否则（至少有一方是 `*`），采用 **AND**（同时满足）。
 */
export function matchesCronParts(cron: ParsedCron, parts: LocalDateParts): boolean {
  if (!cron.month.values.has(parts.month)) return false
  if (!cron.hour.values.has(parts.hour)) return false
  if (!cron.minute.values.has(parts.minute)) return false

  const domMatch = cron.dom.values.has(parts.dom)
  const dowMatch = cron.dow.values.has(parts.dow)

  if (!cron.dom.wildcard && !cron.dow.wildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

/**
 * 计算严格晚于 `from` 的下一次 Vixie Cron 触发时间。
 * 最多向前扫描 `maxScanDays`（默认 366*2 天）以防止非法/不可能日期导致死循环。
 */
export function nextCronTime(
  expression: string | ParsedCron,
  from: Date | number,
  timeZone = 'UTC',
  maxScanDays = 732,
): Date {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression
  const startMs = typeof from === 'number' ? from : from.getTime()
  // 对齐到下一个整分钟
  let cursorMs = Math.floor(startMs / 60_000) * 60_000 + 60_000
  const maxMs = cursorMs + maxScanDays * 86_400_000

  while (cursorMs <= maxMs) {
    const candidate = new Date(cursorMs)
    const parts = getZonedParts(candidate, timeZone)
    if (matchesCronParts(cron, parts)) {
      return candidate
    }

    // 轻量跳步优化：若月份或日期不匹配则按小时/天加速，保证零依赖且足够快
    if (!cron.month.values.has(parts.month) || (!cron.dom.wildcard && !cron.dow.wildcard
      ? !(cron.dom.values.has(parts.dom) || cron.dow.values.has(parts.dow))
      : !(cron.dom.values.has(parts.dom) && cron.dow.values.has(parts.dow)))) {
      const minutesToNextHour = 60 - parts.minute
      cursorMs += minutesToNextHour * 60_000
      continue
    }

    if (!cron.hour.values.has(parts.hour)) {
      const minutesToNextHour = 60 - parts.minute
      cursorMs += minutesToNextHour * 60_000
      continue
    }

    cursorMs += 60_000
  }

  throw new Error(`No matching cron occurrence found within ${maxScanDays} days for "${cron.raw}"`)
}

// ============================================================================
// 二、ScheduleService（ctx.schedule）
// ============================================================================

export type ScheduleTiming =
  | { kind: 'after'; delayMs: number }
  | { kind: 'at'; timestamp: number }
  | { kind: 'every'; intervalMs: number }
  | { kind: 'daily'; hour: number; minute: number; timeZone?: string }
  | { kind: 'weekly'; dayOfWeek: number; hour: number; minute: number; timeZone?: string }
  | { kind: 'cron'; expression: string; timeZone?: string }

export type ScheduleDeliveryTarget = 'session' | 'new_once' | 'new'

export interface ScheduleRecord {
  id: string
  name: string
  timing: ScheduleTiming
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  payload: unknown
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ScheduleDeliveryEntry {
  deliveryId: string
  scheduleId: string
  scheduleName: string
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  scheduledFor: number
  deliveredAt: number
  /** 若因离线错过多次触发，采用 catch-up-latest-only 策略时记录被折叠跳过的次数 */
  missedCount: number
  payload: unknown
}

export class ScheduleConflictError extends Error {
  readonly code = 'schedule_conflict' as const

  constructor(scheduleId: string, expectedUpdatedAt: number, actualUpdatedAt: number) {
    super(
      `schedule_conflict: "${scheduleId}" expected updatedAt=${expectedUpdatedAt}, actual=${actualUpdatedAt}`,
    )
    this.name = 'ScheduleConflictError'
  }
}

export interface ScheduleServiceOptions {
  /** JSON 持久化文件路径（可选；提供后变更会自动落盘） */
  persistPath?: string
  /** 最小投递间隔下限（毫秒），默认 1000ms，防止高频任务打爆宿主 */
  minDeliveryIntervalMs?: number
  /** 有界投递历史最大条数，默认 50 */
  maxHistorySize?: number
  /** 时钟函数，便于测试注入确定性时间 */
  now?: () => number
  /** 投递回调 */
  onDeliver?: (entry: ScheduleDeliveryEntry) => Promise<void> | void
}

interface PersistedScheduleFile {
  version: 1
  schedules: ScheduleRecord[]
  deliveryHistory: ScheduleDeliveryEntry[]
}

/** 计算给定调度规则在 `fromMs` 之后的下一次触发时间戳 */
function computeNextRunAt(timing: ScheduleTiming, fromMs: number): number | null {
  switch (timing.kind) {
    case 'after':
      return fromMs + Math.max(0, timing.delayMs)
    case 'at':
      return timing.timestamp > fromMs ? timing.timestamp : null
    case 'every':
      return fromMs + Math.max(1, timing.intervalMs)
    case 'daily':
      return nextCronTime(`${timing.minute} ${timing.hour} * * *`, fromMs, timing.timeZone ?? 'UTC').getTime()
    case 'weekly':
      return nextCronTime(
        `${timing.minute} ${timing.hour} * * ${timing.dayOfWeek}`,
        fromMs,
        timing.timeZone ?? 'UTC',
      ).getTime()
    case 'cron':
      return nextCronTime(timing.expression, fromMs, timing.timeZone ?? 'UTC').getTime()
  }
}

/**
 * 宿主级调度服务（`ctx.schedule`）
 */
export class ScheduleService {
  private readonly schedules = new Map<string, ScheduleRecord>()
  private readonly deliveryHistory: ScheduleDeliveryEntry[] = []
  private readonly persistPath?: string
  private readonly minDeliveryIntervalMs: number
  private readonly maxHistorySize: number
  private readonly now: () => number
  private readonly onDeliver?: (entry: ScheduleDeliveryEntry) => Promise<void> | void
  private timer: NodeJS.Timeout | null = null

  constructor(options: ScheduleServiceOptions = {}) {
    this.persistPath = options.persistPath
    this.minDeliveryIntervalMs = options.minDeliveryIntervalMs ?? 1000
    this.maxHistorySize = options.maxHistorySize ?? 50
    this.now = options.now ?? (() => Date.now())
    this.onDeliver = options.onDeliver

    if (this.persistPath) {
      this.loadFromDisk()
    }
  }

  /** 注册一条新的调度任务 */
  create(input: {
    id?: string
    name: string
    timing: ScheduleTiming
    target: ScheduleDeliveryTarget
    targetSessionId?: string
    payload?: unknown
    enabled?: boolean
  }): ScheduleRecord {
    if (input.timing.kind === 'every' && input.timing.intervalMs < this.minDeliveryIntervalMs) {
      throw new Error(
        `Interval ${input.timing.intervalMs}ms is below minimum delivery floor ${this.minDeliveryIntervalMs}ms`,
      )
    }

    const nowMs = this.now()
    const id = input.id ?? `sched-${crypto.randomUUID().slice(0, 8)}`
    const enabled = input.enabled ?? true
    const record: ScheduleRecord = {
      id,
      name: input.name,
      timing: input.timing,
      target: input.target,
      targetSessionId: input.targetSessionId,
      payload: input.payload ?? null,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(input.timing, nowMs) : null,
      lastRunAt: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    }

    this.schedules.set(id, record)
    this.persist()
    return { ...record }
  }

  /** 读取单条调度任务快照 */
  get(id: string): ScheduleRecord | undefined {
    const rec = this.schedules.get(id)
    return rec ? { ...rec } : undefined
  }

  /** 列出全部调度任务快照 */
  list(): ScheduleRecord[] {
    return Array.from(this.schedules.values()).map((r) => ({ ...r }))
  }

  /** 返回有界投递历史 */
  getDeliveryHistory(): ScheduleDeliveryEntry[] {
    return this.deliveryHistory.slice()
  }

  /**
   * 乐观并发更新调度任务。
   * 当 `expectedUpdatedAt` 与当前记录不一致时抛出 `ScheduleConflictError` (`schedule_conflict`)。
   */
  update(
    id: string,
    expectedUpdatedAt: number,
    patch: Partial<Pick<ScheduleRecord, 'name' | 'timing' | 'target' | 'targetSessionId' | 'payload' | 'enabled'>>,
  ): ScheduleRecord {
    const existing = this.schedules.get(id)
    if (!existing) {
      throw new Error(`Schedule not found: ${id}`)
    }
    if (existing.updatedAt !== expectedUpdatedAt) {
      throw new ScheduleConflictError(id, expectedUpdatedAt, existing.updatedAt)
    }

    const nextTiming = patch.timing ?? existing.timing
    if (nextTiming.kind === 'every' && nextTiming.intervalMs < this.minDeliveryIntervalMs) {
      throw new Error(
        `Interval ${nextTiming.intervalMs}ms is below minimum delivery floor ${this.minDeliveryIntervalMs}ms`,
      )
    }

    const nowMs = Math.max(this.now(), existing.updatedAt + 1)
    const enabled = patch.enabled ?? existing.enabled
    const updated: ScheduleRecord = {
      ...existing,
      name: patch.name ?? existing.name,
      timing: nextTiming,
      target: patch.target ?? existing.target,
      targetSessionId: patch.targetSessionId ?? existing.targetSessionId,
      payload: patch.payload !== undefined ? patch.payload : existing.payload,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(nextTiming, nowMs) : null,
      updatedAt: nowMs,
    }

    this.schedules.set(id, updated)
    this.persist()
    return { ...updated }
  }

  /** 删除指定调度任务 */
  remove(id: string): boolean {
    const deleted = this.schedules.delete(id)
    if (deleted) this.persist()
    return deleted
  }

  /**
   * 执行一次到期扫描（采用 catch-up-latest-only 策略）。
   * 若离线期间某周期任务错过了多次触发，只投递最新一次，并在 `missedCount` 中记录折叠数量。
   */
  async runDue(atMs = this.now()): Promise<ScheduleDeliveryEntry[]> {
    const delivered: ScheduleDeliveryEntry[] = []

    for (const record of this.schedules.values()) {
      if (!record.enabled || record.nextRunAt === null) continue
      if (record.nextRunAt > atMs) continue

      // 强制最小投递间隔下限
      if (record.lastRunAt !== null && atMs - record.lastRunAt < this.minDeliveryIntervalMs) {
        continue
      }

      // 计算被错过的触发次数，仅保留最新一次（catch-up-latest-only）
      let missedCount = 0
      let scheduledFor = record.nextRunAt
      let nextFuture = computeNextRunAt(record.timing, scheduledFor)
      if (record.timing.kind !== 'after' && record.timing.kind !== 'at') {
        while (nextFuture !== null && nextFuture <= atMs) {
          missedCount += 1
          scheduledFor = nextFuture
          nextFuture = computeNextRunAt(record.timing, scheduledFor)
        }
      } else {
        // 一次性任务执行后自动禁用
        nextFuture = null
        record.enabled = false
      }

      record.lastRunAt = atMs
      record.nextRunAt = nextFuture
      record.updatedAt = Math.max(atMs, record.updatedAt + 1)

      const entry: ScheduleDeliveryEntry = {
        deliveryId: `del-${crypto.randomUUID().slice(0, 8)}`,
        scheduleId: record.id,
        scheduleName: record.name,
        target: record.target,
        targetSessionId: record.targetSessionId,
        scheduledFor,
        deliveredAt: atMs,
        missedCount,
        payload: record.payload,
      }

      this.deliveryHistory.push(entry)
      while (this.deliveryHistory.length > this.maxHistorySize) {
        this.deliveryHistory.shift()
      }

      delivered.push(entry)
      await this.onDeliver?.(entry)
    }

    if (delivered.length > 0) {
      this.persist()
    }
    return delivered
  }

  /** 启动周期性轮询定时器 */
  startPolling(intervalMs = 500): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.runDue()
    }, intervalMs)
    this.timer.unref?.()
  }

  /** 停止轮询并清理定时器 */
  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** 从 JSON 文件恢复状态 */
  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return
    const raw = fs.readFileSync(this.persistPath, 'utf8')
    const parsed = JSON.parse(raw) as PersistedScheduleFile
    if (Array.isArray(parsed.schedules)) {
      for (const s of parsed.schedules) {
        this.schedules.set(s.id, s)
      }
    }
    if (Array.isArray(parsed.deliveryHistory)) {
      this.deliveryHistory.push(...parsed.deliveryHistory.slice(-this.maxHistorySize))
    }
  }

  /** 将当前调度表与有界历史写入 JSON 文件 */
  private persist(): void {
    if (!this.persistPath) return
    const dir = path.dirname(this.persistPath)
    fs.mkdirSync(dir, { recursive: true })
    const data: PersistedScheduleFile = {
      version: 1,
      schedules: Array.from(this.schedules.values()),
      deliveryHistory: this.deliveryHistory.slice(-this.maxHistorySize),
    }
    fs.writeFileSync(this.persistPath, JSON.stringify(data, null, 2), 'utf8')
  }
}

// ============================================================================
// 三、WebhookRuntime（ctx.webhookRuntime）与 GitHubWebhookAdapter
// ============================================================================

/** 已验证且深度冻结的 Webhook 投递对象 */
export interface VerifiedWebhookDelivery {
  readonly id: string
  readonly provider: string
  readonly event: string
  readonly receivedAt: number
  readonly headers: Readonly<Record<string, string>>
  readonly payload: unknown
}

/** 递归冻结对象，确保下游规则无法篡改公共投递载荷 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

export interface WebhookRule {
  id: string
  provider?: string
  event?: string
  handler: (delivery: VerifiedWebhookDelivery, signal: AbortSignal) => Promise<void> | void
}

interface ActiveRuleEntry {
  rule: WebhookRule
  controller: AbortController
  inflight: Set<Promise<void>>
  disposed: boolean
}

/**
 * 宿主级 Webhook 运行时（`ctx.webhookRuntime`）
 *
 * - `register(rule)` 返回可 await 的 disposer，会先 abort 并等待所有在途回调排空；
 * - `dispatch(delivery)` 采用即发即弃 + 按规则故障隔离，单条规则报错绝不连累其他规则。
 */
export class WebhookRuntime {
  private readonly rules = new Map<string, ActiveRuleEntry>()
  private readonly errors: Array<{ ruleId: string; error: string; ts: number }> = []

  get ruleCount(): number {
    return this.rules.size
  }

  /** 获取规则执行期间被隔离捕获的错误日志 */
  getErrors(): Array<{ ruleId: string; error: string; ts: number }> {
    return this.errors.slice()
  }

  /** 注册 Webhook 规则，返回可等待排空的 disposer */
  register(rule: WebhookRule): () => Promise<void> {
    const entry: ActiveRuleEntry = {
      rule,
      controller: new AbortController(),
      inflight: new Set(),
      disposed: false,
    }
    this.rules.set(rule.id, entry)

    return async () => {
      if (entry.disposed) return
      entry.disposed = true
      this.rules.delete(rule.id)
      entry.controller.abort(new Error(`Webhook rule "${rule.id}" disposed`))
      if (entry.inflight.size > 0) {
        await Promise.allSettled(Array.from(entry.inflight))
      }
    }
  }

  /**
   * 构造冻结的投递对象并即发即弃分发给所有匹配规则（按规则故障隔离）。
   * 返回当前启动的在途任务数（不等待回调完成）。
   */
  dispatch(delivery: VerifiedWebhookDelivery): number {
    const frozen = deepFreeze({
      ...delivery,
      headers: { ...delivery.headers },
    })

    let matched = 0
    for (const entry of this.rules.values()) {
      if (entry.disposed) continue
      if (entry.rule.provider && entry.rule.provider !== frozen.provider) continue
      if (entry.rule.event && entry.rule.event !== frozen.event) continue

      matched += 1
      const task = (async () => {
        try {
          await entry.rule.handler(frozen, entry.controller.signal)
        } catch (err) {
          this.errors.push({
            ruleId: entry.rule.id,
            error: err instanceof Error ? err.message : String(err),
            ts: Date.now(),
          })
        }
      })()

      entry.inflight.add(task)
      void task.finally(() => {
        entry.inflight.delete(task)
      })
    }

    return matched
  }

  /** 排空并注销所有规则 */
  async disposeAll(): Promise<void> {
    const entries = Array.from(this.rules.values())
    this.rules.clear()
    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.disposed = true
        entry.controller.abort(new Error(`WebhookRuntime disposed`))
        if (entry.inflight.size > 0) {
          await Promise.allSettled(Array.from(entry.inflight))
        }
      }),
    )
  }
}

/** 对原始字节执行 GitHub HMAC-SHA256 签名常量时间校验 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  secret: string,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false
  }
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  const expected = Buffer.from(`sha256=${expectedHex}`, 'utf8')
  const received = Buffer.from(signatureHeader, 'utf8')
  if (expected.length !== received.length) {
    return false
  }
  return crypto.timingSafeEqual(expected, received)
}

/**
 * GitHub Webhook HTTP 适配器
 *
 * 关键安全流程：
 * 1. 先读取原始字节 `Buffer`；
 * 2. 在 `JSON.parse` **之前** 使用 `crypto.timingSafeEqual` 校验 `X-Hub-Signature-256`；
 * 3. 校验通过后立即返回 HTTP `202 Accepted`，并将冻结的投递对象异步分发给 `WebhookRuntime`。
 */
export class GitHubWebhookAdapter {
  private readonly secret: string
  private readonly runtime: WebhookRuntime
  private server: http.Server | null = null
  private port = 0

  constructor(options: { secret: string; runtime: WebhookRuntime }) {
    this.secret = options.secret
    this.runtime = options.runtime
  }

  async start(port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    if (this.server) {
      return { url: `http://${host}:${this.port}/webhooks/github`, port: this.port }
    }

    this.server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/webhooks/github') {
        res.statusCode = 404
        res.end('Not Found')
        return
      }

      const chunks: Buffer[] = []
      await new Promise<void>((resolve, reject) => {
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => resolve())
        req.on('error', reject)
      })
      const rawBody = Buffer.concat(chunks)

      // 关键安全边界：必须在 JSON.parse 之前对原始字节执行常量时间 HMAC 校验
      const sig = typeof req.headers['x-hub-signature-256'] === 'string'
        ? req.headers['x-hub-signature-256']
        : undefined
      if (!verifyGitHubSignature(rawBody, this.secret, sig)) {
        res.statusCode = 401
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Invalid X-Hub-Signature-256' }))
        return
      }

      let payload: unknown
      try {
        payload = JSON.parse(rawBody.toString('utf8'))
      } catch {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }))
        return
      }

      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v
      }

      const delivery: VerifiedWebhookDelivery = {
        id: headers['x-github-delivery'] ?? `gh-${crypto.randomUUID().slice(0, 8)}`,
        provider: 'github',
        event: headers['x-github-event'] ?? 'unknown',
        receivedAt: Date.now(),
        headers,
        payload,
      }

      // 立即返回 202，不阻塞等待规则执行
      res.statusCode = 202
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ accepted: true, deliveryId: delivery.id }))

      setImmediate(() => {
        this.runtime.dispatch(delivery)
      })
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, host, () => resolve())
    })

    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : port
    return { url: `http://${host}:${this.port}/webhooks/github`, port: this.port }
  }

  async close(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}
```

#### 文件 4/8：typert-gateway.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · Typert 类型化 RPC 网关与会话读状态
 * ----------------------------------------------------------------------------
 * 本模块实现多端通信的核心控制面：
 * 1. 可合并扩展的 `TypertLookupMap` / `TypertContextMap` 接口与 `TypertRegistry`：
 *    即使某个 resolver 已被卸载，wire lookup 声明仍然保留，避免类型与协议契约漂移。
 * 2. `InvocationDescriptor`：同时描述一元调用（unary）与双向流（`RemoteStream`），
 *    内建严格运行时校验与带外 `AbortSignal`。
 * 3. `TypertGateway` & `createRemoteClient`：管理连接代次（`generation`），
 *    `$events` 首帧固定发送 `ready`；断线重连后独立逻辑流自动重开，并支持
 *    作用域化 `ctx.remote.$on()` 瀑布流事件转发。
 * 4. `SessionReferenceManager`：遵循 `refCount === 0 && inflight === 0` 驱逐铁律。
 * 5. `SessionReadStateStore`：完全独立于模型历史的已读状态存储，支持
 *    `read` / `unread` / `acknowledge` 与 `follow()`（先发 `baseline` 再推 `changed`）。
 * ============================================================================
 */

import crypto from 'node:crypto'

// ============================================================================
// 一、可合并扩展的 Typert 注册表
// ============================================================================

/** 供插件通过 `declare module` 合并扩展的 Lookup 类型映射 */
export interface TypertLookupMap {}

/** 供插件通过 `declare module` 合并扩展的 Context 类型映射 */
export interface TypertContextMap {}

/** Lookup Wire 声明（与运行时 resolver 生命周期解耦） */
export interface TypertLookupDeclaration {
  name: string
  wireKey: string
  description?: string
}

/** 严格运行时参数校验器 */
export type RuntimeValidator<T> = (value: unknown) => value is T

/** 远程流契约（Out 为服务端推送，In 为客户端回传） */
export interface RemoteStream<Out = unknown, In = unknown> {
  readonly streamId: string
  readonly generation: number
  /** 订阅服务端推送帧，返回取消函数 */
  onData: (listener: (frame: Out) => void) => () => void
  /** 向服务端写入上行帧 */
  send: (frame: In) => Promise<void>
  /** 主动关闭逻辑流 */
  close: () => void
}

/** 调用描述符（支持 unary 与 stream 两种模式） */
export interface InvocationDescriptor<Args = unknown, Result = unknown> {
  name: string
  mode: 'unary' | 'stream'
  validateArgs: RuntimeValidator<Args>
  handler: (args: Args, ctx: { signal: AbortSignal; generation: number }) => Promise<Result> | Result
}

/**
 * Typert 注册表
 *
 * 核心不变量：卸载 resolver 时**只移除执行体，保留 wire lookup 声明**，
 * 以便网关对已知但暂不可用的能力给出精确的诊断错误而非未知方法。
 */
export class TypertRegistry {
  private readonly declarations = new Map<string, TypertLookupDeclaration>()
  private readonly resolvers = new Map<string, () => unknown>()
  private readonly descriptors = new Map<string, InvocationDescriptor<unknown, unknown>>()

  /** 声明一个 lookup wire 契约 */
  declareLookup(decl: TypertLookupDeclaration): void {
    this.declarations.set(decl.name, { ...decl })
  }

  /** 注册 lookup resolver，返回仅卸载 resolver 的 disposer（保留声明） */
  registerResolver(name: string, resolver: () => unknown): () => void {
    if (!this.declarations.has(name)) {
      this.declarations.set(name, { name, wireKey: name })
    }
    this.resolvers.set(name, resolver)
    return () => {
      if (this.resolvers.get(name) === resolver) {
        this.resolvers.delete(name)
      }
    }
  }

  getDeclaration(name: string): TypertLookupDeclaration | undefined {
    return this.declarations.get(name)
  }

  resolveLookup(name: string): unknown {
    const fn = this.resolvers.get(name)
    return fn ? fn() : undefined
  }

  hasDeclaration(name: string): boolean {
    return this.declarations.has(name)
  }

  hasResolver(name: string): boolean {
    return this.resolvers.has(name)
  }

  /** 注册方法调用描述符 */
  registerInvocation<Args, Result>(descriptor: InvocationDescriptor<Args, Result>): () => void {
    this.descriptors.set(descriptor.name, descriptor as InvocationDescriptor<unknown, unknown>)
    return () => {
      if (this.descriptors.get(descriptor.name) === descriptor) {
        this.descriptors.delete(descriptor.name)
      }
    }
  }

  getInvocation(name: string): InvocationDescriptor<unknown, unknown> | undefined {
    return this.descriptors.get(name)
  }

  listDeclarations(): TypertLookupDeclaration[] {
    return Array.from(this.declarations.values())
  }
}

// ============================================================================
// 二、TypertGateway 与连接代次客户端
// ============================================================================

export interface GatewayEventFrame {
  type: 'ready' | 'event' | 'stream-data' | 'stream-reopened' | 'closed'
  generation: number
  topic?: string
  streamId?: string
  payload?: unknown
  serverTime?: number
}

export type RemoteEventMiddleware = (
  topic: string,
  payload: unknown,
  next: (nextPayload?: unknown) => Promise<void> | void,
) => Promise<void> | void

interface LogicalStreamSpec {
  streamId: string
  topic: string
  listeners: Set<(frame: unknown) => void>
  closed: boolean
}

/**
 * Typert 网关
 *
 * 维护递增的连接代次（`generation`），向客户端提供：
 * - `$events` 首帧 `ready` 握手；
 * - 一元 RPC 严格运行时参数校验与带外 `AbortSignal`；
 * - 独立逻辑流推送；
 * - 重连时自增代次并重开未关闭的逻辑流。
 */
export class TypertGateway {
  readonly registry: TypertRegistry
  private generation = 0
  private readonly eventListeners = new Set<(frame: GatewayEventFrame) => void>()
  private readonly scopedHandlers = new Map<string, RemoteEventMiddleware[]>()

  constructor(registry = new TypertRegistry()) {
    this.registry = registry
  }

  get currentGeneration(): number {
    return this.generation
  }

  /** 建立一次新的连接代次，首帧固定发出 `{ type: 'ready', generation }` */
  openConnection(): {
    generation: number
    subscribe: (listener: (frame: GatewayEventFrame) => void) => () => void
  } {
    this.generation += 1
    const gen = this.generation

    return {
      generation: gen,
      subscribe: (listener) => {
        this.eventListeners.add(listener)
        // `$events` 首帧必须为 ready
        listener({
          type: 'ready',
          generation: gen,
          serverTime: Date.now(),
        })
        return () => {
          this.eventListeners.delete(listener)
        }
      },
    }
  }

  /**
   * 作用域化 `ctx.remote.$on()` 瀑布流订阅。
   * 多个中间件按注册顺序包裹执行，可变换 payload 或短路拦截。
   */
  $on(topic: string, middleware: RemoteEventMiddleware): () => void {
    const list = this.scopedHandlers.get(topic) ?? []
    list.push(middleware)
    this.scopedHandlers.set(topic, list)
    return () => {
      const current = this.scopedHandlers.get(topic)
      if (!current) return
      const idx = current.indexOf(middleware)
      if (idx >= 0) current.splice(idx, 1)
    }
  }

  /** 广播事件（先经过 `$on` 瀑布流中间件，再推送到 `$events` 连接） */
  async emitEvent(topic: string, payload: unknown): Promise<unknown> {
    const middlewares = (this.scopedHandlers.get(topic) ?? []).slice()
    let currentPayload = payload

    const runAt = async (index: number): Promise<void> => {
      const mw = middlewares[index]
      if (!mw) return
      await mw(topic, currentPayload, async (nextPayload) => {
        if (nextPayload !== undefined) currentPayload = nextPayload
        await runAt(index + 1)
      })
    }

    await runAt(0)

    const frame: GatewayEventFrame = {
      type: 'event',
      generation: this.generation,
      topic,
      payload: currentPayload,
    }
    for (const listener of this.eventListeners) {
      listener(frame)
    }
    return currentPayload
  }

  /** 向指定逻辑流推送数据帧 */
  pushStreamData(streamId: string, payload: unknown): void {
    const frame: GatewayEventFrame = {
      type: 'stream-data',
      generation: this.generation,
      streamId,
      payload,
    }
    for (const listener of this.eventListeners) {
      listener(frame)
    }
  }

  /** 执行一次一元 RPC 调用（含严格运行时校验与带外 AbortSignal） */
  async invoke<Args = unknown, Result = unknown>(
    name: string,
    args: Args,
    signal?: AbortSignal,
  ): Promise<Result> {
    const desc = this.registry.getInvocation(name)
    if (!desc) {
      throw new Error(`Unknown Typert invocation: ${name}`)
    }
    if (!desc.validateArgs(args)) {
      throw new Error(`Invalid arguments for Typert invocation: ${name}`)
    }

    const effectiveSignal = signal ?? new AbortController().signal
    if (effectiveSignal.aborted) {
      throw effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error(`Typert invocation aborted: ${name}`)
    }

    const result = await Promise.race([
      Promise.resolve(desc.handler(args, { signal: effectiveSignal, generation: this.generation })),
      new Promise<never>((_, reject) => {
        effectiveSignal.addEventListener(
          'abort',
          () => {
            reject(
              effectiveSignal.reason instanceof Error
                ? effectiveSignal.reason
                : new Error(`Typert invocation aborted: ${name}`),
            )
          },
          { once: true },
        )
      }),
    ])

    return result as Result
  }
}

export interface RemoteClient {
  readonly generation: number
  readonly readyFrames: GatewayEventFrame[]
  readonly reopenedStreams: string[]
  invoke: <Args = unknown, Result = unknown>(
    name: string,
    args: Args,
    signal?: AbortSignal,
  ) => Promise<Result>
  openStream: <Out = unknown, In = unknown>(topic: string) => RemoteStream<Out, In>
  reconnect: () => void
  onEvent: (listener: (frame: GatewayEventFrame) => void) => () => void
  dispose: () => void
}

/**
 * 创建支持连接代次与独立逻辑流重开的 Typert 客户端
 */
export function createRemoteClient(gateway: TypertGateway): RemoteClient {
  let generation = 0
  let unsubscribe: (() => void) | null = null
  const readyFrames: GatewayEventFrame[] = []
  const reopenedStreams: string[] = []
  const logicalStreams = new Map<string, LogicalStreamSpec>()
  const eventListeners = new Set<(frame: GatewayEventFrame) => void>()

  const attachConnection = (isReconnect: boolean) => {
    unsubscribe?.()
    const conn = gateway.openConnection()
    generation = conn.generation

    unsubscribe = conn.subscribe((frame) => {
      if (frame.type === 'ready') {
        readyFrames.push(frame)
        if (isReconnect) {
          for (const spec of logicalStreams.values()) {
            if (!spec.closed) {
              reopenedStreams.push(spec.streamId)
              for (const l of eventListeners) {
                l({
                  type: 'stream-reopened',
                  generation: conn.generation,
                  streamId: spec.streamId,
                  topic: spec.topic,
                })
              }
            }
          }
        }
      }

      if (frame.type === 'stream-data' && frame.streamId) {
        const spec = logicalStreams.get(frame.streamId)
        if (spec && !spec.closed) {
          for (const l of spec.listeners) {
            l(frame.payload)
          }
        }
      }

      for (const l of eventListeners) {
        l(frame)
      }
    })
  }

  attachConnection(false)

  return {
    get generation() {
      return generation
    },
    readyFrames,
    reopenedStreams,
    invoke: (name, args, signal) => gateway.invoke(name, args, signal),
    openStream<Out = unknown, In = unknown>(topic: string): RemoteStream<Out, In> {
      const streamId = `strm-${crypto.randomUUID().slice(0, 8)}`
      const spec: LogicalStreamSpec = {
        streamId,
        topic,
        listeners: new Set(),
        closed: false,
      }
      logicalStreams.set(streamId, spec)

      return {
        streamId,
        get generation() {
          return generation
        },
        onData(listener) {
          spec.listeners.add(listener as (frame: unknown) => void)
          return () => {
            spec.listeners.delete(listener as (frame: unknown) => void)
          }
        },
        async send(frame: In) {
          if (spec.closed) throw new Error(`Stream ${streamId} is closed`)
          await gateway.emitEvent(`${topic}:in`, { streamId, frame })
        },
        close() {
          spec.closed = true
          logicalStreams.delete(streamId)
        },
      }
    },
    reconnect() {
      attachConnection(true)
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    dispose() {
      unsubscribe?.()
      unsubscribe = null
      logicalStreams.clear()
      eventListeners.clear()
    },
  }
}

// ============================================================================
// 三、SessionReferenceManager（严格驱逐铁律）
// ============================================================================

interface SessionRefEntry {
  refCount: number
  inflight: number
}

/**
 * 会话引用管理器
 *
 * 驱逐铁律：只有当 `refCount === 0 && inflight === 0` 同时成立时，
 * 才允许将对应会话从内存热集驱逐。
 */
export class SessionReferenceManager {
  private readonly entries = new Map<string, SessionRefEntry>()
  private readonly evicted: string[] = []

  acquire(sessionId: string): () => void {
    const entry = this.entries.get(sessionId) ?? { refCount: 0, inflight: 0 }
    entry.refCount += 1
    this.entries.set(sessionId, entry)

    let released = false
    return () => {
      if (released) return
      released = true
      entry.refCount = Math.max(0, entry.refCount - 1)
    }
  }

  beginInflight(sessionId: string): () => void {
    const entry = this.entries.get(sessionId) ?? { refCount: 0, inflight: 0 }
    entry.inflight += 1
    this.entries.set(sessionId, entry)

    let ended = false
    return () => {
      if (ended) return
      ended = true
      entry.inflight = Math.max(0, entry.inflight - 1)
    }
  }

  getState(sessionId: string): SessionRefEntry {
    const entry = this.entries.get(sessionId)
    return entry ? { ...entry } : { refCount: 0, inflight: 0 }
  }

  /** 判断指定会话是否满足安全驱逐条件 */
  canEvict(sessionId: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    return entry.refCount === 0 && entry.inflight === 0
  }

  /** 尝试驱逐所有满足 `refCount === 0 && inflight === 0` 的空闲会话 */
  evictIdle(): string[] {
    const newlyEvicted: string[] = []
    for (const [sessionId, entry] of this.entries) {
      if (entry.refCount === 0 && entry.inflight === 0) {
        this.entries.delete(sessionId)
        this.evicted.push(sessionId)
        newlyEvicted.push(sessionId)
      }
    }
    return newlyEvicted
  }

  get activeSessionIds(): string[] {
    return Array.from(this.entries.keys())
  }

  get evictedHistory(): string[] {
    return this.evicted.slice()
  }
}

// ============================================================================
// 四、SessionReadStateStore（独立于模型历史的已读状态）
// ============================================================================

export interface SessionReadState {
  sessionId: string
  completedTurn: number
  failed: boolean
  readTurn: number
  manualUnread: boolean
}

export type SessionReadMarkAction = 'read' | 'unread' | 'acknowledge'

export type SessionReadStateFrame =
  | { type: 'baseline'; states: SessionReadState[] }
  | { type: 'changed'; state: SessionReadState }

/**
 * 会话已读状态存储
 *
 * 严格与模型历史解耦：标记已读/未读/确认失败**绝对不会**修改会话事件日志。
 */
export class SessionReadStateStore {
  private readonly states = new Map<string, SessionReadState>()
  private readonly followers = new Set<(frame: SessionReadStateFrame) => void>()

  private getOrCreate(sessionId: string): SessionReadState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        completedTurn: 0,
        failed: false,
        readTurn: 0,
        manualUnread: false,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  private emitChanged(state: SessionReadState): void {
    const snapshot = { ...state }
    for (const listener of this.followers) {
      listener({ type: 'changed', state: snapshot })
    }
  }

  /** 记录某会话完成了一个新的 turn */
  recordTurnCompleted(sessionId: string, turn: number): SessionReadState {
    const state = this.getOrCreate(sessionId)
    state.completedTurn = Math.max(state.completedTurn, turn)
    this.emitChanged(state)
    return { ...state }
  }

  /** 记录某会话运行失败状态 */
  recordFailed(sessionId: string, failed = true): SessionReadState {
    const state = this.getOrCreate(sessionId)
    state.failed = failed
    this.emitChanged(state)
    return { ...state }
  }

  /** 更新已读标记：`read` | `unread` | `acknowledge` */
  mark(sessionId: string, action: SessionReadMarkAction): SessionReadState {
    const state = this.getOrCreate(sessionId)
    switch (action) {
      case 'read':
        state.readTurn = state.completedTurn
        state.manualUnread = false
        state.failed = false
        break
      case 'unread':
        state.manualUnread = true
        break
      case 'acknowledge':
        state.failed = false
        state.readTurn = Math.max(state.readTurn, state.completedTurn)
        break
    }
    this.emitChanged(state)
    return { ...state }
  }

  get(sessionId: string): SessionReadState {
    return { ...this.getOrCreate(sessionId) }
  }

  /** 推导当前会话是否需要显示未读/告警角标 */
  isUnread(sessionId: string): boolean {
    const state = this.states.get(sessionId)
    if (!state) return false
    return state.manualUnread || state.completedTurn > state.readTurn || state.failed
  }

  /** 订阅读状态变更：立即发送 `baseline`，随后增量推送 `changed` */
  follow(listener: (frame: SessionReadStateFrame) => void): () => void {
    this.followers.add(listener)
    listener({
      type: 'baseline',
      states: Array.from(this.states.values()).map((s) => ({ ...s })),
    })
    return () => {
      this.followers.delete(listener)
    }
  }
}
```

#### 文件 5/8：dsh-platform.ts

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

#### 文件 6/8：cli.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/cli.ts`

```ts
#!/usr/bin/env node
/**
 * ============================================================================
 * Stage 11 · 统一 `dsh` 命令行入口（CLI）
 * ----------------------------------------------------------------------------
 * 支持参数：
 * - `--profile <web|cli|desktop|sdk|sdk-minimal>`：选择启动 Profile（默认 `web`）
 * - `--patch <file>`：应用 JSON 分层配置补丁（可重复传入）
 * - `--dump-config`：仅打印规范化后的 JSON 配置并立即退出
 * - `--web`：启动内嵌 HTML Web Studio 服务
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { DshLauncher, type DshProfileName } from './dsh-platform.ts'

const VALID_PROFILES = new Set<DshProfileName>(['web', 'cli', 'desktop', 'sdk', 'sdk-minimal'])

function parseArgs(argv: string[]) {
  let profile: DshProfileName = 'web'
  let dumpConfig = false
  let startWeb = false
  const patchFiles: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile' && argv[i + 1]) {
      const value = argv[++i]! as DshProfileName
      if (!VALID_PROFILES.has(value)) {
        throw new Error(`Invalid --profile "${value}". Expected one of: ${Array.from(VALID_PROFILES).join(', ')}`)
      }
      profile = value
    } else if (arg === '--patch' && argv[i + 1]) {
      patchFiles.push(argv[++i]!)
    } else if (arg === '--dump-config') {
      dumpConfig = true
    } else if (arg === '--web') {
      startWeb = true
    }
  }

  return { profile, dumpConfig, startWeb, patchFiles }
}

async function main() {
  const { profile, dumpConfig, startWeb, patchFiles } = parseArgs(process.argv.slice(2))

  const patches: Array<Record<string, unknown>> = []
  const patchLabels: string[] = []

  for (const file of patchFiles) {
    const resolved = path.resolve(process.cwd(), file)
    const raw = fs.readFileSync(resolved, 'utf8')
    patches.push(JSON.parse(raw) as Record<string, unknown>)
    patchLabels.push(file)
  }

  const launcher = new DshLauncher({ profile, patches, patchLabels })

  if (dumpConfig) {
    console.log(JSON.stringify(launcher.dumpConfig(), null, 2))
    await launcher.dispose()
    return
  }

  if (startWeb || profile === 'web') {
    const { url } = await launcher.startWebServer(0, '127.0.0.1')
    console.log(`[dsh] Web Studio (${profile}) listening at ${url}`)
    const shutdown = async () => {
      await launcher.dispose()
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    return
  }

  console.log(`[dsh] Launched profile "${profile}"`)
  console.log(JSON.stringify(launcher.dumpConfig(), null, 2))
  await launcher.dispose()
}

main().catch((err) => {
  console.error('[dsh] fatal:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
```

#### 文件 7/8：demo.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/demo.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · 端到端 Capstone 演示（Protocols & Multi-Surface）
 * ----------------------------------------------------------------------------
 * 一键串联展示本阶段所有核心能力，并在 `finally` 中释放所有服务器、定时器和子进程：
 * 1. 有状态 PTC 运行时（对象身份 `stateOwner` + `tool/ptc-dispatch` 审计轨迹）
 * 2. 真实 MCP Streamable HTTP（JSON & SSE 双响应帧）
 * 3. 真实 ACP NDJSON 子进程桥（`disposeAcpChild` 优雅退出）
 * 4. Vixie Cron 求值 + `ScheduleService` + HMAC-SHA256 GitHub Webhook
 * 5. Typert 类型化 RPC 网关 + 连接代次重连 + `SessionReadStateStore`
 * 6. `ui-slots` + 独立双视图 + Desktop IPC + `DshLauncher`
 * ============================================================================
 */

import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
  AcpSubprocessBridge,
} from './protocols-hub.ts'
import {
  nextCronTime,
  ScheduleService,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from './automation-triggers.ts'
import {
  TypertGateway,
  createRemoteClient,
  SessionReferenceManager,
  SessionReadStateStore,
} from './typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  DesktopHostIpcCoordinator,
  DshSdkClient,
  type RawSessionLogEntry,
} from './dsh-platform.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

async function main() {
  console.log('=== Stage 11 Capstone: dsh Protocols & Multi-Surface ===')

  // 1. 有状态 PTC
  const ptc = new StatefulPtcRuntime()
  const owner = { session: 'demo-owner' }
  try {
    await ptc.run('state.count = 10; return await callTool("add", { a: state.count, b: 5 })', {
      stateOwner: owner,
      programFormat: 'function-body',
      tools: {
        add: (input) => {
          const { a, b } = input as { a: number; b: number }
          return a + b
        },
      },
    })
    const res2 = await ptc.run('state.count += 1; return state.count', {
      stateOwner: owner,
      programFormat: 'scoped-repl',
    })
    console.log('[1/6] StatefulPtcRuntime:', { value: res2.value, auditCount: ptc.getAuditLog().length })
  } finally {
    ptc.release(owner)
  }

  // 2. MCP Streamable HTTP
  const mcpServer = new McpStreamableHttpServer()
  mcpServer.registerTool({
    name: 'echo',
    description: 'Echo message',
    handler: ({ text }) => ({ echoed: text }),
  })
  mcpServer.registerResource({
    uri: 'dsh://book/stage11',
    name: 'Stage 11 Summary',
    read: () => 'Protocols & Multi-Surface Capstone',
  })
  mcpServer.registerPrompt({
    name: 'review',
    description: 'Review prompt',
    render: ({ file }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Review ${file}` } }],
    }),
  })
  try {
    const { url } = await mcpServer.start(0)
    const mcpClient = new McpStreamableHttpClient(url)
    const toolRes = await mcpClient.callTool('echo', { text: 'hello-mcp' }, { preferSse: true })
    const resData = await mcpClient.readResource('dsh://book/stage11')
    console.log('[2/6] MCP Streamable HTTP:', {
      toolText: toolRes.content[0]?.text,
      resource: resData.contents[0]?.text,
    })
  } finally {
    await mcpServer.close()
  }

  // 3. ACP NDJSON 子进程桥
  const acpScript = path.resolve(__dirname, 'sample-acp-agent.ts')
  const acp = new AcpSubprocessBridge(acpScript)
  try {
    await acp.start()
    const init = await acp.request<{ agentInfo: { name: string } }>('initialize')
    const created = await acp.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const prompted = await acp.request<{ reply: string }>('session/prompt', {
      sessionId: created.sessionId,
      prompt: 'ping from capstone demo',
    })
    console.log('[3/6] ACP Subprocess:', { agent: init.agentInfo.name, reply: prompted.reply })
  } finally {
    await acp.dispose()
  }

  // 4. Vixie Cron + ScheduleService + GitHub Webhook
  const nextRun = nextCronTime('0 9 15 * 1', new Date('2026-01-01T00:00:00Z'), 'Asia/Shanghai')
  const schedule = new ScheduleService({ minDeliveryIntervalMs: 1000 })
  schedule.create({
    name: 'daily-digest',
    timing: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
    target: 'session',
    targetSessionId: 's-main',
  })
  const webhookRuntime = new WebhookRuntime()
  const receivedEvents: string[] = []
  const disposeRule = webhookRuntime.register({
    id: 'gh-push',
    provider: 'github',
    event: 'push',
    handler: (delivery) => {
      receivedEvents.push(`${delivery.provider}:${delivery.event}`)
    },
  })
  const ghAdapter = new GitHubWebhookAdapter({ secret: 'demo-secret', runtime: webhookRuntime })
  try {
    const { url } = await ghAdapter.start(0)
    const body = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }))
    const sig = `sha256=${crypto.createHmac('sha256', 'demo-secret').update(body).digest('hex')}`
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': sig,
      },
      body,
    })
    await new Promise((r) => setTimeout(r, 30))
    console.log('[4/6] Automation:', {
      nextCronIso: nextRun.toISOString(),
      scheduleCount: schedule.list().length,
      webhookStatus: resp.status,
      receivedEvents,
    })
  } finally {
    await disposeRule()
    await ghAdapter.close()
    schedule.dispose()
  }

  // 5. Typert Gateway + SessionReference + ReadState
  const gateway = new TypertGateway()
  gateway.registry.registerInvocation({
    name: 'math.double',
    mode: 'unary',
    validateArgs: (v): v is { n: number } =>
      typeof v === 'object' && v !== null && typeof (v as { n?: unknown }).n === 'number',
    handler: ({ n }) => n * 2,
  })
  const client = createRemoteClient(gateway)
  const stream = client.openStream<string>('session.output')
  const doubled = await client.invoke<{ n: number }, number>('math.double', { n: 21 })
  client.reconnect()
  const refs = new SessionReferenceManager()
  const releaseRef = refs.acquire('s-demo')
  releaseRef()
  const readState = new SessionReadStateStore()
  readState.recordTurnCompleted('s-demo', 3)
  console.log('[5/6] Typert & State:', {
    doubled,
    generationAfterReconnect: client.generation,
    reopenedStreamCount: client.reopenedStreams.length,
    evicted: refs.evictIdle(),
    unread: readState.isUnread('s-demo'),
  })
  stream.close()
  client.dispose()

  // 6. Slots + Dual Views + Desktop IPC + SDK
  const slots = new SlotRegistry()
  slots.declareSlot({ slotId: 'header.action', ownerPlugin: 'core', cardinality: 'multiple', scope: 'global' })
  slots.contribute({ id: 'a', slotId: 'header.action', ownerPlugin: 'p1', priority: 10, value: 'Settings' })
  const entries: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: 'Hi', timestamp: 1 },
    { id: '2', type: 'tool_call', toolName: 'ls', input: {}, durationMs: 12, timestamp: 2 },
    { id: '3', type: 'assistant', text: 'Done', timestamp: 3 },
  ]
  const desktop = new DesktopHostIpcCoordinator()
  const sdk = new DshSdkClient({ profile: 'sdk-minimal' })
  try {
    const boot = await desktop.boot()
    const cfg = sdk.connect()
    console.log('[6/6] Multi-Surface:', {
      slotCount: slots.resolve('header.action').length,
      chatBubbles: buildChatView(entries).messageCount,
      trajectorySteps: buildTrajectoryView(entries).steps.length,
      desktopPort: boot.port,
      sdkProfile: cfg.profile,
    })
  } finally {
    await sdk.dispose()
    await desktop.shutdown()
  }

  console.log('=== Stage 11 Capstone Demo Finished Cleanly ===')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 文件 8/8：dsh-platform.test.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.test.ts`

```ts
/**
 * Stage 11 · Capstone 综合测试套件
 * 覆盖：Stateful PTC、MCP Streamable HTTP、ACP 子进程桥、Vixie Cron、
 * ScheduleService、WebhookRuntime & GitHub HMAC、Typert RPC 网关、
 * SessionReference/ReadState、ui-slots 与独立双视图、Desktop IPC、DshLauncher/SDK。
 */

import { describe, it, expect, afterEach } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
  AcpSubprocessBridge,
} from './protocols-hub.ts'
import {
  parseCron,
  nextCronTime,
  ScheduleService,
  ScheduleConflictError,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from './automation-triggers.ts'
import {
  TypertRegistry,
  TypertGateway,
  createRemoteClient,
  SessionReferenceManager,
  SessionReadStateStore,
} from './typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  DesktopHostIpcCoordinator,
  DshLauncher,
  DshSdkClient,
  type RawSessionLogEntry,
} from './dsh-platform.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('Stage 11 Capstone · Protocols & Multi-Surface', () => {
  it('1. StatefulPtcRuntime isolates state by object identity and emits tool/ptc-dispatch audit trace', async () => {
    const rt = new StatefulPtcRuntime()
    const ownerA = { id: 'a' }
    const ownerB = { id: 'b' }
    cleanups.push(() => {
      rt.release(ownerA)
      rt.release(ownerB)
    })

    const r1 = await rt.run('state.total = await callTool("sum", { x: 2, y: 3 }); return state.total', {
      stateOwner: ownerA,
      programFormat: 'function-body',
      tools: {
        sum: (args) => {
          const { x, y } = args as { x: number; y: number }
          return x + y
        },
      },
    })
    expect(r1.value).toBe(5)
    expect(r1.sandbox).toEqual({ mode: 'vm-isolated', denied: false, enforcement: 'advisory' })
    expect(r1.auditTrace[0]?.type).toBe('tool/ptc-dispatch')

    const r2 = await rt.run('state.total + 10', { stateOwner: ownerA, programFormat: 'repl' })
    expect(r2.value).toBe(15)

    const r3 = await rt.run('return state.total ?? null', { stateOwner: ownerB, programFormat: 'scoped-repl' })
    expect(r3.value).toBeNull()

    expect(rt.release(ownerA)).toBe(true)
    expect(rt.hasState(ownerA)).toBe(false)
    expect(rt.activeOwnerCount).toBe(1)
  })

  it('2. StatefulPtcRuntime denies restricted host capabilities and supports script mode', async () => {
    const rt = new StatefulPtcRuntime()
    await expect(
      rt.run('process.exit(1)', { sandboxMode: 'restricted', programFormat: 'script' }),
    ).rejects.toThrow(/denied/i)

    const ok = await rt.run('21 * 2', { sandboxMode: 'restricted', programFormat: 'script' })
    expect(ok.value).toBe(42)
    expect(ok.sandbox.enforcement).toBe('enforced')
  })

  it('3. McpStreamableHttpServer & Client support JSON and SSE framing across tools/resources/prompts', async () => {
    const server = new McpStreamableHttpServer()
    server.registerTool({
      name: 'multiply',
      description: 'Multiply two numbers',
      handler: ({ a, b }) => Number(a) * Number(b),
    })
    server.registerResource({
      uri: 'dsh://spec/11',
      name: 'Spec 11',
      read: () => 'stage-11-ok',
    })
    server.registerPrompt({
      name: 'greet',
      description: 'Greeting prompt',
      render: ({ name }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: `Hello ${name}` } }],
      }),
    })

    const { url } = await server.start(0)
    cleanups.push(() => server.close())

    const client = new McpStreamableHttpClient(url)
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('multiply')

    const callSse = await client.callTool('multiply', { a: 6, b: 7 }, { preferSse: true })
    expect(callSse.structuredContent).toBe(42)

    const resources = await client.listResources()
    expect(resources.resources[0]?.uri).toBe('dsh://spec/11')
    const content = await client.readResource('dsh://spec/11', { preferSse: true })
    expect(content.contents[0]?.text).toBe('stage-11-ok')

    const prompts = await client.listPrompts()
    expect(prompts.prompts[0]?.name).toBe('greet')
    const rendered = await client.getPrompt('greet', { name: 'dsh' })
    expect(rendered.messages[0]?.content.text).toBe('Hello dsh')
  })

  it('4. AcpSubprocessBridge exchanges real NDJSON messages and disposes gracefully', async () => {
    const scriptPath = path.resolve(__dirname, 'sample-acp-agent.ts')
    const bridge = new AcpSubprocessBridge(scriptPath)
    cleanups.push(() => bridge.dispose().then(() => undefined))

    const notifications: string[] = []
    bridge.onNotification((n) => notifications.push(n.method))

    await bridge.start()
    const init = await bridge.request<{ agentInfo: { name: string } }>('initialize')
    expect(init.agentInfo.name).toBe('dsh-sample-acp-agent')

    const created = await bridge.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const res = await bridge.request<{ reply: string }>('session/prompt', {
      sessionId: created.sessionId,
      prompt: 'test-acp',
    })
    expect(res.reply).toContain('test-acp')
    expect(notifications).toContain('session/update')

    const exit = await bridge.dispose()
    expect(exit.forced).toBe(false)
    expect(bridge.isRunning).toBe(false)
  })

  it('5. Vixie Cron preserves dom/dow OR-when-both-restricted vs AND-when-wildcard and timezone', () => {
    const bothRestricted = parseCron('0 9 15 * 1')
    expect(bothRestricted.dom.wildcard).toBe(false)
    expect(bothRestricted.dow.wildcard).toBe(false)

    // 2026-01-05 是周一（满足 dow=1，不满足 dom=15），OR 语义下应命中
    const nextOr = nextCronTime('0 9 15 * 1', new Date('2026-01-04T00:00:00Z'), 'UTC')
    expect(nextOr.toISOString()).toBe('2026-01-05T09:00:00.000Z')

    // dom 为通配符时按 AND 匹配，且尊重 Asia/Shanghai (UTC+8)
    const nextTz = nextCronTime('0 9 * * *', new Date('2026-01-05T00:30:00Z'), 'Asia/Shanghai')
    expect(nextTz.toISOString()).toBe('2026-01-05T01:00:00.000Z')
  })

  it('6. ScheduleService enforces optimistic concurrency, catch-up-latest-only, bounded history, and persistence', async () => {
    const tmpFile = path.join(os.tmpdir(), `dsh-sched-${Date.now()}.json`)
    cleanups.push(() => fs.rmSync(tmpFile, { force: true }))

    let clock = 1_000_000
    const service = new ScheduleService({
      persistPath: tmpFile,
      minDeliveryIntervalMs: 1000,
      maxHistorySize: 2,
      now: () => clock,
    })
    cleanups.push(() => service.dispose())

    const job = service.create({
      name: 'heartbeat',
      timing: { kind: 'every', intervalMs: 5000 },
      target: 'new_once',
    })

    // 乐观并发冲突
    expect(() => service.update(job.id, job.updatedAt - 1, { name: 'stale' })).toThrow(
      ScheduleConflictError,
    )

    // 推进 25s，错过多次触发但只补最新一次
    clock += 25_000
    const delivered = await service.runDue(clock)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.missedCount).toBeGreaterThanOrEqual(3)

    // 从持久化文件恢复
    const reloaded = new ScheduleService({ persistPath: tmpFile, now: () => clock })
    cleanups.push(() => reloaded.dispose())
    expect(reloaded.get(job.id)?.name).toBe('heartbeat')
  })

  it('7. WebhookRuntime isolates failing rules, freezes deliveries, and drains on disposer', async () => {
    const runtime = new WebhookRuntime()
    let goodRan = false
    let drained = false

    const d1 = runtime.register({
      id: 'failing-rule',
      handler: () => {
        throw new Error('boom')
      },
    })
    const d2 = runtime.register({
      id: 'good-rule',
      handler: async (delivery, signal) => {
        expect(Object.isFrozen(delivery)).toBe(true)
        goodRan = true
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 40)
          signal.addEventListener('abort', () => {
            clearTimeout(t)
            drained = true
            resolve()
          })
        })
      },
    })

    runtime.dispatch({
      id: 'del-1',
      provider: 'github',
      event: 'push',
      receivedAt: Date.now(),
      headers: {},
      payload: { ok: true },
    })

    await d2()
    await d1()
    expect(goodRan).toBe(true)
    expect(drained).toBe(true)
    expect(runtime.getErrors()).toHaveLength(1)
  })

  it('8. GitHubWebhookAdapter validates X-Hub-Signature-256 on raw bytes before JSON parse and returns 202', async () => {
    const runtime = new WebhookRuntime()
    const seen: unknown[] = []
    const disposeRule = runtime.register({
      id: 'gh-listener',
      provider: 'github',
      event: 'issues',
      handler: (d) => {
        seen.push(d.payload)
      },
    })
    const adapter = new GitHubWebhookAdapter({ secret: 'top-secret', runtime })
    const { url } = await adapter.start(0)
    cleanups.push(async () => {
      await disposeRule()
      await adapter.close()
    })

    // 即使 body 不是合法 JSON，错误签名也必须先返回 401
    const badRes = await fetch(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-event': 'issues' },
      body: 'not-json{',
    })
    expect(badRes.status).toBe(401)

    // 合法签名返回 202 并异步触发规则
    const body = Buffer.from(JSON.stringify({ action: 'opened' }))
    const validSig = `sha256=${crypto.createHmac('sha256', 'top-secret').update(body).digest('hex')}`
    const okRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-hub-signature-256': validSig,
      },
      body,
    })
    expect(okRes.status).toBe(202)
    await new Promise((r) => setTimeout(r, 30))
    expect(seen).toEqual([{ action: 'opened' }])
  })

  it('9. TypertRegistry retains lookup wire declarations after resolver unloads & Gateway handles reconnects', async () => {
    const registry = new TypertRegistry()
    registry.declareLookup({ name: 'session', wireKey: 'session_id' })
    const unloadResolver = registry.registerResolver('session', () => ({ id: 's-1' }))
    expect(registry.resolveLookup('session')).toEqual({ id: 's-1' })
    unloadResolver()
    expect(registry.hasResolver('session')).toBe(false)
    expect(registry.hasDeclaration('session')).toBe(true)

    const gateway = new TypertGateway(registry)
    gateway.registry.registerInvocation({
      name: 'echo',
      mode: 'unary',
      validateArgs: (v): v is { msg: string } =>
        typeof v === 'object' && v !== null && typeof (v as { msg?: unknown }).msg === 'string',
      handler: async ({ msg }) => msg.toUpperCase(),
    })

    const client = createRemoteClient(gateway)
    cleanups.push(() => client.dispose())

    expect(client.readyFrames[0]?.type).toBe('ready')
    expect(client.generation).toBe(1)
    expect(await client.invoke<{ msg: string }, string>('echo', { msg: 'hi' })).toBe('HI')
    await expect(client.invoke('echo', { bad: 1 })).rejects.toThrow(/Invalid arguments/i)

    const stream = client.openStream<string>('logs')
    client.reconnect()
    expect(client.generation).toBe(2)
    expect(client.reopenedStreams).toContain(stream.streamId)
    stream.close()
  })

  it('10. SessionReferenceManager enforces refCount === 0 && inflight === 0 and ReadStateStore emits baseline then changed', () => {
    const refs = new SessionReferenceManager()
    const rel = refs.acquire('s1')
    const end = refs.beginInflight('s1')

    expect(refs.evictIdle()).toEqual([])
    rel()
    // inflight 仍大于 0，绝不能驱逐
    expect(refs.evictIdle()).toEqual([])
    end()
    expect(refs.evictIdle()).toEqual(['s1'])

    const store = new SessionReadStateStore()
    const frames: string[] = []
    const unsub = store.follow((f) => frames.push(f.type))
    cleanups.push(unsub)

    store.recordTurnCompleted('s1', 2)
    expect(store.isUnread('s1')).toBe(true)
    store.mark('s1', 'read')
    expect(store.isUnread('s1')).toBe(false)
    store.mark('s1', 'unread')
    expect(store.isUnread('s1')).toBe(true)
    store.recordFailed('s1', true)
    store.mark('s1', 'acknowledge')
    expect(store.get('s1').failed).toBe(false)

    expect(frames[0]).toBe('baseline')
    expect(frames.slice(1).every((t) => t === 'changed')).toBe(true)
  })

  it('11. SlotRegistry enforces ownership, cardinality, priority and dual views share no display model', () => {
    const slots = new SlotRegistry()
    slots.declareSlot({ slotId: 'composer.right', ownerPlugin: 'core', cardinality: 'single', scope: 'session' })
    slots.contribute({ id: 'low', slotId: 'composer.right', ownerPlugin: 'p1', priority: 1, value: 'Low' })
    slots.contribute({ id: 'high', slotId: 'composer.right', ownerPlugin: 'p2', priority: 10, value: 'High' })

    const resolved = slots.resolve<string>('composer.right', 'session')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.value).toBe('High')

    expect(() =>
      slots.declareSlot({ slotId: 'composer.right', ownerPlugin: 'intruder', cardinality: 'multiple', scope: 'session' }),
    ).toThrow(/already declared/i)

    const entries: RawSessionLogEntry[] = [
      { id: '1', type: 'user', text: 'Run check', timestamp: 100 },
      { id: '2', type: 'tool_call', toolName: 'test', input: {}, durationMs: 50, timestamp: 110 },
      { id: '3', type: 'tool_result', toolName: 'test', output: { pass: true }, durationMs: 10, timestamp: 120 },
      { id: '4', type: 'assistant', text: 'All green', timestamp: 130 },
    ]
    const chat = buildChatView(entries)
    const traj = buildTrajectoryView(entries)
    expect(chat.surface).toBe('ui-chat')
    expect(traj.surface).toBe('ui-trajectory')
    expect(chat.bubbles).toHaveLength(2)
    expect(traj.steps).toHaveLength(4)
    expect(chat as unknown).not.toBe(traj as unknown)
  })

  it('12. DesktopHostIpcCoordinator, DshLauncher Web Studio & DshSdkClient work end-to-end', async () => {
    const desktop = new DesktopHostIpcCoordinator()
    const launcher = new DshLauncher({
      profile: 'web',
      patches: [{ model: 'deepseek-reasoner' }],
      patchLabels: ['override.json'],
    })
    const sdk = new DshSdkClient({ profile: 'sdk-minimal' })
    cleanups.push(async () => {
      await sdk.dispose()
      await launcher.dispose()
      await desktop.shutdown()
    })

    const boot = await desktop.boot({ DSH_DESKTOP: '1' })
    expect(boot.port).toBeGreaterThan(0)
    expect(desktop.messages.map((m) => m.type)).toEqual(['boot-inject', 'ready'])

    const dumped = launcher.dumpConfig()
    expect(dumped.model).toBe('deepseek-reasoner')
    expect(dumped.patchesApplied).toEqual(['override.json'])

    const web = await launcher.startWebServer(0)
    const html = await (await fetch(web.url)).text()
    expect(html).toContain('ui-chat')
    expect(html).toContain('ui-trajectory')

    const sdkCfg = sdk.connect()
    expect(sdkCfg.profile).toBe('sdk-minimal')
    expect(sdk.isConnected).toBe(true)
  })
})
```

<!-- END FULL-SOURCE:stage11-capstone-all -->
