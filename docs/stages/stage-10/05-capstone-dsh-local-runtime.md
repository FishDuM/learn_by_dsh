# 10.5 阶段 10 大作业：从零装配『DSH Local Runtime Workbench』（沙箱运行时与专业编码工具）

> **项目定位**：本阶段把生产级本地编程 Agent 最关键的 **10 项运行时与编码工具能力** 全部收束进一个可独立运行、可端到端验证的本地上下文 **`Stage10Context`**（由 `createLocalStage10Runtime()` 统一装配）：
>
> - **子进程与 OS 沙箱层**：`ctx.subprocess`（`scrubbedParentEnv` + `SubprocessOutputReader`）· `ctx.sandboxPolicy`（四层策略优先级与路径校验）· `ctx.sandbox`（Seatbelt SBPL / Bubblewrap `bwrap` + 失败关闭 + Postmortem 0004 多证据分类器）
> - **执行与交互层**：`ctx.shell`（结构化输出与融合截止时间互斥首因）· `ctx.terminals`（精确 Agent 所有权隔离、独占 `startSend`、四类 `waitReason` 与 `disposeOwner`）· `ctx.jobs`（强类型 `JobId` 后台任务表与增量偏移读取）
> - **语义与多模态层**：`ctx.lsp`（原子扩展名注册 + 真实 `ts.createLanguageService` 后端 + 实时诊断）· `ctx.attachments`（`sha256` 内容寻址落盘 + PNG/GIF/JPEG/WEBP 真实魔数解析）
> - **协作与规划层**：`ctx.worktrees`（真实 `git worktree` 池 + `.gitignore` 保护 + 事件折叠恢复）· `ctx.planMode`（log-only `plan/mode` 事件 + Step 内排队冲刷 + `order: 50` 策略 + `exit_plan_mode` 审批）
>
> **参考实现目录**：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/`
> **常用命令**：`pnpm stage10:capstone`（7 步全链路演示）｜ `pnpm stage10:cli`（统一命令行检查器）｜ `pnpm test stages/stage-10-sandbox-runtime-and-coding-tools`（全量自动化测试）

---

## 1. 需求与架构：8 个文件如何拼出 `Stage10Context`

前面四讲分别解决了本地运行时里四块最硬的骨头。到了大作业这一步，真正的挑战不再是某一个算法本身，而是**如何把 10 项能力以最小耦合度装配进统一的宿主上下文 `Stage10Context`，并守住每一层之间的不变量**。

如果把所有逻辑揉进一个千行文件，测试时只要想验一下 `scrubbedParentEnv` 就得把 Git 仓库和 TypeScript 编译器一起拉起来；相反，如果拆得太碎又到处循环导入，新同学根本看不清依赖走向。参考实现按“一个领域文件 + 一个装配器 + 三个入口/验证文件”的方式拆成职责清晰的 8 个文件：

| 序号 | 文件名 | 核心职责 | 对应章节 |
| :---: | :--- | :--- | :---: |
| 1 | `subprocess-and-sandbox.ts` | `scrubbedParentEnv`、`SubprocessOutputReader`、`LocalSubprocessService`、`SandboxPolicyService`、`LocalSandboxProvider`（Seatbelt/bwrap/fail-closed）、`classifySandboxRunResult` | 10.1 |
| 2 | `shell-and-terminals.ts` | `LocalShellExecutor`（融合截止时间互斥首因）、`TerminalSessionService`（所有权隔离、独占 `startSend`、滚动分页、`disposeOwner`）、`JobService` | 10.2 |
| 3 | `lsp-and-attachments.ts` | `LspService`（两阶段原子注册、封闭 4 操作、0/1-based 互转）、`TypeScriptCompilerLspProvider`、`parseImageHeader`、`LocalAttachmentStore` | 10.3 |
| 4 | `worktrees-and-plan.ts` | `WorktreeService`（真实 `git worktree` 池、事件折叠与恢复）、`PlanModeController`（排队/冲刷/取消/无操作、`plan:policy`、`exit_plan_mode`、`parsePlanCommand`） | 10.4 |
| 5 | `local-runtime.ts` | `createLocalStage10Runtime()` 统一装配全部 10 项服务到 `Stage10Context`，并统一导出全部公开符号与 `dispose(ownerAgentId?)` 清理方法 | 10.5 |
| 6 | `cli.ts` | 轻量统一命令行入口，支持 `env`、`sandbox`、`shell`、`plan`、`help` 五个子命令 | 10.5 |
| 7 | `demo.ts` | 零外部依赖的 7 步端到端串联演示：自动创建临时 Git 仓库，跑通净化、沙箱、Shell、TS LSP、魔数附件、Worktree 与 Plan Mode 后自动清理 | 10.5 |
| 8 | `local-runtime.test.ts` | 覆盖全部 4 大模块核心不变量的 12 组 Vitest 自动化测试（含真实 `git worktree` 与真实 `ts.createLanguageService`） | 验收测试 |

### 单向依赖拓扑

```text
subprocess-and-sandbox.ts  (零内部依赖，纯 Node.js 原语)
        ▲
        │
shell-and-terminals.ts     (仅依赖 LocalSubprocessService 与类型)

lsp-and-attachments.ts     (零内部依赖，仅依赖 node:crypto/fs/path 与 typescript)
worktrees-and-plan.ts      (零内部依赖，仅依赖 node:child_process/fs/path)

        └────────────┬────────────────┬────────────────┘
                     ▼                ▼
              local-runtime.ts  (统一装配 Stage10Context)
                     ▲
         ┌───────────┼───────────┐
      cli.ts      demo.ts   local-runtime.test.ts
```

这张依赖图非常干净：三个基础模块彼此零耦合，只有 `shell-and-terminals.ts` 向下复用 `subprocess-and-sandbox.ts`；顶层 `local-runtime.ts` 负责把 `workspaceRoot` 一次性注入 `SandboxPolicyService`、`LocalAttachmentStore` 与 `WorktreeService`，并把 `TypeScriptCompilerLspProvider` 自动注册进 `LspService`。当宿主退出时，调用一次 `ctx.dispose(ownerAgentId)` 就能同时清掉指定 Agent 的全部持久化终端和 TypeScript `LanguageService` 内部缓存。

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

面对 10 项工程能力，最容易犯的错误是一上来同时写 8 个文件。推荐按下面三个可验证里程碑逐步推进，每一步都先保证最小核心跑通，再锁紧边界不变量：

### V1 最小核心：打通进程、Shell 与策略骨架

本步只关注让命令能够**干净、可控、可解析地跑起来**：
1. 实现 `scrubbedParentEnv`（剥离 `DSH_*` 与敏感键，支持 `undefined` 墓碑语义）；
2. 实现 `SubprocessOutputReader` 的 `append()` 与非消费式 `readFrom(fromByte)`；
3. 实现 `SandboxPolicyService` 的四档内置模式与 `explicit > parent > session > default` 解析优先级；
4. 实现 `LocalShellExecutor.run()` 与基础 `JobService.start()` / `read()` / `list()` / `stop()`。

**完成判据**：子进程不会继承 `OPENAI_API_KEY`；同一个输出读取器能被两个观察者按各自字节偏移独立读取；`read-only` 模式下即使传入 `writableRoots` 也会返回空可写列表。

### V2 核心不变量：锁死安全边界、互斥首因与原子性

这一步是整阶段最值钱的工程肌肉训练，专门消灭线上最难查的边界 Bug：
1. 为 `LocalSandboxProvider` 补齐真实 Seatbelt SBPL / Bubblewrap `bwrap` 参数生成，并在后端不可用时严格抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`；
2. 实现 `classifySandboxRunResult()`，严格保证 `informationalLines` 过滤 → `allowedExitCodes` → `fatalSignatures` → `denialSignatures` 的四步顺序；
3. 用 `createFusedDeadline()` 锁死 `timedOut` 与 `aborted` 严格互斥；
4. 为 `TerminalSessionService` 加上 `OWNER_MISMATCH` 精确归属校验、`SESSION_BUSY` 独占锁与 `disposeOwner()`；
5. 为 `LspService` 补齐两阶段原子注册，为 `LocalAttachmentStore` 加上 PNG/GIF/JPEG/WEBP 真实魔数解析与 `MIME_MISMATCH` 拦截；
6. 为 `PlanModeController` 加上 `inStep` 排队、`onPreStep` 冲刷与 `cancelled` 反悔逻辑。

**完成判据**：后端不可用时绝不静默降级；`grep` 返回 `1` 配合信息行不会被误判为 `sandbox_denied`；冲突 LSP 注册失败后不会污染未冲突的扩展名；伪造 MIME 的图片会在落盘前被拒收；并发 `startSend()` 会抛出 `SESSION_BUSY`。

### V3 完整装配与端到端联调

最后把真实后端与装配入口接在一起：
1. 接入 `TypeScriptCompilerLspProvider`（真实 `ts.createLanguageService` + 轻量 `__dsh_minimal_lib.d.ts`）；
2. 接入 `WorktreeService`（真实 `git worktree` 命令、首次创建写入 `*\n` 的 `.gitignore`、`projectSessionWorktree` 纯函数折叠与 `restore()`）；
3. 用 `createLocalStage10Runtime()` 完成 `Stage10Context` 总装，并接通 `cli.ts`、`demo.ts` 与全部 Vitest 用例。

#### 骨架红绿实操与验证命令

按推荐节奏，先在 `starter/` 目录跑红绿测试验证每个里程碑的接口契约，再用完整参考实现测试做最终验收：

```bash
# 运行阶段 10 starter 骨架测试（红 → 绿）
pnpm test:starter stages/stage-10-sandbox-runtime-and-coding-tools/starter

# 运行阶段 10 完整参考实现自动化测试
pnpm test stages/stage-10-sandbox-runtime-and-coding-tools

# 运行 7 步全链路演示
pnpm stage10:capstone

# 体验统一 CLI 的各个子命令
pnpm stage10:cli env
pnpm stage10:cli sandbox workspace-write
pnpm stage10:cli shell "echo stage10-ok"
pnpm stage10:cli plan "/plan 梳理沙箱策略"
```

---

## 3. 验收清单

逐项勾选下面清单，确认你的 `DSH Local Runtime Workbench` 没有漏掉任何关键不变量：

- [ ] **环境净化**：`scrubbedParentEnv` 剥离全部 `DSH_*` 与常见凭证变量，且在 `explicitEnv` / `dshEnv` 中传 `undefined` 能彻底删除下层键。
- [ ] **诚实输出裁剪**：`SubprocessOutputReader.readFrom(0)` 在窗口溢出后返回 `lossy: true`、正确的 `windowStart`，以及完整落盘的 `spillPath`。
- [ ] **策略优先级与路径校验**：`SandboxPolicyService` 拒绝相对路径与含 `\0` 路径；严格遵循 `explicit > parent > session > default`。
- [ ] **沙箱 fail-closed 与分类器**：Seatbelt/bwrap 参数生成正确，后端不可用时抛 `SANDBOX_UNAVAILABLE`；`classifySandboxRunResult` 按 `informationalLines` → `allowedExitCodes` → `fatalSignatures` → `denialSignatures` 顺序裁决。
- [ ] **Shell 互斥首因**：`LocalShellExecutor.run()` 的 `timedOut` 与 `aborted` 在超时与取消竞态下绝不同时为 `true`，且 `stdout` / `stderr` 独立返回。
- [ ] **终端所有权隔离**：`TerminalSessionService` 拦截非 owner 访问（`OWNER_MISMATCH`），拒绝并发 `startSend`（`SESSION_BUSY`），并可通过 `disposeOwner()` 干净回收。
- [ ] **后台作业管理**：`JobService` 支持强类型 `JobId` 启动、非消费式增量读取、状态过滤列表和 `stop()` 后状态保持为 `'stopped'`。
- [ ] **原子 LSP 与真实 TS 语义**：`LspService` 拒绝冲突注册且不留半注册状态；`TypeScriptCompilerLspProvider` 能对内存编辑后的文件给出真实的 `goToDefinition`、`findReferences`、`hover` 与语义错误诊断。
- [ ] **内容寻址附件**：`LocalAttachmentStore` 解析真实 PNG/GIF/JPEG/WEBP 二进制头，拒绝 `MIME_MISMATCH` 与超限文件，按 `<root>/attachments/v1/sha256-<hex>` 去重落盘。
- [ ] **真实 Worktree 与 Plan Mode**：`WorktreeService` 在 `.agents/worktrees` 下管理真实工作树并写 `*\n` 的 `.gitignore`，拒绝删除被占用工作树，支持纯函数事件折叠恢复；`PlanModeController` 正确实现 `committed` / `queued` / `cancelled` / `noop`、`order: 50` 提示片段、`exit_plan_mode` 与 `/plan` 命令解析。
- [ ] **端到端验证全绿**：`pnpm stage10:capstone` 无报错跑完 7 步演示，且 `pnpm test stages/stage-10-sandbox-runtime-and-coding-tools` 全部通过。

---

## 4. 常见排雷速查

| 现象 | 常见原因 | 排查与修复方向 |
| :--- | :--- | :--- |
| 测试在 Linux/Windows 上测不了 Seatbelt 参数生成 | 直接依赖本机真实 `/usr/bin/sandbox-exec` | 给 `LocalSandboxProvider` 传 `backend: 'seatbelt'` 与自定义 `probeBinary` 桩函数 |
| `WorktreeService.create()` 报 `git worktree add` 失败 | 临时测试仓库刚 `git init`，还没有初始提交 | 先写入一个文件并执行一次 `git commit` 生成 `HEAD` |
| `tsLsp.getDiagnostics()` 报错找不到 `Promise` 或 `console` | 开启了 `noLib: true` 却漏挂虚拟声明文件 | 确保 `__dsh_minimal_lib.d.ts` 已在构造函数里加入 `this.files` 并被 `getDefaultLibFileName()` 返回 |
| `JobService.stop()` 后任务状态变成 `'exited'` | `waitForExit().then()` 无条件覆盖了 `entry.status` | 仅在 `if (entry.status === 'running')` 时写入 `'exited'` |
| `parseImageHeader()` 把正常 JPEG 判为 `null` | 只检查了 `SOF0(0xC0)` 漏掉了渐进式 JPEG 的 `SOF2(0xC2)` | 同时匹配 `0xC0`、`0xC1`、`0xC2` 三个段标记并跳过 `0xFF` 填充字节 |

---

## 5. 下一步：走向协议生态与多端平台（Stage 11）

至此，`dsh` 已经在单机上拥有了一套完整、可信的本地工具与沙箱运行时。接下来我们前往[阶段 11.1：有状态 PTC、MCP Streamable HTTP 与 ACP 子进程桥](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc)，把这台强壮的本地引擎推向更广阔的协作世界：接入远程 MCP HTTP 服务与异构 ACP 代理，装上能按点叫醒它的 Cron 与 Webhook 触发器，并用 Typert RPC 网关、`ui-slots` 与桌面 IPC 把同一份状态投影到命令行、浏览器、桌面端和 SDK 上。

---

<!-- BEGIN FULL-SOURCE:stage10-capstone-all -->

## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）

> 下面附带 **`DSH Local Runtime Workbench`** 的全部 **8 个完整源文件**，没有任何省略。

#### 文件 1/8：subprocess-and-sandbox.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts`

```ts
/**
 * 阶段 10 核心模块 1：`ctx.subprocess` + `ctx.sandboxPolicy` + `ctx.sandbox`
 *
 * 设计不变量（对应生产级本地运行时的 4 条铁律）：
 * 1. **最小权限环境变量净化（`scrubbedParentEnv`）**：
 *    先剥离所有凭据形态变量与宿主遗留的 `DSH_*`，再按“宿主显式覆盖 env -> 运行时托管 dshEnv”
 *    顺序叠加，并严格尊重 `undefined` 墓碑（删除）语义。
 * 2. **无损感知的偏移量读取器（`SubprocessOutputReader`）**：
 *    `readFrom(fromByte)` 是非消费式读取；当历史字节被有界环形窗口裁剪时，必须诚实置位 `lossy: true`
 *    并尽量提供 `spillPath`，绝不能静默丢字节假装完整输出。
 * 3. **沙箱失败关闭（Fail-Closed）**：
 *    当目标后端（macOS Seatbelt `sandbox-exec` 或 Linux Bubblewrap `bwrap`）不可用时，
 *    `LocalSandboxProvider.confine()` 必须抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`，
 *    严禁静默退化为无沙箱直跑。
 * 4. **Postmortem 0004 多证据失败分类器（`classifySandboxRunResult`）**：
 *    必须先检查 `RunnerFailureRule`（`allowedExitCodes` + 忽略大小写整行精确排除
 *    `informationalLines` + `fatalSignatures`），再检查 `denialSignatures`。
 *    否则工具自身输出的提示语或合法非零退出码（如 `grep` 返回 1）会被误判为“沙箱拒绝”。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** 子进程环境变量字典，值为 `undefined` 时表示显式删除该键（墓碑语义）。 */
export type EnvPatch = Record<string, string | undefined>

/** 默认会被 `scrubbedParentEnv` 剥离的敏感环境变量键名正则。 */
const CREDENTIAL_ENV_PATTERN =
  /^(?:DSH_.*|.*(?:API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|CLIENT_SECRET|SESSION_TOKEN|BEARER|COOKIE|NETRC).*|AWS_.*|AZURE_.*|GCP_.*|GOOGLE_APPLICATION_CREDENTIALS|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|NPM_TOKEN|OPENAI_.*|ANTHROPIC_.*|DEEPSEEK_.*)$/i

/** 允许无条件保留的常见安全基础变量，避免路径或终端能力丢失。 */
const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TZ',
  'SYSTEMROOT',
  'COMSPEC',
])

/**
 * 净化父进程环境变量，避免将宿主 API Key、云凭证或外层 `DSH_*` 状态泄露给子进程。
 *
 * 合并优先级（从低到高）：
 * `scrubbed(parentEnv)` < `explicitEnv` < `dshEnv`
 *
 * 在任意一层中，若某键显式设为 `undefined`，则会从最终字典中删除该键（墓碑语义）。
 */
export function scrubbedParentEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  explicitEnv?: EnvPatch,
  dshEnv?: EnvPatch,
): Record<string, string> {
  const result: Record<string, string> = {}

  // 第一步：仅保留非敏感且非 DSH_ 前缀的父进程变量。
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue
    if (key.startsWith('DSH_')) continue
    if (!SAFE_BASE_ENV_KEYS.has(key) && CREDENTIAL_ENV_PATTERN.test(key)) continue
    result[key] = value
  }

  // 第二步：叠加调用方显式传入的环境变量（支持 undefined 删除）。
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  // 第三步：叠加运行时托管的 DSH 变量（最高优先级，同样支持 undefined 删除）。
  if (dshEnv) {
    for (const [key, value] of Object.entries(dshEnv)) {
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  return result
}

/** `SubprocessOutputReader.readFrom()` 的读取切片结果。 */
export interface OutputReadChunk {
  /** 本次返回切片的 UTF-8 文本。 */
  text: string
  /** 本次返回切片的原始字节。 */
  data: Buffer
  /** 调用方下次增量读取应传入的新字节偏移量。 */
  nextByte: number
  /** 当前流累计写入的总字节数。 */
  totalBytes: number
  /** 内存尾部窗口的起始全局字节偏移量（大于 0 表示早期数据已被裁剪）。 */
  windowStart: number
  /** 当 `fromByte < windowStart` 时为 true，提示调用方部分早期输出已丢失。 */
  lossy: boolean
  /** 若配置了溢写文件路径且发生裁剪，则给出完整落盘路径。 */
  spillPath?: string
}

/** `SubprocessOutputReader` 的构造选项。 */
export interface SubprocessOutputReaderOptions {
  /** 内存中保留的尾部窗口最大字节数，默认 64 KiB。 */
  maxWindowBytes?: number
  /** 可选溢写文件路径：每次追加时同步追加写入磁盘，供裁剪后回溯。 */
  spillPath?: string
}

/**
 * 非消费式、带尾部窗口与 `lossy` 标记的子进程输出读取器。
 *
 * 与一次性 `stream.read()` 不同，多个观察者（前台工具、后台任务轮询、审计日志）
 * 可以各自维护自己的字节游标调用 `readFrom(fromByte)`，互不干扰。
 */
export class SubprocessOutputReader {
  private readonly maxWindowBytes: number
  private readonly spillPath?: string
  private windowBuffer: Buffer = Buffer.alloc(0)
  private totalBytesCount = 0
  private windowStartByte = 0

  constructor(options: SubprocessOutputReaderOptions = {}) {
    this.maxWindowBytes = Math.max(1, options.maxWindowBytes ?? 64 * 1024)
    this.spillPath = options.spillPath
    if (this.spillPath) {
      fs.mkdirSync(path.dirname(this.spillPath), { recursive: true })
      fs.writeFileSync(this.spillPath, Buffer.alloc(0))
    }
  }

  /** 当前累计接收的总字节数。 */
  get totalBytes(): number {
    return this.totalBytesCount
  }

  /** 当前内存窗口起点在全局流中的字节偏移量。 */
  get windowStart(): number {
    return this.windowStartByte
  }

  /** 可选的溢写落盘路径。 */
  get spillFile(): string | undefined {
    return this.spillPath
  }

  /** 向读取器追加一段字节或 UTF-8 字符串，并在超出窗口上限时裁剪头部字节。 */
  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.length === 0) return

    if (this.spillPath) {
      fs.appendFileSync(this.spillPath, buf)
    }

    this.totalBytesCount += buf.length
    const merged = this.windowBuffer.length === 0 ? buf : Buffer.concat([this.windowBuffer, buf])

    if (merged.length > this.maxWindowBytes) {
      const overflow = merged.length - this.maxWindowBytes
      this.windowStartByte += overflow
      this.windowBuffer = Buffer.from(merged.subarray(overflow))
    } else {
      this.windowBuffer = Buffer.from(merged)
    }
  }

  /**
   * 从指定全局字节偏移量 `fromByte` 开始进行非消费式读取。
   * 如果请求的偏移量早于 `windowStart`，返回窗口内所有可读字节并置位 `lossy: true`。
   */
  readFrom(fromByte = 0): OutputReadChunk {
    const clampedFrom = Math.max(0, Math.floor(fromByte))
    const lossy = clampedFrom < this.windowStartByte
    const effectiveStart = Math.max(clampedFrom, this.windowStartByte)

    if (effectiveStart >= this.totalBytesCount) {
      return {
        text: '',
        data: Buffer.alloc(0),
        nextByte: this.totalBytesCount,
        totalBytes: this.totalBytesCount,
        windowStart: this.windowStartByte,
        lossy,
        ...(this.spillPath ? { spillPath: this.spillPath } : {}),
      }
    }

    const sliceStart = effectiveStart - this.windowStartByte
    const data = Buffer.from(this.windowBuffer.subarray(sliceStart))
    return {
      text: data.toString('utf8'),
      data,
      nextByte: this.totalBytesCount,
      totalBytes: this.totalBytesCount,
      windowStart: this.windowStartByte,
      lossy,
      ...(this.spillPath ? { spillPath: this.spillPath } : {}),
    }
  }

  /** 便捷方法：返回当前窗口内的完整 UTF-8 文本。 */
  text(): string {
    return this.windowBuffer.toString('utf8')
  }
}

/** 子进程启动参数。 */
export interface SubprocessSpawnOptions {
  /** 要执行的可执行文件路径或命令名（例如 `node` 或 `/bin/sh`）。 */
  command: string
  /** 命令行参数数组（不包含 argv[0]）。 */
  args?: string[]
  /** 工作目录，默认为 `process.cwd()`。 */
  cwd?: string
  /** 父进程环境基线，默认 `process.env`。 */
  parentEnv?: NodeJS.ProcessEnv
  /** 调用方显式覆盖的环境变量。 */
  env?: EnvPatch
  /** 运行时托管的 DSH 环境变量（最高优先级）。 */
  dshEnv?: EnvPatch
  /** 内存输出窗口最大字节数。 */
  maxOutputWindowBytes?: number
  /** 可选 stdout 溢写路径。 */
  stdoutSpillPath?: string
  /** 可选 stderr 溢写路径。 */
  stderrSpillPath?: string
  /** 可选标准输入初始内容（写入后自动关闭 stdin）。 */
  stdinText?: string
  /** 若为 true，则保持 stdin 打开供外部交互写入。 */
  keepStdinOpen?: boolean
}

/** 子进程退出结果。 */
export interface SubprocessExitResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  spawnError?: string
}

/** 运行中的子进程句柄。 */
export interface SubprocessHandle {
  readonly pid: number | undefined
  readonly stdout: SubprocessOutputReader
  readonly stderr: SubprocessOutputReader
  /** 向子进程 stdin 写入内容（仅当 `keepStdinOpen: true` 时有效）。 */
  writeStdin(text: string): boolean
  /** 发送信号终止子进程。 */
  terminate(signal?: NodeJS.Signals): boolean
  /** 等待子进程退出并拿到退出码与信号。 */
  waitForExit(): Promise<SubprocessExitResult>
}

/**
 * 本地子进程服务（`ctx.subprocess`）。
 * 统一封装可执行文件解析、环境变量净化、非消费式输出读取以及可控终止。
 */
export class LocalSubprocessService {
  /**
   * 解析命令名到可执行文件的绝对路径。
   * - 如果包含路径分隔符（或本身是绝对路径），直接检查是否存在且具备执行权限。
   * - 否则遍历 `PATH` 环境变量目录依次查找。
   */
  resolveExecutable(command: string, env: Record<string, string> = scrubbedParentEnv(), cwd = process.cwd()): string | null {
    if (!command || command.includes('\0')) return null

    const hasSeparator = command.includes('/') || command.includes('\\')
    if (hasSeparator) {
      const candidate = path.isAbsolute(command) ? command : path.resolve(cwd, command)
      return isExecutableFile(candidate) ? candidate : null
    }

    const pathVar = env.PATH ?? env.Path ?? ''
    const dirs = pathVar.split(path.delimiter).filter(Boolean)
    const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']

    for (const dir of dirs) {
      for (const ext of extensions) {
        const candidate = path.join(dir, `${command}${ext}`)
        if (isExecutableFile(candidate)) return candidate
      }
    }
    return null
  }

  /** 启动本地子进程并返回受控句柄。 */
  spawn(options: SubprocessSpawnOptions): SubprocessHandle {
    const cwd = options.cwd ?? process.cwd()
    const env = scrubbedParentEnv(options.parentEnv ?? process.env, options.env, options.dshEnv)
    const args = options.args ?? []

    const stdout = new SubprocessOutputReader({
      maxWindowBytes: options.maxOutputWindowBytes,
      spillPath: options.stdoutSpillPath,
    })
    const stderr = new SubprocessOutputReader({
      maxWindowBytes: options.maxOutputWindowBytes,
      spillPath: options.stderrSpillPath,
    })

    const child: ChildProcess = spawn(options.command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout.append(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.append(chunk)
    })

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.write(options.stdinText)
      if (!options.keepStdinOpen) {
        child.stdin.end()
      }
    } else if (!options.keepStdinOpen && child.stdin) {
      child.stdin.end()
    }

    const exitPromise = new Promise<SubprocessExitResult>((resolve) => {
      let settled = false
      const settle = (res: SubprocessExitResult): void => {
        if (settled) return
        settled = true
        resolve(res)
      }

      child.once('error', (err) => {
        stderr.append(`${err.message}\n`)
        settle({ exitCode: null, signal: null, spawnError: err.message })
      })

      child.once('close', (code, signal) => {
        settle({ exitCode: code, signal })
      })
    })

    return {
      pid: child.pid,
      stdout,
      stderr,
      writeStdin(text: string): boolean {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false
        return child.stdin.write(text)
      },
      terminate(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        if (child.exitCode !== null || child.signalCode !== null) return false
        return child.kill(signal)
      },
      waitForExit(): Promise<SubprocessExitResult> {
        return exitPromise
      },
    }
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Sandbox Policy Service (ctx.sandboxPolicy)
// ---------------------------------------------------------------------------

/** 沙箱执行模式定义。 */
export interface ExecutionModeDefinition {
  /** 模式 ID（例如 `'read-only' | 'workspace-write' | 'danger-full-access'`）。 */
  name: string
  /** 人类可读描述。 */
  description: string
  /** 是否允许写入声明的 writableRoots。 */
  allowWrite: boolean
  /** 是否允许网络访问。 */
  allowNetwork: boolean
  /** 默认附加的可写根目录（如临时目录）。 */
  defaultWritableRoots?: string[]
  /** 是否绕过 OS 级进程沙箱（仅限显式授权的全访问模式）。 */
  bypassSandbox?: boolean
}

/** 策略解析后的最终沙箱约束对象。 */
export interface SandboxPolicy {
  /** 生效模式名称。 */
  mode: string
  /** 策略来源，用于审计与调试。 */
  source: 'explicit' | 'parent' | 'session' | 'default'
  /** 允许读取的根目录列表（绝对路径，去重）。 */
  readableRoots: string[]
  /** 允许写入的根目录列表（绝对路径，去重）。 */
  writableRoots: string[]
  /** 是否允许出站/入站网络。 */
  allowNetwork: boolean
  /** 是否要求跳过 OS 沙箱约束（仅在策略允许时生效）。 */
  bypassSandbox: boolean
}

/** 会话级沙箱配置。 */
export interface SessionSandboxPreference {
  mode?: string
  sandbox?: {
    mode?: string
    writableRoots?: string[]
    readableRoots?: string[]
    allowNetwork?: boolean
  }
}

/** 父代理传递的提权令牌。 */
export interface ParentSandboxEscalation {
  mode: string
  writableRoots?: string[]
  allowNetwork?: boolean
}

/** `SandboxPolicyService.resolve()` 的输入。 */
export interface ResolveSandboxPolicyInput {
  session?: SessionSandboxPreference
  mode?: string
  parent?: ParentSandboxEscalation
  extraWritableRoots?: string[]
  extraReadableRoots?: string[]
}

/** 策略校验异常。 */
export class SandboxPolicyError extends Error {
  constructor(
    public readonly code: 'INVALID_PATH' | 'UNKNOWN_MODE' | 'MODE_EXISTS',
    message: string,
  ) {
    super(message)
    this.name = 'SandboxPolicyError'
  }
}

/**
 * 校验沙箱路径合法性：必须是绝对路径，且不得包含 NUL 字节 `\0`。
 */
function assertAbsoluteSafePath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new SandboxPolicyError('INVALID_PATH', `沙箱路径包含非法 NUL 字节或为空: ${JSON.stringify(rawPath)}`)
  }
  if (!path.isAbsolute(rawPath)) {
    throw new SandboxPolicyError('INVALID_PATH', `沙箱路径必须是绝对路径，拒绝相对路径: ${rawPath}`)
  }
  return path.normalize(rawPath)
}

/**
 * 沙箱策略服务（`ctx.sandboxPolicy`）。
 *
 * 严格遵循优先级顺序：
 * `explicit mode > parent token escalation > session sandbox/mode > deployment default`
 */
export class SandboxPolicyService {
  private readonly modes = new Map<string, ExecutionModeDefinition>()
  private readonly writableRoots = new Set<string>()
  private readonly readableRoots = new Set<string>()
  private readonly defaultMode: string

  constructor(options?: {
    defaultMode?: string
    writableRoots?: string[]
    readableRoots?: string[]
  }) {
    // 内置三种标准执行模式。
    this.registerExecutionMode({
      name: 'read-only',
      description: '严格只读模式：禁止写入工作区与网络访问',
      allowWrite: false,
      allowNetwork: false,
    })
    this.registerExecutionMode({
      name: 'workspace-write',
      description: '工作区可写模式：仅允许写入注册的可写根目录与临时目录',
      allowWrite: true,
      allowNetwork: false,
      defaultWritableRoots: [os.tmpdir()],
    })
    this.registerExecutionMode({
      name: 'workspace-write-net',
      description: '工作区可写且允许网络模式',
      allowWrite: true,
      allowNetwork: true,
      defaultWritableRoots: [os.tmpdir()],
    })
    this.registerExecutionMode({
      name: 'danger-full-access',
      description: '显式全权限模式（跳过 OS 沙箱约束）',
      allowWrite: true,
      allowNetwork: true,
      bypassSandbox: true,
    })

    this.defaultMode = options?.defaultMode ?? 'workspace-write'
    if (!this.modes.has(this.defaultMode)) {
      throw new SandboxPolicyError('UNKNOWN_MODE', `未知默认执行模式: ${this.defaultMode}`)
    }

    for (const root of options?.writableRoots ?? []) {
      this.registerWritableRoot(root)
    }
    for (const root of options?.readableRoots ?? ['/', os.tmpdir()]) {
      this.readableRoots.add(assertAbsoluteSafePath(root))
    }
  }

  /** 注册自定义执行模式；同名模式不允许覆盖（防静默降级）。 */
  registerExecutionMode(def: ExecutionModeDefinition): void {
    if (this.modes.has(def.name)) {
      throw new SandboxPolicyError('MODE_EXISTS', `执行模式已存在: ${def.name}`)
    }
    for (const root of def.defaultWritableRoots ?? []) {
      assertAbsoluteSafePath(root)
    }
    this.modes.set(def.name, { ...def })
  }

  /** 注册一个部署级可写根目录；拒绝相对路径与包含 NUL 字节的路径。 */
  registerWritableRoot(rootPath: string): string {
    const normalized = assertAbsoluteSafePath(rootPath)
    this.writableRoots.add(normalized)
    return normalized
  }

  /** 列出当前已注册的全部执行模式。 */
  listExecutionModes(): ExecutionModeDefinition[] {
    return [...this.modes.values()]
  }

  /**
   * 解析最终沙箱策略。
   * 优先级：`explicit mode > parent token escalation > session sandbox/mode > deployment default`
   */
  resolve(input: ResolveSandboxPolicyInput = {}): SandboxPolicy {
    let selectedMode: string
    let source: SandboxPolicy['source']

    if (input.mode !== undefined) {
      selectedMode = input.mode
      source = 'explicit'
    } else if (input.parent !== undefined) {
      selectedMode = input.parent.mode
      source = 'parent'
    } else if (input.session?.sandbox?.mode !== undefined) {
      selectedMode = input.session.sandbox.mode
      source = 'session'
    } else if (input.session?.mode !== undefined) {
      selectedMode = input.session.mode
      source = 'session'
    } else {
      selectedMode = this.defaultMode
      source = 'default'
    }

    const modeDef = this.modes.get(selectedMode)
    if (!modeDef) {
      throw new SandboxPolicyError('UNKNOWN_MODE', `未知执行模式: ${selectedMode}`)
    }

    const readable = new Set<string>(this.readableRoots)
    for (const r of input.session?.sandbox?.readableRoots ?? []) {
      readable.add(assertAbsoluteSafePath(r))
    }
    for (const r of input.extraReadableRoots ?? []) {
      readable.add(assertAbsoluteSafePath(r))
    }

    const writable = new Set<string>()
    if (modeDef.allowWrite) {
      for (const w of modeDef.defaultWritableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of this.writableRoots) {
        writable.add(w)
      }
      for (const w of input.session?.sandbox?.writableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of input.parent?.writableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of input.extraWritableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
    }

    const allowNetwork =
      modeDef.allowNetwork ||
      Boolean(input.parent?.allowNetwork) ||
      (source === 'session' && Boolean(input.session?.sandbox?.allowNetwork))

    return {
      mode: modeDef.name,
      source,
      readableRoots: [...readable],
      writableRoots: [...writable],
      allowNetwork,
      bypassSandbox: Boolean(modeDef.bypassSandbox),
    }
  }
}

// ---------------------------------------------------------------------------
// Local Sandbox Provider (ctx.sandbox) & Postmortem 0004 Classifier
// ---------------------------------------------------------------------------

/** 当沙箱后端不可用时抛出的失败关闭错误（禁止静默降级）。 */
export class SandboxUnavailableError extends Error {
  public readonly code = 'SANDBOX_UNAVAILABLE' as const

  constructor(message: string, public readonly backend?: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}

/**
 * Postmortem 0004 的运行器失败规则：
 * 某些命令的特定退出码或 stderr 提示语属于“业务/工具自身的预期行为”，
 * 必须在沙箱拒绝特征（`denialSignatures`）之前完成匹配与排除。
 */
export interface RunnerFailureRule {
  /** 允许的退出码列表（例如 `grep` 无匹配时返回 1）。 */
  allowedExitCodes?: number[]
  /** 需要忽略大小写整行精确排除的提示行（避免误报）。 */
  informationalLines?: string[]
  /** 命中后明确归类为 `runner_failure`（而非沙箱拒绝）的特征词。 */
  fatalSignatures?: string[]
}

/** 沙箱包装后的可执行 argv 结构。 */
export interface ConfinedArgv {
  backend: 'seatbelt' | 'bwrap' | 'bypass'
  /** 真正启动的 argv 数组（`[executable, ...args]`）。 */
  argv: string[]
  /** 原始命令 argv，用于诊断与审计。 */
  originalArgv: string[]
  /** 生成的 macOS Seatbelt SBPL 策略文本（仅 seatbelt 后端）。 */
  sbplProfile?: string
  /** 生效策略快照。 */
  policy: SandboxPolicy
  /** 命中的沙箱拒绝签名（大小写不敏感子串匹配）。 */
  denialSignatures: string[]
  /** 优先于 denialSignatures 检查的运行器失败规则。 */
  runnerFailureRule?: RunnerFailureRule
}

/** 沙箱后端能力描述。 */
export interface SandboxBackendDescription {
  platform: NodeJS.Platform
  backend: 'seatbelt' | 'bwrap' | 'unavailable'
  binaryPath: string | null
  available: boolean
  reason?: string
}

/** `LocalSandboxProvider` 构造选项。 */
export interface LocalSandboxProviderOptions {
  /** 强制指定后端（测试时可在任意 OS 验证 seatbelt/bwrap 参数生成）。 */
  backend?: 'auto' | 'seatbelt' | 'bwrap' | 'unavailable'
  /** 自定义二进制探测函数（避免 CI 环境依赖真实 `sandbox-exec` / `bwrap`）。 */
  probeBinary?: (name: string) => string | null
  /** 默认附加的运行器失败规则。 */
  defaultRunnerFailureRule?: RunnerFailureRule
}

/** Seatbelt SBPL 字符串字面量转义（防注入）。 */
function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 构建真实的 macOS Seatbelt SBPL 策略文本。
 * 默认拒绝写入与网络（按 policy 放行），允许读取与基础进程执行。
 */
export function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
  ]

  for (const root of policy.readableRoots) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(root)}"))`)
  }

  for (const root of policy.writableRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`)
  }

  if (policy.allowNetwork) {
    lines.push('(allow network*)')
  } else {
    lines.push('(deny network*)')
  }

  return lines.join('\n')
}

/**
 * 构建真实的 macOS Seatbelt `sandbox-exec` 参数列表。
 */
export function buildSeatbeltArgv(
  binaryPath: string,
  argv: string[],
  policy: SandboxPolicy,
): { argv: string[]; sbplProfile: string } {
  const sbplProfile = buildSeatbeltProfile(policy)
  return {
    argv: [binaryPath, '-p', sbplProfile, ...argv],
    sbplProfile,
  }
}

/**
 * 构建真实的 Linux Bubblewrap (`bwrap`) 参数列表。
 * 使用 `--ro-bind` 挂载只读根目录、`--bind` 挂载可写根目录，并在禁网时注入 `--unshare-net`。
 */
export function buildBwrapArgv(binaryPath: string, argv: string[], policy: SandboxPolicy): string[] {
  const result: string[] = [
    binaryPath,
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
  ]

  if (!policy.allowNetwork) {
    result.push('--unshare-net')
  }

  for (const root of policy.readableRoots) {
    result.push('--ro-bind', root, root)
  }

  for (const root of policy.writableRoots) {
    result.push('--bind', root, root)
  }

  result.push('--proc', '/proc', '--dev', '/dev', '--', ...argv)
  return result
}

const DEFAULT_SEATBELT_DENIALS = [
  'sandbox_apply:',
  'operation not permitted',
  'deny(1) file-write',
  'deny(1) network',
]

const DEFAULT_BWRAP_DENIALS = [
  'bwrap:',
  'read-only file system',
  'operation not permitted',
  'permission denied',
  'network is unreachable',
]

/**
 * 本地沙箱提供者（`ctx.sandbox`）。
 * 严格遵循 fail-closed 原则：如果后端不可用，抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`。
 */
export class LocalSandboxProvider {
  private readonly forcedBackend: 'auto' | 'seatbelt' | 'bwrap' | 'unavailable'
  private readonly probeBinary: (name: string) => string | null
  private readonly defaultRunnerFailureRule?: RunnerFailureRule

  constructor(options: LocalSandboxProviderOptions = {}) {
    this.forcedBackend = options.backend ?? 'auto'
    this.probeBinary = options.probeBinary ?? defaultProbeBinary
    this.defaultRunnerFailureRule = options.defaultRunnerFailureRule
  }

  /** 描述当前平台与沙箱后端的探测状态。 */
  describe(): SandboxBackendDescription {
    if (this.forcedBackend === 'unavailable') {
      return {
        platform: process.platform,
        backend: 'unavailable',
        binaryPath: null,
        available: false,
        reason: '后端已被显式配置为 unavailable（fail-closed）',
      }
    }

    const target =
      this.forcedBackend === 'auto'
        ? process.platform === 'darwin'
          ? 'seatbelt'
          : process.platform === 'linux'
            ? 'bwrap'
            : 'unavailable'
        : this.forcedBackend

    if (target === 'seatbelt') {
      const bin = this.probeBinary('sandbox-exec')
      return bin
        ? { platform: process.platform, backend: 'seatbelt', binaryPath: bin, available: true }
        : {
            platform: process.platform,
            backend: 'unavailable',
            binaryPath: null,
            available: false,
            reason: '未找到 sandbox-exec 可执行文件',
          }
    }

    if (target === 'bwrap') {
      const bin = this.probeBinary('bwrap')
      return bin
        ? { platform: process.platform, backend: 'bwrap', binaryPath: bin, available: true }
        : {
            platform: process.platform,
            backend: 'unavailable',
            binaryPath: null,
            available: false,
            reason: '未找到 bwrap 可执行文件',
          }
    }

    return {
      platform: process.platform,
      backend: 'unavailable',
      binaryPath: null,
      available: false,
      reason: `当前平台 ${process.platform} 暂无支持的 OS 沙箱后端`,
    }
  }

  /**
   * 将原始命令 `argv` 约束到给定 `policy` 对应的沙箱后端中。
   * - 仅当 `policy.bypassSandbox === true` 时才允许直接透传。
   * - 其余情况下若后端不可用，必须抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`。
   */
  confine(
    argv: string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
    runnerFailureRule?: RunnerFailureRule,
  ): ConfinedArgv {
    if (signal?.aborted) {
      throw new Error('Sandbox confine aborted before launch')
    }
    if (argv.length === 0) {
      throw new Error('Sandbox confine requires non-empty argv')
    }

    const effectiveRule = runnerFailureRule ?? this.defaultRunnerFailureRule

    if (policy.bypassSandbox) {
      return {
        backend: 'bypass',
        argv: [...argv],
        originalArgv: [...argv],
        policy,
        denialSignatures: [],
        runnerFailureRule: effectiveRule,
      }
    }

    const desc = this.describe()
    if (!desc.available || !desc.binaryPath || desc.backend === 'unavailable') {
      throw new SandboxUnavailableError(
        `[SANDBOX_UNAVAILABLE] 无法在无沙箱保护下执行命令: ${desc.reason ?? 'backend unavailable'}`,
        desc.backend,
      )
    }

    if (desc.backend === 'seatbelt') {
      const built = buildSeatbeltArgv(desc.binaryPath, argv, policy)
      return {
        backend: 'seatbelt',
        argv: built.argv,
        originalArgv: [...argv],
        sbplProfile: built.sbplProfile,
        policy,
        denialSignatures: DEFAULT_SEATBELT_DENIALS,
        runnerFailureRule: effectiveRule,
      }
    }

    return {
      backend: 'bwrap',
      argv: buildBwrapArgv(desc.binaryPath, argv, policy),
      originalArgv: [...argv],
      policy,
      denialSignatures: DEFAULT_BWRAP_DENIALS,
      runnerFailureRule: effectiveRule,
    }
  }
}

function defaultProbeBinary(name: string): string | null {
  const candidates =
    name === 'sandbox-exec'
      ? ['/usr/bin/sandbox-exec']
      : ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']
  for (const p of candidates) {
    if (isExecutableFile(p)) return p
  }
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const p = path.join(dir, name)
    if (isExecutableFile(p)) return p
  }
  return null
}

/** 沙箱运行结果分类结果。 */
export interface SandboxRunClassification {
  kind: 'success' | 'runner_failure' | 'sandbox_denied' | 'command_error'
  matchedSignature?: string
  reason: string
  /** 经过 `informationalLines` 过滤后剩余的有效 stderr 行。 */
  filteredStderrLines: string[]
}

/**
 * Postmortem 0004 多证据沙箱运行结果分类器。
 *
 * 判定顺序（严格不可颠倒）：
 * 1. 先按忽略大小写整行精确匹配，排除 `runnerFailureRule.informationalLines`；
 * 2. 若 `exitCode === 0` 或命中 `runnerFailureRule.allowedExitCodes`，直接判定为 `'success'`；
 * 3. 在过滤后的 stderr 行中检查 `runnerFailureRule.fatalSignatures`，命中则判定为 `'runner_failure'`；
 * 4. 在过滤后的 stderr 行中检查 `confined.denialSignatures`，命中则判定为 `'sandbox_denied'`；
 * 5. 其余非零退出码归类为 `'command_error'`。
 */
export function classifySandboxRunResult(
  exitCode: number | null,
  stderr: string,
  confined: Pick<ConfinedArgv, 'denialSignatures' | 'runnerFailureRule'>,
): SandboxRunClassification {
  const rule = confined.runnerFailureRule
  const informationalSet = new Set(
    (rule?.informationalLines ?? []).map((line) => line.trim().toLowerCase()),
  )

  const filteredStderrLines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !informationalSet.has(line.toLowerCase()))

  // 规则 1：允许的退出码（含 0）优先级最高，避免无害 stderr 误触发拒绝分类。
  if (exitCode === 0) {
    return {
      kind: 'success',
      reason: '退出码为 0',
      filteredStderrLines,
    }
  }
  if (exitCode !== null && rule?.allowedExitCodes?.includes(exitCode)) {
    return {
      kind: 'success',
      reason: `退出码 ${exitCode} 位于 RunnerFailureRule.allowedExitCodes 白名单中`,
      filteredStderrLines,
    }
  }

  const normalizedLines = filteredStderrLines.map((line) => line.toLowerCase())

  // 规则 2：先匹配 RunnerFailureRule.fatalSignatures（工具/运行器自身故障）。
  for (const sig of rule?.fatalSignatures ?? []) {
    const lowerSig = sig.toLowerCase()
    if (normalizedLines.some((line) => line.includes(lowerSig))) {
      return {
        kind: 'runner_failure',
        matchedSignature: sig,
        reason: `命中 RunnerFailureRule.fatalSignatures: ${sig}`,
        filteredStderrLines,
      }
    }
  }

  // 规则 3：再匹配沙箱拒绝特征。
  for (const sig of confined.denialSignatures) {
    const lowerSig = sig.toLowerCase()
    if (normalizedLines.some((line) => line.includes(lowerSig))) {
      return {
        kind: 'sandbox_denied',
        matchedSignature: sig,
        reason: `命中沙箱拒绝特征: ${sig}`,
        filteredStderrLines,
      }
    }
  }

  // 规则 4：普通命令失败。
  return {
    kind: 'command_error',
    reason: `命令以非零退出码结束 (${String(exitCode)})，未命中运行器或沙箱拒绝特征`,
    filteredStderrLines,
  }
}
```

#### 文件 2/8：shell-and-terminals.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts`

```ts
/**
 * 阶段 10 核心模块 2：`ctx.shell` + 持久化 `ctx.terminals` + `ctx.jobs`
 *
 * 设计要点：
 * 1. **融合截止时间（Fused Deadline）与互斥首因**：
 *    `timeoutMs` 与外部 `AbortSignal` 竞争同一个 `firstCause` 槽位；
 *    `timedOut` 与 `aborted` 严格互斥（绝不同时为 `true`），彻底消除边界竞态。
 * 2. **独立输出字段**：
 *    `ShellRunResult` 将 `exitCode`、`signal`、`stdout`、`stderr`、`sandbox`
 *    各自独立建模，避免把 stderr 拼进 stdout 后丢失结构化诊断能力。
 * 3. **持久化交互终端所有权隔离（`TerminalSessionService`）**：
 *    每个终端绑定创建时的 `ownerAgentId`，其他 Agent 访问必须抛出 `OWNER_MISMATCH`。
 *    单次 `startSend()` 独占输入通道，并返回明确的 `TerminalWaitReason`。
 * 4. **统一后台任务表（`JobService`）**：
 *    用品牌类型 `JobId` 封装后台命令生命周期，提供 `start` / `read` / `list` / `stop`。
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import {
  LocalSubprocessService,
  type EnvPatch,
  type SubprocessHandle,
  type SubprocessOutputReader,
  type OutputReadChunk,
} from './subprocess-and-sandbox.ts'

/** 品牌类型：持久化终端会话 ID。 */
export type TerminalSessionId = string & { readonly __brand: 'TerminalSessionId' }

/** 品牌类型：后台任务 ID。 */
export type JobId = string & { readonly __brand: 'JobId' }

/** 创建强语义 `TerminalSessionId`。 */
export function asTerminalSessionId(raw: string): TerminalSessionId {
  return raw as TerminalSessionId
}

/** 创建强语义 `JobId`。 */
export function asJobId(raw: string): JobId {
  return raw as JobId
}

// ---------------------------------------------------------------------------
// LocalShellExecutor (ctx.shell)
// ---------------------------------------------------------------------------

/** Shell 执行请求。 */
export interface ShellExecRequest {
  /** 要执行的 Shell 命令字符串。 */
  command: string
  /** 工作目录（默认 `process.cwd()`）。 */
  cwd?: string
  /** 显式环境变量覆盖。 */
  env?: EnvPatch
  /** 托管 DSH 环境变量。 */
  dshEnv?: EnvPatch
  /** 指定 Shell 可执行文件路径，默认自动探测 `/bin/sh` 或 `/bin/bash`。 */
  shellPath?: string
  /** 超时毫秒数。 */
  timeoutMs?: number
  /** 外部取消信号。 */
  signal?: AbortSignal
  /** 内存输出窗口最大字节数。 */
  maxOutputWindowBytes?: number
  /** 可选 sandbox 信息标注（与 `ctx.sandbox` 协作时填入）。 */
  sandbox?: Partial<ShellSandboxInfo>
}

/** Shell 执行关联的沙箱摘要信息。 */
export interface ShellSandboxInfo {
  confined: boolean
  backend: 'seatbelt' | 'bwrap' | 'bypass' | 'none'
  mode: string
  denied: boolean
}

/** `LocalShellExecutor.resolve()` 生成的标准化执行规格。 */
export interface ShellExecSpec {
  shellPath: string
  args: string[]
  command: string
  cwd: string
  env?: EnvPatch
  dshEnv?: EnvPatch
  timeoutMs: number
  sandbox: ShellSandboxInfo
}

/** 前台 Shell 执行结果。 */
export interface ShellRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  stdoutLossy: boolean
  stderrLossy: boolean
  timedOut: boolean
  aborted: boolean
  durationMs: number
  sandbox: ShellSandboxInfo
}

/** 后台 Shell 执行句柄。 */
export interface ShellBackgroundHandle {
  readonly spec: ShellExecSpec
  readonly subprocess: SubprocessHandle
  readonly startedAt: number
  readStdout(fromByte?: number): OutputReadChunk
  readStderr(fromByte?: number): OutputReadChunk
  stop(signal?: NodeJS.Signals): boolean
  waitForExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
}

/**
 * 融合 `timeoutMs` 与外部 `AbortSignal` 的首因裁决控制器。
 * 保证 `timedOut` 与 `aborted` 在任何竞态下都严格互斥。
 */
function createFusedDeadline(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  onTrigger: (cause: 'timeout' | 'abort') => void,
): {
  getCause: () => 'none' | 'timeout' | 'abort'
  dispose: () => void
} {
  let cause: 'none' | 'timeout' | 'abort' = 'none'
  let timer: ReturnType<typeof setTimeout> | undefined

  const trigger = (nextCause: 'timeout' | 'abort'): void => {
    if (cause !== 'none') return
    cause = nextCause
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    onTrigger(nextCause)
  }

  const onAbort = (): void => trigger('abort')

  // 若外部 signal 在启动前已处于 aborted 状态，立即锁定 abort 为唯一首因。
  if (externalSignal?.aborted) {
    trigger('abort')
  } else {
    if (externalSignal) {
      externalSignal.addEventListener('abort', onAbort, { once: true })
    }
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => trigger('timeout'), timeoutMs)
      timer.unref?.()
    }
  }

  return {
    getCause: () => cause,
    dispose: () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      externalSignal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * 本地 Shell 执行器（`ctx.shell`）。
 */
export class LocalShellExecutor {
  private readonly subprocess: LocalSubprocessService
  private readonly defaultTimeoutMs: number

  constructor(subprocess = new LocalSubprocessService(), options?: { defaultTimeoutMs?: number }) {
    this.subprocess = subprocess
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 30_000
  }

  /** 将用户请求标准化为可审计、可执行的 `ShellExecSpec`。 */
  resolve(request: ShellExecRequest): ShellExecSpec {
    const shellPath = request.shellPath ?? pickDefaultShell()
    const cwd = request.cwd ?? process.cwd()
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs

    return {
      shellPath,
      args: ['-c', request.command],
      command: request.command,
      cwd,
      env: request.env,
      dshEnv: request.dshEnv,
      timeoutMs,
      sandbox: {
        confined: request.sandbox?.confined ?? false,
        backend: request.sandbox?.backend ?? 'none',
        mode: request.sandbox?.mode ?? 'default',
        denied: request.sandbox?.denied ?? false,
      },
    }
  }

  /** 前台执行 Shell 命令，等待退出并返回结构化结果（`timedOut` 与 `aborted` 严格互斥）。 */
  async run(request: ShellExecRequest): Promise<ShellRunResult> {
    const spec = this.resolve(request)
    const startedAt = Date.now()

    // 若启动前已经被 abort，直接返回 aborted=true, timedOut=false，避免无谓拉起子进程。
    if (request.signal?.aborted) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        stdoutLossy: false,
        stderrLossy: false,
        timedOut: false,
        aborted: true,
        durationMs: Date.now() - startedAt,
        sandbox: spec.sandbox,
      }
    }

    const handle = this.subprocess.spawn({
      command: spec.shellPath,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
      dshEnv: spec.dshEnv,
      maxOutputWindowBytes: request.maxOutputWindowBytes,
    })

    const deadline = createFusedDeadline(spec.timeoutMs, request.signal, () => {
      handle.terminate('SIGTERM')
    })

    try {
      const exit = await handle.waitForExit()
      const cause = deadline.getCause()
      const stdoutChunk = handle.stdout.readFrom(0)
      const stderrChunk = handle.stderr.readFrom(0)

      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        stdout: stdoutChunk.text,
        stderr: stderrChunk.text,
        stdoutLossy: stdoutChunk.lossy,
        stderrLossy: stderrChunk.lossy,
        timedOut: cause === 'timeout',
        aborted: cause === 'abort',
        durationMs: Date.now() - startedAt,
        sandbox: spec.sandbox,
      }
    } finally {
      deadline.dispose()
    }
  }

  /** 后台启动 Shell 命令并立即返回句柄，支持增量偏移量读取与随时停止。 */
  start(request: ShellExecRequest): ShellBackgroundHandle {
    const spec = this.resolve(request)
    const startedAt = Date.now()
    const subprocess = this.subprocess.spawn({
      command: spec.shellPath,
      args: spec.args,
      cwd: spec.cwd,
      env: spec.env,
      dshEnv: spec.dshEnv,
      maxOutputWindowBytes: request.maxOutputWindowBytes,
    })

    return {
      spec,
      subprocess,
      startedAt,
      readStdout: (fromByte = 0) => subprocess.stdout.readFrom(fromByte),
      readStderr: (fromByte = 0) => subprocess.stderr.readFrom(fromByte),
      stop: (signal = 'SIGTERM') => subprocess.terminate(signal),
      waitForExit: async () => {
        const res = await subprocess.waitForExit()
        return { exitCode: res.exitCode, signal: res.signal }
      },
    }
  }
}

function pickDefaultShell(): string {
  if (fs.existsSync('/bin/bash')) return '/bin/bash'
  if (fs.existsSync('/bin/sh')) return '/bin/sh'
  return process.env.SHELL ?? '/bin/sh'
}

// ---------------------------------------------------------------------------
// TerminalSessionService (ctx.terminals)
// ---------------------------------------------------------------------------

/** 终端 `startSend()` 结束等待的原因。 */
export type TerminalWaitReason = 'stdin_read' | 'inferred_idle' | 'timeout' | 'session_exit'

/** 终端服务强类型错误。 */
export class TerminalError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'OWNER_MISMATCH' | 'SESSION_BUSY' | 'SESSION_EXITED',
    message: string,
  ) {
    super(message)
    this.name = 'TerminalError'
  }
}

/** `TerminalSessionService.create()` 选项。 */
export interface CreateTerminalOptions {
  /** 拥有该终端会话的精确 Agent ID。 */
  ownerAgentId: string
  /** 可选自定义终端 ID。 */
  id?: string
  /** 启动的命令（默认交互式 `/bin/sh`）。 */
  command?: string
  args?: string[]
  cwd?: string
  env?: EnvPatch
  /** 有界滚动缓冲区大小（字符/字节估算，默认 128 KiB）。 */
  maxScrollbackBytes?: number
}

/** `startSend()` 返回结果。 */
export interface TerminalSendResult {
  terminalId: TerminalSessionId
  waitReason: TerminalWaitReason
  output: string
  fromByte: number
  nextByte: number
  lossy: boolean
  exited: boolean
  exitCode: number | null
}

/** 终端滚动缓冲区读出结果。 */
export interface TerminalReadPage {
  terminalId: TerminalSessionId
  text: string
  fromByte: number
  nextByte: number
  totalBytes: number
  windowStart: number
  lossy: boolean
  hasMore: boolean
  exited: boolean
}

interface TerminalSessionEntry {
  id: TerminalSessionId
  ownerAgentId: string
  handle: SubprocessHandle
  stdout: SubprocessOutputReader
  stderr: SubprocessOutputReader
  sending: boolean
  exited: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

/**
 * 持久化交互终端会话服务（`ctx.terminals`）。
 *
 * 强制安全不变量：
 * - 精确 Agent 所有权授权：任何 `startSend` / `read` / `signal` / `kill`
 *   都必须校验 `ownerAgentId === session.ownerAgentId`。
 * - 独占发送：同一个终端同一时刻只允许一个 `startSend()` 处于活跃状态。
 * - 自动清理：当 owner Agent 销毁时调用 `disposeOwner(ownerAgentId)` 终止全部关联终端。
 */
export class TerminalSessionService {
  private readonly subprocess: LocalSubprocessService
  private readonly sessions = new Map<TerminalSessionId, TerminalSessionEntry>()

  constructor(subprocess = new LocalSubprocessService()) {
    this.subprocess = subprocess
  }

  /** 创建并启动一个新的持久化终端会话。 */
  create(options: CreateTerminalOptions): TerminalSessionId {
    const id = asTerminalSessionId(options.id ?? `term-${randomUUID().slice(0, 8)}`)
    const shell = options.command ?? pickDefaultShell()
    const handle = this.subprocess.spawn({
      command: shell,
      args: options.args ?? [],
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
      keepStdinOpen: true,
      maxOutputWindowBytes: options.maxScrollbackBytes ?? 128 * 1024,
    })

    const entry: TerminalSessionEntry = {
      id,
      ownerAgentId: options.ownerAgentId,
      handle,
      stdout: handle.stdout,
      stderr: handle.stderr,
      sending: false,
      exited: false,
      exitCode: null,
      signal: null,
    }

    this.sessions.set(id, entry)
    void handle.waitForExit().then((res) => {
      entry.exited = true
      entry.exitCode = res.exitCode
      entry.signal = res.signal
    })

    return id
  }

  private getAuthorized(id: TerminalSessionId, ownerAgentId: string): TerminalSessionEntry {
    const entry = this.sessions.get(id)
    if (!entry) {
      throw new TerminalError('NOT_FOUND', `终端会话不存在: ${id}`)
    }
    if (entry.ownerAgentId !== ownerAgentId) {
      throw new TerminalError(
        'OWNER_MISMATCH',
        `拒绝访问终端 ${id}: 请求方 ${ownerAgentId} 不是所有者 ${entry.ownerAgentId}`,
      )
    }
    return entry
  }

  /**
   * 独占发送输入到终端，并在满足以下任一条件时结束等待：
   * - `'stdin_read'`：检测到输出末尾包含交互式提示符（如 `$ ` / `> ` / `? ` / `: `）。
   * - `'inferred_idle'`：输出静默超过 `idleMs`。
   * - `'timeout'`：总等待时间超过 `timeoutMs`。
   * - `'session_exit'`：子进程已退出。
   */
  async startSend(
    id: TerminalSessionId,
    ownerAgentId: string,
    input: string,
    options?: {
      idleMs?: number
      timeoutMs?: number
      promptPattern?: RegExp
    },
  ): Promise<TerminalSendResult> {
    const entry = this.getAuthorized(id, ownerAgentId)
    if (entry.exited) {
      throw new TerminalError('SESSION_EXITED', `终端会话已退出: ${id}`)
    }
    if (entry.sending) {
      throw new TerminalError('SESSION_BUSY', `终端会话正在处理上一个 startSend 请求: ${id}`)
    }

    entry.sending = true
    const fromByte = entry.stdout.totalBytes
    const idleMs = options?.idleMs ?? 120
    const timeoutMs = options?.timeoutMs ?? 5_000
    const promptPattern = options?.promptPattern ?? /(?:[$#>:]\s*)$/

    try {
      const ok = entry.handle.writeStdin(input)
      if (!ok && entry.exited) {
        return {
          terminalId: id,
          waitReason: 'session_exit',
          output: '',
          fromByte,
          nextByte: entry.stdout.totalBytes,
          lossy: false,
          exited: true,
          exitCode: entry.exitCode,
        }
      }

      const startedAt = Date.now()
      let lastSeenBytes = fromByte
      let lastChangeAt = startedAt
      let waitReason: TerminalWaitReason = 'timeout'

      while (true) {
        await sleep(15)
        const now = Date.now()
        const chunk = entry.stdout.readFrom(fromByte)

        if (entry.exited) {
          waitReason = 'session_exit'
          break
        }
        if (chunk.totalBytes !== lastSeenBytes) {
          lastSeenBytes = chunk.totalBytes
          lastChangeAt = now
          if (promptPattern.test(chunk.text)) {
            waitReason = 'stdin_read'
            break
          }
        } else if (now - lastChangeAt >= idleMs && chunk.totalBytes > fromByte) {
          waitReason = 'inferred_idle'
          break
        }

        if (now - startedAt >= timeoutMs) {
          waitReason = 'timeout'
          break
        }
      }

      const finalChunk = entry.stdout.readFrom(fromByte)
      return {
        terminalId: id,
        waitReason,
        output: finalChunk.text,
        fromByte,
        nextByte: finalChunk.nextByte,
        lossy: finalChunk.lossy,
        exited: entry.exited,
        exitCode: entry.exitCode,
      }
    } finally {
      entry.sending = false
    }
  }

  /** 分页读取终端的有界滚动缓冲区。 */
  read(id: TerminalSessionId, ownerAgentId: string, fromByte = 0, limitBytes = 4096): TerminalReadPage {
    const entry = this.getAuthorized(id, ownerAgentId)
    const chunk = entry.stdout.readFrom(fromByte)
    const limited = chunk.data.subarray(0, Math.max(0, limitBytes))
    const effectiveStart = Math.max(fromByte, chunk.windowStart)
    const nextByte = effectiveStart + limited.length

    return {
      terminalId: id,
      text: limited.toString('utf8'),
      fromByte: Math.max(0, fromByte),
      nextByte,
      totalBytes: chunk.totalBytes,
      windowStart: chunk.windowStart,
      lossy: chunk.lossy,
      hasMore: nextByte < chunk.totalBytes,
      exited: entry.exited,
    }
  }

  /** 向终端进程发送 POSIX 信号。 */
  signal(id: TerminalSessionId, ownerAgentId: string, sig: NodeJS.Signals): boolean {
    const entry = this.getAuthorized(id, ownerAgentId)
    return entry.handle.terminate(sig)
  }

  /** 强杀终端会话并从注册表中移除。 */
  kill(id: TerminalSessionId, ownerAgentId: string): boolean {
    const entry = this.getAuthorized(id, ownerAgentId)
    const killed = entry.handle.terminate('SIGKILL')
    entry.exited = true
    this.sessions.delete(id)
    return killed
  }

  /** 自动清理指定 Agent 名下的全部终端会话。 */
  disposeOwner(ownerAgentId: string): number {
    let count = 0
    for (const [id, entry] of [...this.sessions.entries()]) {
      if (entry.ownerAgentId === ownerAgentId) {
        entry.handle.terminate('SIGKILL')
        entry.exited = true
        this.sessions.delete(id)
        count += 1
      }
    }
    return count
  }

  /** 列出指定 owner 的活跃终端 ID。 */
  listByOwner(ownerAgentId: string): TerminalSessionId[] {
    const out: TerminalSessionId[] = []
    for (const entry of this.sessions.values()) {
      if (entry.ownerAgentId === ownerAgentId) out.push(entry.id)
    }
    return out
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

// ---------------------------------------------------------------------------
// JobService (ctx.jobs)
// ---------------------------------------------------------------------------

/** 后台任务快照。 */
export interface JobSnapshot {
  id: JobId
  command: string
  status: 'running' | 'exited' | 'stopped'
  exitCode: number | null
  signal: NodeJS.Signals | null
  startedAt: number
  endedAt?: number
}

/** `JobService.read()` 输出结果。 */
export interface JobReadResult {
  snapshot: JobSnapshot
  stdout: OutputReadChunk
  stderr: OutputReadChunk
}

interface JobEntry {
  id: JobId
  handle: ShellBackgroundHandle
  status: 'running' | 'exited' | 'stopped'
  exitCode: number | null
  signal: NodeJS.Signals | null
  endedAt?: number
}

/**
 * 后台作业管理服务（`ctx.jobs`）。
 */
export class JobService {
  private readonly shell: LocalShellExecutor
  private readonly jobs = new Map<JobId, JobEntry>()

  constructor(shell = new LocalShellExecutor()) {
    this.shell = shell
  }

  /** 启动一个新的后台作业并返回强类型 `JobId`。 */
  start(request: ShellExecRequest): JobId {
    const id = asJobId(`job-${randomUUID().slice(0, 8)}`)
    const handle = this.shell.start(request)
    const entry: JobEntry = {
      id,
      handle,
      status: 'running',
      exitCode: null,
      signal: null,
    }
    this.jobs.set(id, entry)

    void handle.waitForExit().then((res) => {
      entry.exitCode = res.exitCode
      entry.signal = res.signal
      entry.endedAt = Date.now()
      if (entry.status === 'running') {
        entry.status = 'exited'
      }
    })

    return id
  }

  /** 从指定字节偏移量非消费式读取作业的 stdout/stderr 与状态快照。 */
  read(jobId: JobId, stdoutFromByte = 0, stderrFromByte = 0): JobReadResult {
    const entry = this.jobs.get(jobId)
    if (!entry) {
      throw new Error(`后台作业不存在: ${jobId}`)
    }
    return {
      snapshot: this.toSnapshot(entry),
      stdout: entry.handle.readStdout(stdoutFromByte),
      stderr: entry.handle.readStderr(stderrFromByte),
    }
  }

  /** 列出全部或指定状态的后台作业快照。 */
  list(filter?: { status?: JobSnapshot['status'] }): JobSnapshot[] {
    const out: JobSnapshot[] = []
    for (const entry of this.jobs.values()) {
      if (filter?.status && entry.status !== filter.status) continue
      out.push(this.toSnapshot(entry))
    }
    return out
  }

  /** 请求停止指定后台作业。 */
  stop(jobId: JobId, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    const entry = this.jobs.get(jobId)
    if (!entry) {
      throw new Error(`后台作业不存在: ${jobId}`)
    }
    const stopped = entry.handle.stop(signal)
    if (stopped || entry.status === 'running') {
      entry.status = 'stopped'
      entry.endedAt = Date.now()
    }
    return stopped
  }

  private toSnapshot(entry: JobEntry): JobSnapshot {
    return {
      id: entry.id,
      command: entry.handle.spec.command,
      status: entry.status,
      exitCode: entry.exitCode,
      signal: entry.signal,
      startedAt: entry.handle.startedAt,
      endedAt: entry.endedAt,
    }
  }
}
```

#### 文件 3/8：lsp-and-attachments.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts`

```ts
/**
 * 阶段 10 核心模块 3：`ctx.lsp`（真实 `ts.createLanguageService`） + `ctx.attachments`
 *
 * 设计亮点：
 * 1. **原子化 LSP 提供者注册（`LspService`）**：
 *    同时占用 `provider.id` 与全部规范化后的小写带点扩展名（如 `.ts`、`.tsx`）。
 *    任何一项冲突都会抛出 `LspError('LSP_CONFLICT')`，并且绝不留下半注册状态。
 * 2. **封闭 4 操作联合类型**：
 *    `'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'`，
 *    并提供 0-based UTF-16 ↔ 1-based 工具行列号无损互转辅助函数。
 * 3. **零服务器真实 TypeScript Compiler API 后端（`TypeScriptCompilerLspProvider`）**：
 *    直接复用工作区已安装的 `typescript` 编译器，通过轻量虚拟 `LanguageServiceHost`
 *    提供毫秒级的真实 AST/类型检查语义查询与实时诊断，无需启动独立 LSP 子进程。
 * 4. **内容寻址附件仓库与二进制魔数校验（`LocalAttachmentStore`）**：
 *    落盘路径固定为 `<root>/attachments/v1/sha256-<hex>`；
 *    解析真实 PNG (IHDR)、GIF (header)、JPEG (SOF)、WEBP (RIFF) 字节头提取宽高，
 *    拒绝伪造/不匹配的 MIME 或超尺寸图片。
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'

// ---------------------------------------------------------------------------
// LSP Service (ctx.lsp)
// ---------------------------------------------------------------------------

/** 封闭的 4 类 LSP 导航/查询操作。 */
export type LspOperation = 'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'

/** 1-based 工具层坐标（面向 LLM 与人类）。 */
export interface ToolCursorPosition {
  /** 从 1 开始的行号。 */
  line: number
  /** 从 1 开始的 UTF-16 列号。 */
  character: number
}

/** 0-based UTF-16 协议层坐标（面向 LSP 与编译器）。 */
export interface LspZeroBasedPosition {
  /** 从 0 开始的行号。 */
  line: number
  /** 从 0 开始的 UTF-16 列号。 */
  character: number
}

/** 1-based 工具坐标 → 0-based UTF-16 协议坐标。 */
export function toZeroBasedPosition(pos: ToolCursorPosition): LspZeroBasedPosition {
  return {
    line: Math.max(0, pos.line - 1),
    character: Math.max(0, pos.character - 1),
  }
}

/** 0-based UTF-16 协议坐标 → 1-based 工具坐标。 */
export function toOneBasedPosition(pos: LspZeroBasedPosition): ToolCursorPosition {
  return {
    line: Math.max(1, pos.line + 1),
    character: Math.max(1, pos.character + 1),
  }
}

/** LSP 诊断条目。 */
export interface LspDiagnostic {
  filePath: string
  line: number
  character: number
  severity: 'error' | 'warning' | 'info'
  code: number
  message: string
}

/** LSP 位置条目（1-based 工具坐标）。 */
export interface LspLocation {
  filePath: string
  line: number
  character: number
  endLine: number
  endCharacter: number
  preview?: string
}

/** LSP 查询请求。 */
export interface LspRequest {
  filePath: string
  position: ToolCursorPosition
}

/** LSP 提供者接口。 */
export interface LspProvider {
  readonly id: string
  /** 支持的文件扩展名（将自动规范化为小写且带前导 `.`）。 */
  readonly extensions: string[]
  execute(operation: LspOperation, request: LspRequest): Promise<unknown> | unknown
  getDiagnostics?(filePath: string): Promise<LspDiagnostic[]> | LspDiagnostic[]
}

/** LSP 强类型错误。 */
export class LspError extends Error {
  constructor(
    public readonly code: 'LSP_CONFLICT' | 'LSP_UNAVAILABLE' | 'LSP_INVALID_REQUEST',
    message: string,
  ) {
    super(message)
    this.name = 'LSP_ERROR'
  }
}

function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase()
  if (!trimmed) {
    throw new LspError('LSP_INVALID_REQUEST', 'LSP 扩展名不能为空')
  }
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`
}

/**
 * LSP 能力注册表与路由服务（`ctx.lsp`）。
 */
export class LspService {
  private readonly providersById = new Map<string, LspProvider>()
  private readonly providersByExt = new Map<string, LspProvider>()

  /**
   * 原子化注册 LSP 提供者：
   * 先完整校验 `id` 与所有扩展名是否冲突，全部通过后才一次性写入两个索引。
   */
  registerProvider(provider: LspProvider): void {
    const normalizedExts = [...new Set(provider.extensions.map(normalizeExtension))]
    if (normalizedExts.length === 0) {
      throw new LspError('LSP_INVALID_REQUEST', `LSP 提供者 ${provider.id} 至少需要声明一个扩展名`)
    }

    // 第一阶段：原子冲突检查（不修改任何内部状态）。
    if (this.providersById.has(provider.id)) {
      throw new LspError('LSP_CONFLICT', `LSP 提供者 ID 已存在: ${provider.id}`)
    }
    for (const ext of normalizedExts) {
      const existing = this.providersByExt.get(ext)
      if (existing) {
        throw new LspError(
          'LSP_CONFLICT',
          `LSP 扩展名 ${ext} 已被提供者 ${existing.id} 占用，拒绝 ${provider.id} 注册`,
        )
      }
    }

    // 第二阶段：全部通过，一次性提交注册。
    this.providersById.set(provider.id, provider)
    for (const ext of normalizedExts) {
      this.providersByExt.set(ext, provider)
    }
  }

  /** 按文件路径后缀解析对应提供者；不存在时抛出 `LspError('LSP_UNAVAILABLE')`。 */
  resolveProvider(filePath: string): LspProvider {
    const ext = path.extname(filePath).toLowerCase()
    const provider = this.providersByExt.get(ext)
    if (!provider) {
      throw new LspError('LSP_UNAVAILABLE', `未找到扩展名 ${ext || '(无)'} 对应的 LSP 提供者: ${filePath}`)
    }
    return provider
  }

  /** 执行封闭 4 操作之一。 */
  async execute<T = unknown>(operation: LspOperation, request: LspRequest): Promise<T> {
    const provider = this.resolveProvider(request.filePath)
    return (await provider.execute(operation, request)) as T
  }

  /** 获取指定文件的实时诊断结果。 */
  async getDiagnostics(filePath: string): Promise<LspDiagnostic[]> {
    const provider = this.resolveProvider(filePath)
    if (!provider.getDiagnostics) return []
    return await provider.getDiagnostics(filePath)
  }

  /** 列出已注册提供者及其接管的扩展名。 */
  listProviders(): Array<{ id: string; extensions: string[] }> {
    return [...this.providersById.values()].map((p) => ({
      id: p.id,
      extensions: [...new Set(p.extensions.map(normalizeExtension))],
    }))
  }
}

// ---------------------------------------------------------------------------
// TypeScript Compiler API Backend (zero-server ts.createLanguageService)
// ---------------------------------------------------------------------------

/** 最小虚拟 lib 声明：确保不加载数百 KB 标准库也能在 < 100ms 内完成类型诊断。 */
const MINIMAL_LIB_NAME = '__dsh_minimal_lib.d.ts'
const MINIMAL_LIB_SOURCE = `
interface Boolean {}
interface Function {}
interface Number {}
interface Object {}
interface RegExp {}
interface String { readonly length: number; }
interface Array<T> { readonly length: number; [n: number]: T; }
interface Promise<T> {}
interface Console { log(...args: any[]): void; }
declare var console: Console;
`

/**
 * 基于真实 `ts.createLanguageService` 的零服务器 TypeScript LSP 后端。
 * 支持实时内存编辑同步（`updateFile`）以及真实的 `goToDefinition`、`findReferences`、
 * `goToImplementation`、`hover` 与 `getDiagnostics`。
 */
export class TypeScriptCompilerLspProvider implements LspProvider {
  public readonly id = 'typescript-compiler-api'
  public readonly extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']

  private readonly files = new Map<string, { content: string; version: number }>()
  private readonly languageService: ts.LanguageService

  constructor(initialFiles: Record<string, string> = {}) {
    this.files.set(MINIMAL_LIB_NAME, { content: MINIMAL_LIB_SOURCE, version: 1 })
    for (const [filePath, content] of Object.entries(initialFiles)) {
      this.files.set(path.resolve(filePath), { content, version: 1 })
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.files.keys()],
      getScriptVersion: (fileName) => {
        const entry = this.files.get(fileName) ?? this.files.get(path.resolve(fileName))
        return entry ? String(entry.version) : '0'
      },
      getScriptSnapshot: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        const entry = this.files.get(resolved)
        if (entry) {
          return ts.ScriptSnapshot.fromString(entry.content)
        }
        if (fs.existsSync(resolved)) {
          const content = fs.readFileSync(resolved, 'utf8')
          this.files.set(resolved, { content, version: 1 })
          return ts.ScriptSnapshot.fromString(content)
        }
        return undefined
      },
      getCurrentDirectory: () => process.cwd(),
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        noLib: true,
        allowJs: true,
      }),
      getDefaultLibFileName: () => MINIMAL_LIB_NAME,
      fileExists: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        return this.files.has(resolved) || fs.existsSync(resolved)
      },
      readFile: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        const entry = this.files.get(resolved)
        if (entry) return entry.content
        return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined
      },
    }

    this.languageService = ts.createLanguageService(host)
  }

  /** 更新（或新增）内存中的虚拟文件内容，并递增版本号触发实时诊断刷新。 */
  updateFile(filePath: string, content: string): string {
    const resolved = path.resolve(filePath)
    const prev = this.files.get(resolved)
    this.files.set(resolved, { content, version: (prev?.version ?? 0) + 1 })
    return resolved
  }

  /** 读取内存中的文件内容。 */
  getFile(filePath: string): string | undefined {
    return this.files.get(path.resolve(filePath))?.content
  }

  /** 释放 LanguageService 内部资源。 */
  dispose(): void {
    this.languageService.dispose()
  }

  execute(operation: LspOperation, request: LspRequest): LspLocation[] | { contents: string } | null {
    const resolved = path.resolve(request.filePath)
    this.ensureLoaded(resolved)
    const sourceFile = this.getSourceFile(resolved)
    const zeroPos = toZeroBasedPosition(request.position)
    const offset = sourceFile.getPositionOfLineAndCharacter(zeroPos.line, zeroPos.character)

    switch (operation) {
      case 'goToDefinition': {
        const defs = this.languageService.getDefinitionAtPosition(resolved, offset) ?? []
        return defs.map((d) => this.textSpanToLocation(d.fileName, d.textSpan))
      }
      case 'findReferences': {
        const refs = this.languageService.findReferences(resolved, offset) ?? []
        const out: LspLocation[] = []
        for (const group of refs) {
          for (const ref of group.references) {
            out.push(this.textSpanToLocation(ref.fileName, ref.textSpan))
          }
        }
        return out
      }
      case 'goToImplementation': {
        const impls = this.languageService.getImplementationAtPosition(resolved, offset) ?? []
        return impls.map((impl) => this.textSpanToLocation(impl.fileName, impl.textSpan))
      }
      case 'hover': {
        const info = this.languageService.getQuickInfoAtPosition(resolved, offset)
        if (!info) return null
        const display = ts.displayPartsToString(info.displayParts)
        const doc = ts.displayPartsToString(info.documentation)
        return { contents: doc ? `${display}\n\n${doc}` : display }
      }
    }
  }

  /** 获取指定文件的语法与语义诊断列表（实时反映 `updateFile` 后的内容）。 */
  getDiagnostics(filePath: string): LspDiagnostic[] {
    const resolved = path.resolve(filePath)
    this.ensureLoaded(resolved)
    const syntax = this.languageService.getSyntacticDiagnostics(resolved)
    const semantic = this.languageService.getSemanticDiagnostics(resolved)
    const all = [...syntax, ...semantic]

    return all.map((diag) => {
      const start = diag.start ?? 0
      const sf = diag.file ?? this.getSourceFile(resolved)
      const zeroPos = sf.getLineAndCharacterOfPosition(start)
      const onePos = toOneBasedPosition(zeroPos)
      return {
        filePath: resolved,
        line: onePos.line,
        character: onePos.character,
        severity:
          diag.category === ts.DiagnosticCategory.Error
            ? 'error'
            : diag.category === ts.DiagnosticCategory.Warning
              ? 'warning'
              : 'info',
        code: diag.code,
        message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
      }
    })
  }

  private ensureLoaded(resolved: string): void {
    if (!this.files.has(resolved) && fs.existsSync(resolved)) {
      this.files.set(resolved, { content: fs.readFileSync(resolved, 'utf8'), version: 1 })
    }
    if (!this.files.has(resolved)) {
      throw new LspError('LSP_INVALID_REQUEST', `文件不存在且未加载到 LSP: ${resolved}`)
    }
  }

  private getSourceFile(resolved: string): ts.SourceFile {
    const program = this.languageService.getProgram()
    const sf = program?.getSourceFile(resolved)
    if (!sf) {
      throw new LspError('LSP_INVALID_REQUEST', `无法获取 TypeScript SourceFile: ${resolved}`)
    }
    return sf
  }

  private textSpanToLocation(fileName: string, span: ts.TextSpan): LspLocation {
    const resolved = path.resolve(fileName)
    const sf = this.getSourceFile(resolved)
    const startZero = sf.getLineAndCharacterOfPosition(span.start)
    const endZero = sf.getLineAndCharacterOfPosition(span.start + span.length)
    const startOne = toOneBasedPosition(startZero)
    const endOne = toOneBasedPosition(endZero)
    const text = this.files.get(resolved)?.content ?? ''
    const preview = text.slice(span.start, span.start + Math.min(span.length, 60))

    return {
      filePath: resolved,
      line: startOne.line,
      character: startOne.character,
      endLine: endOne.line,
      endCharacter: endOne.character,
      preview,
    }
  }
}

// ---------------------------------------------------------------------------
// LocalAttachmentStore (ctx.attachments)
// ---------------------------------------------------------------------------

/** 附件校验异常。 */
export class AttachmentError extends Error {
  constructor(
    public readonly code: 'INVALID_IMAGE' | 'MIME_MISMATCH' | 'TOO_LARGE' | 'NOT_FOUND',
    message: string,
  ) {
    super(message)
    this.name = 'AttachmentError'
  }
}

/** 从二进制魔数头解析出的图片元信息。 */
export interface ParsedImageHeader {
  mime: 'image/png' | 'image/gif' | 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

/** 不可变图片附件引用。 */
export interface ImageAttachmentRef {
  kind: 'image'
  digest: `sha256-${string}`
  mime: ParsedImageHeader['mime']
  bytes: number
  width: number
  height: number
  path: string
}

/** 不可变普通文件附件引用。 */
export interface FileAttachmentRef {
  kind: 'file'
  digest: `sha256-${string}`
  mime: string
  bytes: number
  name?: string
  path: string
}

/** 原始 Prompt 内容输入片段。 */
export type RawPromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mime: string }
  | { type: 'file'; data: Buffer; mime: string; name?: string }

/** 准入后的不可变 Prompt 内容片段。 */
export type AdmittedPromptPart =
  | { type: 'text'; text: string }
  | { type: 'image_ref'; ref: ImageAttachmentRef }
  | { type: 'file_ref'; ref: FileAttachmentRef }

/**
 * 解析真实二进制魔数头（不信任扩展名或客户端声明的 MIME），支持：
 * - PNG (`89 50 4E 47 0D 0A 1A 0A` + IHDR 大端宽高)
 * - GIF (`GIF87a` / `GIF89a` 小端宽高)
 * - JPEG (`FF D8 FF` + SOF0/SOF1/SOF2 大端宽高)
 * - WEBP (`RIFF....WEBP` + VP8X/VP8L/VP8 尺寸)
 */
export function parseImageHeader(buffer: Buffer): ParsedImageHeader | null {
  if (buffer.length < 10) return null

  // 1. PNG: 8 字节签名 + 4 字节长度 + "IHDR" + 4 字节宽 + 4 字节高（大端）
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a &&
    buffer.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    if (width > 0 && height > 0) return { mime: 'image/png', width, height }
    return null
  }

  // 2. GIF: GIF87a / GIF89a + 小端 uint16 宽/高
  if (buffer.length >= 10) {
    const sig = buffer.toString('ascii', 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = buffer.readUInt16LE(6)
      const height = buffer.readUInt16LE(8)
      if (width > 0 && height > 0) return { mime: 'image/gif', width, height }
      return null
    }
  }

  // 3. JPEG: FF D8 FF，扫描 SOF0/SOF1/SOF2 标记段读取大端 uint16 高/宽
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1]
      if (marker === undefined) break
      // 跳过填充字节 0xFF
      if (marker === 0xff) {
        offset += 1
        continue
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      if (offset + 4 >= buffer.length) break
      const segLen = buffer.readUInt16BE(offset + 2)
      if (segLen < 2) break
      // SOF0(0xC0) / SOF1(0xC1) / SOF2(0xC2)
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 9 <= buffer.length) {
          const height = buffer.readUInt16BE(offset + 5)
          const width = buffer.readUInt16BE(offset + 7)
          if (width > 0 && height > 0) return { mime: 'image/jpeg', width, height }
        }
        return null
      }
      offset += 2 + segLen
    }
    return null
  }

  // 4. WEBP: "RIFF" + uint32 size + "WEBP" + VP8X/VP8L/VP8 chunk
  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunkType = buffer.toString('ascii', 12, 16)
    if (chunkType === 'VP8X' && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3)
      const height = 1 + buffer.readUIntLE(27, 3)
      return { mime: 'image/webp', width, height }
    }
    if (chunkType === 'VP8L' && buffer.length >= 25) {
      const b0 = buffer[21] ?? 0
      const b1 = buffer[22] ?? 0
      const b2 = buffer[23] ?? 0
      const b3 = buffer[24] ?? 0
      const width = 1 + (((b1 & 0x3f) << 8) | b0)
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      return { mime: 'image/webp', width, height }
    }
    if (chunkType === 'VP8 ' && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff
      const height = buffer.readUInt16LE(28) & 0x3fff
      if (width > 0 && height > 0) return { mime: 'image/webp', width, height }
    }
  }

  return null
}

/** `LocalAttachmentStore` 构造选项。 */
export interface LocalAttachmentStoreOptions {
  /** 附件根目录，数据将写入 `<root>/attachments/v1/sha256-<hex>`。 */
  rootDir: string
  /** 单张图片允许的最大字节数（默认 10 MiB）。 */
  maxImageBytes?: number
  /** 单张图片允许的最大宽高像素（默认 8192）。 */
  maxImageDimension?: number
  /** 普通文件允许的最大字节数（默认 25 MiB）。 */
  maxFileBytes?: number
}

/**
 * 本地内容寻址附件仓库（`ctx.attachments`）。
 */
export class LocalAttachmentStore {
  private readonly storeDir: string
  private readonly maxImageBytes: number
  private readonly maxImageDimension: number
  private readonly maxFileBytes: number

  constructor(options: LocalAttachmentStoreOptions) {
    this.storeDir = path.join(options.rootDir, 'attachments', 'v1')
    this.maxImageBytes = options.maxImageBytes ?? 10 * 1024 * 1024
    this.maxImageDimension = options.maxImageDimension ?? 8192
    this.maxFileBytes = options.maxFileBytes ?? 25 * 1024 * 1024
  }

  /** 根据内容 SHA-256 计算内容寻址路径。 */
  pathForDigest(digest: `sha256-${string}`): string {
    return path.join(this.storeDir, digest)
  }

  /** 校验并存储图片附件，返回不可变 `ImageAttachmentRef`。 */
  putImage(data: Buffer, declaredMime?: string): ImageAttachmentRef {
    if (data.length > this.maxImageBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `图片字节数 ${data.length} 超过上限 ${this.maxImageBytes}`,
      )
    }

    const header = parseImageHeader(data)
    if (!header) {
      throw new AttachmentError('INVALID_IMAGE', '无法识别的二进制图片头（魔数校验失败）')
    }

    if (declaredMime && declaredMime.toLowerCase() !== header.mime) {
      throw new AttachmentError(
        'MIME_MISMATCH',
        `声明的 MIME (${declaredMime}) 与真实魔数类型 (${header.mime}) 不一致`,
      )
    }

    if (header.width > this.maxImageDimension || header.height > this.maxImageDimension) {
      throw new AttachmentError(
        'TOO_LARGE',
        `图片尺寸 ${header.width}x${header.height} 超过上限 ${this.maxImageDimension}`,
      )
    }

    const digest = this.persistContent(data)
    return {
      kind: 'image',
      digest,
      mime: header.mime,
      bytes: data.length,
      width: header.width,
      height: header.height,
      path: this.pathForDigest(digest),
    }
  }

  /** 存储普通文件附件，返回不可变 `FileAttachmentRef`。 */
  putFile(data: Buffer, mime: string, name?: string): FileAttachmentRef {
    if (data.length > this.maxFileBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `文件字节数 ${data.length} 超过上限 ${this.maxFileBytes}`,
      )
    }
    const digest = this.persistContent(data)
    return {
      kind: 'file',
      digest,
      mime,
      bytes: data.length,
      name,
      path: this.pathForDigest(digest),
    }
  }

  /** 判断指定摘要是否已存在于内容寻址仓库中。 */
  has(digest: `sha256-${string}`): boolean {
    return fs.existsSync(this.pathForDigest(digest))
  }

  /** 读取指定摘要对应的原始字节。 */
  get(digest: `sha256-${string}`): Buffer {
    const target = this.pathForDigest(digest)
    if (!fs.existsSync(target)) {
      throw new AttachmentError('NOT_FOUND', `附件不存在: ${digest}`)
    }
    return fs.readFileSync(target)
  }

  /**
   * 准入 Prompt 内容数组：将原始二进制上传升级为不可变内容寻址引用（`image_ref` / `file_ref`）。
   */
  admitPromptContent(parts: RawPromptPart[]): AdmittedPromptPart[] {
    return parts.map((part) => {
      if (part.type === 'text') {
        return { type: 'text', text: part.text }
      }
      if (part.type === 'image') {
        return { type: 'image_ref', ref: this.putImage(part.data, part.mime) }
      }
      return { type: 'file_ref', ref: this.putFile(part.data, part.mime, part.name) }
    })
  }

  private persistContent(data: Buffer): `sha256-${string}` {
    const hex = createHash('sha256').update(data).digest('hex')
    const digest = `sha256-${hex}` as const
    const target = this.pathForDigest(digest)
    if (!fs.existsSync(target)) {
      fs.mkdirSync(this.storeDir, { recursive: true })
      fs.writeFileSync(target, data)
    }
    return digest
  }
}
```

#### 文件 4/8：worktrees-and-plan.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts`

```ts
/**
 * 阶段 10 核心模块 4：`ctx.worktrees`（真实 `git worktree`） + `ctx.planMode`
 *
 * 设计要点：
 * 1. **真实 `git worktree` 池管理（`WorktreeService`）**：
 *    将隔离工作树统一放在 `<repo>/.agents/worktrees/<name>`；
 *    仅在首次创建池父目录 `.agents/worktrees` 时写入包含 `*\n` 的 `.gitignore`，
 *    避免把临时工作树误提交到宿主仓库。
 * 2. **事件折叠的会话工作树投影（`projectSessionWorktree`）**：
 *    通过纯函数折叠 `plugin:worktree/request` 事件序列，随时恢复任意会话当前进入的工作树。
 * 3. **Plan 模式控制器（`PlanModeController`）**：
 *    - `plan/mode` 事件仅作日志记录（log-only），不直接污染对话正文；
 *    - `set()` 返回 `'committed' | 'queued' | 'cancelled' | 'noop'`；
 *    - 若会话正在执行 step 中，模式切换会排队并在下一个被接受的 `agent/pre-step` 时冲刷提交；
 *    - `plan:policy` 系统提示片段固定在 `order: 50`；
 *    - `exit_plan_mode` 校验以 `#` 开头的 Markdown 计划文档，并支持 `approved` / `revise`
 *      （返回 `PLAN_REVISION_REQUESTED`）/ `aborted` 三种结局；
 *    - `/plan [off|message]` 命令解析器。
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

// ---------------------------------------------------------------------------
// WorktreeService (ctx.worktrees)
// ---------------------------------------------------------------------------

/** Worktree 服务强类型错误码。 */
export type WorktreeErrorCode =
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_ALREADY_EXISTS'
  | 'WORKTREE_SESSION_BUSY'
  | 'WORKTREE_INVALID_NAME'
  | 'WORKTREE_GIT_FAILED'
  | 'WORKTREE_NOT_IN_POOL'

/** Worktree 强类型错误。 */
export class WorktreeError extends Error {
  constructor(
    public readonly code: WorktreeErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WorktreeError'
  }
}

/** 工作树条目快照。 */
export interface WorktreeInfo {
  name: string
  path: string
  branch: string
  head: string
}

/** 会话工作树事件（供纯函数折叠投影）。 */
export interface WorktreeRequestEvent {
  type: 'plugin:worktree/request'
  sessionId: string
  action: 'enter' | 'exit'
  name?: string
  worktreePath?: string
  timestamp: number
}

/** 投影后的会话工作树状态。 */
export interface SessionWorktreeProjection {
  sessionId: string
  activeName: string | null
  activePath: string | null
  transitions: number
}

const VALID_WORKTREE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/**
 * 纯函数：折叠 `plugin:worktree/request` 事件序列，得到某会话当前绑定的工作树投影。
 */
export function projectSessionWorktree(
  sessionId: string,
  events: readonly WorktreeRequestEvent[],
): SessionWorktreeProjection {
  let activeName: string | null = null
  let activePath: string | null = null
  let transitions = 0

  for (const ev of events) {
    if (ev.type !== 'plugin:worktree/request' || ev.sessionId !== sessionId) continue
    transitions += 1
    if (ev.action === 'enter' && ev.name) {
      activeName = ev.name
      activePath = ev.worktreePath ?? null
    } else if (ev.action === 'exit') {
      activeName = null
      activePath = null
    }
  }

  return { sessionId, activeName, activePath, transitions }
}

/**
 * 真实 `git worktree` 池管理器（`ctx.worktrees`）。
 */
export class WorktreeService {
  public readonly repoRoot: string
  public readonly poolDir: string
  private readonly sessionBindings = new Map<string, string>()
  private readonly eventLog: WorktreeRequestEvent[] = []

  constructor(repoRoot: string) {
    this.repoRoot = path.resolve(repoRoot)
    this.poolDir = path.join(this.repoRoot, '.agents', 'worktrees')
  }

  /** 返回只读的 `plugin:worktree/request` 事件日志副本。 */
  getEvents(): readonly WorktreeRequestEvent[] {
    return [...this.eventLog]
  }

  /** 创建并登记一个新的隔离工作树 `<repo>/.agents/worktrees/<name>`。 */
  create(name: string, options?: { baseRef?: string; branchName?: string }): WorktreeInfo {
    this.assertValidName(name)
    const targetPath = path.join(this.poolDir, name)
    if (fs.existsSync(targetPath)) {
      throw new WorktreeError('WORKTREE_ALREADY_EXISTS', `工作树已存在: ${name}`)
    }

    // 仅在首次创建池父目录时写入包含 `*\n` 的 `.gitignore`，防止误提交隔离工作树。
    if (!fs.existsSync(this.poolDir)) {
      fs.mkdirSync(this.poolDir, { recursive: true })
      fs.writeFileSync(path.join(this.poolDir, '.gitignore'), '*\n', 'utf8')
    }

    const branch = options?.branchName ?? `wt/${name}`
    const baseRef = options?.baseRef ?? 'HEAD'
    this.git(['worktree', 'add', '-b', branch, targetPath, baseRef])

    const head = this.git(['rev-parse', 'HEAD'], targetPath).trim()
    return { name, path: targetPath, branch, head }
  }

  /** 让指定会话进入一个已存在的工作树；若该会话已占用其他工作树则抛出 `WORKTREE_SESSION_BUSY`。 */
  enter(sessionId: string, name: string): WorktreeInfo {
    this.assertValidName(name)
    const current = this.sessionBindings.get(sessionId)
    if (current && current !== name) {
      throw new WorktreeError(
        'WORKTREE_SESSION_BUSY',
        `会话 ${sessionId} 当前已绑定工作树 ${current}，请先 exit 再进入 ${name}`,
      )
    }

    const info = this.findByName(name)
    if (!info) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `池中不存在工作树: ${name}`)
    }

    this.sessionBindings.set(sessionId, name)
    this.eventLog.push({
      type: 'plugin:worktree/request',
      sessionId,
      action: 'enter',
      name: info.name,
      worktreePath: info.path,
      timestamp: Date.now(),
    })
    return info
  }

  /** 让指定会话退出当前工作树绑定。 */
  exit(sessionId: string): boolean {
    const current = this.sessionBindings.get(sessionId)
    if (!current) return false
    this.sessionBindings.delete(sessionId)
    this.eventLog.push({
      type: 'plugin:worktree/request',
      sessionId,
      action: 'exit',
      name: current,
      timestamp: Date.now(),
    })
    return true
  }

  /** 从历史事件日志恢复指定会话的工作树绑定（重启/回放场景）。 */
  restore(sessionId: string, events: readonly WorktreeRequestEvent[] = this.eventLog): WorktreeInfo | null {
    const projection = projectSessionWorktree(sessionId, events)
    if (!projection.activeName) {
      this.sessionBindings.delete(sessionId)
      return null
    }
    const info = this.findByName(projection.activeName)
    if (!info) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `无法恢复会话 ${sessionId} 的工作树 ${projection.activeName}：目录已不存在`,
      )
    }
    this.sessionBindings.set(sessionId, info.name)
    return info
  }

  /** 列出当前位于 `.agents/worktrees` 池中的所有真实 git worktree。 */
  list(): WorktreeInfo[] {
    const raw = this.git(['worktree', 'list', '--porcelain'])
    const entries: WorktreeInfo[] = []
    // 使用 realpath 归一化 macOS 上 `/var` -> `/private/var` 等符号链接差异
    const normalizedPool = fs.existsSync(this.poolDir)
      ? fs.realpathSync(this.poolDir)
      : path.resolve(this.poolDir)

    let currentPath = ''
    let currentHead = ''
    let currentBranch = ''

    const flush = (): void => {
      if (!currentPath) return
      const resolved = fs.existsSync(currentPath)
        ? fs.realpathSync(currentPath)
        : path.resolve(currentPath)
      const isInPool =
        resolved.startsWith(normalizedPool + path.sep) && path.dirname(resolved) === normalizedPool
      if (isInPool) {
        entries.push({
          name: path.basename(resolved),
          path: resolved,
          branch: currentBranch.replace(/^refs\/heads\//, ''),
          head: currentHead,
        })
      }
      currentPath = ''
      currentHead = ''
      currentBranch = ''
    }

    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        flush()
        continue
      }
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('HEAD ')) {
        currentHead = line.slice('HEAD '.length).trim()
      } else if (line.startsWith('branch ')) {
        currentBranch = line.slice('branch '.length).trim()
      }
    }
    flush()
    return entries
  }

  /** 安全移除指定工作树及其池内目录。 */
  remove(name: string, options?: { force?: boolean }): void {
    this.assertValidName(name)
    const info = this.findByName(name)
    if (!info) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `池中不存在工作树: ${name}`)
    }

    for (const [sid, bound] of this.sessionBindings.entries()) {
      if (bound === name) {
        throw new WorktreeError(
          'WORKTREE_SESSION_BUSY',
          `工作树 ${name} 正被会话 ${sid} 占用，拒绝删除`,
        )
      }
    }

    const args = ['worktree', 'remove']
    if (options?.force) args.push('--force')
    args.push(info.path)
    this.git(args)
  }

  private findByName(name: string): WorktreeInfo | undefined {
    return this.list().find((entry) => entry.name === name)
  }

  private assertValidName(name: string): void {
    if (!VALID_WORKTREE_NAME.test(name)) {
      throw new WorktreeError(
        'WORKTREE_INVALID_NAME',
        `非法工作树名称: ${name}（仅允许字母、数字、.、_、-，且以字母或数字开头）`,
      )
    }
  }

  private git(args: string[], cwd = this.repoRoot): string {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new WorktreeError('WORKTREE_GIT_FAILED', `git ${args.join(' ')} 执行失败: ${msg}`)
    }
  }
}

// ---------------------------------------------------------------------------
// PlanModeController (ctx.planMode)
// ---------------------------------------------------------------------------

/** Plan 模式枚举。 */
export type PlanModeValue = 'off' | 'plan'

/** `PlanModeController.set()` 返回的状态转移结果。 */
export type PlanModeTransitionStatus = 'committed' | 'queued' | 'cancelled' | 'noop'

/** 仅作日志记录（log-only）的 `plan/mode` 事件。 */
export interface PlanModeEvent {
  type: 'plan/mode'
  logOnly: true
  sessionId: string
  previousMode: PlanModeValue
  mode: PlanModeValue
  status: PlanModeTransitionStatus
  timestamp: number
}

/** 注入系统提示词的 `plan:policy` 片段（固定 order: 50）。 */
export interface PlanPolicySection {
  id: 'plan:policy'
  order: 50
  active: boolean
  content: string
}

/** `exit_plan_mode` 审批结果。 */
export type ExitPlanModeOutcome =
  | { status: 'approved'; title: string; planMarkdown: string }
  | { status: 'revise'; code: 'PLAN_REVISION_REQUESTED'; feedback: string }
  | { status: 'aborted'; reason: string }
  | { status: 'invalid'; reason: string }

/** `/plan [off|message]` 命令解析结果。 */
export type ParsedPlanCommand =
  | { kind: 'not_plan' }
  | { kind: 'enter'; message?: string }
  | { kind: 'off' }

interface SessionPlanState {
  currentMode: PlanModeValue
  pendingMode: PlanModeValue | null
  inStep: boolean
}

/**
 * 解析斜杠命令 `/plan [off|message]`。
 */
export function parsePlanCommand(input: string): ParsedPlanCommand {
  const trimmed = input.trim()
  if (!trimmed.startsWith('/plan')) return { kind: 'not_plan' }
  if (trimmed === '/plan') return { kind: 'enter' }
  if (!trimmed.startsWith('/plan ')) return { kind: 'not_plan' }

  const rest = trimmed.slice('/plan '.length).trim()
  if (!rest) return { kind: 'enter' }
  if (rest.toLowerCase() === 'off') return { kind: 'off' }
  return { kind: 'enter', message: rest }
}

/**
 * Plan 模式控制器（`ctx.planMode`）。
 */
export class PlanModeController {
  private readonly states = new Map<string, SessionPlanState>()
  private readonly events: PlanModeEvent[] = []

  /** 获取全部只读 `plan/mode` 日志事件。 */
  getEvents(): readonly PlanModeEvent[] {
    return [...this.events]
  }

  /** 获取指定会话当前已生效的 Plan 模式。 */
  get(sessionId: string): PlanModeValue {
    return this.getOrCreate(sessionId).currentMode
  }

  /** 获取指定会话当前待提交（queued）的模式变更。 */
  getPending(sessionId: string): PlanModeValue | null {
    return this.getOrCreate(sessionId).pendingMode
  }

  /** 标记某会话是否正在执行 Agent Step 中（用于演示 step 内排队与 pre-step 冲刷）。 */
  setInStep(sessionId: string, inStep: boolean): void {
    this.getOrCreate(sessionId).inStep = inStep
  }

  /**
   * 切换会话的 Plan 模式。
   * 返回语义：
   * - `'noop'`：目标模式与当前已生效模式一致且无 pending 变更；
   * - `'cancelled'`：之前存在排队变更，本次请求将其取消（回退到当前已生效模式）；
   * - `'queued'`：当前处于 step 执行中，变更被暂存，等待下一次 `onPreStep` 冲刷；
   * - `'committed'`：立即生效。
   */
  set(
    sessionId: string,
    targetMode: PlanModeValue,
    options?: { deferred?: boolean },
  ): PlanModeTransitionStatus {
    const state = this.getOrCreate(sessionId)
    const shouldQueue = Boolean(options?.deferred || state.inStep)

    if (targetMode === state.currentMode) {
      if (state.pendingMode !== null) {
        state.pendingMode = null
        this.recordEvent(sessionId, state.currentMode, targetMode, 'cancelled')
        return 'cancelled'
      }
      this.recordEvent(sessionId, state.currentMode, targetMode, 'noop')
      return 'noop'
    }

    if (shouldQueue) {
      state.pendingMode = targetMode
      this.recordEvent(sessionId, state.currentMode, targetMode, 'queued')
      return 'queued'
    }

    const previous = state.currentMode
    state.currentMode = targetMode
    state.pendingMode = null
    this.recordEvent(sessionId, previous, targetMode, 'committed')
    return 'committed'
  }

  /**
   * 在下一个被接受的 `agent/pre-step` 钩子上冲刷并提交排队的模式切换。
   */
  onPreStep(sessionId: string): PlanModeTransitionStatus {
    const state = this.getOrCreate(sessionId)
    if (state.pendingMode === null) return 'noop'
    const previous = state.currentMode
    const next = state.pendingMode
    state.currentMode = next
    state.pendingMode = null
    this.recordEvent(sessionId, previous, next, 'committed')
    return 'committed'
  }

  /**
   * 生成固定在 `order: 50` 的 `plan:policy` 系统提示片段。
   */
  buildPolicySection(sessionId: string): PlanPolicySection {
    const active = this.get(sessionId) === 'plan'
    return {
      id: 'plan:policy',
      order: 50,
      active,
      content: active
        ? '当前处于 Plan 模式（只读规划阶段）。禁止直接修改业务代码，请在完成分析后调用 `exit_plan_mode` 提交以 `#` 标题开头的 Markdown 执行计划等待用户审批。'
        : '',
    }
  }

  /**
   * 渐进式 `exit_plan_mode` 工具处理器：
   * 1. 强校验计划正文为非空、以 `# ` 标题开头的 Markdown；
   * 2. 根据用户/审批方决策返回 `approved`（自动切回 `off`）、
   *    `revise`（带 `PLAN_REVISION_REQUESTED` 保持在 `plan`）或 `aborted`。
   */
  exitPlanMode(
    sessionId: string,
    planMarkdown: string,
    decision: { action: 'approve' } | { action: 'revise'; feedback: string } | { action: 'abort'; reason?: string },
  ): ExitPlanModeOutcome {
    const trimmed = planMarkdown.trim()
    const match = /^#\s+(.+)$/m.exec(trimmed)
    if (!trimmed.startsWith('#') || !match?.[1]) {
      return {
        status: 'invalid',
        reason: 'exit_plan_mode 要求提供以 "# 标题" 开头的 Markdown 计划文档',
      }
    }

    if (decision.action === 'approve') {
      const state = this.getOrCreate(sessionId)
      const previous = state.currentMode
      state.currentMode = 'off'
      state.pendingMode = null
      this.recordEvent(sessionId, previous, 'off', 'committed')
      return {
        status: 'approved',
        title: match[1].trim(),
        planMarkdown: trimmed,
      }
    }

    if (decision.action === 'revise') {
      return {
        status: 'revise',
        code: 'PLAN_REVISION_REQUESTED',
        feedback: decision.feedback,
      }
    }

    return {
      status: 'aborted',
      reason: decision.reason ?? '用户取消了计划审批',
    }
  }

  private getOrCreate(sessionId: string): SessionPlanState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = { currentMode: 'off', pendingMode: null, inStep: false }
      this.states.set(sessionId, state)
    }
    return state
  }

  private recordEvent(
    sessionId: string,
    previousMode: PlanModeValue,
    mode: PlanModeValue,
    status: PlanModeTransitionStatus,
  ): void {
    this.events.push({
      type: 'plan/mode',
      logOnly: true,
      sessionId,
      previousMode,
      mode,
      status,
      timestamp: Date.now(),
    })
  }
}
```

#### 文件 5/8：local-runtime.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/local-runtime.ts`

```ts
/**
 * 阶段 10 统一本地运行时装配器（`createLocalStage10Runtime`）
 *
 * 将全部 10 项能力装配到一个清晰的上下文对象 `Stage10Context` 中：
 * - `ctx.subprocess`
 * - `ctx.sandboxPolicy`
 * - `ctx.sandbox`
 * - `ctx.shell`
 * - `ctx.terminals`
 * - `ctx.jobs`
 * - `ctx.lsp`（默认挂载 `TypeScriptCompilerLspProvider`）
 * - `ctx.attachments`
 * - `ctx.worktrees`
 * - `ctx.planMode`
 */

import * as path from 'node:path'
import {
  LocalAttachmentStore,
  LspService,
  TypeScriptCompilerLspProvider,
} from './lsp-and-attachments.ts'
import {
  JobService,
  LocalShellExecutor,
  TerminalSessionService,
} from './shell-and-terminals.ts'
import {
  LocalSandboxProvider,
  LocalSubprocessService,
  SandboxPolicyService,
  type LocalSandboxProviderOptions,
} from './subprocess-and-sandbox.ts'
import { PlanModeController, WorktreeService } from './worktrees-and-plan.ts'

export * from './subprocess-and-sandbox.ts'
export * from './shell-and-terminals.ts'
export * from './lsp-and-attachments.ts'
export * from './worktrees-and-plan.ts'

/** 阶段 10 完整运行时上下文。 */
export interface Stage10Context {
  readonly workspaceRoot: string
  readonly subprocess: LocalSubprocessService
  readonly sandboxPolicy: SandboxPolicyService
  readonly sandbox: LocalSandboxProvider
  readonly shell: LocalShellExecutor
  readonly terminals: TerminalSessionService
  readonly jobs: JobService
  readonly lsp: LspService
  readonly tsLsp: TypeScriptCompilerLspProvider
  readonly attachments: LocalAttachmentStore
  readonly worktrees: WorktreeService
  readonly planMode: PlanModeController
  /** 释放终端会话与 TypeScript LanguageService 资源。 */
  dispose(ownerAgentId?: string): void
}

/** 阶段 10 运行时装配选项。 */
export interface CreateStage10RuntimeOptions {
  workspaceRoot: string
  attachmentRoot?: string
  defaultSandboxMode?: string
  sandboxOptions?: LocalSandboxProviderOptions
  initialTsFiles?: Record<string, string>
}

/**
 * 创建阶段 10 完整本地运行时上下文。
 */
export function createLocalStage10Runtime(options: CreateStage10RuntimeOptions): Stage10Context {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const subprocess = new LocalSubprocessService()
  const sandboxPolicy = new SandboxPolicyService({
    defaultMode: options.defaultSandboxMode ?? 'workspace-write',
    writableRoots: [workspaceRoot],
  })
  const sandbox = new LocalSandboxProvider(options.sandboxOptions)
  const shell = new LocalShellExecutor(subprocess)
  const terminals = new TerminalSessionService(subprocess)
  const jobs = new JobService(shell)

  const lsp = new LspService()
  const tsLsp = new TypeScriptCompilerLspProvider(options.initialTsFiles)
  lsp.registerProvider(tsLsp)

  const attachments = new LocalAttachmentStore({
    rootDir: options.attachmentRoot ?? path.join(workspaceRoot, '.dsh-attachments'),
  })

  const worktrees = new WorktreeService(workspaceRoot)
  const planMode = new PlanModeController()

  return {
    workspaceRoot,
    subprocess,
    sandboxPolicy,
    sandbox,
    shell,
    terminals,
    jobs,
    lsp,
    tsLsp,
    attachments,
    worktrees,
    planMode,
    dispose(ownerAgentId?: string): void {
      if (ownerAgentId) {
        terminals.disposeOwner(ownerAgentId)
      }
      tsLsp.dispose()
    },
  }
}
```

#### 文件 6/8：cli.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/cli.ts`

```ts
/**
 * 阶段 10 CLI 工具（`pnpm stage10:cli`）
 * 支持子命令：`env` | `sandbox` | `shell` | `plan` | `help`
 */

import {
  LocalSandboxProvider,
  LocalShellExecutor,
  SandboxPolicyService,
  parsePlanCommand,
  scrubbedParentEnv,
} from './local-runtime.ts'

async function main(): Promise<void> {
  const [, , cmd = 'help', ...rest] = process.argv

  switch (cmd) {
    case 'env': {
      const cleaned = scrubbedParentEnv(process.env)
      console.log(`已保留环境变量数量: ${Object.keys(cleaned).length}`)
      console.log(Object.keys(cleaned).sort().join(', '))
      return
    }
    case 'sandbox': {
      const mode = rest[0] ?? 'workspace-write'
      const policySvc = new SandboxPolicyService({ writableRoots: [process.cwd()] })
      const policy = policySvc.resolve({ mode })
      const provider = new LocalSandboxProvider()
      console.log('SandboxBackend:', provider.describe())
      console.log('ResolvedPolicy:', policy)
      return
    }
    case 'shell': {
      const script = rest.join(' ') || 'echo "dsh stage10 ready"'
      const shell = new LocalShellExecutor()
      const res = await shell.run({ command: script, timeoutMs: 5_000 })
      process.stdout.write(res.stdout)
      process.stderr.write(res.stderr)
      process.exitCode = res.exitCode ?? 1
      return
    }
    case 'plan': {
      const input = rest.join(' ') || '/plan'
      console.log(parsePlanCommand(input))
      return
    }
    default: {
      console.log('用法: pnpm stage10:cli <env|sandbox|shell|plan|help> [args...]')
    }
  }
}

void main()
```

#### 文件 7/8：demo.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/demo.ts`

```ts
/**
 * 阶段 10 完整独立演示（`pnpm stage10:capstone`）
 *
 * 一次运行串联验证：
 * 1. `scrubbedParentEnv` 环境变量净化 + `SandboxPolicyService` 优先级解析
 * 2. Seatbelt SBPL / Bubblewrap `bwrap` 参数生成 + Postmortem 0004 多证据分类
 * 3. `LocalShellExecutor` 执行真实命令 + `JobService` 后台任务读写
 * 4. `TypeScriptCompilerLspProvider` 真实 `goToDefinition` / `hover` / 实时诊断
 * 5. `LocalAttachmentStore` 内容寻址存储与 PNG 二进制魔数校验
 * 6. `WorktreeService` 真实 `git worktree` 创建/进入/退出/清理
 * 7. `PlanModeController` 排队冲刷、`plan:policy` 与 `exit_plan_mode` 审批流
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LocalSandboxProvider,
  classifySandboxRunResult,
  createLocalStage10Runtime,
  parsePlanCommand,
  scrubbedParentEnv,
} from './local-runtime.ts'

/** 构造一个最小合法 4x2 PNG 缓冲区（含真实 IHDR 魔数与宽高）。 */
function makeTinyPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage10-demo-'))
  try {
    // 初始化临时 git 仓库供真实 git worktree 演示
    execFileSync('git', ['init'], { cwd: tempRoot, stdio: 'ignore' })
    fs.writeFileSync(path.join(tempRoot, 'README.md'), '# Stage 10 Demo\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: tempRoot, stdio: 'ignore' })
    execFileSync(
      'git',
      ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
      { cwd: tempRoot, stdio: 'ignore' },
    )

    const ctx = createLocalStage10Runtime({
      workspaceRoot: tempRoot,
      sandboxOptions: {
        backend: 'seatbelt',
        probeBinary: (name) => (name === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
      },
    })

    // 1. 环境变量净化
    const cleanEnv = scrubbedParentEnv(
      { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', DSH_INTERNAL: 'leak', KEEP_ME: 'ok' },
      { CUSTOM: '1', KEEP_ME: undefined },
      { DSH_SESSION: 'demo' },
    )
    console.log('=== 1. scrubbedParentEnv ===', cleanEnv)

    // 2. 策略解析 + 沙箱 SBPL/bwrap 参数生成 + Postmortem 0004 分类
    const policy = ctx.sandboxPolicy.resolve({
      session: { mode: 'read-only' },
      parent: { mode: 'workspace-write', writableRoots: [tempRoot] },
    })
    const confined = ctx.sandbox.confine(['/bin/echo', 'hi'], policy, undefined, {
      allowedExitCodes: [1],
      informationalLines: ['INFO: no matches found'],
      fatalSignatures: ['fatal runner crash'],
    })
    const linuxPreview = new LocalSandboxProvider({
      backend: 'bwrap',
      probeBinary: (name) => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    }).confine(['/bin/echo', 'hi'], policy)
    console.log('=== 2. Sandbox ===', {
      policySource: policy.source,
      seatbeltArgs: confined.argv.slice(0, 2),
      bwrapPreview: linuxPreview.argv.slice(0, 6),
      classified: classifySandboxRunResult(1, 'INFO: no matches found\nOperation not permitted', confined),
    })

    // 3. Shell 执行
    const shellRes = await ctx.shell.run({ command: 'echo "hello stage10"', cwd: tempRoot })
    console.log('=== 3. Shell ===', {
      exitCode: shellRes.exitCode,
      stdout: shellRes.stdout.trim(),
      timedOut: shellRes.timedOut,
      aborted: shellRes.aborted,
    })

    // 4. 真实 TypeScript Compiler API LSP
    const virtualFile = path.join(tempRoot, 'math.ts')
    ctx.tsLsp.updateFile(
      virtualFile,
      ['export function add(a: number, b: number): number {', '  return a + b', '}', 'const sum = add(1, 2)'].join('\n'),
    )
    const hover = await ctx.lsp.execute<{ contents: string } | null>('hover', {
      filePath: virtualFile,
      position: { line: 4, character: 13 },
    })
    const diagsClean = await ctx.lsp.getDiagnostics(virtualFile)
    console.log('=== 4. TS Compiler LSP ===', { hover: hover?.contents, diagnostics: diagsClean.length })

    // 5. 内容寻址附件 + PNG 魔数校验
    const admitted = ctx.attachments.admitPromptContent([
      { type: 'text', text: '请看这张截图' },
      { type: 'image', data: makeTinyPng(4, 2), mime: 'image/png' },
    ])
    console.log('=== 5. Attachments ===', admitted[1])

    // 6. 真实 git worktree
    const wt = ctx.worktrees.create('feat-sandbox')
    ctx.worktrees.enter('session-1', wt.name)
    console.log('=== 6. Worktree ===', {
      name: wt.name,
      branch: wt.branch,
      gitignore: fs.readFileSync(path.join(ctx.worktrees.poolDir, '.gitignore'), 'utf8'),
    })
    ctx.worktrees.exit('session-1')
    ctx.worktrees.remove(wt.name, { force: true })

    // 7. Plan 模式状态机
    const cmd = parsePlanCommand('/plan 先分析沙箱分类器')
    ctx.planMode.setInStep('session-1', true)
    const q = ctx.planMode.set('session-1', 'plan')
    const flushed = ctx.planMode.onPreStep('session-1')
    const section = ctx.planMode.buildPolicySection('session-1')
    const exitRes = ctx.planMode.exitPlanMode('session-1', '# 沙箱优化计划\n\n1. 增加测试', { action: 'approve' })
    console.log('=== 7. PlanMode ===', { cmd, q, flushed, order: section.order, exitStatus: exitRes.status })

    ctx.dispose('demo-agent')
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

void main()
```

#### 文件 8/8：local-runtime.test.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/local-runtime.test.ts`

```ts
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttachmentError,
  JobService,
  LocalAttachmentStore,
  LocalSandboxProvider,
  LocalShellExecutor,
  LspError,
  LspService,
  PlanModeController,
  SandboxPolicyError,
  SandboxPolicyService,
  SandboxUnavailableError,
  SubprocessOutputReader,
  TerminalError,
  TerminalSessionService,
  TypeScriptCompilerLspProvider,
  WorktreeError,
  WorktreeService,
  classifySandboxRunResult,
  parseImageHeader,
  parsePlanCommand,
  projectSessionWorktree,
  scrubbedParentEnv,
  toOneBasedPosition,
  toZeroBasedPosition,
} from './local-runtime.ts'

const tempDirs: string[] = []

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Stage 10: subprocess, sandbox policy & Postmortem 0004 classifier', () => {
  it('scrubbedParentEnv strips credentials and ambient DSH_* and honors undefined tombstones', () => {
    const env = scrubbedParentEnv(
      {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-123',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        DSH_AMBIENT: 'drop-me',
        SAFE_VAR: 'keep-me',
        DROP_BY_EXPLICIT: 'bye',
      },
      {
        EXPLICIT_VAR: 'explicit',
        DROP_BY_EXPLICIT: undefined,
        OVERRIDE_ME: 'from-explicit',
      },
      {
        DSH_MANAGED: 'ok',
        OVERRIDE_ME: 'from-dsh',
      },
    )

    expect(env.PATH).toBe('/usr/bin')
    expect(env.SAFE_VAR).toBe('keep-me')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.DSH_AMBIENT).toBeUndefined()
    expect(env.DROP_BY_EXPLICIT).toBeUndefined()
    expect(env.EXPLICIT_VAR).toBe('explicit')
    expect(env.DSH_MANAGED).toBe('ok')
    expect(env.OVERRIDE_ME).toBe('from-dsh')
  })

  it('SubprocessOutputReader.readFrom is non-consuming and marks lossy with spillPath on trim', () => {
    const dir = createTempDir('dsh-s10-reader-')
    const spillPath = path.join(dir, 'stdout.log')
    const reader = new SubprocessOutputReader({ maxWindowBytes: 8, spillPath })

    reader.append('012345')
    expect(reader.readFrom(0).text).toBe('012345')
    expect(reader.readFrom(0).lossy).toBe(false)

    reader.append('6789ab')
    const chunk = reader.readFrom(0)
    expect(chunk.lossy).toBe(true)
    expect(chunk.windowStart).toBe(4)
    expect(chunk.text).toBe('456789ab')
    expect(chunk.spillPath).toBe(spillPath)
    expect(fs.readFileSync(spillPath, 'utf8')).toBe('0123456789ab')
  })

  it('SandboxPolicyService enforces precedence and rejects relative/NUL paths', () => {
    const dir = createTempDir('dsh-s10-policy-')
    const policySvc = new SandboxPolicyService({
      defaultMode: 'read-only',
      writableRoots: [dir],
    })

    expect(() => policySvc.registerWritableRoot('relative/path')).toThrow(SandboxPolicyError)
    expect(() => policySvc.registerWritableRoot(`${dir}\0evil`)).toThrow(SandboxPolicyError)

    expect(policySvc.resolve().source).toBe('default')
    expect(policySvc.resolve({ session: { mode: 'workspace-write' } }).source).toBe('session')
    expect(
      policySvc.resolve({
        session: { mode: 'read-only' },
        parent: { mode: 'workspace-write' },
      }).source,
    ).toBe('parent')
    expect(
      policySvc.resolve({
        session: { mode: 'read-only' },
        parent: { mode: 'workspace-write' },
        mode: 'danger-full-access',
      }).source,
    ).toBe('explicit')
  })

  it('LocalSandboxProvider generates real Seatbelt/bwrap argv and fails closed when unavailable', () => {
    const dir = createTempDir('dsh-s10-sandbox-')
    const policy = new SandboxPolicyService({ writableRoots: [dir] }).resolve({ mode: 'workspace-write' })

    const seatbelt = new LocalSandboxProvider({
      backend: 'seatbelt',
      probeBinary: (name) => (name === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
    })
    const sbConfined = seatbelt.confine(['/bin/echo', 'ok'], policy)
    expect(sbConfined.backend).toBe('seatbelt')
    expect(sbConfined.argv[0]).toBe('/usr/bin/sandbox-exec')
    expect(sbConfined.sbplProfile).toContain('(deny default)')
    expect(sbConfined.sbplProfile).toContain('(deny network*)')

    const bwrap = new LocalSandboxProvider({
      backend: 'bwrap',
      probeBinary: (name) => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    })
    const bwConfined = bwrap.confine(['/bin/echo', 'ok'], policy)
    expect(bwConfined.backend).toBe('bwrap')
    expect(bwConfined.argv).toContain('--unshare-net')
    expect(bwConfined.argv).toContain('--bind')
    expect(bwConfined.argv).toContain('--ro-bind')

    const unavailable = new LocalSandboxProvider({ backend: 'unavailable' })
    expect(() => unavailable.confine(['/bin/echo', 'ok'], policy)).toThrow(SandboxUnavailableError)
    try {
      unavailable.confine(['/bin/echo', 'ok'], policy)
    } catch (err) {
      expect((err as SandboxUnavailableError).code).toBe('SANDBOX_UNAVAILABLE')
    }
  })

  it('classifySandboxRunResult checks RunnerFailureRule BEFORE denialSignatures (Postmortem 0004)', () => {
    const confined = {
      denialSignatures: ['operation not permitted', 'permission denied'],
      runnerFailureRule: {
        allowedExitCodes: [1],
        informationalLines: ['INFO: Operation not permitted on virtual entry'],
        fatalSignatures: ['fatal runner crash'],
      },
    }

    // 1. allowedExitCodes 优先，即使 stderr 中存在疑似拒绝词。
    expect(classifySandboxRunResult(1, 'operation not permitted', confined).kind).toBe('success')

    // 2. informationalLines 忽略大小写整行精确排除。
    const filtered = classifySandboxRunResult(
      2,
      'info: operation not permitted on virtual entry\nregular error',
      confined,
    )
    expect(filtered.kind).toBe('command_error')
    expect(filtered.filteredStderrLines).toEqual(['regular error'])

    // 3. fatalSignatures 先于 denialSignatures 命中。
    const runnerFail = classifySandboxRunResult(
      2,
      'fatal runner crash\noperation not permitted',
      confined,
    )
    expect(runnerFail.kind).toBe('runner_failure')
    expect(runnerFail.matchedSignature).toBe('fatal runner crash')

    // 4. 真正的沙箱拒绝。
    const denied = classifySandboxRunResult(137, 'Permission denied by policy', confined)
    expect(denied.kind).toBe('sandbox_denied')
  })
})

describe('Stage 10: shell, persistent terminals & jobs', () => {
  it('LocalShellExecutor enforces mutually exclusive timedOut vs aborted', async () => {
    const shell = new LocalShellExecutor()

    const ok = await shell.run({ command: 'echo out; echo err >&2' })
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout.trim()).toBe('out')
    expect(ok.stderr.trim()).toBe('err')
    expect(ok.timedOut).toBe(false)
    expect(ok.aborted).toBe(false)

    const timeoutRes = await shell.run({ command: 'sleep 2', timeoutMs: 60 })
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.aborted).toBe(false)

    const ac = new AbortController()
    const abortPromise = shell.run({ command: 'sleep 2', timeoutMs: 5_000, signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    const abortRes = await abortPromise
    expect(abortRes.aborted).toBe(true)
    expect(abortRes.timedOut).toBe(false)
  })

  it('TerminalSessionService enforces exact-Agent ownership and cleans up owner sessions', async () => {
    const terminals = new TerminalSessionService()
    const id = terminals.create({ ownerAgentId: 'agent-alpha' })

    try {
      expect(() => terminals.read(id, 'agent-beta')).toThrow(TerminalError)
      try {
        terminals.read(id, 'agent-beta')
      } catch (err) {
        expect((err as TerminalError).code).toBe('OWNER_MISMATCH')
      }

      const sendRes = await terminals.startSend(id, 'agent-alpha', 'echo hi_term\n', {
        idleMs: 80,
        timeoutMs: 2_000,
      })
      expect(['inferred_idle', 'stdin_read', 'timeout', 'session_exit']).toContain(sendRes.waitReason)
      expect(sendRes.output).toContain('hi_term')

      const page = terminals.read(id, 'agent-alpha', 0, 4)
      expect(page.text.length).toBeGreaterThan(0)
      expect(page.hasMore).toBe(true)
    } finally {
      const cleaned = terminals.disposeOwner('agent-alpha')
      expect(cleaned).toBe(1)
      expect(terminals.listByOwner('agent-alpha')).toEqual([])
    }
  })

  it('JobService starts, reads incrementally, lists, and stops background jobs', async () => {
    const jobs = new JobService()
    const jobId = jobs.start({ command: 'echo job_line_1; sleep 0.5' })

    await new Promise((r) => setTimeout(r, 80))
    const read = jobs.read(jobId, 0)
    expect(read.stdout.text).toContain('job_line_1')
    expect(jobs.list().some((j) => j.id === jobId)).toBe(true)

    jobs.stop(jobId)
    expect(jobs.read(jobId).snapshot.status).toBe('stopped')
  })
})

describe('Stage 10: LSP (real ts.createLanguageService) & content-addressed attachments', () => {
  it('LspService atomically reserves provider id and lowercase leading-dot extensions', () => {
    const lsp = new LspService()
    lsp.registerProvider({
      id: 'p1',
      extensions: ['TS', '.tsx'],
      execute: () => null,
    })

    expect(() =>
      lsp.registerProvider({
        id: 'p2',
        extensions: ['.js', '.ts'],
        execute: () => null,
      }),
    ).toThrow(LspError)

    // 原子性验证：虽然 .js 没有冲突，但整个 p2 注册失败后 .js 也不应被写入。
    expect(() => lsp.resolveProvider('/tmp/foo.js')).toThrow(LspError)
    expect(toZeroBasedPosition({ line: 3, character: 5 })).toEqual({ line: 2, character: 4 })
    expect(toOneBasedPosition({ line: 2, character: 4 })).toEqual({ line: 3, character: 5 })
  })

  it('TypeScriptCompilerLspProvider provides real hover, goToDefinition, findReferences & live diagnostics', async () => {
    const dir = createTempDir('dsh-s10-lsp-')
    const file = path.join(dir, 'sample.ts')
    const tsProvider = new TypeScriptCompilerLspProvider()
    const lsp = new LspService()
    lsp.registerProvider(tsProvider)

    try {
      tsProvider.updateFile(
        file,
        ['export function greet(name: string): string {', '  return name', '}', 'const out = greet("dsh")'].join(
          '\n',
        ),
      )

      const defs = await lsp.execute<Array<{ line: number; preview?: string }>>('goToDefinition', {
        filePath: file,
        position: { line: 4, character: 14 },
      })
      expect(defs.length).toBeGreaterThan(0)
      expect(defs[0]?.line).toBe(1)

      const refs = await lsp.execute<Array<{ line: number }>>('findReferences', {
        filePath: file,
        position: { line: 1, character: 18 },
      })
      expect(refs.length).toBeGreaterThanOrEqual(2)

      const hover = await lsp.execute<{ contents: string } | null>('hover', {
        filePath: file,
        position: { line: 4, character: 14 },
      })
      expect(hover?.contents).toContain('function greet')

      expect(await lsp.getDiagnostics(file)).toEqual([])

      // 实时编辑引入类型错误，立即获得语义诊断。
      tsProvider.updateFile(
        file,
        ['export function greet(name: string): string {', '  return name', '}', 'const bad = greet(123)'].join(
          '\n',
        ),
      )
      const diags = await lsp.getDiagnostics(file)
      expect(diags.length).toBeGreaterThan(0)
      expect(diags[0]?.severity).toBe('error')
    } finally {
      tsProvider.dispose()
    }
  })

  it('LocalAttachmentStore parses PNG magic bytes, rejects spoofed MIME & writes content-addressed files', () => {
    const dir = createTempDir('dsh-s10-attach-')
    const store = new LocalAttachmentStore({ rootDir: dir, maxImageDimension: 2048 })
    const png = makePng(32, 16)

    expect(parseImageHeader(png)).toEqual({ mime: 'image/png', width: 32, height: 16 })

    const ref = store.putImage(png, 'image/png')
    expect(ref.width).toBe(32)
    expect(ref.height).toBe(16)
    expect(ref.path).toContain(path.join('attachments', 'v1', 'sha256-'))
    expect(store.has(ref.digest)).toBe(true)

    expect(() => store.putImage(png, 'image/jpeg')).toThrow(AttachmentError)
    expect(() => store.putImage(Buffer.from('not-an-image'), 'image/png')).toThrow(AttachmentError)

    const admitted = store.admitPromptContent([
      { type: 'text', text: 'hello' },
      { type: 'image', data: png, mime: 'image/png' },
    ])
    expect(admitted[0]).toEqual({ type: 'text', text: 'hello' })
    expect(admitted[1]?.type).toBe('image_ref')
  })
})

describe('Stage 10: real git worktrees & plan mode controller', () => {
  it('WorktreeService creates, enters, projects, restores and removes real git worktrees', () => {
    const repo = createTempDir('dsh-s10-git-')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', 'index.ts'], { cwd: repo, stdio: 'ignore' })
    execFileSync(
      'git',
      ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
      { cwd: repo, stdio: 'ignore' },
    )

    const svc = new WorktreeService(repo)
    const wt = svc.create('wt-alpha')
    expect(fs.existsSync(wt.path)).toBe(true)
    expect(fs.readFileSync(path.join(svc.poolDir, '.gitignore'), 'utf8')).toBe('*\n')

    svc.enter('s1', 'wt-alpha')
    expect(() => svc.enter('s1', 'wt-beta')).toThrow(WorktreeError)

    const projection = projectSessionWorktree('s1', svc.getEvents())
    expect(projection.activeName).toBe('wt-alpha')

    const restored = svc.restore('s1', svc.getEvents())
    expect(restored?.name).toBe('wt-alpha')

    expect(() => svc.remove('wt-alpha', { force: true })).toThrow(WorktreeError)
    svc.exit('s1')
    svc.remove('wt-alpha', { force: true })
    expect(svc.list()).toEqual([])
  })

  it('PlanModeController handles queued/committed/cancelled/noop, pre-step flush, policy order 50 & exit_plan_mode', () => {
    const ctrl = new PlanModeController()
    expect(ctrl.set('s1', 'off')).toBe('noop')

    ctrl.setInStep('s1', true)
    expect(ctrl.set('s1', 'plan')).toBe('queued')
    expect(ctrl.get('s1')).toBe('off')

    // 在冲刷前切回 off 会取消排队变更。
    expect(ctrl.set('s1', 'off')).toBe('cancelled')
    expect(ctrl.getPending('s1')).toBeNull()

    // 再次排队并通过 onPreStep 冲刷提交。
    expect(ctrl.set('s1', 'plan')).toBe('queued')
    expect(ctrl.onPreStep('s1')).toBe('committed')
    expect(ctrl.get('s1')).toBe('plan')

    const section = ctrl.buildPolicySection('s1')
    expect(section.id).toBe('plan:policy')
    expect(section.order).toBe(50)
    expect(section.active).toBe(true)

    expect(ctrl.exitPlanMode('s1', 'no heading here', { action: 'approve' }).status).toBe('invalid')
    const rev = ctrl.exitPlanMode('s1', '# Plan\n- step 1', { action: 'revise', feedback: 'add tests' })
    expect(rev).toEqual({ status: 'revise', code: 'PLAN_REVISION_REQUESTED', feedback: 'add tests' })

    const ok = ctrl.exitPlanMode('s1', '# Plan\n- step 1', { action: 'approve' })
    expect(ok.status).toBe('approved')
    expect(ctrl.get('s1')).toBe('off')

    expect(parsePlanCommand('/plan')).toEqual({ kind: 'enter' })
    expect(parsePlanCommand('/plan off')).toEqual({ kind: 'off' })
    expect(parsePlanCommand('/plan design caching')).toEqual({ kind: 'enter', message: 'design caching' })
    expect(parsePlanCommand('hello')).toEqual({ kind: 'not_plan' })
  })
})
```

<!-- END FULL-SOURCE:stage10-capstone-all -->
