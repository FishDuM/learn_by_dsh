# 2.5 阶段 2 综合实战：构建 `Session TimeMachine` 会话库与 Web 回放器

> **项目定位**：这是本课程的第三个独立工程项目，把前四讲的事件溯源日志、双视图投影、JSONL 崩溃恢复、`v0 → v1` 排他迁移、任意边界 Fork、跨会话全文检索、Markdown 时间线导出与本地 Web 回放器放进同一套可运行、可测试的开发者工具里。
>
> **参考实现目录**：`stages/stage-02-session-log/capstone/`
> **常用命令**：`pnpm stage2:capstone`（全链路演示） | `pnpm stage2:cli`（交互控制台） | `pnpm stage2:web`（浏览器回放器）

---

## 1. 产品需求规格与系统架构

动手前先把 `Session TimeMachine` 的 7 个文件与职责边界定下来：

| 模块 | 文件 | 核心能力 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 核心引擎 | `session-engine.ts` | 仅追加 `Session`、`cloneAndFreezeJson` 深冻结、`surfaceNodes`/`deriveMessages`/`transcript` 双视图、`fork` 界碑、`JsonlSessionStore` 崩溃修复、`SessionService` 插件 | 2.1～2.4 |
| 版本迁移器 | `format-migration.ts` | 纯函数 `v0 → v1` 转换、只读保留源 `.jsonl` 文件、`flag: 'wx'` 排他发布新 `.v1.jsonl` 文件、降级字段记录到 `warnings` | 2.3 |
| 检索与导出 | `search-index.ts` | 扫描磁盘 `*.v1.jsonl`、生成 `SessionSummary` 统计摘要、跨会话关键词检索（附带 `onSurface` 状态标记）、导出 Markdown 时间线表 | 2.4 |
| Web 回放器 | `web-replay-server.ts` | 零依赖 `node:http` 本地服务 + 自包含暗黑 HTML 单页应用（切换会话、对比三大视图、关键词过滤、标出被压缩遮蔽节点） | 2.2 / 2.5 |
| 交互终端 | `cli.ts` | `/list`、`/search`、`/inspect`、`/fork`、`/export-html`、`/export-md` 管理命令 | 2.5 |
| 端到端演示 | `demo.ts` | 自动串联创建、Surface Replace、Fork、v0 迁移、全文搜索与离线 HTML 生成 | 2.5 |
| 验收测试 | `session-engine.test.ts` | 5 组覆盖核心不变式与真实 HTTP 回放端点的 Vitest 测试 | 质量门禁 |

下图把本工具围绕的核心数据流串了起来——日志只追加、视图通过 `surfaceOp` 折叠、落盘遵循相邻世代迁移：

![阶段 2：Append-Only 日志、surfaceOp 替换与持久化世代演进](/images/stage2-surface-replace-walkthrough.svg)

### 为什么把 `renderReplayHtml()` 设计成纯函数？

把页面生成收敛为 `renderReplayHtml(sessions): string` 纯函数，同一套 UI 同时支撑两种交付方式：

1. **实时本地服务（`pnpm stage2:web`）**：浏览器打开 `http://127.0.0.1:4310`，刷新即可看到磁盘目录里新增的会话文件，并暴露 `/api/sessions` JSON API。
2. **离线静态快照（`/export-html`）**：输出单个 `session-timemachine-replay.html`，不需要安装 Node.js，直接发给同事用浏览器打开就能回放调试轨迹。

> [!IMPORTANT]
> **XSS 防护**：在 `web-replay-server.ts` 中把会话 JSON 写入 `<script>` 标签前，务必通过 `escapeJsonForScript(data)` 将 `<` 和 `>` 转义为 `\u003c` 与 `\u003e`。否则一旦某条消息里包含 `</script>`，整个 HTML 就会被提前截断，甚至引发脚本注入。

### 演进到第 9 阶段的生产级持久化与投影

本阶段我们先用轻量的单文件 `.v1.jsonl` 把事件溯源、双视图、崩溃补闭合、排他迁移、Fork 和检索全部亲手跑通。到了第 9 阶段，我们会把这套 `Session TimeMachine` 的底座平滑升级到完整生产形态：

- **单一读面与高速列表缓存 → [阶段 9.3（`/stages/stage-09/03-session-projections-and-cache`）](/stages/stage-09/03-session-projections-and-cache)**：引入 `ctx.sessionProjections` 同步折叠、`Object.is` 跳过冗余更新与 checkpoint 缓存；列表页缓存缺失时返回显式 `'unknown'` 状态，不再冷读所有日志文件。
- **单写者锁与压缩世代 → [阶段 9.2（`/stages/stage-09/02-compressed-generations-and-handles`）](/stages/stage-09/02-compressed-generations-and-handles)**：接入 `SessionHandle` 单写者租约锁、gzip 压缩世代 `session.vN.jsonl.gz`、物理撕裂尾部（torn-tail）恢复，以及 `v0 → v1 → v2` 相邻排他迁移链。
- **更细的流式与工具事件**：在后续工具流水线与流式网关阶段中，还会进一步把精确带时间戳的 `stream: AssistantStreamRecord[]` 内嵌进 `assistant/message` 与 `assistant/attempt`，并在工具集合增量变化时追加携带 `headerSeq` 的 `developer/message`。

---

## 2. 分 6 步从零实现复盘

如果打算自己从头敲一遍，建议按下面的顺序推进：

### Step 1：核心事件溯源引擎（`session-engine.ts`）

- 定义 `SessionEventMap`、`SurfaceOp` 与 `SURFACE_ELIGIBLE_TYPES`。
- 实现 `cloneAndFreezeJson()` 与 `deepFreeze()` 入口守门。
- 在 `append()` 中校验 `replace` 的 `startSeq`/`endSeq` 在当前 `surfaceNodes()` 中真实存在且位置顺序合法。
- 在 `fork()` 末尾自动追加 `session/end-seed { inherited: true, parentSessionId }`。
- 实现 `JsonlSessionStore.open()` 与 `repairInterruptedTurn()`。
- 通过 `createSessionPlugin(persistDir)` 把 `ctx.sessions` 挂载回阶段 1 的 `MiniCordis` 微内核。

### Step 2：`v0 → v1` 排他无损迁移器（`format-migration.ts`）

- 把纯内存转换 `migrateV0RecordsToV1Events()` 与磁盘 I/O `migrateV0FileToV1()` 分离，方便单测。
- 使用 `fs.writeFileSync(targetPath, payload, { flag: 'wx' })` 拒绝覆盖已发布的 v1 文件。
- 所有降级处理都记录进 `warnings[]`，不静默丢数据。

### Step 3：跨会话摘要与检索引擎（`search-index.ts`）

- `listStoredSessionIds()` 只扫描规范的 `*.v1.jsonl` 后缀。
- `searchSessions()` 先算出当前会话的 `surfaceSeqs = new Set(...)`，让每条命中记录带上 `onSurface: boolean`。
- `exportSessionTimelineMarkdown()` 对竖线 `|` 做转义，避免撑乱 Markdown 表格。

### Step 4：自包含 Web 可视化回放服务器（`web-replay-server.ts`）

- 左侧会话列表展示事件数、Surface 数以及 Fork 血缘信息。
- 顶部三个 Tab 对比：① 原始 append-only 事件流、② 模型可见 `deriveMessages()`、③ 人类完整 `transcript()`。
- 给已被 `replace` 遮蔽的事件加上 `shadowed` 虚线边框与 `已被压缩遮蔽` 标签。
- 提供 `buildSampleSessionsForReplay()`：数据目录为空时启动 `pnpm stage2:web` 也能直接看到包含 Fork 与 Surface Replace 的示例会话。

### Step 5：交互式控制台与全链路演示（`cli.ts` & `demo.ts`）

`cli.ts` 和 `web-replay-server.ts` 都使用 `const isEntrypoint = process.argv[1]?.endsWith(...)` 入口保护，确保被测试或其他脚本 `import` 时不会意外占端口或阻塞终端。

### Step 6：运行验收演示、Web 回放器与单元测试

```bash
# 1. 运行端到端全链路演示
pnpm stage2:capstone

# 2. 运行阶段 2 全部 5 组单元测试（含真实本地 HTTP 端点请求验证）
pnpm test stages/stage-02-session-log

# 3. 启动交互式时光机终端（尝试 /list、/search README、/export-html）
pnpm stage2:cli

# 4. 启动本地 Web 回放器，打开 http://127.0.0.1:4310 切换 3 个 Tab 对比
pnpm stage2:web
```

---

## 3. 验收自检清单

- [ ] `pnpm stage2:ex1` ～ `pnpm stage2:ex4` 全部跑通并能解释各自验证的不变式
- [ ] `pnpm stage2:capstone` 准确打印出 `README` 命中的 `onSurface=false` 与 `onSurface=true` 差异
- [ ] `pnpm test stages/stage-02-session-log` 显示 `5 passed (5)`
- [ ] 打开 `pnpm stage2:web` 访问 `http://127.0.0.1:4310`，能看到 `demo-main` 中被紫色虚线标出的已遮蔽消息，并在 `transcript` Tab 中看到它依然完好
- [ ] 对同一 `v0` 文件连续两次调用 `migrateV0FileToV1` 会抛 `EEXIST` 拒绝覆盖

---

## 4. 常见排雷指南

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| `pnpm stage2:web` 启动报 `EADDRINUSE` | 默认端口 `4310` 已被占用 | 使用 `PORT=4311 pnpm stage2:web` 指定其他端口 |
| `migrateV0FileToV1` 报 `EEXIST` | 目标 `.v1.jsonl` 已经存在 | 这是排他写安全保护，如需重跑请清理临时目录或换新 `sessionId` |
| Web 回放页面中某条消息未显示 | 关键词过滤框里还留着搜索词 | 清空右上角搜索框即可恢复显示 |

---

## 5. 渐进式手敲三里程碑（V1 最小核心 → V2 核心不变量 → V3 完整实现）

按下面三个里程碑循序渐进地把 `Session TimeMachine` 敲出来，每一步都先跑一次 `starter/` 红绿测试再进入下一步：

- **V1 最小核心（仅追加事件日志与基础视图）**：实现 `Session` 类的 `append()`、`events()`、`seq` 连续递增校验，以及最简的 `deriveMessages()` 与 `transcript()` 投影，确保控制流与审计事件不会混入发给模型的消息数组。
- **V2 核心不变量（深冻结、位置跨度 `replace` 与崩溃/分叉安全）**：补齐 `cloneAndFreezeJson()` + `deepFreeze()` 入口守门；实现按 Surface 数组下标定位的 `surfaceOp: { op: 'replace', startSeq, endSeq }` 与 `surfaceGeneration` 递增；实现 `fork()` 的 `{ inherited: true }` 界碑、`JsonlSessionStore` 的 `repairInterruptedTurn()` + `session/end-seed` 收尾，以及 `flag: 'wx'` 排他 `v0 → v1` 迁移。
- **V3 完整实现（检索、导出与 Web 回放器）**：完成 `search-index.ts`（含 `onSurface` 命中区分与 Markdown 转义导出）、`web-replay-server.ts`（含 `<script>` XSS 转义与三视图对比 UI）以及 `cli.ts` 交互式管理终端。

**`starter/` 红绿测试实操命令**：

```bash
# 1. 初次运行查看红灯用例清单（按里程碑逐个点亮）
pnpm test:starter stages/stage-02-session-log/starter

# 2. 每完成一个里程碑，重跑该命令直到对应测试由红转绿
# 3. 全部变绿后，再跑完整验收测试与端到端演示
pnpm test stages/stage-02-session-log && pnpm stage2:capstone
```

---

## 6. 进阶拓展方向

1. **接入阶段 0 的 `dsh-chat-cli`**：把阶段 0 的对话写入 `JsonlSessionStore`，让真实的 DeepSeek 聊天记录可以直接在 `Session TimeMachine` 里回放与 Fork。
2. **增加 SQLite 存储后端**：参考 `SessionPersistence` 抽象接口，用 Node.js 22+ 内置 `node:sqlite` 实现共享前缀的存储后端，对比和 JSONL 在大分叉场景下的磁盘占用与检索延迟。
3. **可视化分叉树（Fork Tree）**：在 Web 回放器里根据 `parentSessionId` 把多个平行分支画成缩进树，点击任意事件查看该节点之前的 `deriveMessages()` 快照。

---

## 7. 下一步启航

到这里，你的 Agent 已经同时拥有了可热插拔的插件微内核（阶段 1）和不可篡改、支持崩溃恢复与时光倒流的事件溯源账本（阶段 2）。但当它真正连上多家大模型厂商时，原始响应格式差异、半途断流、429 限流与配额熔断很快就会成为新的拦路虎。下一站进入 **[阶段 3.1 统一多厂商协议：封闭联合 `StreamChunk` 与交错流式分块设计](/stages/stage-03/01-stream-chunk-protocol)**，一起打造一套提供方无关的流式 LLM 网关。

---

## 8. 完整项目源码清单

以下自动同步块包含 `stages/stage-02-session-log/capstone/` 下全部实现与测试源码：

<!-- BEGIN FULL-SOURCE:stage2-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`Session TimeMachine`** 的全部 **7 个完整源文件**，没有任何省略！

#### 文件 1/7：事件溯源核心引擎 session-engine.ts

完整文件：`stages/stage-02-session-log/capstone/session-engine.ts`

```ts
/**
 * 阶段 2 大作业：事件溯源会话引擎 (Event-Sourced Session Log)
 *
 * 对应 dsh 源码：
 * - packages/core/session/src/types.ts
 * - packages/core/session/src/session.ts
 * - packages/core/session/src/surface.ts
 * - packages/core/session/src/fork.ts
 * - packages/core/session/src/repair.ts
 *
 * 核心设计原则（来自 DeepSeek Harness）：
 * 1. 模型可见即已记录（Model-visible is logged）：
 *    不直接维护可变的 `messages[]` 数组，而是把一切事实追加到不可变的仅追加日志
 *    （append-only log）中，每次请求 LLM 前通过 `deriveMessages()` 纯函数重新投影。
 * 2. Surface 与 Transcript 分离：
 *    上下文压缩通过追加一条携带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的
 *    摘要事件来遮蔽旧节点，绝不删除原日志！人类回看记录（transcript）依旧完整，
 *    大模型只看到最新的逻辑表层（surface）。
 * 3. JSON 无损校验与深冻结：
 *    在 `append()` 入口处先做 JSON 往返克隆再递归 `Object.freeze`，
 *    确保事件可 100% 持久化落盘并在内存与磁盘之间比特级等价回放。
 * 4. 崩溃尾部修复与会话分叉（fork）：
 *    JSONL 按行 O(1) 追加落盘；进程重启发现未闭合的 `turn/start` 时，
 *    自动补写 `turn/end (interrupted)` 与 `session/end-seed` 界碑，保持状态机健康。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

// ===================== 1. 内容块与消息词汇 =====================

/** 纯文本内容块：对应模型输入或输出的一段可见文字 */
export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** 推理过程内容块：记录模型思考链（reasoning/thinking）文本 */
export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

/** 工具调用内容块：挂载在 assistant 消息里，声明本步请求调用的工具与原始参数 */
export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  /** 保留模型输出的原始 JSON 字符串而非预解析对象，确保无损记录与参数校验可溯源 */
  readonly arguments: string
}

/** 消息内容的判别联合类型，按 `type` 字段收窄 */
export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock

/** 单次模型调用的 Token 消耗统计，仅作为观测元数据附着在 `assistant/message` 上 */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 系统提示词消息：通常占据 Surface 第一个槽位，空内容时不会发给模型但仍保留槽位 */
export interface SystemMessage {
  readonly role: 'system'
  readonly content: readonly ContentBlock[]
}

/**
 * 用户侧消息：
 * - `user`: 真实用户输入
 * - `context`: 运行时环境注入或迁移降级文本
 * - `steer`: 运行中动态插入的引导指令
 * - `compaction-summary`: 上下文压缩生成的历史摘要（通常配合 `surfaceOp: replace`）
 * - `subagent-result`: 子代理执行完成后回传给父会话的结果
 */
export interface UserMessage {
  readonly role: 'user'
  readonly id: string
  readonly source: 'user' | 'context' | 'steer' | 'compaction-summary' | 'subagent-result'
  readonly content: readonly ContentBlock[]
}

/** 模型回复消息：可同时包含 reasoning、text 和 tool-call 块，并可选记录 provider/model */
export interface AssistantMessage {
  readonly role: 'assistant'
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
}

/** 工具执行结果消息：必须通过 `toolCallId` 与前面的 assistant `tool-call` 一一配对 */
export interface ToolResultMessage {
  readonly role: 'tool-result'
  readonly toolCallId: string
  readonly toolName: string
  readonly content: readonly ContentBlock[]
  readonly isError?: boolean
}

/** 所有会进入大模型上下文的消息联合类型 */
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage

// ===================== 2. 会话事件词汇（可辨识联合） =====================

/**
 * 轮次结束原因：
 * - `completed`: 正常完成
 * - `cancelled`: 用户或上游主动取消
 * - `error`: 执行过程发生未恢复错误
 * - `interrupted`: 进程异常退出后，由崩溃修复器在重启时合成补齐
 */
export type TurnEndReason = 'completed' | 'cancelled' | 'error' | 'interrupted'

/**
 * 会话事件映射表：定义事件名称（key）到载荷类型（value）的一一映射。
 *
 * 为什么用 `SessionEventMap` 映射对象而不是 `data: unknown`？
 * 因为 `Session.append<T extends SessionEventType>(type: T, data: SessionEventMap[T])`
 * 能够利用泛型关联在编译期精确锁定每个事件的载荷字段，杜绝漏字段或传错类型。
 *
 * 其中事件分为两大类：
 * - 可进入 Surface 的消息事件（`system/message`、`user/message`、`assistant/message`、`tool/result`）
 * - 纯审计/控制流事件（`turn/*`、`step/*`、`assistant/attempt`、`tool/call`、`compaction/*`、`session/end-seed`）
 *   它们只用于状态机边界、计费审计、压缩锁与回放，不会被投影给模型。
 */
export interface SessionEventMap {
  /** 标记一个用户轮次开始；用于轮次计数与崩溃恢复配对检查 */
  'turn/start': { turn: number }
  /** 标记一个用户轮次结束；与 `turn/start` 成对出现 */
  'turn/end': { turn: number; reason: TurnEndReason; detail?: string }
  /** 标记轮次内部一次推理+工具执行步骤开始 */
  'step/start': { turn: number; step: number }
  /** 标记轮次内部一个步骤结束 */
  'step/end': { turn: number; step: number }
  /** 系统消息事件（可进入 Surface） */
  'system/message': { turn: number; step: number; message: SystemMessage }
  /** 用户/摘要/上下文注入消息事件（可进入 Surface） */
  'user/message': { turn: number; step: number; message: UserMessage }
  /** 模型输出消息事件（可进入 Surface）；`interrupted: true` 表示流式输出中途被打断 */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage
    interrupted?: true
  }
  /** 模型请求失败、重试或取消的纯日志事件（不进入 Surface，避免污染模型上下文） */
  'assistant/attempt': {
    turn: number
    step: number
    status: 'failed' | 'retried' | 'cancelled'
    error?: string
  }
  /** 工具调用审计事件：与 `assistant/message` 中的 tool-call 块区分开，仅作纯日志留痕 */
  'tool/call': {
    turn: number
    step: number
    callId: string
    name: string
    arguments: string
  }
  /** 工具执行结果事件（可进入 Surface），可选附带结构化错误码便于诊断 */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { code: string; reason?: string }
  }
  /** 压缩事务开始标记；与 `compaction/end` 配对，防止并发或崩溃后重复压缩 */
  'compaction/start': { turn: number | null; compactionId: string }
  /** 压缩统计摘要：记录被遮蔽的 seq 范围以及压缩前后的 Token 估算 */
  'compaction/summary': {
    compactionId: string
    shadowedRange: { startSeq: number; endSeq: number }
    shadowedSeqs: number[]
    estimatedTokensBefore: number
    estimatedTokensAfter: number
  }
  /** 压缩事务结束标记；失败时携带 `error` 描述 */
  'compaction/end': { turn: number | null; compactionId: string; error?: string }
  /**
   * 生命周期界碑事件（不进入 Surface）：
   * 用来明确分隔“已导入/继承/已修复的历史前缀”与“当前进程的新写入”。
   * - `fork()` 创建子会话时写入 `{ inherited: true, parentSessionId }`
   * - 崩溃修复器补齐未闭合轮次后写入 `{}`
   * - 格式迁移器在转换结果末尾写入 `{}`
   * 下游压缩锁、遥测统计等插件只需关注最后一个 `session/end-seed` 之后的事件，
   * 从而避免被父会话或上一次崩溃遗留的半截状态锁死。
   */
  'session/end-seed': { inherited?: true; parentSessionId?: string }
}

/** 所有合法会话事件类型名的联合类型 */
export type SessionEventType = keyof SessionEventMap

/**
 * Surface 操作标记（控制某条消息事件如何投影到模型可见表层 Surface）：
 * - `append`: 追加到模型可见视图末尾（所有消息类事件的默认值）
 * - `replace`: 在**当前 Surface 数组的位置顺序**上，用本事件原地替换从
 *   `startSeq` 所在位置到 `endSeq` 所在位置之间的所有旧节点（用于上下文压缩）。
 *
 * 重要不变式：`replace` 表达的是“Surface 上的位置跨度”（`startIdx <= endIdx`），
 * 而不是数值大小关系（`startSeq <= endSeq`）。在多次压缩后，较新生成的摘要节点
 * 拥有更高的 `seq`，但它可能位于更早的 Surface 位置，因此必须按位置索引判断！
 * 并且原事件永远保留在 `log` 中不会被删除。
 */
export type SurfaceOp =
  | { readonly op: 'append' }
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/**
 * 持久化到日志中的单条不可变事件信封。
 *
 * 不变式：
 * - `seq` 从 0 开始严格连续递增，恒等于事件写入前的 `log.length`
 * - `time` 为 Epoch 毫秒时间戳
 * - 只有满足 `isSurfaceEligible(type)` 的事件才允许携带 `surfaceOp`
 */
export interface SessionEvent<T extends SessionEventType = SessionEventType> {
  readonly seq: number
  readonly time: number
  readonly type: T
  readonly data: SessionEventMap[T]
  readonly surfaceOp?: SurfaceOp
}

/** 允许携带 `surfaceOp` 并进入模型上下文的消息类事件白名单 */
const SURFACE_ELIGIBLE_TYPES = new Set<SessionEventType>([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * 判断某事件类型是否允许参与 Surface（模型可见消息视图）。
 *
 * @param type 事件类型名称
 * @returns 若该事件可承载 LLM 消息则返回 `true`，否则为纯日志事件返回 `false`
 */
export function isSurfaceEligible(type: SessionEventType): boolean {
  return SURFACE_ELIGIBLE_TYPES.has(type)
}

/**
 * 无损 JSON 往返克隆并递归深冻结（Lossless JSON Deep Freeze）。
 *
 * 为什么在写入日志前同时做 `JSON.stringify -> JSON.parse` 和 `deepFreeze`？
 * 1. 隔离外部引用：调用方在 `append()` 之后修改原对象不会污染历史日志。
 * 2. 序列化契约检查：提前暴露循环引用、BigInt 或整体不可序列化的值（如纯函数），
 *    保证内存态事件与 JSONL 落盘再读回的结果保持一致。
 * 3. 运行时防篡改：严格模式下，任何试图直接修改 `event.data.xxx` 的代码都会立刻抛出 TypeError。
 *
 * 注意：标准 `JSON.stringify` 会忽略对象中值为 `undefined` 或函数的属性，
 * 教学实现里先用往返序列化保证落盘一致性；若需更严格拦截，可前置递归类型检查。
 */
function cloneAndFreezeJson<T>(value: T): T {
  // 1. 序列化为 JSON 字符串（循环引用、BigInt 会直接抛错）
  const json = JSON.stringify(value)
  // 2. 顶层值是 undefined / function / symbol 时 stringify 会返回 undefined，显式拒绝
  if (json === undefined) {
    throw new Error('事件数据无法序列化为 JSON')
  }
  // 3. 反序列化得到与外部完全断开引用的全新对象树
  const cloned = JSON.parse(json) as T
  // 4. 递归冻结所有嵌套对象与数组，防止任何下游订阅者原地修改
  return deepFreeze(cloned)
}

/**
 * 递归冻结任意对象树中的所有节点。
 * 先检查 `!Object.isFrozen(obj)`，避免重复遍历已冻结子对象（同时天然兼容共享引用）。
 */
function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val)
    }
  }
  return obj
}

// ===================== 3. 核心 Session 类 =====================

/** 会话级元数据，创建后通过 `Object.freeze` 保持不可变 */
export interface SessionMeta {
  /** 该会话绑定的工作目录 */
  readonly cwd?: string
  /** 若由 `fork()` 创建，记录直接父会话 ID */
  readonly parentSessionId?: string
  /** 分叉/委派深度：根会话通常为 0，每 fork 一代加 1，用于限制无限套娃 */
  readonly delegationDepth?: number
  /** 可选的人类可读标签 */
  readonly label?: string
}

/** 实时事件订阅回调函数签名 */
export type SessionEventListener = (event: SessionEvent) => void

/**
 * 事件溯源会话核心类。
 *
 * 职责与核心不变式：
 * - 内部维护唯一的仅追加事件数组 `log`，对外只暴露只读快照与派生态。
 * - `log[i].seq === i` 始终成立，不管是构造注入的种子事件还是实时 `append()`。
 * - 每次 `append()` 必须先完成 `surfaceOp` 合法性校验与深冻结并写入 `log`，
 *   最后才通知 `listeners`，确保监听器回调里看到的会话状态已经包含当前事件。
 */
export class Session {
  readonly id: string
  readonly meta: SessionMeta
  private readonly log: SessionEvent[] = []
  private readonly listeners = new Set<SessionEventListener>()
  private _surfaceGeneration = 0

  /**
   * 创建一个新会话，可选地注入已校验的种子事件前缀（用于磁盘恢复或 `fork()`）。
   *
   * @param id 会话唯一标识
   * @param meta 会话元数据（会被浅冻结）
   * @param seedEvents 初始种子事件序列，要求 `seq` 从 0 连续递增
   */
  constructor(id: string, meta: SessionMeta = {}, seedEvents: readonly SessionEvent[] = []) {
    this.id = id
    // 1. 浅冻结元数据，避免运行中意外改动会话血缘或工作目录
    this.meta = Object.freeze({ ...meta })
    // 2. 逐条校验种子事件的连续性不变式，并深冻结写入内部日志
    for (const ev of seedEvents) {
      if (ev.seq !== this.log.length) {
        throw new Error(`种子事件 seq 不连续：期望 ${this.log.length}，实际 ${ev.seq}`)
      }
      this.log.push(cloneAndFreezeJson(ev))
      // 3. 统计种子历史里已发生过几次 replace 压缩，还原正确的 surfaceGeneration
      if (ev.surfaceOp?.op === 'replace') {
        this._surfaceGeneration += 1
      }
    }
  }

  /** 当前日志总事件数（只增不减） */
  get length(): number {
    return this.log.length
  }

  /**
   * Surface 发生 `replace` 压缩替换的累计代数。
   * 上游 AgentLoop 可对比前后代数变化：若发生递增，说明旧上下文已被遮蔽，
   * 需要及时重新同步或重建系统提示词与动态上下文，而在未变化时可安心复用缓存。
   */
  get surfaceGeneration(): number {
    return this._surfaceGeneration
  }

  /**
   * 订阅实时会话事件（如 JSONL 落盘监听器、插件总线转发器）。
   *
   * @param listener 每当新事件落入 `log` 后同步触发的回调
   * @returns 取消订阅的清理函数（幂等）
   */
  subscribe(listener: SessionEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * 返回完整仅追加日志的浅拷贝数组快照。
   * 拷贝数组防止调用方通过 `push`/`pop` 篡改内部 `this.log`；
   * 内部每个事件对象本身已被 `deepFreeze` 冻结，无需重复深拷贝。
   */
  events(): readonly SessionEvent[] {
    return [...this.log]
  }

  /**
   * 追加一条持久事件到日志尾部。
   * 对消息类事件（`system/user/assistant/tool-result`），省略 `surfaceOp` 时默认赋予 `{ op: 'append' }`。
   *
   * @param type 事件类型名称（受 `SessionEventMap` 约束）
   * @param data 与事件类型严格匹配的载荷对象
   * @param surfaceOp 可选的 Surface 操作（仅消息类事件允许携带）
   * @returns 已分配 `seq`/`time` 并完成深冻结的不可变事件对象
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    surfaceOp?: SurfaceOp,
  ): SessionEvent<T> {
    // 1. 解析默认的 surfaceOp：消息类默认追加到表层，非消息类保持 undefined
    const resolvedSurfaceOp: SurfaceOp | undefined =
      surfaceOp ?? (isSurfaceEligible(type) ? { op: 'append' } : undefined)

    // 2. 守卫校验：禁止 turn/start、tool/call 等非消息事件进入 Surface
    if (resolvedSurfaceOp && !isSurfaceEligible(type)) {
      throw new Error(`非消息事件 "${type}" 不允许携带 surfaceOp`)
    }

    // 3. 若是 replace 压缩操作，校验起止 seq 在**当前 Surface 节点数组**中均存在且位置合法
    if (resolvedSurfaceOp?.op === 'replace') {
      const active = this.surfaceNodes()
      const startIdx = active.findIndex((e) => e.seq === resolvedSurfaceOp.startSeq)
      const endIdx = active.findIndex((e) => e.seq === resolvedSurfaceOp.endSeq)
      if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
        throw new Error(
          `无效的 surface replace 区间: startSeq=${resolvedSurfaceOp.startSeq}, endSeq=${resolvedSurfaceOp.endSeq}`,
        )
      }
      // 通过校验后才递增压缩代数，触发上游感知 Surface 结构变更
      this._surfaceGeneration += 1
    }

    // 4. 构造事件信封（seq 恒等于写入前的 log.length），并执行 JSON 无损克隆与深冻结
    const event: SessionEvent<T> = cloneAndFreezeJson({
      seq: this.log.length,
      time: Date.now(),
      type,
      data,
      ...(resolvedSurfaceOp ? { surfaceOp: resolvedSurfaceOp } : {}),
    })

    // 5. 先落入内部日志，再遍历订阅者快照广播（保证回调内读取 session.length/events() 一致，
    //    且快照 `[...this.listeners]` 避免某回调在遍历中退订/新增引发迭代异常）
    this.log.push(event as SessionEvent)
    for (const listener of [...this.listeners]) {
      listener(event as SessionEvent)
    }
    return event
  }

  /**
   * 按日志顺序重放所有 `surfaceOp`，计算当前模型可见的 Surface 事件节点列表：
   * - `append`: 追加到节点列表末尾
   * - `replace`: 在当前节点列表中按位置定位 `startSeq` 与 `endSeq`，
   *   原地替换 `[startIdx, endIdx]` 闭区间内的所有节点（旧节点被遮蔽，但仍完整保留在 `this.log` 中）
   *
   * @returns 当前处于活跃可见表层的事件列表（按发送给模型的顺序排列）
   */
  surfaceNodes(): SessionEvent[] {
    const nodes: SessionEvent[] = []
    for (const ev of this.log) {
      // 跳过所有无 surfaceOp 的纯日志/控制流事件
      if (!ev.surfaceOp) continue
      const op = ev.surfaceOp
      if (op.op === 'append') {
        nodes.push(ev)
      } else {
        // 关键：通过 findIndex 按当前表层位置定位区间，而非按 seq 数值大小比较
        const startIdx = nodes.findIndex((n) => n.seq === op.startSeq)
        const endIdx = nodes.findIndex((n) => n.seq === op.endSeq)
        if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
          nodes.splice(startIdx, endIdx - startIdx + 1, ev)
        }
      }
    }
    return nodes
  }

  /**
   * 纯函数派生 LLM 消息历史（Model-facing View）。
   *
   * 与 `transcript()` 的核心区别：
   * - `deriveMessages()` 只读取经过 `replace` 遮蔽后的 `surfaceNodes()`，
   *   给模型看的永远是最新浓缩后的上下文窗口，直接决定每次 API 请求的 Prompt 与 KV Cache 命中。
   * - 必须保持无副作用与确定性：相同日志在任意时间重算，结果必须完全一致。
   *
   * @returns 发送给大模型的消息数组
   */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const ev of this.surfaceNodes()) {
      switch (ev.type) {
        case 'system/message': {
          const msg = (ev.data as SessionEventMap['system/message']).message
          // 空内容的 system 消息保留在 Surface 占位，但不产出空消息发给模型
          if (msg.content.length > 0) messages.push(msg)
          break
        }
        case 'user/message':
          messages.push((ev.data as SessionEventMap['user/message']).message)
          break
        case 'assistant/message': {
          const msg = (ev.data as SessionEventMap['assistant/message']).message
          // 与 dsh 一致：空内容的 assistant 消息不进入派生历史，防止 API 报非法消息错
          if (msg.content.length > 0) messages.push(msg)
          break
        }
        case 'tool/result':
          messages.push((ev.data as SessionEventMap['tool/result']).message)
          break
      }
    }
    return messages
  }

  /**
   * 人类可读完整对话记录（Human-facing Transcript）。
   *
   * 与 `deriveMessages()` 的核心区别：
   * - 只扫描原始 `this.log` 中 `surfaceOp.op === 'append'` 的事件，完全忽略 `replace` 摘要事件。
   * - 因此：被压缩遮蔽的原始对话依然完整可见，而给模型看的内部压缩摘要不会突然插进聊天界面。
   *
   * @returns 完整的原始对话消息列表
   */
  transcript(): Message[] {
    const result: Message[] = []
    for (const ev of this.log) {
      // 仅保留原始追加消息；跳过无 surfaceOp 的纯日志事件和 op==='replace' 的压缩摘要事件
      if (ev.surfaceOp?.op !== 'append') continue
      if (
        ev.type === 'system/message' ||
        ev.type === 'user/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'tool/result'
      ) {
        result.push((ev.data as { message: Message }).message)
      }
    }
    return result
  }

  /**
   * 扫描日志中的 `turn/start` 事件，获取当前已到达的最新轮次号（尚无轮次时返回 0）。
   */
  currentTurnNumber(): number {
    let maxTurn = 0
    for (const ev of this.log) {
      if (ev.type === 'turn/start') {
        const t = (ev.data as SessionEventMap['turn/start']).turn
        if (t > maxTurn) maxTurn = t
      }
    }
    return maxTurn
  }

  /**
   * 在指定 `seq` 边界分叉出一个全新的子 Session（默认继承全部历史）。
   *
   * 分叉语义：
   * 1. 若指定 `upToSeq`，则截取 `[0, upToSeq]` 闭区间（注意是 `upToSeq + 1` 作为 slice 上界）。
   * 2. 子会话继承父会话元数据，同时写入 `parentSessionId` 并将 `delegationDepth` 加 1。
   * 3. 构造函数会对继承前缀重新深冻结，保证父子会话物理隔离、互不串台。
   * 4. 紧跟继承前缀追加 `session/end-seed { inherited: true, parentSessionId }` 界碑，
   *    清晰划分“继承自父会话的过去”与“子会话自己的新工作”。
   *
   * 提醒：调用方应避免把 `upToSeq` 切在 `assistant(tool-call)` 尚未收到 `tool/result` 的半截位置。
   *
   * @param childId 新子会话 ID
   * @param upToSeq 可选的截断事件序号（包含该事件本身）
   * @returns 独立演进的新 Session 实例
   */
  fork(childId: string, upToSeq?: number): Session {
    // 1. 计算要继承的前缀长度：未传 upToSeq 则复制全部；否则钳制在 [..., log.length] 内
    const limit = upToSeq === undefined ? this.log.length : Math.min(upToSeq + 1, this.log.length)
    const inheritedPrefix = this.log.slice(0, limit)
    // 2. 构造独立子会话，更新血缘指针与委派深度
    const child = new Session(
      childId,
      {
        ...this.meta,
        parentSessionId: this.id,
        delegationDepth: (this.meta.delegationDepth ?? 0) + 1,
      },
      inheritedPrefix,
    )
    // 3. 写入 inherited 界碑，让下游插件/UI 明确识别继承前缀的结束边界
    child.append('session/end-seed', {
      inherited: true,
      parentSessionId: this.id,
    })
    return child
  }
}

// ===================== 4. JSONL 持久化与崩溃修复 =====================

/**
 * 基于 JSONL（每行一个独立 JSON 对象）的本地磁盘会话存储。
 *
 * 相比每次全量重写单个 `session.json` 大数组：
 * - 追加写入复杂度为 O(1)，无写放大。
 * - 每行独立可解析，极端故障时影响局部化。
 * - 文件名显式携带 `.v1.jsonl` 格式版本号，为后续相邻版本无损迁移预留演进空间。
 */
export class JsonlSessionStore {
  readonly baseDir: string

  /**
   * 初始化存储目录；若目录不存在则递归创建。
   */
  constructor(baseDir: string) {
    this.baseDir = baseDir
    fs.mkdirSync(baseDir, { recursive: true })
  }

  /**
   * 将任意 `sessionId` 清洗为安全的文件路径，格式为 `<safeId>.v1.jsonl`。
   * 正则替换非字母数字/下划线/短横线字符，防止 `../` 等路径穿越风险。
   */
  filePath(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(this.baseDir, `${safeId}.v1.jsonl`)
  }

  /**
   * 将内存 Session 绑定到磁盘 JSONL 文件：
   * - 首次绑定且文件不存在时，先写入 `_header` 行和全部已有种子事件；
   * - 此后每 `append()` 一条事件，自动同步追加一行 JSONL。
   *
   * @param session 需要持久化的会话对象
   * @returns 解除磁盘绑定（取消订阅）的清理函数
   */
  attach(session: Session): () => void {
    const file = this.filePath(session.id)
    // 1. 若目标文件尚未建立，先一次性写入元数据头与现有历史前缀
    if (!fs.existsSync(file)) {
      const header = JSON.stringify({ _header: true, id: session.id, meta: session.meta })
      const lines = [header, ...session.events().map((ev) => JSON.stringify(ev))]
      fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
    }
    // 2. 订阅后续实时事件，以 O(1) 行追加方式同步落盘
    return session.subscribe((ev) => {
      fs.appendFileSync(file, `${JSON.stringify(ev)}\n`, 'utf8')
    })
  }

  /**
   * 从磁盘 JSONL 文件恢复 Session 并执行崩溃尾部修复。
   * 如果上次进程在某个 turn 中途异常退出（存在未闭合的 `turn/start`），
   * 会自动通过**纯追加**方式补写 `turn/end (interrupted)` 与 `session/end-seed`，
   * 既不删除任何原记录，又让依赖轮次配对的状态机可以安全继续运行。
   *
   * @param sessionId 要打开的会话 ID
   * @returns 已恢复并修复完毕的 Session 实例
   */
  open(sessionId: string): Session {
    const file = this.filePath(sessionId)
    if (!fs.existsSync(file)) {
      throw new Error(`找不到会话持久化文件: ${file}`)
    }
    // 1. 读取文件内容并按行拆分，跳过空白行
    const rawLines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)

    // 2. 逐行解析：带 `_header: true` 的首行提取会话元数据，其余行作为历史事件
    let meta: SessionMeta = {}
    const events: SessionEvent[] = []
    for (const line of rawLines) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed._header === true) {
        meta = (parsed.meta as SessionMeta) ?? {}
        continue
      }
      events.push(parsed as unknown as SessionEvent)
    }

    // 3. 用历史事件重建内存会话，然后检查并修复可能存在的未闭合崩溃轮次
    const session = new Session(sessionId, meta, events)
    this.repairInterruptedTurn(session)
    return session
  }

  /**
   * 检测并修复未关闭的崩溃轮次。
   * 扫描整条日志跟踪 `openTurn`：遇到 `turn/start` 置为当前轮次号，遇到 `turn/end` 清零。
   * 若扫描结束后仍非 `null`，说明进程在轮次中途退出，立即追加合成收尾与界碑事件。
   */
  private repairInterruptedTurn(session: Session): void {
    let openTurn: number | null = null
    for (const ev of session.events()) {
      if (ev.type === 'turn/start') {
        openTurn = (ev.data as SessionEventMap['turn/start']).turn
      } else if (ev.type === 'turn/end') {
        openTurn = null
      }
    }
    if (openTurn !== null) {
      // 1. 纯追加补齐未闭合轮次，理由标记为 interrupted 以便与正常完成区分
      session.append('turn/end', {
        turn: openTurn,
        reason: 'interrupted',
        detail: '进程重启时自动修复未关闭的轮次',
      })
      // 2. 追加生命周期界碑，告知下游插件忽略崩溃前的残缺中间态（如未闭合压缩锁）
      session.append('session/end-seed', {})
    }
  }
}

// ===================== 5. 挂载为 Stage 1 插件（SessionService） =====================

/**
 * 面向 Stage 1 MiniCordis 插件微内核的会话生命周期管理服务。
 * 统一负责活动会话注册表、可选的磁盘持久化绑定、事件总线广播及作用域销毁回收。
 */
export class SessionService {
  private readonly active = new Map<string, Session>()
  private readonly store?: JsonlSessionStore
  private readonly ctx: MiniContext

  constructor(ctx: MiniContext, store?: JsonlSessionStore) {
    this.ctx = ctx
    this.store = store
  }

  /**
   * 创建并注册一个新的活动会话；禁止重复创建同名 ID。
   */
  create(id: string, meta?: SessionMeta): Session {
    if (this.active.has(id)) {
      throw new Error(`Session "${id}" 已存在`)
    }
    const session = new Session(id, meta)
    this.register(session)
    return session
  }

  /**
   * 将已有会话实例登记到服务中：
   * 1. 写入活动表；
   * 2. 若配置了持久化存储，则自动 `attach` 到 JSONL 文件；
   * 3. 将会话内部事件转发为插件总线上的 `session/event`；
   * 4. 通过 `ctx.effect()` 注册销毁钩子，确保上下文 dispose 时解绑所有监听器并释放引用。
   */
  register(session: Session): void {
    this.active.set(session.id, session)
    const unsubStore = this.store?.attach(session)
    const unsubEmit = session.subscribe((ev) => {
      this.ctx.emit('session/event', session, ev)
    })
    this.ctx.emit('session/created', session)
    // 作用域销毁时自动清理订阅、移除注册表项并通知下游插件
    this.ctx.effect(() => {
      unsubStore?.()
      unsubEmit()
      this.active.delete(session.id)
      this.ctx.emit('session/disposed', session)
    })
  }

  /** 按 ID 查询当前活跃会话，不存在时返回 `undefined` */
  get(id: string): Session | undefined {
    return this.active.get(id)
  }

  /** 返回当前所有活跃会话的列表快照 */
  list(): Session[] {
    return [...this.active.values()]
  }
}

/**
 * 工厂函数：把会话服务（及可选的 JSONL 存储）封装为 Stage 1 插件定义。
 *
 * @param persistDir 可选的持久化目录；省略时仅在内存中运行
 * @returns 可直接传入 `ctx.plugin(...)` 的插件定义
 */
export function createSessionPlugin(persistDir?: string): PluginDefinition {
  return {
    name: 'session-service',
    apply(ctx) {
      const store = persistDir ? new JsonlSessionStore(persistDir) : undefined
      const service = new SessionService(ctx, store)
      // 向插件容器提供 `sessions` 服务，供后续 AgentLoop/工具/检索插件依赖注入
      ctx.provide('sessions', service)
      if (store) {
        ctx.provide('sessionStore', store)
      }
    },
  }
}
```

#### 文件 2/7：v0→v1 无损迁移器 format-migration.ts

完整文件：`stages/stage-02-session-log/capstone/format-migration.ts`

```ts
/**
 * 阶段 2 大作业模块：仿 dsh 的相邻版本无损迁移器（v0 -> v1）
 *
 * 对应 dsh 源码：packages/session/session-format-v2-to-v3/ 与 docs/architecture.zh.md#会话日志
 *
 * Schema 版本演进说明：
 * - v0 格式（`<sessionId>.jsonl`）：早期简化格式，无统一 `_header`，无连续 `seq`，
 *   可能只有 `{ role, text }` 或缺乏 `surfaceOp` 标记的 `{ type, data }` 行。
 * - v1 格式（`<sessionId>.v1.jsonl`）：规范事件溯源格式，首行为带 `formatVersion: 1`
 *   和 `migratedFrom` 的 `_header`，后续每行携带严格连续的 `seq`、合法 `time` 以及
 *   对消息事件补齐的 `surfaceOp: { op: 'append' }`。
 *
 * 核心安全原则：
 * 1. 旧格式文件永远视为只读历史档案，绝不原地覆盖、重命名或删除，便于出问题随时回滚。
 * 2. 核心转换 `migrateV0RecordsToV1Events` 是纯函数，与文件 I/O 解耦，便于单测和内存态预览。
 * 3. 发布新 generation 文件使用操作系统级排他创建标志（`flag: 'wx'`），防止并发迁移或重复执行踩踏。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isSurfaceEligible, type SessionEvent, type SessionEventType, type SessionMeta } from './session-engine.ts'

/**
 * 早期简化版 v0 日志行结构：
 * 兼容两种历史形态：
 * - 形态 A：精简对话行 `{ role, text, time? }`
 * - 形态 B：雏形事件行 `{ type, data, time? }`（缺少 `seq` 或 `surfaceOp`）
 */
export interface LegacyV0Record {
  readonly role?: 'system' | 'user' | 'assistant' | 'tool'
  readonly text?: string
  readonly time?: number
  readonly type?: string
  readonly data?: Record<string, unknown>
}

/** 磁盘迁移操作完成后的结构化审计报告 */
export interface MigrationReport {
  /** 只读源 v0 文件的绝对路径 */
  readonly sourcePath: string
  /** 新发布的 v1 文件的绝对路径 */
  readonly targetPath: string
  /** 迁移对应的会话 ID */
  readonly sessionId: string
  /** 源 Schema 版本号（固定为 0） */
  readonly sourceVersion: 0
  /** 目标 Schema 版本号（固定为 1） */
  readonly targetVersion: 1
  /** 生成的规范 v1 事件总数（含末尾 `session/end-seed` 界碑） */
  readonly migratedEventCount: number
  /** 降级转换或跳过无法识别行时记录的告警列表（绝不静默吞掉问题） */
  readonly warnings: string[]
}

/**
 * 纯函数：把一组旧版 v0 记录无损转换为规范的 v1 `SessionEvent[]`。
 *
 * 转换规则：
 * 1. 若记录包含 `{ role, text }`：
 *    - `user` -> 递增轮次号，成对生成 `turn/start` 与 `user/message`（附 `surfaceOp: append`）
 *    - `assistant` -> 兜底确保轮次号 >= 1，生成 `assistant/message` 与 `turn/end (completed)`
 *    - `system` -> 生成 `system/message`（附 `surfaceOp: append`）
 *    - `tool` -> 因缺少 `toolCallId` 无法严格配对，安全降级为 `user/message (source: 'context')` 并记入 `warnings`
 * 2. 若记录包含 `{ type, data }`：
 *    - 分配连续 `seq`，并按 `isSurfaceEligible(type)` 决定是否补齐 `surfaceOp: append`
 * 3. 其他无法识别的记录：跳过并记录告警到 `warnings`。
 * 4. 在所有转换结果末尾追加 `session/end-seed {}` 界碑，分隔旧版迁移历史与未来新事件。
 *
 * @param records 从 v0 文件解析出的原始记录数组
 * @returns 规范的 v1 事件列表及转换告警列表
 */
export function migrateV0RecordsToV1Events(
  records: readonly LegacyV0Record[],
): { events: SessionEvent[]; warnings: string[] } {
  const events: SessionEvent[] = []
  const warnings: string[] = []
  // 从 0 开始严格递增，确保满足 Session 构造函数的连续 seq 不变式
  let seq = 0
  let currentTurn = 0

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    // 校验原始时间戳是否有限数值；缺失或异常时回退为当前时间
    const time = typeof rec.time === 'number' && Number.isFinite(rec.time) ? rec.time : Date.now()

    // 情况 A：老格式只有精简的 { role, text }
    if (rec.role && typeof rec.text === 'string') {
      if (rec.role === 'user') {
        // 1. 每条老用户消息视为新开一轮，补齐 turn/start 边界事件
        currentTurn += 1
        events.push({
          seq: seq++,
          time,
          type: 'turn/start',
          data: { turn: currentTurn },
        })
        // 2. 封装为规范 user/message，并标记进入模型可见 Surface
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'user',
              id: `migrated_u_${seq}`,
              source: 'user',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else if (rec.role === 'assistant') {
        // 若老记录以 assistant 开头（没有前驱 user），兜底归入第 1 轮
        if (currentTurn === 0) currentTurn = 1
        events.push({
          seq: seq++,
          time,
          type: 'assistant/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
        // 助手回复完成后补齐 turn/end，保持轮次括号闭合
        events.push({
          seq: seq++,
          time,
          type: 'turn/end',
          data: { turn: currentTurn, reason: 'completed' },
        })
      } else if (rec.role === 'system') {
        // 系统消息归属到至少第 1 轮，同时进入 Surface
        events.push({
          seq: seq++,
          time,
          type: 'system/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'system',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else {
        // 旧版 role: "tool" 缺少 toolCallId，若硬塞进 tool/result 会导致 LLM API 校验失败；
        // 因此安全降级为 context 来源的文本消息，既保留历史信息又显式记账告警
        warnings.push(`第 ${i + 1} 行 role="${rec.role}" 缺少 toolCallId，已作为 context 文本安全降级保留`)
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'user',
              id: `migrated_tool_${seq}`,
              source: 'context',
              content: [{ type: 'text', text: `[迁移工具输出] ${rec.text}` }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      }
      continue
    }

    // 情况 B：老格式已有 type/data，但缺少 seq 或 surfaceOp
    if (rec.type && rec.data) {
      const evType = rec.type as SessionEventType
      const ev: SessionEvent = {
        seq: seq++,
        time,
        type: evType,
        data: rec.data as SessionEvent['data'],
        // 仅对允许进入 Surface 的消息事件自动补齐 op: 'append'，非消息事件保持缺省
        ...(isSurfaceEligible(evType) ? { surfaceOp: { op: 'append' as const } } : {}),
      }
      events.push(ev)
      continue
    }

    // 情况 C：既不是 { role, text } 也不是 { type, data }，记录行号告警并跳过
    warnings.push(`第 ${i + 1} 行无法识别为合法 v0 记录，已跳过`)
  }

  // 在迁移结果末尾写入生命周期界碑，清晰分隔旧版迁移历史与未来新写入
  events.push({
    seq: seq++,
    time: Date.now(),
    type: 'session/end-seed',
    data: {},
  })

  return { events, warnings }
}

/**
 * 读取磁盘上的 v0 文件（`<sessionId>.jsonl`），排他生成新版 `<sessionId>.v1.jsonl`（绝不修改源文件！）。
 *
 * @param sourceFilePath 源 v0 会话文件路径
 * @param sessionId 目标会话 ID（清洗非法字符后作为 `.v1.jsonl` 文件名前缀）
 * @param meta 可选的附加会话元数据，写入新文件 `_header`
 * @returns 迁移报告，包含新旧路径、迁移事件数与全部告警
 */
export function migrateV0FileToV1(
  sourceFilePath: string,
  sessionId: string,
  meta: SessionMeta = {},
): MigrationReport {
  // 1. 解析并校验源 v0 文件存在
  const sourcePath = path.resolve(sourceFilePath)
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`找不到源 v0 会话文件: ${sourcePath}`)
  }

  // 2. 按行读取（兼容 Windows \r\n 与 Unix \n），过滤空行
  const rawLines = fs
    .readFileSync(sourcePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  // 3. 完整解码所有旧记录；若任一行 JSON 损坏，立即带行号报错中止，不产出半成品 v1 文件
  const records: LegacyV0Record[] = rawLines.map((line, idx) => {
    try {
      return JSON.parse(line) as LegacyV0Record
    } catch (err) {
      throw new Error(`源 v0 文件第 ${idx + 1} 行 JSON 损坏: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // 4. 在内存中通过纯函数完成 v0 -> v1 转换
  const { events, warnings } = migrateV0RecordsToV1Events(records)

  // 5. 清洗会话 ID 并拼装同目录下的新 generation 文件路径（<safeId>.v1.jsonl）
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const targetPath = path.join(path.dirname(sourcePath), `${safeId}.v1.jsonl`)

  // 6. 构造包含版本标识与来源追溯字段的 `_header` 首行及完整 JSONL 载荷
  const headerLine = JSON.stringify({ _header: true, formatVersion: 1, id: sessionId, meta, migratedFrom: path.basename(sourcePath) })
  const payload = [headerLine, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n'

  // 7. 使用操作系统级排他创建标志 flag: 'wx'：
  //    如果目标 v1 文件已存在，底层会原子地抛出 EEXIST，绝不静默覆盖既有发布！
  fs.writeFileSync(targetPath, payload, { encoding: 'utf8', flag: 'wx' })

  return {
    sourcePath,
    targetPath,
    sessionId,
    sourceVersion: 0,
    targetVersion: 1,
    migratedEventCount: events.length,
    warnings,
  }
}
```

#### 文件 3/7：会话摘要与跨会话全文检索 search-index.ts

完整文件：`stages/stage-02-session-log/capstone/search-index.ts`

```ts
/**
 * 阶段 2 大作业模块：会话仓库摘要扫描与跨会话全文检索索引
 *
 * 对应 dsh 源码：packages/session-query/ 与 packages/session-search/
 *
 * 核心能力：
 * 1. `summarizeSession(session)`：提取轮次数、事件数、压缩次数、估算 Surface Token、父会话血缘等观测指标。
 * 2. `listStoredSessionIds(baseDir)`：扫描目录发现所有规范 `*.v1.jsonl` 会话文件。
 * 3. `searchSessions(sessions, query, options)`：支持大小写不敏感关键词检索与事件类型过滤，
 *    并在每条命中结果上标记 `onSurface: boolean`（该事件当前是否仍对模型可见）。
 * 4. `exportSessionTimelineMarkdown(session)`：一键导出人类可读的时间线 Markdown 档案。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { JsonlSessionStore, Session, SessionEvent, SessionEventType } from './session-engine.ts'

/** 单个会话的核心观测统计摘要 */
export interface SessionSummary {
  readonly id: string
  /** 仅追加原始日志中的事件总数（只增不减） */
  readonly eventCount: number
  /** 当前模型可见 Surface 上的活跃节点数 */
  readonly surfaceCount: number
  /** 人类完整 Transcript 中的原始消息数 */
  readonly transcriptCount: number
  /** 已开始的轮次总数 */
  readonly turnCount: number
  /** 发生过 `compaction/summary` 的次数 */
  readonly compactionCount: number
  /** 按字符数估算的当前 Surface Token 规模（用于判断窗口压力） */
  readonly estimatedSurfaceTokens: number
  /** 若由 `fork()` 生成，记录直接父会话 ID */
  readonly parentSessionId?: string
  /** 分叉/委派深度（根会话为 0） */
  readonly delegationDepth: number
  /** 可选的人类可读会话标签 */
  readonly label?: string
}

/** 跨会话关键词检索的可选过滤参数 */
export interface SearchOptions {
  /** 可选：仅检索指定事件类型（未传则检索全部事件类型） */
  readonly types?: readonly SessionEventType[]
  /** 最多返回命中条数（默认 20，最小钳制为 1） */
  readonly limit?: number
}

/** 单条跨会话搜索命中记录 */
export interface SearchHit {
  readonly sessionId: string
  readonly seq: number
  readonly time: number
  readonly type: SessionEventType
  /** 围绕关键词裁剪后的上下文摘要片段 */
  readonly snippet: string
  /**
   * 关键调试字段：该事件在当前会话是否仍处于模型可见 Surface 上。
   * - `true`: 模型下次请求仍能直接看到它
   * - `false`: 可能是纯日志事件，或是曾经可见但已被压缩 `replace` 遮蔽的历史事件
   */
  readonly onSurface: boolean
}

/** 将事件载荷序列化为可供全文检索的扁平文本 */
function extractEventSearchText(ev: SessionEvent): string {
  return JSON.stringify(ev.data)
}

/**
 * 围绕关键词首次命中位置截取上下文摘要片段。
 *
 * @param text 原始待检索文本
 * @param keyword 关键词（大小写不敏感匹配）
 * @param radius 关键词左右两侧各保留的字符半径（默认 36）
 * @returns 带可选 `…` 省略号前缀/后缀的短摘要
 */
function makeSnippet(text: string, keyword: string, radius = 36): string {
  const idx = text.toLowerCase().indexOf(keyword.toLowerCase())
  // 兜底：理论上有命中不会走到这里，但保持纯函数健壮性
  if (idx === -1) return text.slice(0, radius * 2)
  // 1. 计算不越界的截取区间
  const start = Math.max(0, idx - radius)
  const end = Math.min(text.length, idx + keyword.length + radius)
  // 2. 若左侧或右侧发生截断，补上提示性省略号
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

/**
 * 粗略估算会话当前 Surface 消息集合的 Token 数。
 * 仅遍历 `session.deriveMessages()`（而非完整日志），因此能反映压缩后真实发送给模型的窗口压力。
 * 这里采用轻量的 `Math.ceil(chars / 3)` 经验启发式，无外部 tokenizer 依赖。
 */
export function estimateSessionSurfaceTokens(session: Session): number {
  let chars = 0
  for (const msg of session.deriveMessages()) {
    for (const block of msg.content) {
      if (block.type === 'text' || block.type === 'reasoning') chars += block.text.length
      if (block.type === 'tool-call') chars += block.name.length + block.arguments.length
    }
  }
  return Math.max(0, Math.ceil(chars / 3))
}

/**
 * 提取单个会话的 9 项核心元数据与规模指标摘要。
 */
export function summarizeSession(session: Session): SessionSummary {
  // 统计已完成记录的压缩摘要事件数，直观衡量会话历史长度
  const compactionCount = session.events().filter((e) => e.type === 'compaction/summary').length
  return {
    id: session.id,
    eventCount: session.length,
    surfaceCount: session.surfaceNodes().length,
    transcriptCount: session.transcript().length,
    turnCount: session.currentTurnNumber(),
    compactionCount,
    estimatedSurfaceTokens: estimateSessionSurfaceTokens(session),
    ...(session.meta.parentSessionId ? { parentSessionId: session.meta.parentSessionId } : {}),
    delegationDepth: session.meta.delegationDepth ?? 0,
    ...(session.meta.label ? { label: session.meta.label } : {}),
  }
}

/**
 * 扫描指定目录，列出所有规范 `*.v1.jsonl` 会话文件的 ID（按字典序排序）。
 * 故意忽略旧版 `*.jsonl`（v0）和其他无关文件，避免把未迁移档案混入活跃列表。
 */
export function listStoredSessionIds(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return []
  return fs
    .readdirSync(baseDir)
    .filter((name) => name.endsWith('.v1.jsonl'))
    .map((name) => path.basename(name, '.v1.jsonl'))
    .sort()
}

/**
 * 批量从持久化存储打开目录中的所有规范 v1 会话。
 */
export function loadAllStoredSessions(store: JsonlSessionStore): Session[] {
  return listStoredSessionIds(store.baseDir).map((id) => store.open(id))
}

/**
 * 在一组会话的**完整原始事件日志**中执行大小写不敏感的关键词检索。
 *
 * 为什么遍历 `session.events()` 而不是 `session.deriveMessages()`？
 * 因为用户与调试者经常需要找回“曾经出现但后来被压缩遮蔽”的细节，
 * 同时通过提前计算的 `surfaceSeqs` 集合把每条命中的 `onSurface` 状态精准标注出来。
 *
 * @param sessions 待检索的会话集合
 * @param query 搜索关键词（会去除首尾空白；为空时直接返回 `[]`）
 * @param options 类型过滤与返回条数上限
 * @returns 命中列表
 */
export function searchSessions(
  sessions: readonly Session[],
  query: string,
  options: SearchOptions = {},
): SearchHit[] {
  // 1. 归一化关键词；空查询立即早退避免匹配整库
  const keyword = query.trim()
  if (!keyword) return []
  const lower = keyword.toLowerCase()
  const typeFilter = options.types ? new Set(options.types) : null
  const limit = Math.max(1, options.limit ?? 20)
  const hits: SearchHit[] = []

  // 2. 逐会话扫描：预先用 Set 索引当前 Surface 上的 seq，使 onSurface 判断保持 O(1)
  for (const session of sessions) {
    const surfaceSeqs = new Set(session.surfaceNodes().map((e) => e.seq))
    for (const ev of session.events()) {
      // 按事件类型白名单过滤
      if (typeFilter && !typeFilter.has(ev.type)) continue
      const text = extractEventSearchText(ev)
      if (!text.toLowerCase().includes(lower)) continue

      // 3. 记录命中结果并标注该事件是否仍位于当前模型可见表层
      hits.push({
        sessionId: session.id,
        seq: ev.seq,
        time: ev.time,
        type: ev.type,
        snippet: makeSnippet(text, keyword),
        onSurface: surfaceSeqs.has(ev.seq),
      })
      // 达到返回上限立刻提前结束，避免无谓扫描
      if (hits.length >= limit) return hits
    }
  }

  return hits
}

/**
 * 将单个会话导出为人类可读的 Markdown 时间线表格报告。
 * 包含顶部摘要指标与底部完整 Append-only 事件明细表。
 */
export function exportSessionTimelineMarkdown(session: Session): string {
  // 1. 构建头部统计摘要（若有父会话则额外打印分叉血缘）
  const summary = summarizeSession(session)
  const lines: string[] = [
    `# Session TimeMachine 时间线：\`${summary.id}\``,
    '',
    `- 事件总数：**${summary.eventCount}** | 模型可见 Surface：**${summary.surfaceCount}** | 人类 Transcript：**${summary.transcriptCount}**`,
    `- 轮次数：${summary.turnCount} | 估算 Surface Token：${summary.estimatedSurfaceTokens}`,
    ...(summary.parentSessionId ? [`- 分叉父会话：\`${summary.parentSessionId}\` (depth=${summary.delegationDepth})`] : []),
    '',
    '## 原始事件日志（Append-only Log）',
    '',
    '| seq | 事件类型 | surfaceOp | 摘要 |',
    '| ---: | :--- | :--- | :--- |',
  ]

  // 2. 逐条追加事件行，标注 append / replace(start..end) / log-only 状态
  for (const ev of session.events()) {
    const op = ev.surfaceOp
      ? ev.surfaceOp.op === 'replace'
        ? `replace(${ev.surfaceOp.startSeq}..${ev.surfaceOp.endSeq})`
        : 'append'
      : 'log-only'
    // 必须转义 JSON 字符串里的竖线 `|`，防止破坏 Markdown 表格的列对齐
    const preview = JSON.stringify(ev.data).replace(/\|/g, '\\|').slice(0, 80)
    lines.push(`| ${ev.seq} | \`${ev.type}\` | \`${op}\` | \`${preview}\` |`)
  }
  lines.push('')
  return lines.join('\n')
}
```

#### 文件 4/7：本地 Web 可视化回放服务器 web-replay-server.ts

完整文件：`stages/stage-02-session-log/capstone/web-replay-server.ts`

```ts
/**
 * 阶段 2 大作业模块：零依赖本地 Web 可视化会话回放服务器 (Session TimeMachine Web UI)
 *
 * 运行方式：
 *   pnpm stage2:web
 *
 * 核心设计亮点：
 * 1. 纯函数 `renderReplayHtml(sessions)`：把任意 `Session[]` 渲染为自包含暗黑主题 HTML 单页应用，
 *    既可以直接在本地 `node:http` 服务中实时返回，也能一键导出为可离线分享的单文件 HTML！
 * 2. 一键切换 3 大视图，直观对比事件溯源核心分离原则：
 *    - 原始 Append-only 事件流（含 `seq` / `surfaceOp` 标记 / 被压缩遮蔽的虚线卡片 / 完整 JSON）
 *    - 模型可见 Surface 视图（`deriveMessages()`）
 *    - 人类完整 Transcript 视图（`transcript()`）
 * 3. 安全防护：内联 JSON 前执行 `<`、`>` Unicode 转义，防止会话内容含 `</script>` 触发提前闭合或 XSS。
 */

import * as http from 'node:http'
import * as path from 'node:path'
import { JsonlSessionStore, Session } from './session-engine.ts'
import { loadAllStoredSessions, summarizeSession } from './search-index.ts'

/** 传给前端回放页或 `/api/sessions` JSON 接口的单个会话序列化载荷 */
export interface ReplayPayloadItem {
  readonly id: string
  /** 顶部/侧边栏展示的统计摘要 */
  readonly summary: ReturnType<typeof summarizeSession>
  /** 完整的仅追加原始事件数组 */
  readonly events: readonly ReturnType<Session['events']>[number][]
  /** 当前处于模型可见 Surface 上的事件 `seq` 列表（前端转为 Set 做 O(1) 状态徽章判断） */
  readonly surfaceSeqs: number[]
  /** `deriveMessages()` 纯函数投影出的模型可见消息列表 */
  readonly derivedMessages: ReturnType<Session['deriveMessages']>
  /** `transcript()` 投影出的人类完整对话消息列表 */
  readonly transcriptMessages: ReturnType<Session['transcript']>
}

/**
 * 将内存中的 `Session[]` 投影为纯数据载荷数组，同时复用于 HTML 内嵌与 `/api/sessions` 接口。
 *
 * @param sessions 要展示的会话列表
 * @returns 可安全 JSON 序列化的回放载荷数组
 */
export function buildReplayPayload(sessions: readonly Session[]): ReplayPayloadItem[] {
  return sessions.map((s) => ({
    id: s.id,
    summary: summarizeSession(s),
    events: s.events(),
    surfaceSeqs: s.surfaceNodes().map((e) => e.seq),
    derivedMessages: s.deriveMessages(),
    transcriptMessages: s.transcript(),
  }))
}

/**
 * 对即将内嵌进 HTML `<script>` 标签的 JSON 字符串做尖括号转义。
 * 如果某条历史消息里恰好包含 `</script>`，未经转义会提前结束 script 标签并造成 XSS 注入。
 */
function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

/**
 * 纯函数：把一组会话渲染为完全自包含的暗黑主题 HTML 回放单页应用。
 * 零外部 CDN/字体/脚本依赖，断网双击即可在浏览器中交互式查看。
 *
 * @param sessions 待渲染的会话集合
 * @returns 完整的 HTML 文档字符串
 */
export function renderReplayHtml(sessions: readonly Session[]): string {
  // 1. 构建纯数据载荷并执行 `<script>` 安全转义
  const payload = buildReplayPayload(sessions)
  const serialized = escapeJsonForScript(payload)

  // 2. 拼接自包含 HTML 文档（样式 + 骨架 + 内联 vanilla JS 交互脚本）
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Session TimeMachine — 会话时光机回放器</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0b1120; color: #e2e8f0; display: flex; height: 100vh; }
    aside { width: 270px; background: #0f172a; border-right: 1px solid #1e293b; padding: 16px; overflow-y: auto; }
    aside h1 { font-size: 16px; margin: 0 0 12px; color: #38bdf8; }
    .session-btn { width: 100%; text-align: left; background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; cursor: pointer; }
    .session-btn.active { border-color: #38bdf8; background: #0c4a6e; }
    .session-meta { font-size: 11px; color: #94a3b8; margin-top: 4px; }
    main { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    header { padding: 12px 18px; background: #0f172a; border-bottom: 1px solid #1e293b; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .tab { padding: 6px 12px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; cursor: pointer; font-size: 13px; }
    .tab.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
    input[type="search"] { margin-left: auto; background: #1e293b; border: 1px solid #334155; color: #f8fafc; border-radius: 6px; padding: 6px 10px; width: 240px; }
    .content { flex: 1; overflow-y: auto; padding: 18px; }
    .card { background: #152033; border: 1px solid #26354d; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
    .card.shadowed { opacity: 0.65; border-style: dashed; border-color: #7c3aed; }
    .badge { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; margin-right: 6px; background: #334155; color: #e2e8f0; }
    .badge.surface { background: #065f46; color: #a7f3d0; }
    .badge.replace { background: #581c87; color: #e9d5ff; }
    .badge.shadow { background: #450a0a; color: #fca5a5; }
    pre { background: #0b1120; border-radius: 6px; padding: 10px; overflow-x: auto; font-size: 12px; margin: 8px 0 0; color: #bae6fd; }
  </style>
</head>
<body>
  <aside>
    <h1>🕰️ Session TimeMachine</h1>
    <div id="sessionList"></div>
  </aside>
  <main>
    <header>
      <button class="tab active" data-view="events">原始事件日志 (Append-only)</button>
      <button class="tab" data-view="surface">模型可见视图 (deriveMessages)</button>
      <button class="tab" data-view="transcript">人类完整记录 (transcript)</button>
      <input id="filter" type="search" placeholder="按关键词过滤..." />
    </header>
    <div class="content" id="content"></div>
  </main>
  <script>
    // 注入由服务端安全转义后的全部会话快照数据
    const SESSIONS = ${serialized};
    // 前端视图状态：当前选中会话下标、当前激活标签页、当前过滤关键词
    let currentIdx = 0;
    let currentView = 'events';
    let keyword = '';

    const listEl = document.getElementById('sessionList');
    const contentEl = document.getElementById('content');
    const filterEl = document.getElementById('filter');

    // 渲染进 innerHTML 前转义 HTML 特殊字符，防止历史消息中的标签破坏页面结构
    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 渲染左侧会话列表，若为 fork 分支则附带显示父会话血缘
    function renderList() {
      listEl.innerHTML = SESSIONS.map((s, i) => {
        const cls = i === currentIdx ? 'session-btn active' : 'session-btn';
        const parentInfo = s.summary.parentSessionId ? ' · fork自 ' + s.summary.parentSessionId : '';
        return '<button class="' + cls + '" onclick="selectSession(' + i + ')">' +
          '<div><strong>' + esc(s.id) + '</strong></div>' +
          '<div class="session-meta">' + s.summary.eventCount + ' 事件 · ' + s.summary.surfaceCount + ' surface' + esc(parentInfo) + '</div>' +
        '</button>';
      }).join('');
    }

    // 根据当前会话、当前 Tab 和关键词过滤条件渲染右侧主内容区
    function renderContent() {
      const s = SESSIONS[currentIdx];
      if (!s) { contentEl.innerHTML = '<p>暂无会话数据。</p>'; return; }
      const q = keyword.trim().toLowerCase();
      // 转为 Set 以便 O(1) 判断任意事件是否仍在活跃 Surface 上
      const surfSet = new Set(s.surfaceSeqs);

      // 视图 1：完整原始事件日志，高亮 replace 区间与被遮蔽的历史节点
      if (currentView === 'events') {
        const rows = s.events.filter(e => !q || JSON.stringify(e).toLowerCase().includes(q));
        contentEl.innerHTML = rows.map(e => {
          const isSurface = surfSet.has(e.seq);
          const isReplace = e.surfaceOp && e.surfaceOp.op === 'replace';
          // 携带 surfaceOp 但不在当前 surfaceSet 中，说明该旧消息已被后续 replace 遮蔽
          const isShadowed = e.surfaceOp && !isSurface;
          const badges = [
            '<span class="badge">seq=' + e.seq + '</span>',
            '<span class="badge">' + esc(e.type) + '</span>',
            isReplace ? '<span class="badge replace">replace(' + e.surfaceOp.startSeq + '..' + e.surfaceOp.endSeq + ')</span>' : '',
            isSurface ? '<span class="badge surface">可见 Surface</span>' : (isShadowed ? '<span class="badge shadow">已被压缩遮蔽</span>' : ''),
          ].join('');
          return '<div class="card ' + (isShadowed ? 'shadowed' : '') + '">' + badges + '<pre>' + esc(JSON.stringify(e.data, null, 2)) + '</pre></div>';
        }).join('') || '<p>无匹配事件</p>';
        return;
      }

      // 视图 2/3：切换展示 deriveMessages（模型可见）或 transcript（人类完整记录）
      const msgs = currentView === 'surface' ? s.derivedMessages : s.transcriptMessages;
      const filtered = msgs.filter(m => !q || JSON.stringify(m).toLowerCase().includes(q));
      contentEl.innerHTML = filtered.map((m, idx) =>
        '<div class="card"><span class="badge">#' + (idx + 1) + '</span><span class="badge surface">' + esc(m.role) + '</span>' +
        '<pre>' + esc(JSON.stringify(m.content, null, 2)) + '</pre></div>'
      ).join('') || '<p>无匹配消息</p>';
    }

    // 绑定会话切换、Tab 切换与实时搜索框输入事件
    window.selectSession = (i) => { currentIdx = i; renderList(); renderContent(); };
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentView = btn.dataset.view;
        renderContent();
      });
    });
    filterEl.addEventListener('input', () => { keyword = filterEl.value; renderContent(); });
    // 首屏初始化渲染
    renderList();
    renderContent();
  </script>
</body>
</html>`
}

/**
 * 创建零依赖本地 HTTP 回放服务器。
 *
 * 路由表：
 * - `GET /api/sessions`: 返回当前全部会话的 JSON 载荷（便于程序化检查与自动化测试）
 * - `GET /` 或 `GET /?...`: 返回自包含 HTML 回放页面
 * - 其他路径：返回 404 Not Found
 *
 * @param getSessions 每次请求时动态拉取最新会话列表的回调（因此刷新页面即可看到新写入的 JSONL 会话）
 * @returns 尚未调用 `listen()` 的 `http.Server` 实例，方便测试绑定随机端口 `0`
 */
export function createReplayServer(getSessions: () => readonly Session[]): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? '/'
    // 1. JSON API 路由
    if (url === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(buildReplayPayload(getSessions()), null, 2))
      return
    }
    // 2. HTML 单页应用路由（兼容带查询参数的首页 URL）
    if (url === '/' || url.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(renderReplayHtml(getSessions()))
      return
    }
    // 3. 兜底 404
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  })
}

/**
 * 构造一组内置演示会话（主线 `demo-main` + 分叉分支 `demo-branch`）。
 * 当本地数据目录尚为空时，CLI 与 Web 回放器自动使用它来直观演示 Fork 与 Surface Replace。
 */
export function buildSampleSessionsForReplay(): Session[] {
  // 1. 创建主线会话并记录第 1 轮问答
  const main = new Session('demo-main', { cwd: '/workspace', label: '架构调研主线' })
  main.append('turn/start', { turn: 1 })
  const u1 = main.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '什么是事件溯源会话日志？' }] },
  })
  const a1 = main.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '事件溯源就是把一切状态变更追加为不可变日志，模型上下文由 deriveMessages() 纯函数派生。' }],
    },
  })
  main.append('turn/end', { turn: 1, reason: 'completed' })

  // 2. 在第 1 轮助手回答处分叉出平行分支，探索 SQLite 对比话题
  const branch = main.fork('demo-branch', a1.seq)
  branch.append('turn/start', { turn: 2 })
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2b', source: 'user', content: [{ type: 'text', text: '在分支里对比 SQLite 与 JSONL 的差异' }] },
  })
  branch.append('turn/end', { turn: 2, reason: 'completed' })

  // 3. 回到主线执行一次 Surface Replace 压缩，展示主线第 1 轮被遮蔽但不影响已分叉的分支与 transcript
  main.append('turn/start', { turn: 2 })
  main.append(
    'user/message',
    {
      turn: 2,
      step: 1,
      message: {
        role: 'user',
        id: 'sum1',
        source: 'compaction-summary',
        content: [{ type: 'text', text: '[摘要] 第 1 轮已解释事件溯源核心概念。' }],
      },
    },
    { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
  )
  main.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: '为什么压缩不删原日志？' }] },
  })
  main.append('turn/end', { turn: 2, reason: 'completed' })

  return [main, branch]
}

// 入口保护：仅当通过 node/tsx 直接运行本文件时才绑定监听端口，被 test/cli import 时绝不产生副作用
const isEntrypoint = process.argv[1]?.endsWith('web-replay-server.ts')
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 4310)
  const dataDir = path.resolve(process.env.SESSION_DIR ?? '.mini-dsh-data/sessions')
  const store = new JsonlSessionStore(dataDir)
  // 每次请求动态扫描目录；若目录为空则优雅回退到内置演示会话
  const server = createReplayServer(() => {
    const stored = loadAllStoredSessions(store)
    return stored.length > 0 ? stored : buildSampleSessionsForReplay()
  })
  // 仅绑定 127.0.0.1 回环地址，避免在局域网暴露本地历史对话
  server.listen(port, '127.0.0.1', () => {
    console.log(`🕰️ Session TimeMachine 回放器已启动: http://127.0.0.1:${port}`)
    console.log(`   数据目录: ${dataDir}（若为空则自动展示内置示例会话）`)
  })
}
```

#### 文件 5/7：交互式时光机终端 cli.ts

完整文件：`stages/stage-02-session-log/capstone/cli.ts`

```ts
/**
 * 阶段 2 完整独立项目：Session TimeMachine 交互式终端工具
 *
 * 运行方式：
 *   pnpm stage2:cli
 *
 * 支持命令：
 * - `/list`: 列出所有会话及其事件数、Surface 数、Transcript 数和估算 Token
 * - `/search <词>`: 跨会话全文检索关键词，标注命中是否在活跃 Surface 上
 * - `/inspect <id>`: 在终端打印指定会话的 Markdown 时间线
 * - `/fork <id> <newId>`: 从源会话创建独立分支并立即持久化为 `.v1.jsonl`
 * - `/export-html`: 生成离线自包含 HTML 时光机回放页
 * - `/export-md <id>`: 将指定会话时间线保存为 `.timeline.md` 文件
 * - `/quit` 或 `/exit`: 退出交互控制台
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { exportSessionTimelineMarkdown, loadAllStoredSessions, searchSessions, summarizeSession } from './search-index.ts'
import { JsonlSessionStore } from './session-engine.ts'
import { buildSampleSessionsForReplay, renderReplayHtml } from './web-replay-server.ts'

/**
 * 启动 REPL 交互循环，管理会话浏览、搜索、分叉与离线导出。
 */
async function main(): Promise<void> {
  // 1. 初始化持久化仓库目录（可通过 SESSION_DIR 环境变量覆盖）
  const dataDir = path.resolve(process.env.SESSION_DIR ?? '.mini-dsh-data/sessions')
  const store = new JsonlSessionStore(dataDir)
  // 若磁盘目录为空，回退到内置演示会话以便开箱即用体验全部命令
  const memoryFallback = buildSampleSessionsForReplay()
  const getSessions = () => {
    const stored = loadAllStoredSessions(store)
    return stored.length > 0 ? stored : memoryFallback
  }

  // 2. 创建基于 Promise 的 readline 接口并打印欢迎面板与命令清单
  const rl = readline.createInterface({ input, output })
  console.log('======================================================')
  console.log('🕰️ Session TimeMachine 交互式控制台')
  console.log('可用命令: /list  /search <词>  /inspect <id>  /fork <id> <newId>  /export-html  /export-md <id>  /quit')
  console.log('======================================================\n')

  try {
    // 3. 主交互循环：逐行读取用户指令并分发处理
    while (true) {
      const line = (await rl.question('timemachine > ')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 每条指令执行前重新读取最新会话集合，确保刚创建的 fork 分支立即可见
      const sessions = getSessions()

      // 命令：列出所有会话核心统计摘要
      if (line === '/list') {
        for (const s of sessions) {
          const sum = summarizeSession(s)
          console.log(`  - ${sum.id} | events=${sum.eventCount} surface=${sum.surfaceCount} transcript=${sum.transcriptCount} estTokens=${sum.estimatedSurfaceTokens}`)
        }
        continue
      }

      // 命令：跨会话关键词搜索（打印是否仍在 Surface 上）
      if (line.startsWith('/search ')) {
        const kw = line.slice(8).trim()
        const hits = searchSessions(sessions, kw)
        console.log(`共找到 ${hits.length} 条命中：`)
        for (const h of hits) {
          console.log(`  [${h.sessionId}#${h.seq}] ${h.type} (${h.onSurface ? 'Surface' : '历史'}): ${h.snippet}`)
        }
        continue
      }

      // 命令：查看指定会话的完整 Markdown 时间线
      if (line.startsWith('/inspect ')) {
        const id = line.slice(9).trim()
        const target = sessions.find((s) => s.id === id)
        console.log(target ? exportSessionTimelineMarkdown(target) : `未找到会话: ${id}`)
        continue
      }

      // 命令：从源会话分叉出新分支并立刻落盘（attach 返回解绑函数，立即调用即完成首写并释放订阅）
      if (line.startsWith('/fork ')) {
        const parts = line.split(/\s+/)
        const srcId = parts[1]
        const dstId = parts[2]
        const src = sessions.find((s) => s.id === srcId)
        if (!src || !dstId) {
          console.log('用法: /fork <源会话ID> <新分支ID>')
          continue
        }
        const child = src.fork(dstId)
        // attach(child) 会把 header + 继承前缀 + end-seed 同步写入磁盘，返回的函数立即解绑
        store.attach(child)()
        console.log(`✅ 已创建分支会话 "${dstId}" 并落盘至 ${store.filePath(dstId)}`)
        continue
      }

      // 命令：把当前全部会话导出为离线可交互的单文件 HTML 回放页
      if (line === '/export-html') {
        const target = path.resolve('.mini-dsh-data/session-timemachine-replay.html')
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, renderReplayHtml(sessions), 'utf8')
        console.log(`✅ 已导出离线可交互 HTML 回放页: ${target}`)
        continue
      }

      // 命令：导出指定会话为 Markdown 时间线文件
      if (line.startsWith('/export-md ')) {
        const id = line.slice(11).trim()
        const target = sessions.find((s) => s.id === id)
        if (!target) {
          console.log(`未找到会话: ${id}`)
          continue
        }
        const outFile = path.resolve(`.mini-dsh-data/${id}.timeline.md`)
        fs.mkdirSync(path.dirname(outFile), { recursive: true })
        fs.writeFileSync(outFile, exportSessionTimelineMarkdown(target), 'utf8')
        console.log(`✅ 已导出 Markdown 时间线: ${outFile}`)
        continue
      }

      // 兜底提示：未知指令
      console.log('未知命令，请输入 /list /search /inspect /fork /export-html /export-md /quit')
    }
  } finally {
    // 无论正常退出还是异常中断，始终关闭 readline 释放标准输入句柄
    rl.close()
  }
}

// 入口保护：仅当直接运行本文件时启动交互循环，避免被导入时阻塞进程
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 6/7：全链路演示脚本 demo.ts

完整文件：`stages/stage-02-session-log/capstone/demo.ts`

```ts
/**
 * 阶段 2 完整独立项目演示：Session TimeMachine 全链路验收
 *
 * 运行方式：
 *   pnpm stage2:capstone
 *
 * 一次串联验证 4 大核心链路：
 * 1. 通过 Stage 1 MiniCordis 插件挂载 `SessionService` 并创建主会话，随后执行 Surface Replace 无损遮蔽
 * 2. Fork 出平行分支（自动带 `session/end-seed { inherited: true }` 界碑）并独立落盘
 * 3. 模拟旧版 v0 `.jsonl` 文件无损迁移为规范 v1 `.v1.jsonl`（源档案原封不动保留）
 * 4. 跨会话全文检索（直观展示 `onSurface=false` vs `onSurface=true`）+ 生成自包含 HTML 时光机回放页
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { migrateV0FileToV1 } from './format-migration.ts'
import { loadAllStoredSessions, searchSessions, summarizeSession } from './search-index.ts'
import { createSessionPlugin, type JsonlSessionStore, type Session, type SessionEvent, type SessionService } from './session-engine.ts'
import { renderReplayHtml } from './web-replay-server.ts'

// 使用系统临时目录隔离演示产物，并在 finally 中彻底清理
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s2-capstone-'))

try {
  // 初始化阶段 1 插件微内核，并挂载带 JSONL 持久化的会话服务插件
  const ctx = new MiniContext('stage2-demo')
  ctx.plugin(createSessionPlugin(tmpDir))

  // 订阅插件总线转发的会话事件，演示审计与核心日志解耦
  ctx.on('session/event', (session: Session, ev: SessionEvent) => {
    console.log(`  📡 [审计] session=${session.id} seq=${ev.seq} type=${ev.type}`)
  })

  // 通过依赖注入取出服务实例
  const sessions = ctx.getService<SessionService>('sessions')
  const store = ctx.getService<JsonlSessionStore>('sessionStore')

  // 步骤 1：创建主会话并写入第 1 轮完整对话（记录 u1 / a1 供稍后 replace 区间引用）
  console.log('=== 1. 创建主会话并执行 Surface Replace ===')
  const main = sessions.create('main-session', { cwd: '/workspace' })
  main.append('turn/start', { turn: 1 })
  const u1 = main.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'm1', source: 'user', content: [{ type: 'text', text: '列出当前目录文件' }] },
  })
  const a1 = main.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '目录里有 README.md 和 package.json。' }] },
  })
  main.append('turn/end', { turn: 1, reason: 'completed' })

  // 步骤 2：在主线执行压缩前先 Fork 出平行分支，分支会保留原始第 1 轮并独立演进
  // 注意：fork() 返回的子会话尚未自动注册进 SessionService，需手动 attach 到磁盘存储
  console.log('\n=== 2. Fork 出平行分支并落盘 ===')
  const branch = main.fork('branch-session')
  const detachBranch = store.attach(branch)
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'm2', source: 'user', content: [{ type: 'text', text: '在分支里尝试 Rust 方案' }] },
  })
  // 分支写完后立即解除订阅，避免后续重复持有文件监听器
  detachBranch()

  // 回到主线追加摘要事件，原地遮蔽 [u1.seq, a1.seq]；
  // 原日志、人类 transcript 以及已分叉的 branch 均不受任何破坏
  main.append(
    'user/message',
    {
      turn: 2,
      step: 1,
      message: {
        role: 'user',
        id: 'sum-1',
        source: 'compaction-summary',
        content: [{ type: 'text', text: '[摘要] 已确认目录包含 README.md 与 package.json。' }],
      },
    },
    { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
  )

  // 步骤 3：写入模拟旧版 v0 会话文件（缺少 _header、seq 与 surfaceOp），并执行排他无损迁移为 v1
  console.log('\n=== 3. 模拟旧版 v0 文件无损迁移为 v1 ===')
  const legacyFile = path.join(tmpDir, 'legacy.jsonl')
  fs.writeFileSync(
    legacyFile,
    `${JSON.stringify({ role: 'user', text: '历史老对话关于 KV Cache' })}\n${JSON.stringify({ role: 'assistant', text: '已回答 KV Cache 原理' })}\n`,
    'utf8',
  )
  // 迁移器采用 flag: 'wx' 发布 legacy.v1.jsonl，源 legacy.jsonl 始终原封不动保留
  const migReport = migrateV0FileToV1(legacyFile, 'legacy')
  console.log('  迁移完成:', migReport.migratedEventCount, '条事件 | 源 v0 文件保留:', fs.existsSync(legacyFile))

  // 步骤 4：从磁盘统一加载全部 v1 会话（main / branch / legacy），验证摘要、搜索与 HTML 渲染
  console.log('\n=== 4. 跨会话全文检索 & 生成离线 HTML 回放器 ===')
  // 注意：listStoredSessionIds 仅扫描 *.v1.jsonl，因此只读旧档案 legacy.jsonl 不会被误加载
  const all = loadAllStoredSessions(store)
  for (const s of all) {
    const sum = summarizeSession(s)
    console.log(`  会话 ${sum.id}: events=${sum.eventCount}, surface=${sum.surfaceCount}, transcript=${sum.transcriptCount}`)
  }
  // 预期命中：
  // - branch-session#2 (onSurface=true)：分支仍保留原始第 1 轮回答
  // - main-session#2 (onSurface=false)：主线原回答已被 replace 遮蔽但仍可检索溯源
  // - main-session#4 (onSurface=true)：主线压缩摘要正处于当前活跃 Surface
  const hits = searchSessions(all, 'README')
  console.log(`  搜索 "README" 命中 ${hits.length} 条:`, hits.map((h) => `${h.sessionId}#${h.seq}(onSurface=${h.onSurface})`))

  // 验证自包含 HTML 生成结果长度
  const html = renderReplayHtml(all)
  console.log(`  ✅ 已生成自包含 HTML 回放页（共 ${html.length} 字节），运行 \`pnpm stage2:web\` 可在浏览器打开！`)

  // 触发插件上下文销毁，解绑所有磁盘与事件总线监听器
  ctx.dispose()
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
```

#### 文件 7/7：完整 Vitest 验收测试 session-engine.test.ts

完整文件：`stages/stage-02-session-log/capstone/session-engine.test.ts`

```ts
/**
 * 阶段 2 大作业单元测试：Session TimeMachine 核心不变式验收
 *
 * 覆盖 5 大关键契约：
 * 1. 事件不可变（deepFreeze）与 `deriveMessages()` 纯函数投影
 * 2. `surfaceOp: replace` 无损遮蔽（`surfaceGeneration` 递增且 `transcript()` 完整保留原始消息）
 * 3. `fork()` 谱系与 `session/end-seed` 界碑 + JSONL 崩溃尾部自动修复（`turn/end interrupted`）
 * 4. `v0 -> v1` 无损迁移、源档案只读保留以及 `flag: 'wx'` 排他发布防覆盖
 * 5. 跨会话全文检索（`onSurface` 标记）、摘要统计、Markdown 导出及真实本地 HTTP 回放端点
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { migrateV0FileToV1, migrateV0RecordsToV1Events } from './format-migration.ts'
import { exportSessionTimelineMarkdown, searchSessions, summarizeSession } from './search-index.ts'
import { createSessionPlugin, JsonlSessionStore, Session, type SessionService } from './session-engine.ts'
import { createReplayServer, renderReplayHtml } from './web-replay-server.ts'

describe('Stage 2 Capstone: Session TimeMachine', () => {
  // 不变式 1：仅追加事件在入库后被深冻结，deriveMessages 仅投影消息类事件而跳过 turn/* 控制流事件
  it('追加事件不可变，deriveMessages 准确投影模型历史', () => {
    // Arrange：构造一个干净会话并按顺序追加完整单轮生命周期事件
    const s = new Session('s1')
    // turn/start 与 turn/end 属于纯控制流事件，不携带 surfaceOp，因此不会进入模型历史
    s.append('turn/start', { turn: 1 })
    s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'hi' }] },
    })
    s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    })
    s.append('turn/end', { turn: 1, reason: 'completed' })

    // Act：通过纯函数派生发给模型的消息历史
    const msgs = s.deriveMessages()

    // Assert：只包含 user/assistant 两条消息（长度 2 而非 4），
    // 且原始日志中的事件对象已被 deepFreeze 递归冻结，防止下游意外原地修改
    expect(msgs).toHaveLength(2)
    expect(msgs[0]?.role).toBe('user')
    expect(msgs[1]?.role).toBe('assistant')
    expect(Object.isFrozen(s.events()[0])).toBe(true)
  })

  // 不变式 2：replace 压缩仅改变模型可见 Surface 与 surfaceGeneration，绝不污染人类 transcript
  it('surfaceOp replace 遮蔽模型视图但不破坏原始 transcript', () => {
    // Arrange：准备两轮对话（old-q / old-a / new-q）
    const s = new Session('s2')
    const u1 = s.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'old-q' }] },
    })
    const a1 = s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'old-a' }] },
    })
    s.append('user/message', {
      turn: 2,
      step: 1,
      message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: 'new-q' }] },
    })

    // Act：追加一条携带 replace 标记的压缩摘要，遮蔽第 1 轮的 [u1, a1] 区间
    // 注意：replace 仍作为新事件追加在日志尾部，绝不物理删除旧事件
    s.append(
      'user/message',
      {
        turn: 2,
        step: 1,
        message: { role: 'user', id: 'sum', source: 'compaction-summary', content: [{ type: 'text', text: 'summary' }] },
      },
      { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
    )

    // Assert：
    // 1. surfaceGeneration 递增为 1（用于通知上游重建系统提示词）
    // 2. deriveMessages() 只暴露 [summary, new-q]，实现模型上下文瘦身
    // 3. transcript() 只取 op==='append' 的原始消息，完整保留 [old-q, old-a, new-q]
    expect(s.surfaceGeneration).toBe(1)
    expect(s.deriveMessages().map((m) => (m.content[0] as { text: string }).text)).toEqual(['summary', 'new-q'])
    expect(s.transcript().map((m) => (m.content[0] as { text: string }).text)).toEqual(['old-q', 'old-a', 'new-q'])
  })

  // 不变式 3：fork 写入父子血缘与 session/end-seed；重新打开未闭合轮次时自动补齐 turn/end(interrupted) 与 end-seed
  it('支持会话 Fork 与 JSONL 持久化崩溃修复', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-test-s2-'))
    try {
      // Arrange：挂载持久化插件，创建 parent 并模拟在 turn/start 后崩溃（未写入 turn/end）
      const ctx = new MiniContext('test')
      ctx.plugin(createSessionPlugin(tmpDir))
      const sessions = ctx.getService<SessionService>('sessions')
      const store = ctx.getService<JsonlSessionStore>('sessionStore')

      const parent = sessions.create('parent')
      parent.append('turn/start', { turn: 1 })
      parent.append('user/message', {
        turn: 1,
        step: 1,
        message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: 'crash me' }] },
      })

      // Act 1 & Assert 1：验证 fork 子会话记录父会话 ID 且携带继承界碑
      // session/end-seed 用于区分继承前缀与子会话自己的新事件
      const child = parent.fork('child')
      expect(child.meta.parentSessionId).toBe('parent')
      expect(child.events().some((e) => e.type === 'session/end-seed')).toBe(true)

      // Act 2：模拟进程重启，从磁盘重新 open 未闭合的 parent 会话
      const reopened = store.open('parent')
      const lastTwo = reopened.events().slice(-2)

      // Assert 2：尾部自动纯追加了 interrupted 的 turn/end 与 session/end-seed
      // 保证后续轮次状态机与压缩锁不会因崩溃残留半截状态而错乱
      expect(lastTwo[0]?.type).toBe('turn/end')
      expect((lastTwo[0]?.data as { reason: string }).reason).toBe('interrupted')
      expect(lastTwo[1]?.type).toBe('session/end-seed')

      // 释放插件作用域，解绑磁盘监听器
      ctx.dispose()
    } finally {
      // 无论断言成功与否都清理临时测试目录
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // 不变式 4：纯函数迁移以 session/end-seed 收尾；磁盘迁移保留源 v0 文件并因 flag: 'wx' 拒绝二次覆盖
  it('支持 v0 -> v1 无损迁移且绝不破坏源 v0 文件（排他发布）', () => {
    // Arrange & Act 1：验证内存态纯函数转换在末尾生成界碑
    const { events } = migrateV0RecordsToV1Events([
      { role: 'system', text: 'sys' },
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'yo' },
    ])
    // Assert 1
    expect(events.at(-1)?.type).toBe('session/end-seed')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-mig-'))
    try {
      // Arrange 2：写入旧版 v0 文件
      const src = path.join(tmpDir, 'old.jsonl')
      fs.writeFileSync(src, `${JSON.stringify({ role: 'user', text: 'legacy-msg' })}\n`, 'utf8')

      // Act 2：执行首次迁移
      const report = migrateV0FileToV1(src, 'old')

      // Assert 2：源 v0 档案完好保留，新 v1 文件已发布，且再次执行必抛错（防止静默覆盖）
      expect(fs.existsSync(src)).toBe(true)
      expect(fs.existsSync(report.targetPath)).toBe(true)
      expect(() => migrateV0FileToV1(src, 'old')).toThrow()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // 不变式 5：搜索大小写不敏感且精准返回 onSurface；摘要/Markdown/HTML 均包含核心内容；HTTP /api/sessions 返回有效 JSON
  it('支持跨会话全文检索、摘要统计与本地 Web 回放端点', async () => {
    // Arrange：构造含混合大小写英文关键词的测试会话
    const s1 = new Session('alpha')
    s1.append('user/message', {
      turn: 1,
      step: 1,
      message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '深入理解 Event Sourcing' }] },
    })

    // Act & Assert 1：验证检索大小写不敏感、onSurface 精确标记、摘要统计、Markdown 与 HTML 输出
    const hits = searchSessions([s1], 'event sourcing')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.onSurface).toBe(true)
    expect(summarizeSession(s1).eventCount).toBe(1)
    expect(exportSessionTimelineMarkdown(s1)).toContain('Session TimeMachine')

    // 自包含 HTML 必须同时包含应用标题与会话 ID
    const html = renderReplayHtml([s1])
    expect(html).toContain('Session TimeMachine')
    expect(html).toContain('alpha')

    // Act & Assert 2：启动临时随机端口（port=0 避免 CI 端口冲突）的真实 HTTP 服务并请求 /api/sessions
    const server = createReplayServer(() => [s1])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const res = await fetch(`http://127.0.0.1:${port}/api/sessions`)
      // 验证 JSON API 返回 200 且首条会话 ID 与内存一致
      expect(res.status).toBe(200)
      const data = (await res.json()) as Array<{ id: string }>
      expect(data[0]?.id).toBe('alpha')
    } finally {
      // 确保关闭 HTTP 服务句柄，避免测试进程挂起
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
```

<!-- END FULL-SOURCE:stage2-capstone-all -->
