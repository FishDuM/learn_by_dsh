# 2.4 平行宇宙：会话分叉（Fork）、`session/end-seed` 界碑与跨会话检索

> **本讲目标**：把事件溯源前缀不变式用到两个高频实战场景——**任意边界分叉（Fork）**与**跨会话摘要检索（`search-index.ts`）**。读完本讲，你将明白为什么 Fork 需要 `{ inherited: true }` 界碑、为什么跨会话列表要先读 projection 缓存而不是全量冷读，以及检索命中里的 `onSurface: boolean` 如何帮助定位“模型为什么忘了某段信息”。

---

## 1. 两个天天会遇到的需求：试平行方案，以及找回旧会话

在真实研发工作流里，有两件事很快会变得绕不开：

1. **分支试验与上下文继承**：你和 Agent 花了 10 轮才把一个并发 Bug 摸清楚，接下来你想比较最小补丁方案 A 和重构方案 B——不想让失败的方案 A 污染主线对话，也不想重开新会话再喂一遍 10 轮背景。派发只读审查子代理、临时发起侧对话（side chat），本质上都是同一个操作：`session.fork(childId, upToSeq?)`。
2. **跨会话回溯**：硬盘上攒了上百个会话文件后，你记得 Agent 上个月排查过一个 `Proxy Identity` 问题，或者第 1 轮读过 `README.md` 但第 15 轮模型却说不知道里面写了什么——你需要能快速搜索并区分“仍在模型视野内”与“已经被压缩遮蔽”。

![阶段 2：Session Fork 分叉界碑、崩溃尾部修复与 v0 → v1 无损迁移](/images/stage2-fork-and-migration.svg)

---

## 2. 拆解 `Session.fork()` 的 4 个关键设计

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

### 2.1 `upToSeq` 精确截取前缀

传入 `upToSeq = forkPoint.seq` 时，`this.log.slice(0, upToSeq + 1)` 截取到该事件（包含它本身）。父会话在 `forkPoint` 之后追加的内容对子会话完全不可见。

### 2.2 血缘与委派深度继承

子会话自动带上 `parentSessionId: this.id` 与 `delegationDepth: (this.meta.delegationDepth ?? 0) + 1`。前者用来渲染会话分支树，后者直接为后续子代理 `maxDepth` 限制提供依据。

### 2.3 种子深冻结，物理隔离

`new Session(..., inheritedPrefix)` 在构造函数中校验 `ev.seq === this.log.length` 并执行 `cloneAndFreezeJson(ev)`，父子会话此后各自演进，不共享可变对象。

### 2.4 `{ inherited: true }` 界碑

从字节上看，子会话的前 20 条事件和父会话一模一样。如果没有 `session/end-seed { inherited: true, parentSessionId: this.id }` 这块界碑：

- 压缩插件分不清哪条未闭合的 `compaction/start` 是父会话遗留的，哪条是子会话自己的。
- 遥测统计可能把父会话跑过的工具调用再计一遍。
- UI 画不出“以上历史继承自父会话”的分隔线。

> [!WARNING]
> **Fork 安全边界**：如果父会话正停在 `assistant(tool-call)` 发出、但 `tool/result` 还没回来的半截步骤上，不能直接在这里切 `upToSeq` 做 Fork。否则子会话一发起请求就会因为 `tool_call_id` 缺失被模型接口拒绝（HTTP 400）。工程上应尽量在 `turn/end` 或工具配对平衡点分叉。

---

## 3. 从“存下来”到“找得到”：跨会话摘要、全文检索与读路径边界

磁盘上攒了几百个 `*.v1.jsonl` 后，`stages/stage-02-session-log/capstone/search-index.ts` 提供了轻量级的摘要与检索能力（对应官方 `packages/session-query/` 与 `packages/session-search/`）。

### 3.1 会话摘要 `summarizeSession()`

它一次性算出 9 个观测字段：`eventCount`、`surfaceCount`、`transcriptCount`、`turnCount`、`compactionCount`、`estimatedSurfaceTokens`、`parentSessionId`、`delegationDepth`、`label`。

### 3.2 跨会话列表的读路径防御：`cached` vs `unknown`

这里要特别提醒一条贯穿全书的工程边界（完整缓存实现见 **[阶段 9.3](/stages/stage-09/03-session-projections-and-cache)**）：

- **渲染会话列表（侧边栏、历史记录页）**：先读 `ctx.sessionProjections.getProjectionsFromCache(header, keys)`。某一行缓存缺失时，返回显式的 `{ kind: 'unknown' }`，**不要**在列表循环里自动打开完整日志冷读。否则一个慢会话就会拖慢整页列表加载。
- **用户主动触发全文检索**：像 `searchSessions()` 这样显式要求搜索事件负载的操作，才是冷读完整日志的合理入口。

### 3.3 `SearchHit` 里的 `onSurface: boolean`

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

排查“模型明明读过 `README.md` 却说不知道”时，搜索 `"README"` 如果返回：

- `main-session#2 (onSurface=false)`：确实读过，但在后续压缩中被遮蔽了。
- `main-session#4 (onSurface=true)`：当前模型可见的压缩摘要，里面可能漏掉了某条细节。

问题瞬间就能定位，不用对着几十轮日志肉眼翻。

### 3.4 上下文片段裁剪 `makeSnippet()`

工具输出动辄上万字符，检索结果围绕关键词首次命中位置前后各取 `radius = 36` 字符并补 `…`：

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

导出 Markdown 表格（`exportSessionTimelineMarkdown`）时，要把文本中的竖线 `|` 转义为 `\|`，避免撑乱列数。

**性能权衡**：教学版 `searchSessions()` 直接线性扫描每个 `*.v1.jsonl`，几十个本地会话很快；如果日志总量增长到几百 MB，就应该引入独立索引（如 SQLite FTS5）。这也是官方把 `session-query` 与 `session-search` 拆成独立能力包的原因。

---

## 4. 异步写入时的 Fork 陷阱：先 drain 父句柄，再截前缀

```ts
// 危险做法：父会话内存缓冲里还有 3 条事件没 flush 落盘，子会话就直接读磁盘文件
const child = openParentFileFromDisk(parentId)
// 后果：子会话凭空少了父会话最近 3 轮对话，上下文发生静默撕裂。

// 正确做法（完整单写者句柄与 flush 协议见阶段 9.2）：
// fork 时持久化后端必须先排空（drain/flush）父会话已打开写句柄中的待写事件，再截取前缀。
```

教学版 `appendFileSync` 每次追加都即时落盘，不会踩到这个问题；但当你换成异步缓冲写或 SQLite 批量提交时，**先 drain 父写句柄，再 fork 子前缀**是必须守住的顺序。

---

## 5. 进阶边界：`buildForkSeed()` 与冷会话读缓存

把 `fork` 和跨会话检索放到更大规模的工作区里时，还有三条值得守住的约束：
- `buildForkSeed()` 在构建子会话种子前缀时一并追加 `{ inherited: true }` 标记与合成收尾（synthetic closers）。即使父前缀本身以一条祖先标记结尾，新 fork 子会话仍会在精确的继承切口处拥有自己那条带 `{ inherited: true }` 的界碑。
- **只有 `Session` 构造函数和 `buildForkSeed` 可以创建 `session/end-seed` 标记**。其他插件随意追加，会把前面所有实时状态误归类成历史种子。
- 只读 `open(id, 'read')` 按 `stat().revision` 变更令牌缓存已配平的冷 Session，只在令牌变化时重读，而不是每次查询都重开磁盘文件。配套的 `SessionHandle` 单写者锁见 **[阶段 9.2](/stages/stage-09/02-compressed-generations-and-handles)**，而列表页用的 `ctx.sessionProjections` checkpoint 缓存见 **[阶段 9.3](/stages/stage-09/03-session-projections-and-cache)**。

---

## 6. 动手实验与思考题

运行本讲实验与演示：

```bash
pnpm stage2:ex4       # 查看精确按 seq 分叉与 session/end-seed 界碑
pnpm stage2:capstone  # 观察搜索 "README" 命中的 onSurface=false vs true 对比
```

**思考题：**
1. 如果把父会话 `fork` 出子会话 B，又把 B `fork` 出孙会话 C，它们的 `delegationDepth` 分别是多少？
2. `searchSessions()` 为什么遍历 `session.events()` 而不是 `session.deriveMessages()`？
3. 除了 Markdown 表格里的 `|`，把会话内容渲染进 HTML 回放页时还需要转义哪些字符？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-02-session-log/capstone/search-index.ts` 实现，零省略，可直接对照复现会话摘要、全文检索与 Markdown 时间线导出。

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

## 8. 拓展实验与下一步

1. **会话引用（Session Reference）**：在 `deepseek-harness` 的 `packages/context/session-reference/` 中，新会话可以直接 `@引用` 另一个历史会话的投影结果，以 `form: 'recall'` 注入上下文，原文则留在 `spillStore` 供按需细读。
2. **动手挑战**：给 `searchSessions()` 增加正则模式（`isRegex?: boolean`）与时间范围过滤（`since?: number` / `until?: number`），并在 `cli.ts` 里新增 `/stats` 命令汇总当前数据目录下的会话数、事件数与压缩次数。
3. **阶段 2 综合项目**：[2.5 从零构建『Session TimeMachine 时光机会话库 + Web 回放器』](/stages/stage-02/05-capstone-session-timemachine)。
