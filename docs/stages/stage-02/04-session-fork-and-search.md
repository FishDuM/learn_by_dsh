# 2.4 平行宇宙：会话分叉（Fork）、`session/end-seed` 界碑与跨会话检索

> **本讲目标**：解锁事件溯源最性感的三大实战能力——**任意边界分叉（Fork）探索平行方案**、**跨会话摘要与全文检索（`search-index.ts`）**，以及**把复杂对话一键渲染为时间线报告**。你将彻底明白为什么 `Fork` 不是“简单复制一个数组”，以及检索命中时标记 `onSurface: boolean` 有多重要！

---

## 1. 为什么现代 AI Agent 迫切需要“会话分叉（Fork）”？

在真实研发工作流里，你一定遇到过这些场景：

1. **A/B 方案平行实验**：你和 Agent 花了 10 轮把项目背景和 Bug 现场彻底摸清了。此时你纠结：“是走最小补丁方案 A，还是顺手重构走方案 B？”——如果只在一条对话里试，试砸了方案 A 就污染了整段上下文！如果重开新会话，又要重新把 10 轮背景喂一遍！
2. **派发继承上下文的子代理（Subagent）**：主代理已经调研完 15 个文件，现在想派一个审查子代理“基于我刚刚看完的全部材料，单独审查并发安全风险，且不要污染我的主线对话”。
3. **侧对话（Side Chat / What-if 追问）**：你想临时问一句“刚才你用到的 `withInitiator` 是什么原理？”，问完不想让这段支线问答干扰主线任务记忆。

**在事件溯源架构里，这 3 个需求本质上是同一个原子操作：`session.fork(childId, upToSeq?)`！**

![阶段 2：Session Fork 分叉界碑、崩溃尾部修复与 v0 → v1 无损迁移](/images/stage2-fork-and-migration.svg)

---

## 2. 逐行剖析 `Session.fork()` 的 4 个关键工程设计

打开 `stages/stage-02-session-log/capstone/session-engine.ts` 中的 `fork()`：

```ts
/**
 * 在指定 seq 边界分叉出独立子会话，并追加 `{ inherited: true }` 界碑。
 * @param childId 新分支 ID
 * @param upToSeq 可选截断序号（包含该事件本身）
 */
fork(childId: string, upToSeq?: number): Session {
  // 1. 计算要继承的历史前缀长度（未传 upToSeq 时复制全部）
  const limit = upToSeq === undefined ? this.log.length : Math.min(upToSeq + 1, this.log.length)
  const inheritedPrefix = this.log.slice(0, limit)
  // 2. 创建子会话并记录父血缘与委派深度（+1 供后续 maxDepth 防套娃）
  const child = new Session(
    childId,
    {
      ...this.meta,
      parentSessionId: this.id,
      delegationDepth: (this.meta.delegationDepth ?? 0) + 1,
    },
    inheritedPrefix,
  )
  // 3. 写入继承界碑，清晰划分父会话历史与子会话自己的新事件
  child.append('session/end-seed', {
    inherited: true,
    parentSessionId: this.id,
  })
  return child
}
```

请仔细品味这短短 18 行里的 4 个决定：

### 2.1 `upToSeq` 实现“回到过去任一帧分叉”

传入 `upToSeq = forkPoint.seq` 时，`this.log.slice(0, upToSeq + 1)` 精确截取到该事件（**含该事件本身**）。父会话在 `forkPoint` 之后新追加的所有方案 A 对话，**对子会话完全不可见**——就像 Git 的 `git checkout -b branch <commit-hash>`！

### 2.2 元数据谱系继承（`parentSessionId` + `delegationDepth`）

子会话自动记录：
- `parentSessionId: this.id`：形成完整的家族血缘树（Web UI 侧边栏能清晰展示 `fork自 demo-main`）；
- `delegationDepth: (this.meta.delegationDepth ?? 0) + 1`：这直接为阶段 6/7 的 **防子代理无限套娃 `maxDepth` 检查** 提供了一等数据基础！

### 2.3 种子深冻结，物理隔离绝不互相污染

`new Session(..., inheritedPrefix)` 在构造函数内部会校验 `ev.seq === this.log.length` 并执行 `cloneAndFreezeJson(ev)`——父会话和子会话各自独立演进，绝不会因为共享可变引用而串台。

### 2.4 至关重要的 `{ inherited: true }` 界碑！

为什么 Fork 完成后必须立刻追加 `session/end-seed { inherited: true, parentSessionId: this.id }`？
因为从字节上看，子会话日志里的前 20 条事件和父会话**一模一样**！如果没有这块界碑：
- 压缩插件分不清“哪条未闭合的 `compaction/start` 是父会话遗留的历史，哪条是子会话自己的”；
- 遥测插件会误以为子会话“亲自”执行了父会话曾经跑过的 10 次工具调用，导致重复计费；
- 回到主会话时，UI 也没法画出一根“—— 以上历史继承自父会话 ——”的视觉分隔线！

> [!WARNING]
> **切记一个 Fork 安全边界（来自 `deepseek-harness` 真实踩坑）**：
> 当父会话正处于一次 `assistant(tool-call)` 还没拿到 `tool/result` 的半截步骤时，**严禁直接把 `upToSeq` 切在那里 Fork！** 否则子会话一启动调用模型就会因为 `tool_call_id` 缺失而当场 HTTP 400！实际工程中应当只在“轮次边界（`turn/end`）”或“工具配对平衡点”进行分叉。

---

## 3. 从“存下来”到“找得到”：跨会话摘要与全文检索

当你用 Agent 几个月、硬盘上攒了几百个 `*.v1.jsonl` 文件后，一定会问：“我上个月好像让 Agent 排查过一个 `Proxy Identity` 的 Bug，它当时怎么修的？”

这就是 `stages/stage-02-session-log/capstone/search-index.ts` 要解决的问题——对应官方 `dsh` 的 `packages/session-query/` 与 `packages/session-search/`！

### 3.1 会话摘要 `summarizeSession()`

它一次性算出 9 个关键观测维度：
- `eventCount`（总日志事件数）
- `surfaceCount`（当前模型可见表层节点数）
- `transcriptCount`（人类完整对话消息数）
- `turnCount`（总轮次数）
- `compactionCount`（发生过几次压缩替换——一眼看出这个会话有多长！）
- `estimatedSurfaceTokens`（当前再发一轮大概要花多少输入 Token）
- `parentSessionId` / `delegationDepth` / `label`（血缘与任务标签）

### 3.2 跨会话检索引擎 `searchSessions()` 的精妙字段：`onSurface`！

看看检索命中结构 `SearchHit`：

```ts
/** 跨会话关键词检索的单条命中结构 */
export interface SearchHit {
  readonly sessionId: string
  readonly seq: number
  readonly time: number
  readonly type: SessionEventType
  readonly snippet: string  // 围绕命中点裁剪后的上下文摘要片段
  /** 该事件在当前会话是否仍处于模型可见 Surface 上（区分“可见”与“已被压缩遮蔽”） */
  readonly onSurface: boolean
}
```

**为什么要特意算出 `onSurface: boolean`？**
想象你在排查一个问题：“Agent 明明在第 1 轮读到了 `README.md`，为什么第 15 轮它突然说不知道里面写了什么？”
你一搜 `"README"`，结果跳出：
- `main-session#2 (onSurface=false)` ← **真相大白！它确实读过，但在第 10 轮被压缩遮蔽掉了！**
- `main-session#4 (onSurface=true)` ← 这是压缩后的浓缩摘要，里面没保留某行细节！

**这就是“事件溯源 + Surface 标记 + 全文检索”三者联动带来的降维调试体验！**

### 3.3 片段上下文窗口裁剪 `makeSnippet()`

搜到关键词后，我们不能把 20,000 字符的工具输出整段糊到终端上，而是围绕命中点前后各取 `radius = 36` 字符并自动补上省略号 `…`：

```ts
/** 围绕关键词首次命中位置截取前后 radius 字符的摘要片段 */
function makeSnippet(text: string, keyword: string, radius = 36): string {
  const idx = text.toLowerCase().indexOf(keyword.toLowerCase())
  if (idx === -1) return text.slice(0, radius * 2)
  // 计算不越界的截取区间，并在发生截断的一侧补上省略号 `…`
  const start = Math.max(0, idx - radius)
  const end = Math.min(text.length, idx + keyword.length + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}
```

同时别忘了安全防护：导出 Markdown 表格（`exportSessionTimelineMarkdown`）时必须把 JSON 里的竖线 `|` 转义为 `\|`，否则一条普通文本就能把整张 Markdown 表格列数撑歪！

---

## 4. 反面踩坑对比：为什么不能在持久化存储里把 `fork()` 做成“只传指针不刷盘”？

```ts
// ❌ 危险做法：父会话内存里还有 3 条事件没 flush 落盘，子会话就直接打开父文件读前缀
const child = openParentFileFromDisk(parentId)
// 后果：子会话凭空少了父会话最近 3 轮对话，上下文发生静默撕裂！

// ✅ 正确做法（见 deepseek-harness docs/architecture.zh.md）：
// fork 时持久化后端必须先排空（drain/flush）父会话已打开写句柄中的待写事件，再截取前缀！
```

在我们当前同步 `appendFileSync` 的教学实现里，每次 `append` 已经即时落盘；但当你未来把存储层升级成异步缓冲写或 SQLite 批量提交时，请务必牢记这条“**先 drain 父句柄，再 fork 子前缀**”的铁律！

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/core/session/src/fork.ts` 与 `docs/subsystems/session.zh.md`：
- 官方专门提供了 `buildForkSeed()` 工具函数，在构建子会话种子前缀时同时处理未关闭轮次的合成收尾（synthetic closers）与 `{ inherited: true }` 标记；
- `Session.append()` 甚至在文档里特别警告插件作者：**只有 `Session` 构造函数和 `buildForkSeed` 可以创建 `session/end-seed` 标记**——其他插件若随意追加，会把自己前面的所有实时状态都误归类成“历史种子”！
- 在跨会话检索场景下，官方将“读/查询/搜索”拆成 `session-query` 与 `session-search` 两个独立能力包，允许未来无缝切换成 SQLite FTS5 或向量混合检索后端。

---

## 6. 动手实验与思考题

运行本讲相关实验与演示：

```bash
pnpm stage2:ex4       # 查看精确按 seq 分叉与 session/end-seed 界碑
pnpm stage2:capstone  # 观察搜索 "README" 命中的 onSurface=false vs true 对比！
```

**思考题：**
1. 如果你把父会话 `fork` 出子会话 B，然后又把子会话 B `fork` 出孙会话 C，它们的 `delegationDepth` 分别是多少？
2. 当 `searchSessions()` 搜索一个很长的会话时，为什么它直接遍历 `session.events()` 而不是 `session.deriveMessages()`？
3. 在 `exportSessionTimelineMarkdown()` 中，我们为什么要把 `|` 替换成 `\|`？还有哪些字符在 Markdown 表格或 HTML 回放页里需要转义？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-02-session-log/capstone/search-index.ts` 实现，零省略，可直接跟着复现会话摘要、全文检索与 Markdown 时间线导出全部功能。

<!-- BEGIN FULL-SOURCE:stage2-search -->

### 完整可运行源码（会话摘要、跨会话检索与时间线导出）

#### 配套核心模块：search-index.ts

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

<!-- END FULL-SOURCE:stage2-search -->

---

## 8. 2026 前沿拓展实验室

1. **会话引用（Session Reference）**：在 2026 年的 `deepseek-harness` 中（见 `packages/context/session-reference/`），你可以直接在新会话里 `@引用` 另一个历史会话的精炼投影！系统会把源会话内容作为 `form: 'recall'` 语义上下文注入当前会话，并把原文保存到 `spillStore` 供按需细读——**彻底打通了跨任务的长期工作记忆！**
2. **动手挑战**：给 `searchSessions()` 增加**正则模式（`isRegex?: boolean`）**与**时间范围过滤（`since?: number` / `until?: number`）**，并在 `cli.ts` 里新增 `/stats` 命令汇总整个数据目录下的总会话数、总事件数和压缩总次数。
3. **下一讲实战**：阶段 2 的压轴大作业 **[2.5 从零构建『Session TimeMachine 时光机会话库 + Web 回放器』](/stages/stage-02/05-capstone-session-timemachine)**！
