# 02 追加写会话、分代 gzip、投影与全文检索

如果说微内核决定了一个 Agent 框架“能不能把组件装起来”，那么会话存储层决定的就是它“能不能长期稳定地活下去”。在真实使用中，一个活跃的编程会话可能持续数小时、经历数百次工具调用、包含上百 KB 的文件快照和编译错误输出；与此同时，用户还可能打开两个终端窗口同时查看同一条会话、中途按 `Ctrl+C` 强制退出、或者在几周后用关键词把当时那次排障过程搜出来。

如果继续沿用“把 `messages[]` 数组直接 `JSON.stringify` 覆盖写回一个文件”的做法，很快就会撞上四堵墙：半写损坏（写到一半进程崩溃导致整份会话不可读）、双端覆盖（两个进程互相把对方的最新消息抹掉）、内存膨胀（每次启动都要把全量历史反序列化进堆内存）、以及 UI 与模型视图撕裂（前端想折叠显示一条大输出，模型却需要完整的上下文因果链）。

`@my-dsh/session` 用一套清晰的事件溯源架构系统性地解决了这四个问题：以**只追加（append-only）事件日志**为唯一事实源，利用 **Surface Replace 双视图**解耦持久化历史与展示层投影，通过 **`SessionHandle` 单写租约 + `AsyncDisposable`** 防止多进程写冲突，使用 **gzip 分代快照**与 **`v0 → v1 → v2` 迁移链**控制长期体积与格式演进，并在只读侧提供 **`SessionProjectionRegistry` 与 `SessionSearchIndex`**。

---

## 只追加事件日志与 Surface Replace 双视图

只追加日志（Append-Only Log）的第一条铁律是：**已经落盘的历史事件永不原地修改，也永不删除**。每一次用户发言、模型流式输出定稿、工具调用请求、工具结果返回、上下文压缩、标题更新，都表现为一条带有单调递增序号 `seq`、全局唯一 `id`、时间戳 `ts` 和判别标签 `type` 的不可变事件记录（以 JSONL 行格式写入）。

这种设计立刻带来三个工程收益：崩溃恢复变得非常简单（只需丢弃末尾可能不完整的半行 JSON，前面所有行依然 100% 合法）；审计与回放变得天然可用（重放到任意 `seq` 就能还原当时的完整状态）；多消费者可以各自维护独立的游标位置，彼此不干扰。

然而，纯粹的“只追加”很快会碰到一个现实的表达难题：**上下文压缩（compaction）与工具输出折叠**。假设会话运行到第 180 条事件，总 token 数已经逼近窗口上限。压缩器生成了一条高密度摘要，希望模型从下一轮开始看到的是“系统提示 + 摘要 + 最近 20 条消息”，而不是前面那 160 条冗长日志。但是，我们**绝不能**把前 160 条事件从磁盘上删掉——因为用户往上滚动历史记录时依然要看得到它们，搜索索引和回放调试器也需要完整原始事实。

`@my-dsh/session` 的解法是引入 **Surface Replace（表面视图替换）双视图机制**：

- **Raw Log View（原始事实视图）**：完整保留从 `seq = 1` 到 `seq = N` 的每一条原始事件。用于历史翻阅、全文检索、审计导出和故障复盘。
- **Surface View（模型表面视图）**：维护一份可推导的“当前活跃上下文序列”。当一条 `surface.replace` 事件被追加进日志时，它声明“从当前 `seq` 起，用以下节点列表（或摘要引用 + 保留区间）替换此前 `[fromSeq, toSeq]` 在模型上下文中的投影”。

```ts
export interface BaseSessionEvent {
  seq: number
  id: string
  ts: number
  type: string
}

export interface MessageEvent extends BaseSessionEvent {
  type: 'message.appended'
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
}

export interface SurfaceReplaceEvent extends BaseSessionEvent {
  type: 'surface.replace'
  fromSeq: number
  toSeq: number
  summary: string
  reason: 'compaction' | 'redaction' | 'manual'
}

export type SessionEvent = MessageEvent | SurfaceReplaceEvent

export interface SurfaceNode {
  kind: 'message' | 'summary'
  seq: number
  role?: 'user' | 'assistant' | 'tool'
  content: string
}

export function deriveSurfaceView(events: readonly SessionEvent[]): SurfaceNode[] {
  let surface: SurfaceNode[] = []
  for (const ev of events) {
    if (ev.type === 'message.appended') {
      surface.push({
        kind: 'message',
        seq: ev.seq,
        role: ev.role,
        content: ev.content,
      })
    } else if (ev.type === 'surface.replace') {
      const kept = surface.filter((n) => n.seq < ev.fromSeq || n.seq > ev.toSeq)
      const replacement: SurfaceNode = {
        kind: 'summary',
        seq: ev.seq,
        content: ev.summary,
      }
      kept.push(replacement)
      kept.sort((a, b) => a.seq - b.seq)
      surface = kept
    }
  }
  return surface
}
```

这个模型关键好处在于：**压缩本身也是一条普通的追加事件**。如果以后发现某个版本的压缩摘要丢了关键信息，你甚至不需要“撤销删除”，只需要追加一条新的事件或切换不同的派生策略，就能从原始日志重新构建上下文。

---

## `SessionHandle`：单写租约、心跳与 `AsyncDisposable`

在多界面并存的桌面与 CLI 环境里，“同一个会话被两个进程同时写”不是边缘情况，而是每天都会发生的日常。例如，你在终端 A 跑着长任务，在终端 B 又敲了一条命令恢复同一个 `sessionId`；或者 Electron 渲染进程与后台 CLI 守护进程同时触碰了同一个会话目录。

为了守住单调 `seq` 与只追加日志的完整性，`@my-dsh/session` 将读写权限严格拆开：任意数量的读者可以并发打开会话读取快照或尾随追加日志，但**同一时刻最多只允许一个写者持有 `SessionHandle` 租约（Single-Writer Lease）**。

租约文件通常是一个包含 `{ pid, ownerId, acquiredAt, heartbeatAt, ttlMs }` 的小型 JSON 锁文件，并通过原子创建（`open` 标志 `wx` / `O_CREAT | O_EXCL`）抢占。写者在持有期间定期刷新 `heartbeatAt`（例如每 5 秒续租一次，`ttlMs` 设为 15 秒）：

- 如果第二个写者尝试获取同一会话，且现有租约的 `heartbeatAt + ttlMs > now`，则直接快速失败并抛出 `SessionLockedError`，告知当前持有者信息（进程 PID、创建时间），绝不静默覆盖。
- 如果现有租约已过期（常见于原进程被 `SIGKILL` 强杀或机器突然断电），新写者可以安全接管租约，并在接管前记录一条恢复告警事件。
- 通过实现 ES 标准的 `[Symbol.asyncDispose]()`，调用方可以直接用 TypeScript 5.2+ 的 `await using handle = await store.openWriter(sessionId)` 语法。无论代码块是正常返回、提前 `return` 还是中途抛出异常，租约都会在离开作用域时先刷盘（flush + fsync）再原子释放。

```ts
export interface WriterLease {
  ownerId: string
  pid: number
  acquiredAt: number
  heartbeatAt: number
  ttlMs: number
}

export class SessionHandle implements AsyncDisposable {
  private disposed = false
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    readonly sessionId: string,
    readonly lease: WriterLease,
    private readonly onRenew: () => Promise<void>,
    private readonly onFlushAndRelease: () => Promise<void>,
  ) {
    const interval = Math.max(1000, Math.floor(lease.ttlMs / 3))
    this.timer = setInterval(() => {
      if (!this.disposed) {
        void this.onRenew().catch(() => undefined)
      }
    }, interval)
    this.timer.unref?.()
  }

  assertOpen(): void {
    if (this.disposed) {
      throw new Error(`SessionHandle "${this.sessionId}" is already disposed`)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    await this.onFlushAndRelease()
  }
}
```

注意 `this.timer.unref?.()` 这个小细节：如果调用方因为某种意外忘记释放句柄，这个续租定时器也不应该阻止 Node.js 进程正常退出。当然，真正严谨的工程代码始终会配合 `await using` 使用，从语法层面消除漏释放的可能。

---

## Gzip 分代快照与磁盘布局

只追加日志解决了正确性，却会带来另一个线性增长的问题：如果一个会话跑了半年、累积了数万条事件和几十 MB 的工具输出，每次打开会话都要从第 1 行 JSONL 一直扫描并反序列化到最后一行，冷启动延迟很快就会不可接受。

`@my-dsh/session` 的存储布局结合了“热段追加 + 冷段 gzip 分代归档 + 定期检查点快照”三层机制：

![只追加日志、gzip 分代归档与 v0→v1→v2 迁移流程](/images/v6-session-gzip-generations.svg)

典型的单个会话目录结构如下：

```text
sessions/<sessionId>/
  manifest.json            # schemaVersion, latestSeq, activeGen, headOffset
  lock.json                # 单写租约（仅活跃写者存在时保留）
  gen-0001.jsonl.gz        # 已封存的冷段（seq 1..1000，只读，gzip 压缩）
  gen-0002.jsonl.gz        # 已封存的冷段（seq 1001..2000）
  head.jsonl               # 当前活跃热段（seq 2001..N，只追加）
  snapshot-0002.json.gz    # 在 seq=2000 处固化的 Surface View 与元数据快照
```

这种分代策略有几个非常务实的好处：

1. **压缩比极高且零写放大**：文本型对话、代码 diff 和 JSON 结构经过 gzip 压缩后通常能缩小 65%~85%。冷段一旦封存就永远不再修改，写放大严格为零，不会像反复重压缩单个大文件那样在每次追加时重写几十 MB 数据。
2. **滚动切分原子化**：当 `head.jsonl` 达到阈值（例如 2 MB 或 500 条事件）时，后台先流式压缩生成临时文件 `gen-0003.jsonl.gz.tmp`，校验 CRC 与字节数后原子 `rename` 为 `gen-0003.jsonl.gz`，再更新 `manifest.json`（同样通过 `.tmp -> rename` 原子替换），最后截断或切换新的 `head.jsonl`。任何一步崩溃重启，都能从 `manifest.json` 判断真实进度，绝不会丢数据。
3. **快速冷启动**：打开会话时，系统只需加载最新的 `snapshot-0002.json.gz`（已是派生好的表面视图），再增量回放 `head.jsonl` 中从 `seq = 2001` 开始的少量最新事件，即可在几毫秒内恢复可交互状态。只有在用户主动向上翻阅早期历史或重建索引时，才按需解压对应的 `gen-xxxx.jsonl.gz`。

---

## `v0 → v1 → v2` 增量模式迁移

任何活过三个版本的系统，其持久化事件格式一定会发生变化。`v0` 可能只是一个扁平的 `{ role, text }` 数组；`v1` 引入了单调 `seq` 和独立事件信封 `{ seq, id, ts, type, payload }`；`v2` 又增加了 `schemaVersion`、`surface.replace` 与工具调用结构化块（content parts）。

最危险的做法是在业务代码里到处写 `if (ev.text !== undefined) ... else if (ev.content !== undefined) ...`。这种“兼容性散弹枪”会让所有上层投影器、压缩器和 UI 组件都背上历史包袱。`@my-dsh/session` 采用的是**入口处顺序迁移管道（Sequential Migration Pipeline）**：

- 每份会话的 `manifest.json` 明确记录 `schemaVersion`；
- 迁移器只定义相邻版本之间的纯函数：`v0 → v1` 与 `v1 → v2`；
- 读入旧会话时，先校验原文件并生成备份，再按 `v0 → v1 → v2` 链式升级，直到到达当前内核要求的 `CURRENT_SCHEMA_VERSION = 2`；
- 一旦进入内核内存和后续组件（投影器、搜索索引、LLM 装配器），代码里看到的**永远只有最新的 v2 类型**。

```ts
export interface MigrationStep {
  from: number
  to: number
  migrate: (raw: Record<string, unknown>) => Record<string, unknown>
}

export class SchemaMigrator {
  private readonly steps = new Map<number, MigrationStep>()

  constructor(steps: MigrationStep[]) {
    for (const step of steps) {
      if (step.to !== step.from + 1) {
        throw new Error(`Migration must be incremental: ${step.from} -> ${step.to}`)
      }
      this.steps.set(step.from, step)
    }
  }

  upgrade(doc: Record<string, unknown>, targetVersion: number): Record<string, unknown> {
    let current = doc
    let version = typeof current.schemaVersion === 'number' ? current.schemaVersion : 0
    if (version > targetVersion) {
      throw new Error(
        `Session schema v${version} is newer than supported v${targetVersion}`,
      )
    }
    while (version < targetVersion) {
      const step = this.steps.get(version)
      if (!step) {
        throw new Error(`Missing migration step from v${version}`)
      }
      current = step.migrate(current)
      version = step.to
    }
    return current
  }
}
```

注意这段代码里的一个关键防线：`if (version > targetVersion) throw ...`。它防止用户在降级运行旧版 CLI 时，无意间把新版写出的 `v2` 会话按旧格式重新序列化并悄悄抹掉新字段。

---

## `SessionProjectionRegistry` 与 `SessionSearchIndex`

随着系统复杂度上升，越来越多模块想从会话流中提炼自己的只读视图：侧边栏需要会话标题与最后活跃时间，计费面板需要累计输入/输出/缓存 token 数，工具审查面板需要待确认的写操作清单，终端状态栏需要当前分支与计划进度。如果每个组件都自己遍历一遍完整事件流，不仅 CPU 浪费严重，而且各自对边界事件（比如 `surface.replace` 或取消流）的处理口径很容易出现分歧。

`@my-dsh/session` 通过 **`SessionProjectionRegistry`** 把这类派生逻辑标准化为“纯折叠器（Pure Reducer）”：每个投影声明唯一 `id`、初始状态 `initial()` 以及增量转移函数 `apply(state, event)`。注册表统一维护游标，新事件追加时只把最新一条 `event` 喂给所有投影；检查点快照甚至可以把投影状态一并固化下来，实现“打开即显示”。

![SessionProjectionRegistry 派生投影与 SessionSearchIndex 倒排索引](/images/v6-projections-and-search.svg)

全文检索则是另一类典型的跨会话派生视图。用户往往只记得“上周改过一个叫 `RunnerFailureRule` 的类”或者“报错里提到了 `EADDRINUSE`”，却记不清是哪一天、哪个目录开的会话。`SessionSearchIndex` 为此维护了一个轻量级的本地倒排索引（支持按会话 ID、角色、时间戳范围过滤，并输出带上下文窗口的高亮摘要）：

- **分词策略兼顾中英文与代码标识符**：纯空格分词对中文几乎无效，对驼峰命名（`SessionSearchIndex`）和下划线标识符（`surface_replace`）也不友好。索引器通常在英文/代码段切分驼峰与符号边界，在中文段生成 2-gram / 3-gram 滑窗词元，同时保留小写化原始标识符以便精确命中。
- **增量更新与崩溃可重建**：每当新事件落盘，索引器仅对新增文本更新倒排表并推进该会话的 `indexedSeq` 游标；因为唯一事实源始终是会话目录里的只追加事件日志，即使索引文件被误删或升级分词算法，也可以随时从磁盘无损重建。
- **严格隔离冷热读写**：索引查询绝不能阻塞正在进行的工具执行或流式输出。索引更新走微内核的 `parallel` 事件通道并带批处理队列，即使后台正在为几千条历史消息建立索引，前台对话依然保持流畅响应。

---

## 动手练习

1. **验证双视图一致性**：基于本章的 `deriveSurfaceView` 构造一组包含 6 条 `message.appended` 和 1 条 `surface.replace(fromSeq: 2, toSeq: 4)` 的事件序列，断言原始数组长度仍为 7，而表面视图恰好包含 `seq=1`、`summary`、`seq=5`、`seq=6` 四个节点且顺序严格递增。
2. **实现租约接管测试**：模拟一个 `heartbeatAt` 已超过 `ttlMs` 的陈旧 `lock.json`，测试新写者可以安全接管；再模拟一个未过期的活跃租约，确认第二个写者会确定性地抛出 `SessionLockedError`，且不会篡改原锁文件。
3. **补充 `v0 → v1 → v2` 迁移链**：使用 `SchemaMigrator` 编写两步迁移：第一步把 `messages: [{ role, text }]` 升级为带单调 `seq` 的事件数组；第二步把 `text` 字段迁移为 `content` 并写入 `schemaVersion: 2`。另外测试传入 `schemaVersion: 3` 的文档时，是否如预期抛出版本过新错误。
4. **思考题**：当 `head.jsonl` 滚动切分为 `gen-xxxx.jsonl.gz` 的那一瞬间，如果另一个只读进程恰好正在打开这个会话读取 `manifest.json`，你应该如何安排“写临时 gzip -> rename -> 更新 manifest -> 截断 head”的先后顺序，才能保证读进程永远不会读到“既不在 `head` 也不在 `gen`”的空洞区间？
