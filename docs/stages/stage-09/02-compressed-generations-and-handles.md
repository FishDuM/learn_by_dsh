# 9.2 压缩代际会话存储、`SessionHandle` 单写锁与迁移链

> **本讲目标**：把阶段 2 的教学版 JSONL 追加日志升级为能扛住长期运行的生产级存储引擎 `ProductionSessionStore`。我们将深入剖析品牌类型 `SessionId` / `SessionPersistenceRevision`、单写租约锁与 `await using` 资源释放、gzip 压缩代际文件（`v0 → v1 → v2`）、相邻静态迁移链的源文件保护原则、仅头部 `stat()` / `list()` 扫描，以及撕裂尾恢复与写后批处理重试机制。
>
> **配套实验**：`pnpm stage9:ex2` ｜ **核心源码**：`stages/stage-09-boot-storage-and-wire/capstone/production-persistence.ts`

---

## 1. 从“能跑的日志”到“敢交生产用户的存储”

在阶段 2 中，我们用纯文本 `.jsonl` 实现了一套干净的事件溯源引擎：每次发生对话或工具调用，往文件末尾追加一行 JSON，进程重启时从头重放。对于短会话和本地实验，这套方案清晰又好调。

可一旦把 Agent 放到真实用户手里连续跑上几个月，四个现实问题会同时撞上来：

1. **体积膨胀**：长会话里充满代码块、文件读取结果和流式输出分片，纯文本 JSONL 很快就能涨到几十 MB。用户打开历史列表时如果还要把每个文件全文解析一遍，界面会肉眼可见地卡顿。
2. **双写踩踏**：用户同时在终端 CLI 和桌面窗口打开同一个会话，或者后台任务与前台交互并发写入。如果没有严格的单写租约，两边的内存 `lastSeq` 很快会分叉，后落盘的一方会直接覆盖前一方的新事件。
3. **格式演进与回滚风险**：产品迭代必然会修改事件格式（比如新增 `stream` 定时记录或 `tags` 元数据）。如果迁移脚本原地覆写旧文件，一旦升级中途崩溃或者用户想回退到旧版本客户端，整段历史对话就彻底没了。
4. **部分写与诊断噪音**：进程被 `kill -9` 时，最后一个 gzip 块可能只写了一半（撕裂尾）；而模型 API 调用失败时的重试记录（`assistant/attempt`）非常有助于排障，却绝对不能混进发给下一轮 LLM 的上下文消息里。

`production-persistence.ts` 正是为解决这四个问题而设计的。它用大约七百行代码，给出了生产级会话存储的六条硬不变量。

![阶段 9：压缩代际会话文件、单写租约与相邻迁移链](/images/stage9-session-handle-generations.svg)

---

## 2. 品牌类型与五种强类型错误：把非法状态拦在调用边界

在深入 I/O 之前，我们先看两个极轻却极有效的类型防线：**品牌类型（Branded Types）** 与 **语义化错误体系**。

```ts
export type SessionId = string & { readonly __brand: 'SessionId' }
export type SessionPersistenceRevision = string & { readonly __brand: 'SessionPersistenceRevision' }
```

在普通 TypeScript 代码里，`sessionId`、`filePath` 和 `revision` 都是 `string`，编译器不会阻止你把文件路径误传给 `store.stat(filePath)`。加上 `{ readonly __brand: ... }` 交集类型后，运行时没有任何额外开销，编译期却强制所有入口必须经过 `asSessionId(id)` 校验（仅允许字母、数字、点、下划线与连字符，顺手彻底封死了 `../` 路径穿越漏洞）。

与之配套的是一组职责清晰的强类型错误类：

| 错误类 | 触发时机 | 调用方应采取的策略 |
| :--- | :--- | :--- |
| `SessionAlreadyOwnedError` | 同一 `SessionId` 已被另一活跃写句柄持有 | 退化为只读打开，或提示用户该会话正在被占用 |
| `SessionReadOnlyError` | 对 `access: 'read'` 句柄调用 `append()` | 开发期 Bug，显式失败绝不静默丢弃写入 |
| `SessionHandleClosedError` | 对已 `close()` 的句柄执行 `read` / `append` / `flush` | 拦截悬空引用，防止状态泄漏 |
| `SessionFormatUnsupportedError` | 遇到 `formatVersion > 2` 或 `< 0` 的未来/非法格式 | 阻止旧内核误写高版本数据 |
| `SessionPersistenceCorruptionError` | 文件头缺失或首行 JSON 不可解析 | 将损坏会话标记隔离，不拖垮列表枚举 |

把错误从笼统的 `new Error(...)` 拆分成这五种具名类，调用方就能用 `instanceof` 做出精确恢复，而不是到处解析中文报错字符串。

---

## 3. 代际压缩文件与相邻静态迁移链：`v0 → v1 → v2`

`ProductionSessionStore` 为每个会话分配独立目录 `<baseDir>/<sessionId>/`，并使用 `node:zlib` 的 gzip 压缩按代际版本命名文件：

- `v0`：`session.jsonl.gz`（最早期格式，例如简化的 `{ type: 'msg', text: '...' }`）；
- `v1`：`session.v1.jsonl.gz`（标准化 `seq`、`type`、`ts`、`data` 四字段）；
- `v2`：`session.v2.jsonl.gz`（支持 `assistant/message` 携带紧凑定时 `stream` 记录与规范化 `tags` 头）。

### 为什么迁移必须写成相邻链而不是 N×N 矩阵？

随着产品演进到 `v3`、`v4`，如果为每一对 `(旧版本, 新版本)` 都写一个转换函数，代码量会按 $O(N^2)$ 爆炸。`migrateSessionToV2()` 采用的是严格的**相邻静态迁移链**：

```text
v0 ──(migrateV0ToV1)──▶ v1 ──(migrateV1ToV2)──▶ v2
```

未来若要新增 `v3`，只需补写一个 `migrateV2ToV3()` 并接在链条末尾即可，所有历史代际都能自动逐级收敛到最新版本。

### 读打开不写盘，写打开不动源文件

迁移过程里最容易被忽略的安全性准则，是**“保护历史源文件”**。在 `store.open(id, options)` 中：

1. **只读打开（`access: 'read'`）**：发现磁盘上是 `v0` 或 `v1` 时，仅在内存中执行 `migrateSessionToV2()` 返回归一化事件视图，**绝不向磁盘写入任何文件**。这样用户只是浏览旧历史，绝不会意外触发文件系统改动。
2. **写入打开（`access: 'write'`）**：发现 `migratedFrom < 2` 时，先检查 `session.v2.jsonl.gz` 是否尚不存在；如果不存在，则通过 `.tmp` 临时文件写入并 `fs.renameSync()` 原子发布一份新的 `session.v2.jsonl.gz` 在旧文件旁边——**绝不重命名、覆盖或删除原有的 `session.jsonl.gz` 或 `session.v1.jsonl.gz`**。

这样一来，即使升级后新版本出现逻辑缺陷，旧版本的 `v0` 文件字节级完好无损，随时可以安全回退。

---

## 4. `SessionHandle` 单写租约、有界批处理与 `flush()` 强屏障

打开会话后，调用方拿到的是一个实现 `AsyncDisposable` 的 `SessionHandle` 对象，可以直接配合 TypeScript 5.2+ 的显式资源管理语法使用：

```ts
await using handle = await store.open(sid, { access: 'write', createIfMissing: true })
await handle.append([{ type: 'user/message', data: { text: '你好' } }])
await handle.flush()
// 离开作用域时自动触发 [Symbol.asyncDispose] -> close()，刷盘并释放单写锁！
```

### 进程内单写租约

`ProductionSessionStore` 内部维护 `private readonly activeWriters = new Set<SessionId>()`。当 `open(id, { access: 'write' })` 被调用时，若 `id` 已在集合中，立即抛出 `SessionAlreadyOwnedError`；若打开过程中发生异常（例如文件头损坏），`catch` 分支会确保把 `id` 从 `activeWriters` 中清理掉，绝不留下死锁。只有在 `close()` 的 `finally` 块里，写锁才会被正式释放。

### 有界写后批处理与失败保留重试

频繁的流式小事件如果每条都立即做一次全量 `gzipSync + writeFileSync + renameSync`，磁盘写放大将非常惊人。因此 `SessionHandle` 引入了 `batchWindowMs`（默认 `25ms`）的有界写后缓冲：

- 调用 `append()` 时，事件立即被分配单调递增的 `seq` 和 ISO 时间戳，压入 `pendingBuffer`，标记 `dirty = true`，并启动一个单次定时器 `scheduleFlush()`。
- 调用 `read()` 时，如果 `pendingBuffer` 非空，会返回 `[...events, ...pendingBuffer]` 的合并视图，保证同一个句柄内“写完立即可读”。
- 调用 `flush()` 时，它扮演**强持久化屏障**：立刻取消定时器、将快照写入 `.tmp` 并原子 `renameSync` 替换目标文件。只有磁盘写入彻底成功后，才会把 `pendingBuffer` 合并进已落盘 `events` 并清空 `dirty`。如果 `beforeDiskWrite` 或磁盘写抛出异常，`dirty` 保持为 `true`、`pendingBuffer` 原封不动保留，同时把错误响亮抛给调用方——下次重试 `flush()` 时一条数据都不会丢！

---

## 5. 仅头部 `stat()` / `list()`、撕裂尾恢复与 log-only 事件

生产界面的左侧会话列表往往同时展示几十上百个历史会话。如果列表页调用 `open()` 把所有事件全反序列化出来，内存和延迟都会失控。

为此，`store.stat(id)` 只做三件事：定位最高代际文件、解压后截取**首行** `PersistedSessionHeader` JSON、结合 `id:version:size:mtimeMs` 用 SHA-256 生成 24 位不透明令牌 `SessionPersistenceRevision`。正文事件一行都不解析。`store.list()` 则遍历 `<baseDir>` 下的子目录逐个调用 `stat()`，并在遇到单个坏目录或非会话目录时安全跳过，避免一颗老鼠屎坏了一锅汤。

### 撕裂尾恢复（Torn-Tail Recovery）

当进程被突然强杀导致 gzip 文件末尾缺了几个字节时，常规的 `zlib.gunzipSync()` 会直接抛出 `unexpected end of file`。`decompressWithTornTailRecovery()` 先尝试完整解压；一旦捕获异常，就回退到 `{ finishFlush: zlib.constants.Z_SYNC_FLUSH }` 尽量抢救完整前缀字节。随后 `parseJsonlSafe()` 逐行解析 JSONL，只要遇到首个损坏行就立刻停止并标记 `droppedTail = true`，保住前面所有连续有效的历史事件。

### `developer/message` 与 `assistant/attempt` 的语义分层

在事件类型表 `ProductionEventMap` 中，有两类专门为生产运行时服务的记录：

- `developer/message`：记录运行时工具的动态增删（`tool-addition` / `tool-removal`）。`deriveMessagesFromProductionEvents()` 会将其投影为带有 `[developer]` 前缀的上下文提示消息，让模型明确感知自己的工具箱发生了变化。
- `assistant/attempt`：记录某次失败或被限流的 API 调用尝试（含 `attemptIndex`、`errorMessage`、`durationMs`）。它是纯 **log-only** 审计事件，与投递水位线事件 `session-log-deepseek/delivery-accepted` 一样，在 `deriveMessagesFromProductionEvents()` 中被显式跳过——既保留了完整的排障黑匣子，又保证不会污染模型的对话上下文。

---

## 6. 动手实验与思考题

运行下列命令，亲自观察代际并存、只读不写盘与失败保留重试的行为：

```bash
# 查看 CLI 演示的 v0 -> v2 代际文件结构
pnpm stage9:cli -- --inspect-generations

# 运行阶段 9 测试（重点观察用例 6～10）
pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts
```

**思考题**：
1. 为什么在 `store.open()` 的写模式里，生成 `session.v2.jsonl.gz` 必须使用“写 `.tmp` 再 `renameSync`”而不是直接 `fs.writeFileSync(v2Path, compressed)`？
2. 在 `stat(id)` 里，`SessionPersistenceRevision` 使用了 `id:version:size:mtimeMs` 的 SHA-256 摘要。如果两个进程在同一个文件系统毫秒粒度内先后两次覆盖写同一个会话，且文件压缩后恰好字节数相同，有没有可能出现修订号碰撞？在生产中可以如何进一步加固？
3. 当前的 `activeWriters` 是进程内 `Set<SessionId>`。如果将来部署了两个独立的 Node.js 进程同时访问同一个 `storageDir`，该如何把单写租约升级为跨进程锁（例如锁文件、`flock` 或 SQLite WAL）？

---

## 7. 前沿拓展

当会话存储从单机本地目录走向团队协作和云端托管时，本讲的几个核心原语可以自然平滑地演化到更大规模：

- **分段追加与定期压缩（Segment Rollover）**：对于超长会话，单次 `flush()` 重写整个 gzip 文件的写放大与会话总长度成正比。生产系统通常会把历史事件切分为不可变的只读段文件（segment），当前活跃写入只落在最新小段或预写日志（WAL）里，后台线程再异步合并成压缩代际。
- **真正的多字节流式头部读取**：当前 `stat(id)` 为了简化演示仍先读入文件缓冲区再取首行；如果单个会话超过数十 MB，可以改用 `zlib.createGunzip()` 流式解压，读到第一个 `\n` 字节后立即 `destroy()` 解压流，将列表扫描的峰值内存压到几 KB。
- **内容寻址的附件外置**：当对话里包含大段图片、PDF 或巨型工具输出时，可以把二进制载荷按 SHA-256 外置到独立 blob 目录，gzip 会话日志里只存引用哈希。这样即便多次 `fork()` 分叉会话，存储空间也不会翻倍。

---

<!-- BEGIN FULL-SOURCE:stage9-ex2-persist -->

### 完整可运行源码（压缩代际持久化与 SessionHandle 单写者锁）

#### 示例 9-2：gzip 压缩代际、撕裂尾修复与 v0→v2 迁移

完整文件：`stages/stage-09-boot-storage-and-wire/examples/02-compressed-generations-and-locks.ts`

```ts
/**
 * 示例 02：gzip 压缩代际文件、单写锁与静态迁移链 v0 -> v1 -> v2
 * 运行命令：`pnpm stage9:ex2`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  deriveMessagesFromProductionEvents,
  ProductionSessionStore,
  SessionAlreadyOwnedError,
} from '../capstone/production-persistence.ts'

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-ex2-'))
  try {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('ex2-session')

    // 1. 构造一份历史 v0 压缩代际文件
    store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'v0 示例' },
      [{ type: 'msg', text: '旧格式用户消息' }],
    )
    console.log('1) 初始代际文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))

    // 2. 只读打开：纯内存迁移，磁盘仍只有 v0
    const reader = await store.open(sid, { access: 'read' })
    console.log('2) 只读打开后磁盘文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    await reader.close()

    // 3. 写入打开：在原文件旁独占发布 v2，并锁定单写租约
    await using writer = await store.open(sid, { access: 'write' })
    try {
      await store.open(sid, { access: 'write' })
    } catch (err) {
      console.log('3) 并发写锁拦截:', err instanceof SessionAlreadyOwnedError ? err.message : err)
    }

    await writer.append([
      {
        type: 'assistant/attempt',
        data: { attemptIndex: 1, provider: 'deepseek', model: 'deepseek-chat', errorMessage: 'timeout', durationMs: 300 },
      },
      {
        type: 'assistant/message',
        data: {
          content: [{ type: 'text', text: '迁移成功并完成回答！' }],
          stream: [{ offsetMs: 12, kind: 'text', delta: '迁移成功' }],
        },
      },
    ])
    await writer.flush()

    const events = await writer.read()
    console.log('4) 写后磁盘代际文件:', store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    console.log(`5) 事件总数=${events.length}，可见消息数=${deriveMessagesFromProductionEvents(events).length}`)
    console.log('6) stat(id) 头部摘要:', store.stat(sid)?.revision)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 配套核心模块：production-persistence.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/production-persistence.ts`

```ts
/**
 * 阶段 9 核心模块 2：生产级压缩代际会话持久化与 `SessionHandle` 单写锁
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/persistence.ts（代际文件、单写租约、撕裂尾恢复）
 * - packages/core/session/src/migration.ts（v0 -> v1 -> v2 相邻静态迁移链）
 * - packages/core/session/src/records.ts（developer/message、stream 记录、assistant/attempt）
 *
 * 核心不变量：
 * 1. 单写锁（Single-Writer Lease）：同一进程内同一个 `SessionId` 同时只能有一个活跃写句柄。
 * 2. 只读与已关闭守卫：对只读句柄调用 `append()` 抛出 `SessionReadOnlyError`；
 *    对已关闭句柄调用 `read/append/flush` 抛出 `SessionHandleClosedError`。
 * 3. 有界写后缓冲（Write-Behind Batch Window）：按固定窗口合并落盘；
 *    `flush()` 作为强屏障，若底层写入失败会显式抛出错误并保留失败批次供重试。
 * 4. 代际压缩文件（`node:zlib` gzip）：
 *    - v0: `session.jsonl.gz`
 *    - v1: `session.v1.jsonl.gz`
 *    - v2: `session.v2.jsonl.gz`
 * 5. 相邻静态迁移链 `v0 -> v1 -> v2`：
 *    - 只读打开：纯内存迁移，绝不写入磁盘；
 *    - 写入打开：在原文件旁边独占发布 `session.v2.jsonl.gz`，绝不重命名、覆盖或删除旧代际文件。
 * 6. 仅头部 `stat(id)` 与 `list()`：只读取压缩文件首行 header 并生成不透明 `SessionPersistenceRevision`，
 *    不解析正文事件。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import type { ContentBlock, Message } from '../../stage-02-session-log/capstone/session-engine.ts'

// ===================== 1. 品牌类型（Branded Types） =====================

/** 品牌化的会话 ID，防止与普通字符串混用 */
export type SessionId = string & { readonly __brand: 'SessionId' }

/** 品牌化的持久化修订令牌，供缓存/乐观并发比对使用 */
export type SessionPersistenceRevision = string & { readonly __brand: 'SessionPersistenceRevision' }

/** 将普通字符串安全地构造为 `SessionId` */
export function asSessionId(id: string): SessionId {
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`非法 SessionId: "${id}"（仅允许字母、数字、点、下划线与连字符）`)
  }
  return id as SessionId
}

/** 生成新的不透明修订令牌 */
function makeRevision(seed: string): SessionPersistenceRevision {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24) as SessionPersistenceRevision
}

// ===================== 2. 强类型错误体系 =====================

/** 同一会话已被其他写句柄持有时抛出 */
export class SessionAlreadyOwnedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 已被另一个写句柄持有（违反单写租约）`)
    this.name = 'SessionAlreadyOwnedError'
    this.sessionId = sessionId
  }
}

/** 对只读句柄尝试写入时抛出 */
export class SessionReadOnlyError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 以只读模式打开，禁止调用 append()`)
    this.name = 'SessionReadOnlyError'
    this.sessionId = sessionId
  }
}

/** 对已关闭句柄执行读写或 flush 时抛出 */
export class SessionHandleClosedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话句柄 "${sessionId}" 已关闭，无法继续操作`)
    this.name = 'SessionHandleClosedError'
    this.sessionId = sessionId
  }
}

/** 遇到高于当前内核支持上限的代际格式版本时抛出 */
export class SessionFormatUnsupportedError extends Error {
  readonly formatVersion: number
  constructor(formatVersion: number) {
    super(`不支持的会话格式版本: v${formatVersion}（当前内核仅支持 v0/v1/v2）`)
    this.name = 'SessionFormatUnsupportedError'
    this.formatVersion = formatVersion
  }
}

/** 持久化文件头缺失或不可恢复损坏时抛出 */
export class SessionPersistenceCorruptionError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId, detail: string) {
    super(`会话 "${sessionId}" 持久化数据损坏: ${detail}`)
    this.name = 'SessionPersistenceCorruptionError'
    this.sessionId = sessionId
  }
}

// ===================== 3. 生产级事件记录与头部 =====================

/** 会话格式版本号：v0 -> v1 -> v2 */
export type SessionFormatVersion = 0 | 1 | 2

/** 持久化文件首行元数据头 */
export interface PersistedSessionHeader {
  readonly kind: 'session/header'
  readonly sessionId: SessionId
  readonly formatVersion: SessionFormatVersion
  readonly createdAt: string
  readonly parentSessionId?: SessionId
  readonly inheritedEventCount: number
  readonly title?: string
  readonly tags?: readonly string[]
  /** 仅供投影缓存使用的可选摘要元数据 */
  readonly projectionCache?: Record<string, { stateVersion: number; asOfSeq: number; value: unknown }>
}

/** 紧凑定时流式记录：记录模型流式吐字的分片与相对毫秒偏移 */
export interface AssistantStreamRecord {
  readonly offsetMs: number
  readonly kind: 'reasoning' | 'text' | 'tool-call-delta'
  readonly delta: string
}

/** 开发者系统变更事件：记录运行时工具增删 */
export interface DeveloperMessageData {
  readonly change: 'tool-addition' | 'tool-removal'
  readonly toolName: string
  readonly detail?: string
}

/** 生产级 assistant 消息记录，可携带紧凑定时流记录 */
export interface ProductionAssistantMessageData {
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
  readonly stream?: readonly AssistantStreamRecord[]
}

/** 仅日志记录的失败/重试尝试（绝不进入 `deriveMessages()`） */
export interface AssistantAttemptData {
  readonly attemptIndex: number
  readonly provider: string
  readonly model: string
  readonly errorMessage: string
  readonly durationMs: number
}

/** 投递水位线事件数据（供模块 4 两阶段事务使用） */
export interface DeliveryAcceptedData {
  readonly target: 'deepseek-session-log'
  readonly sessionId: SessionId
  readonly acceptedThroughSeq: number
  readonly acceptedAt: string
}

/** 生产级事件类型映射表 */
export interface ProductionEventMap {
  'user/message': { readonly text: string }
  'developer/message': DeveloperMessageData
  'assistant/message': ProductionAssistantMessageData
  'assistant/attempt': AssistantAttemptData
  'session-log-deepseek/delivery-accepted': DeliveryAcceptedData
}

export type ProductionEventType = keyof ProductionEventMap

/** 统一持久化事件封装 */
export interface ProductionSessionEvent<T extends ProductionEventType = ProductionEventType> {
  readonly seq: number
  readonly type: T
  readonly ts: string
  readonly data: ProductionEventMap[T]
}

/** 构造可送入 LLM 的消息投影：显式排除 `assistant/attempt` 与水位线事件 */
export function deriveMessagesFromProductionEvents(events: readonly ProductionSessionEvent[]): Message[] {
  const messages: Message[] = []
  for (const ev of events) {
    if (ev.type === 'user/message') {
      const data = ev.data as ProductionEventMap['user/message']
      messages.push({
        role: 'user',
        id: `u-${ev.seq}`,
        source: 'user',
        content: [{ type: 'text', text: data.text }],
      })
    } else if (ev.type === 'developer/message') {
      const data = ev.data as DeveloperMessageData
      const verb = data.change === 'tool-addition' ? '新增工具' : '移除工具'
      messages.push({
        role: 'user',
        id: `dev-${ev.seq}`,
        source: 'context',
        content: [{ type: 'text', text: `[developer] ${verb}: ${data.toolName}` }],
      })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as ProductionAssistantMessageData
      messages.push({
        role: 'assistant',
        content: data.content,
        provider: data.provider,
        model: data.model,
      })
    }
    // `assistant/attempt` 与 `session-log-deepseek/delivery-accepted` 均为 log-only，跳过！
  }
  return messages
}

// ===================== 4. 代际文件名与静态相邻迁移链 =====================

/** 根据格式版本返回规范的 gzip 文件名 */
export function generationFileName(version: SessionFormatVersion): string {
  if (version === 0) return 'session.jsonl.gz'
  if (version === 1) return 'session.v1.jsonl.gz'
  return 'session.v2.jsonl.gz'
}

/** 将 v0 原始记录迁移到 v1（补齐 `ts` 与标准字段） */
function migrateV0ToV1(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 1,
    inheritedEventCount: header.inheritedEventCount ?? 0,
  }
  const nextEvents = events.map((raw, idx) => ({
    seq: typeof raw['seq'] === 'number' ? raw['seq'] : idx + 1,
    type: raw['type'] === 'msg' ? 'user/message' : (raw['type'] ?? 'user/message'),
    ts: typeof raw['ts'] === 'string' ? raw['ts'] : header.createdAt,
    data:
      raw['type'] === 'msg'
        ? { text: String(raw['text'] ?? '') }
        : (raw['data'] ?? {}),
  }))
  return { header: nextHeader, events: nextEvents }
}

/** 将 v1 记录迁移到 v2（确保 `assistant/message` 可携带紧凑 `stream` 字段与规范头） */
function migrateV1ToV2(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 2,
    tags: header.tags ?? [],
  }
  const nextEvents = events.map((raw) => {
    if (raw['type'] === 'assistant/message') {
      const data = (raw['data'] ?? {}) as Record<string, unknown>
      return {
        ...raw,
        data: {
          ...data,
          stream: Array.isArray(data['stream']) ? data['stream'] : [],
        },
      }
    }
    return raw
  })
  return { header: nextHeader, events: nextEvents }
}

/**
 * 静态相邻迁移链：`v0 -> v1 -> v2`。
 * 每一步只关心相邻版本，杜绝 N×N 的跨版本转换矩阵。
 */
export function migrateSessionToV2(
  header: PersistedSessionHeader,
  rawEvents: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: ProductionSessionEvent[]; migratedFrom: SessionFormatVersion } {
  const migratedFrom = header.formatVersion
  if (migratedFrom > 2 || migratedFrom < 0) {
    throw new SessionFormatUnsupportedError(migratedFrom)
  }
  let curHeader = header
  let curEvents = [...rawEvents]
  if (curHeader.formatVersion === 0) {
    const step = migrateV0ToV1(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  if (curHeader.formatVersion === 1) {
    const step = migrateV1ToV2(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  return {
    header: curHeader,
    events: curEvents as unknown as ProductionSessionEvent[],
    migratedFrom,
  }
}

// ===================== 5. 句柄与统计接口 =====================

export type SessionAccessMode = 'read' | 'write'

/** 仅头部统计信息（不加载正文事件） */
export interface SessionStat {
  readonly id: SessionId
  readonly revision: SessionPersistenceRevision
  readonly header: PersistedSessionHeader
  readonly filePath: string
  readonly generationVersion: SessionFormatVersion
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/** 生产级会话句柄（支持 `await using` 显式释放） */
export interface SessionHandle extends AsyncDisposable {
  readonly id: SessionId
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly access: SessionAccessMode
  read(offset?: number, length?: number): Promise<ProductionSessionEvent[]>
  append(
    events: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
  ): Promise<ProductionSessionEvent[]>
  flush(): Promise<void>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export interface ProductionSessionStoreOptions {
  /** 根目录，每个会话占用一个子目录 `<baseDir>/<sessionId>/` */
  baseDir: string
  /** 有界写后批处理窗口（毫秒），默认 25ms */
  batchWindowMs?: number
  /** 可选钩子：在落盘前注入故障，供测试验证 flush 重试不丢数据 */
  beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
}

/** 安全解压 gzip 文件；若遇到截断/撕裂尾部，尽量保留已解压的有效前缀 */
function decompressWithTornTailRecovery(buffer: Buffer): { text: string; recoveredTornTail: boolean } {
  try {
    return { text: zlib.gunzipSync(buffer).toString('utf8'), recoveredTornTail: false }
  } catch {
    // 教学安全恢复：通过 Z_SYNC_FLUSH 分段解压，尽量抢救完整前缀字节
    try {
      const partial = zlib.gunzipSync(buffer, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      return { text: partial.toString('utf8'), recoveredTornTail: true }
    } catch {
      return { text: '', recoveredTornTail: true }
    }
  }
}

/** 按换行解析 JSONL，丢弃不完整的尾部残片，保留连续有效前缀 */
function parseJsonlSafe(text: string): {
  header: PersistedSessionHeader | null
  events: Record<string, unknown>[]
  droppedTail: boolean
} {
  const lines = text.split('\n')
  let header: PersistedSessionHeader | null = null
  const events: Record<string, unknown>[] = []
  let droppedTail = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (i === 0 && parsed['kind'] === 'session/header') {
        header = parsed as unknown as PersistedSessionHeader
      } else {
        events.push(parsed)
      }
    } catch {
      // 仅保留连续有效前缀：遇到首个损坏行即停止并标记撕裂尾
      droppedTail = true
      break
    }
  }

  return { header, events, droppedTail }
}

/**
 * 生产级压缩代际会话存储引擎。
 */
export class ProductionSessionStore {
  private readonly baseDir: string
  private readonly batchWindowMs: number
  private readonly beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
  /** 进程内单写租约表：key 为 SessionId */
  private readonly activeWriters = new Set<SessionId>()

  constructor(options: ProductionSessionStoreOptions) {
    this.baseDir = path.resolve(options.baseDir)
    this.batchWindowMs = options.batchWindowMs ?? 25
    this.beforeDiskWrite = options.beforeDiskWrite
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /** 会话目录路径 */
  sessionDir(id: SessionId): string {
    return path.join(this.baseDir, id)
  }

  /** 列出目录下现存的所有代际文件（按版本从高到低排序） */
  inspectGenerations(id: SessionId): { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] {
    const dir = this.sessionDir(id)
    if (!fs.existsSync(dir)) return []
    const versions: SessionFormatVersion[] = [2, 1, 0]
    const out: { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] = []
    for (const v of versions) {
      const p = path.join(dir, generationFileName(v))
      if (fs.existsSync(p)) {
        out.push({ version: v, filePath: p, sizeBytes: fs.statSync(p).size })
      }
    }
    return out
  }

  /** 查找最高版本的代际文件 */
  private findLatestGeneration(id: SessionId): { version: SessionFormatVersion; filePath: string } | null {
    const list = this.inspectGenerations(id)
    const first = list[0]
    return first ? { version: first.version, filePath: first.filePath } : null
  }

  /** 写入完整 gzip 代际文件（使用 `.tmp` + 原子写保护新文件） */
  private writeGenerationFile(
    sessionId: SessionId,
    filePath: string,
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
  ): void {
    this.beforeDiskWrite?.(sessionId, filePath)
    const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))]
    const payload = lines.join('\n') + '\n'
    const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, compressed)
    fs.renameSync(tmpPath, filePath)
  }

  /**
   * 仅读取首行头部创建 `stat(id)`，不反序列化正文事件。
   */
  stat(id: SessionId): SessionStat | null {
    const latest = this.findLatestGeneration(id)
    if (!latest) return null
    const st = fs.statSync(latest.filePath)
    const raw = fs.readFileSync(latest.filePath)
    const { text } = decompressWithTornTailRecovery(raw)
    const firstNewline = text.indexOf('\n')
    const headerLine = (firstNewline === -1 ? text : text.slice(0, firstNewline)).trim()
    if (!headerLine) {
      throw new SessionPersistenceCorruptionError(id, '文件缺少首行 header')
    }
    let header: PersistedSessionHeader
    try {
      header = JSON.parse(headerLine) as PersistedSessionHeader
    } catch {
      throw new SessionPersistenceCorruptionError(id, '首行 header 不是合法 JSON')
    }
    if (header.formatVersion > 2 || header.formatVersion < 0) {
      throw new SessionFormatUnsupportedError(header.formatVersion)
    }
    const revision = makeRevision(`${id}:${latest.version}:${st.size}:${st.mtimeMs}`)
    return {
      id,
      revision,
      header,
      filePath: latest.filePath,
      generationVersion: latest.version,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    }
  }

  /** 枚举所有会话的头部统计（不加载正文事件） */
  list(): SessionStat[] {
    if (!fs.existsSync(this.baseDir)) return []
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true })
    const results: SessionStat[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const id = asSessionId(entry.name)
        const st = this.stat(id)
        if (st) results.push(st)
      } catch {
        // 忽略非会话目录或损坏条目，避免单个坏目录阻塞全量列表
      }
    }
    return results.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * 写入一份历史代际文件（主要用于教学示例与迁移测试）。
   */
  seedLegacyGeneration(
    id: SessionId,
    version: SessionFormatVersion,
    header: Omit<PersistedSessionHeader, 'kind' | 'sessionId' | 'formatVersion'>,
    rawEvents: readonly Record<string, unknown>[],
  ): string {
    const fullHeader: PersistedSessionHeader = {
      kind: 'session/header',
      sessionId: id,
      formatVersion: version,
      ...header,
    }
    const filePath = path.join(this.sessionDir(id), generationFileName(version))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const lines = [JSON.stringify(fullHeader), ...rawEvents.map((e) => JSON.stringify(e))]
    const gz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
    fs.writeFileSync(filePath, gz)
    return filePath
  }

  /**
   * 打开一个会话句柄（只读或独占写）。
   *
   * 关键规则：
   * - `access === 'write'` 会抢占进程内单写租约；冲突时立即抛 `SessionAlreadyOwnedError`；
   * - 读取旧代际文件时，只读打开只在内存中执行 `v0 -> v1 -> v2` 迁移，**不写盘**；
   * - 写入打开旧代际文件时，独占发布 `session.v2.jsonl.gz` 在原文件旁边，**绝不修改/删除/重命名旧文件**。
   */
  async open(
    id: SessionId,
    options: {
      access: SessionAccessMode
      createIfMissing?: boolean
      title?: string
      parentSessionId?: SessionId
      inheritedEventCount?: number
      projectionCache?: PersistedSessionHeader['projectionCache']
    },
  ): Promise<SessionHandle> {
    if (options.access === 'write') {
      if (this.activeWriters.has(id)) {
        throw new SessionAlreadyOwnedError(id)
      }
      this.activeWriters.add(id)
    }

    try {
      const latest = this.findLatestGeneration(id)
      let header: PersistedSessionHeader
      let events: ProductionSessionEvent[]
      let migratedFrom: SessionFormatVersion = 2

      if (!latest) {
        if (!options.createIfMissing) {
          throw new SessionPersistenceCorruptionError(id, '会话不存在且未指定 createIfMissing')
        }
        header = {
          kind: 'session/header',
          sessionId: id,
          formatVersion: 2,
          createdAt: new Date().toISOString(),
          parentSessionId: options.parentSessionId,
          inheritedEventCount: options.inheritedEventCount ?? 0,
          title: options.title,
          tags: [],
          projectionCache: options.projectionCache,
        }
        events = []
        if (options.access === 'write') {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          this.writeGenerationFile(id, v2Path, header, events)
        }
      } else {
        const rawBuf = fs.readFileSync(latest.filePath)
        const { text } = decompressWithTornTailRecovery(rawBuf)
        const parsed = parseJsonlSafe(text)
        if (!parsed.header) {
          throw new SessionPersistenceCorruptionError(id, '无法解析会话首行 header')
        }
        if (parsed.header.formatVersion > 2 || parsed.header.formatVersion < 0) {
          throw new SessionFormatUnsupportedError(parsed.header.formatVersion)
        }
        const migrated = migrateSessionToV2(parsed.header, parsed.events)
        header = migrated.header
        events = migrated.events
        migratedFrom = migrated.migratedFrom

        // 写模式遇到旧代际文件：在原文件旁边新建 session.v2.jsonl.gz，绝不动源文件！
        if (options.access === 'write' && migratedFrom < 2) {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          if (!fs.existsSync(v2Path)) {
            this.writeGenerationFile(id, v2Path, header, events)
          }
        }
      }

      const v2Path = path.join(this.sessionDir(id), generationFileName(2))
      let closed = false
      let dirty = false
      let timer: NodeJS.Timeout | null = null
      let lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0
      const pendingBuffer: ProductionSessionEvent[] = []
      const store = this

      const ensureOpen = () => {
        if (closed) throw new SessionHandleClosedError(id)
      }

      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }

      /** 刷新有界批处理缓冲；若失败则保留 `dirty = true` 与 `pendingBuffer` 并显式抛错 */
      const flushImpl = async (): Promise<void> => {
        ensureOpen()
        if (options.access === 'read') return
        clearTimer()
        if (!dirty && pendingBuffer.length === 0) return

        const snapshot = [...events, ...pendingBuffer]
        try {
          store.writeGenerationFile(id, v2Path, header, snapshot)
          events.push(...pendingBuffer)
          pendingBuffer.length = 0
          dirty = false
        } catch (err) {
          // 保留失败批次，等待下次 flush 重试，并响亮抛出错误
          dirty = true
          throw err
        }
      }

      const scheduleFlush = () => {
        if (timer) return
        timer = setTimeout(() => {
          timer = null
          void flushImpl().catch(() => {
            // 后台窗口定时刷盘失败时保留 dirty，等待调用方显式 flush() 捕获
          })
        }, store.batchWindowMs)
      }

      const closeImpl = async (): Promise<void> => {
        if (closed) return
        try {
          if (options.access === 'write' && (dirty || pendingBuffer.length > 0)) {
            await flushImpl()
          }
        } finally {
          clearTimer()
          closed = true
          if (options.access === 'write') {
            store.activeWriters.delete(id)
          }
        }
      }

      return {
        id,
        header,
        inheritedEventCount: header.inheritedEventCount,
        access: options.access,
        async read(offset = 0, length?: number): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          const all = pendingBuffer.length > 0 ? [...events, ...pendingBuffer] : [...events]
          const start = Math.max(0, offset)
          if (length === undefined) return all.slice(start)
          return all.slice(start, start + Math.max(0, length))
        },
        async append(
          incoming: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
        ): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          if (options.access !== 'write') {
            throw new SessionReadOnlyError(id)
          }
          const created: ProductionSessionEvent[] = []
          for (const item of incoming) {
            lastSeq += 1
            const ev: ProductionSessionEvent = {
              seq: lastSeq,
              type: item.type,
              ts: new Date().toISOString(),
              data: item.data,
            }
            pendingBuffer.push(ev)
            created.push(ev)
          }
          if (created.length > 0) {
            dirty = true
            scheduleFlush()
          }
          return created
        },
        flush: flushImpl,
        close: closeImpl,
        [Symbol.asyncDispose]: closeImpl,
      }
    } catch (err) {
      if (options.access === 'write') {
        this.activeWriters.delete(id)
      }
      throw err
    }
  }
}
```

<!-- END FULL-SOURCE:stage9-ex2-persist -->
