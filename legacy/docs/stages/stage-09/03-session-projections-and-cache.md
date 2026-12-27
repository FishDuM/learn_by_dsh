# 9.3 `ctx.sessionProjections` 同步折叠与头部缓存判定

> **本讲目标**：构建连接事件日志与 UI/RPC 视图的轻量推导层。我们将剖析声明式投影定义 `ProjectionDefinition<K, S>`、`SessionProjectionRegistry` 的同步增量折叠与 `Object.is` 引用去重门控、单投影故障隔离机制、`dispose()` 后已有读取器安全留存、`summaryKeys()` 载荷瘦身，以及 `SessionProjectionCache` 返回显式 `hit | unknown` 状态的头部缓存判定。
>
> **配套实验**：`pnpm stage9:ex3` ｜ **核心源码**：`stages/stage-09-boot-storage-and-wire/capstone/session-projections.ts`

---

## 1. 事件日志很适合存储，却很糟糕地直接服务于读视图

事件溯源给了我们不可篡改的历史真相，但前端列表页、状态栏徽章和监控面板关心的从来不是“第 17 条事件里存了什么”，而是**聚合后的当前状态**：这个会话一共有多少条消息？标题是什么？最近一次工具调用有没有失败？

如果让每个 UI 组件或接口各自遍历一遍 `session.events` 来算自己的指标，系统很快会退化成三类经典问题：

1. **重复计算与无效重渲染**：一条无关的 `developer/message` 追加进来，消息计数根本没变，但如果没有引用相等性门控，订阅了 `messageCount` 的面板仍然会收到一次变更通知并触发整棵组件树重绘。
2. **单点崩盘拖垮全局**：某个新上线的实验性投影插件在解析某条边界事件时抛出了 `TypeError`。如果所有投影在同一个循环里裸跑，连带着会话标题、未读数等核心摘要都会一起挂掉。
3. **列表接口静默冷读**：为了给左侧 200 个会话渲染摘要，如果缓存未命中时默默回退到解压并重放所有历史日志，一次简单的 `GET /sessions` 就会引发磁盘 I/O 风暴。

阶段 9 的第三个核心模块 `session-projections.ts`，用极克制的 330 行代码搭起了一套清晰的“单一推导读路径”：`SessionProjectionRegistry` 负责内存中的同步增量折叠，`SessionProjectionCache` 负责基于文件头的快速缓存命中判定。

![阶段 9：SessionProjections 同步折叠、故障隔离与头部缓存判定](/images/stage9-projection-fold-and-cache.svg)

---

## 2. 声明式 `ProjectionDefinition<K, S>`：把状态推导变成纯函数

一个合法的投影单元只需声明四个字段（加一个可选的 `wire` 策略）：

```ts
export interface ProjectionDefinition<K extends string = string, S = unknown> {
  readonly key: K
  readonly stateVersion: number
  init(header: PersistedSessionHeader, inheritedEventCount: number): S
  apply(state: S, event: ProductionSessionEvent): S
  readonly wire?: ProjectionWireOptions
}
```

这套契约之所以干净，是因为它把**初始构造**（`init`）和**增量步进**（`apply`）彻底拆分：

- `stateVersion` 标记当前投影算法的数据结构版本。将来字段语义变更时只需递增版本号，就能立刻识别旧缓存是否过期。
- `init(header, inheritedEventCount)` 允许投影在折叠第 1 条本地事件之前，先从会话头和分叉继承事件数里建立正确的基线状态。
- `apply(state, event)` 必须是**同步纯函数**，绝不做异步 I/O。更重要的是它的返回值约定：**如果这条事件不影响当前投影，直接原样返回传入的 `state` 引用；只有状态确实发生变化时，才返回新对象或新值。**

### `wire.summary` 与载荷瘦身

`ProjectionWireOptions` 包含两个字段：`view` 指定对外暴露的视图名，而 `summary?: boolean` 控制该投影是否允许进入会话列表的摘要载荷。

当插件把一个包含大段轨迹数组的详情投影标记为 `wire: { view: 'detail', summary: false }` 时，注册中心的 `summaryKeys()` 方法会自动把它剔除：

```ts
summaryKeys(): string[] {
  const keys: string[] = []
  for (const [key, entry] of this.entries.entries()) {
    if (entry.def.wire?.summary === false) continue
    keys.push(key)
  }
  return keys
}
```

这样一来，列表页请求默认只拉取 `summaryKeys()`，既不用为不需要的详情字段分配内存，也把序列化带宽留给了真正可见的界面元素。

---

## 3. 同步折叠核心：`Object.is` 去重、增量推进与故障隔离

`SessionProjectionRegistry` 内部用两层 `Map` 维护每个会话、每个投影键的运行时单元格 `CachedCell`：

```ts
interface CachedCell {
  state: unknown
  asOfSeq: number
  error: boolean
  errorMessage?: string
  lastKnown: unknown
}
```

每当调用 `getProjections(session, keys?)` 或句柄上的 `stateOf(session)` 时，注册中心会走 `evaluateSingle(def, session)`，其执行过程严守三条不变量：

### 不变量一：只向前折叠 `event.seq > cell.asOfSeq` 的新事件

注册中心不会每次都从第 1 条事件重放。它记住当前单元格已经折叠到的最高序列号 `cell.asOfSeq`，每次只处理序列号更大的新事件。只要事件流是追加的，单次更新的均摊时间复杂度就是 $O(\Delta N)$。

### 不变量二：严格的 `Object.is` 引用相等门控

```ts
const prev = cell.state
const next = def.apply(prev, event)
cell.asOfSeq = event.seq
if (!Object.is(prev, next)) {
  cell.state = next
  cell.lastKnown = next
  for (const listener of this.listeners) {
    listener(def.key, sessionId, cell.asOfSeq, next)
  }
}
```

注意这里使用的是 `Object.is(prev, next)` 而不是浅比较或 `JSON.stringify`。原因很简单：同步折叠可能每秒运行成百上千次，引用比较是纳秒级操作，并且能正确区分 `NaN === NaN` 与 `+0 !== -0`。在测试中，`userCount` 遇到 `seq: 2` 的 `developer/message` 时返回了原 `state` 引用，因此监听器只收到 `['userCount@1', 'detailOnly@1']`，**彻底零误报**。

### 不变量三：单单元故障隔离，冻结在出错前的 `seq`

当 `def.apply(prev, event)` 在 `seq = 2` 抛出异常时，`evaluateSingle()` 会立刻捕获它：

1. 将 `cell.error = true`、`cell.errorMessage` 记录下来并 `break` 循环；
2. 注意此时 `cell.asOfSeq` **还没有**被更新到 `2`，因此状态稳稳冻结在出错前的 `seq = 1`；
3. 下次再调用 `getProjections()` 时，发现 `cell.error === true` 直接返回冻结单元格，既不会重复抛异常刷屏，也不会让一个坏投影影响同一会话上的其他正常投影。

最终返回的 `ProjectionSnapshot` 会在 `meta[key]` 上精确标记 `{ error: true, errorMessage, asOfSeq: 1 }`，同时顶层 `snapshot.asOfSeq` 取所有目标投影中最小的 `asOfSeq`，提醒上游“这批快照的全局水位线只推进到了 seq 1”。

---

## 4. `dispose()` 注销后的安全留存：避免 UI 读取器悬空崩溃

在支持热更新和插件动态卸载的宿主里，一个非常隐蔽的崩溃场景是这样的：React 组件或 CLI 面板在挂载时调用了 `const reader = handle.readerFor(session)`，把 `reader` 缓存在闭包里；紧接着某个插件热卸载并调用了 `handle.dispose()`；下一帧画面刷新时，组件调用 `reader.read()`——如果 `dispose()` 把底层缓存 `Map` 直接 `delete` 掉了，界面就会瞬间白屏或抛出 `undefined` 解引用错误。

`SessionProjectionRegistry` 的处理方式非常优雅：

- 调用 `handle.dispose()` 时，只将 `entry.disposed = true` 并从活跃注册表 `this.entries` 中移除该键，停止后续事件折叠；
- **有意保留** `this.cells` 中的 `lastKnown` 快照引用；
- 当已发放的 `reader.read()` 被调用时，它直接读取 `this.cells.get(sessionId)?.get(def.key)?.lastKnown`，稳稳返回注销前的最后一份合法状态。

这是一种典型的防御式生命周期设计：插件可以随时退场，但已经交付给消费者的读取契约不会突然断崖失效。

---

## 5. `SessionProjectionCache`：拒绝静默冷读，显式返回 `hit | unknown`

当左侧列表需要快速展示几十个会话的标题和消息数时，它应该直接读会话头部的 `header.projectionCache`，而不是解压正文事件。

`SessionProjectionCache.getProjectionsFromCache(header, keys?, options?)` 刻意使用了一个**可辨识联合类型**作为返回值，绝不用 `null` 或 `undefined` 含糊地表达未命中：

```ts
export type ProjectionCacheLookupResult =
  | {
      readonly status: 'hit'
      readonly values: Record<string, unknown>
      readonly meta: Record<string, ProjectionMeta>
    }
  | {
      readonly status: 'unknown'
      readonly reason: string
    }
```

查询过程中只要遇到以下任一情况，都会立即返回 `{ status: 'unknown', reason: '...' }`：

1. 会话头本身未携带 `projectionCache`；
2. 没有可查询的目标投影键（例如 `summaryKeys()` 为空）；
3. 某个目标投影键在缓存中缺失；
4. 缓存条目的 `stateVersion < 1` 且未开启 `acceptLowerFormatVersion`；
5. 会话文件的 `formatVersion < 2` 且未开启 `acceptLowerFormatVersion`。

只有所有目标键全部通过校验，才返回 `{ status: 'hit', values, meta }`。这种**显式 `unknown`** 的好处在于：上层列表 UI 可以立即把未命中的条目渲染为“未知/加载中”占位态，然后按需在后台异步打开会话补算，彻底杜绝了“打开列表页却偷偷在后台解压一百个大文件”的性能灾难。

---

## 6. 动手实验与思考题

运行配套测试，重点观察 `Object.is` 去重、`detailOnly` 错误冻结以及 `v1` 头部缓存的版本兼容行为：

```bash
# 运行阶段 9 全量测试（重点观察用例 11 和 12）
pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts

# 查看全链路演示中投影快照的输出
pnpm stage9:capstone
```

**思考题**：
1. 如果一个投影的 `apply()` 每次都返回 `{ count: state.count }` 这样一个全新对象字面量（即使 `count` 没变），对 `Object.is(prev, next)` 门控和下游订阅者会产生什么影响？应该怎么写？
2. 在 `evaluateSingle()` 中，当 `cell.error` 为 `true` 时，目前的实现会永久冻结该投影直到进程重启。如果某次异常是因为上游临时构造了一条非法事件，而插件热修复后希望“从出错前的 `seq` 重试”，应该给 `SessionProjectionRegistry` 增加什么 API？
3. 当 `SessionProjectionCache.getProjectionsFromCache()` 返回 `status: 'unknown'` 且 `reason` 是 `formatVersion < 2` 时，什么场景下应该把 `acceptLowerFormatVersion` 设为 `true`（直接展示旧版缓存摘要），什么场景下必须设为 `false`？

---

## 7. 前沿拓展

同步折叠投影是连接“不可变事件流”和“高性能读模型”的通用架构原语，在更大规模的 Agent 平台中还有三条值得延伸的演进方向：

- **Worker 线程离屏折叠**：当单个超长会话积累了数万条事件，冷启动重建投影可能耗时几十毫秒。因为 `ProjectionDefinition` 已经是纯函数且只依赖可序列化的 `header` 与 `event`，我们可以无缝把首次全量折叠卸载到 Web Worker 或 Node `worker_threads`，主线程只负责渲染。
- **定期检查点快照（Projection Checkpointing）**：结合阶段 9.2 的 `ProductionSessionStore`，可以在每次 `flush()` 时把轻量级 `summaryKeys()` 的最新值和 `asOfSeq` 回写进 `header.projectionCache`。重启后 `stat()` 扫一眼头部就能实现 $O(1)$ 瞬间命中。
- **端到端单一读路径（Host → Remote → Client）**：在多端协同场景下，可以让服务端与浏览器端共享同一份 `ProjectionDefinition` 定义。网络断开重连后，客户端只需把本地缓存的 `asOfSeq` 带给服务端，服务端增量补发 `seq > asOfSeq` 的差异事件即可实现零闪烁无缝恢复。

---

<!-- BEGIN FULL-SOURCE:stage9-ex3-proj -->

### 完整可运行源码（SessionProjection 注册表与检查点缓存）

#### 示例 9-3：同步折叠、Object.is 跳过与冷读缓存

完整文件：`stages/stage-09-boot-storage-and-wire/examples/03-session-projections-and-cache.ts`

```ts
/**
 * 示例 03：`ctx.sessionProjections` 同步折叠、Object.is 去重、故障隔离与头部缓存
 * 运行命令：`pnpm stage9:ex3`
 */

import { asSessionId } from '../capstone/production-persistence.ts'
import {
  SessionProjectionCache,
  SessionProjectionRegistry,
} from '../capstone/session-projections.ts'

const registry = new SessionProjectionRegistry()
registry.onChange((key, sid, seq, value) => {
  console.log(`  [变更通知] ${key} (${sid}@${seq}) =>`, value)
})

const userCountHandle = registry.register({
  key: 'userCount',
  stateVersion: 1,
  wire: { view: 'summary', summary: true },
  init: () => ({ count: 0 }),
  // 只有 user/message 才返回新对象；其他事件返回原引用以触发 Object.is 零通知
  apply: (state, ev) => (ev.type === 'user/message' ? { count: state.count + 1 } : state),
})

registry.register({
  key: 'fragileDetail',
  stateVersion: 1,
  wire: { view: 'detail', summary: false },
  init: () => 0,
  apply: (state, ev) => {
    if (ev.seq === 2) throw new Error('模拟单单元解析异常')
    return state + 1
  },
})

const session = {
  header: {
    kind: 'session/header' as const,
    sessionId: asSessionId('ex3-session'),
    formatVersion: 2 as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    inheritedEventCount: 0,
    projectionCache: {
      userCount: { stateVersion: 1, asOfSeq: 1, value: { count: 1 } },
    },
  },
  inheritedEventCount: 0,
  events: [
    { seq: 1, type: 'user/message' as const, ts: 't1', data: { text: '你好' } },
    { seq: 2, type: 'developer/message' as const, ts: 't2', data: { change: 'tool-addition' as const, toolName: 'grep' } },
    { seq: 3, type: 'user/message' as const, ts: 't3', data: { text: '继续' } },
  ],
}

console.log('1) summaryKeys:', registry.summaryKeys())
console.log('2) 折叠快照:', JSON.stringify(registry.getProjections(session), null, 2))

const reader = userCountHandle.readerFor(session)
userCountHandle.dispose()
console.log('3) dispose 后 reader 仍可读到最后快照:', reader.read())

const cache = new SessionProjectionCache(registry)
console.log('4) 头部缓存查询:', cache.getProjectionsFromCache(session.header, ['userCount']))
```

#### 配套核心模块：session-projections.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/session-projections.ts`

```ts
/**
 * 阶段 9 核心模块 3：`ctx.sessionProjections` 同步折叠与缓存注册中心
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/projections.ts（同步状态折叠、引用一致性门控、错误隔离）
 * - packages/core/session/src/projection-cache.ts（基于 header 的快速缓存命中判定）
 *
 * 核心教学目标：
 * 1. 定义声明式 `ProjectionDefinition<K, S>`，将事件流纯函数折叠为可订阅视图。
 * 2. 严格执行 `Object.is` 引用相等检查：若 `apply()` 返回同一引用，绝不向下游广播变更。
 * 3. 故障隔离：单个投影单元在某个事件抛出异常时，状态冻结在异常前的 `seq`，
 *    并在 `meta[key].error = true` 上标红，不影响其他投影单元继续前进。
 * 4. `dispose()` 注销后，已发放的 `readerFor()` 读取器仍可安全读取最后一份快照，避免 UI 悬空崩溃。
 * 5. `summaryKeys()` 自动剔除 `wire.summary === false` 的投影键，减小列表接口载荷。
 * 6. `SessionProjectionCache.getProjectionsFromCache()` 返回显式 `hit | unknown` 状态，
 *    支持 `acceptLowerFormatVersion` 版本兼容开关。
 */

import type { PersistedSessionHeader, ProductionSessionEvent } from './production-persistence.ts'

// ===================== 1. 投影定义与句柄类型 =====================

/** 投影在线路协议层的可选元数据 */
export interface ProjectionWireOptions {
  /** 对应对外暴露的视图名 */
  readonly view: string
  /** 是否允许进入列表摘要载荷；设为 false 时会被 `summaryKeys()` 排除 */
  readonly summary?: boolean
}

/** 单个投影单元的声明式定义 */
export interface ProjectionDefinition<K extends string = string, S = unknown> {
  readonly key: K
  readonly stateVersion: number
  /** 根据会话头与继承事件数构造初始状态 */
  init(header: PersistedSessionHeader, inheritedEventCount: number): S
  /** 同步纯函数折叠单条事件；若无变化应返回原 `state` 引用以触发 `Object.is` 去重 */
  apply(state: S, event: ProductionSessionEvent): S
  readonly wire?: ProjectionWireOptions
}

/** 单个投影的运行时元信息 */
export interface ProjectionMeta {
  readonly stateVersion: number
  readonly asOfSeq: number
  readonly error?: boolean
  readonly errorMessage?: string
}

/** `getProjections()` 返回的统一快照 */
export interface ProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
  readonly meta: Record<string, ProjectionMeta>
  readonly error?: string
}

/** 投影目标会话的最小只读接口 */
export interface ProjectableSession {
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly events: readonly ProductionSessionEvent[]
}

/** 可读取的会话投影读取器（在注销后仍可安全读取最后快照） */
export interface ProjectionReader<S> {
  read(): S | undefined
  readonly key: string
}

/** 注册后返回给插件的句柄 */
export interface ProjectionHandle<S> {
  readonly key: string
  stateOf(session: ProjectableSession): S
  readerFor(session: ProjectableSession): ProjectionReader<S>
  dispose(): void
}

/** 投影变更监听回调 */
export type ProjectionChangeListener = (key: string, sessionId: string, asOfSeq: number, value: unknown) => void

interface RegisteredEntry {
  def: ProjectionDefinition<string, unknown>
  disposed: boolean
}

interface CachedCell {
  state: unknown
  asOfSeq: number
  error: boolean
  errorMessage?: string
  /** 用于在 `dispose()` 后继续向已有 reader 返回最后状态 */
  lastKnown: unknown
}

// ===================== 2. 同步投影注册中心 =====================

/**
 * `ctx.sessionProjections` 同步折叠注册中心。
 */
export class SessionProjectionRegistry {
  private readonly entries = new Map<string, RegisteredEntry>()
  /** 按 `sessionId -> key -> CachedCell` 维护增量折叠状态 */
  private readonly cells = new Map<string, Map<string, CachedCell>>()
  private readonly listeners = new Set<ProjectionChangeListener>()

  /** 订阅状态真正发生变化（`!Object.is(prev, next)`）的通知 */
  onChange(listener: ProjectionChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 注册一个投影单元，并返回包含 `stateOf` / `readerFor` / `dispose` 的句柄 */
  register<K extends string, S>(def: ProjectionDefinition<K, S>): ProjectionHandle<S> {
    if (this.entries.has(def.key)) {
      throw new Error(`投影键 "${def.key}" 已注册，禁止重复注册`)
    }
    const entry: RegisteredEntry = {
      def: def as unknown as ProjectionDefinition<string, unknown>,
      disposed: false,
    }
    this.entries.set(def.key, entry)

    const readerFor = (session: ProjectableSession): ProjectionReader<S> => {
      const sessionId = session.header.sessionId
      // 若注册仍活跃，先同步计算一次确保拿到最新值
      if (!entry.disposed) {
        this.evaluateSingle(entry.def, session)
      }
      return {
        key: def.key,
        read: () => {
          const cell = this.cells.get(sessionId)?.get(def.key)
          return (cell ? cell.lastKnown : undefined) as S | undefined
        },
      }
    }

    return {
      key: def.key,
      stateOf: (session: ProjectableSession): S => {
        const cell = this.evaluateSingle(entry.def, session)
        return cell.state as S
      },
      readerFor,
      dispose: () => {
        if (entry.disposed) return
        entry.disposed = true
        this.entries.delete(def.key)
        // 注意：有意保留 `this.cells` 中的 `lastKnown`，保证已有 reader 注销后仍可安全读取
      },
    }
  }

  /** 返回所有允许进入摘要列表载荷的投影键（排除 `wire.summary === false`） */
  summaryKeys(): string[] {
    const keys: string[] = []
    for (const [key, entry] of this.entries.entries()) {
      if (entry.def.wire?.summary === false) continue
      keys.push(key)
    }
    return keys
  }

  /** 批量获取会话投影快照；单单元异常不会阻塞其他投影 */
  getProjections(session: ProjectableSession, keys?: readonly string[]): ProjectionSnapshot {
    const targetKeys = keys ?? Array.from(this.entries.keys())
    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}
    let minAsOf = session.events.length > 0 ? session.events[session.events.length - 1]!.seq : 0
    const errors: string[] = []

    for (const key of targetKeys) {
      const entry = this.entries.get(key)
      if (!entry) continue
      const cell = this.evaluateSingle(entry.def, session)
      values[key] = cell.state
      meta[key] = {
        stateVersion: entry.def.stateVersion,
        asOfSeq: cell.asOfSeq,
        ...(cell.error ? { error: true, errorMessage: cell.errorMessage } : {}),
      }
      if (cell.asOfSeq < minAsOf) {
        minAsOf = cell.asOfSeq
      }
      if (cell.error) {
        errors.push(`${key}: ${cell.errorMessage ?? 'unknown error'}`)
      }
    }

    return {
      asOfSeq: minAsOf,
      values,
      meta,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    }
  }

  private getSessionCells(sessionId: string): Map<string, CachedCell> {
    let map = this.cells.get(sessionId)
    if (!map) {
      map = new Map()
      this.cells.set(sessionId, map)
    }
    return map
  }

  private evaluateSingle(def: ProjectionDefinition<string, unknown>, session: ProjectableSession): CachedCell {
    const sessionId = session.header.sessionId
    const sessionCells = this.getSessionCells(sessionId)
    let cell = sessionCells.get(def.key)

    if (!cell) {
      const initial = def.init(session.header, session.inheritedEventCount)
      cell = {
        state: initial,
        asOfSeq: 0,
        error: false,
        lastKnown: initial,
      }
      sessionCells.set(def.key, cell)
    }

    // 已经处于错误隔离态时，保持在出错前的 seq 不再继续前进
    if (cell.error) {
      return cell
    }

    for (const event of session.events) {
      if (event.seq <= cell.asOfSeq) continue
      try {
        const prev = cell.state
        const next = def.apply(prev, event)
        cell.asOfSeq = event.seq
        // 严格使用 Object.is 判断引用是否变化；未变化时绝不触发下游通知
        if (!Object.is(prev, next)) {
          cell.state = next
          cell.lastKnown = next
          for (const listener of this.listeners) {
            listener(def.key, sessionId, cell.asOfSeq, next)
          }
        }
      } catch (err) {
        cell.error = true
        cell.errorMessage = err instanceof Error ? err.message : String(err)
        break
      }
    }

    return cell
  }
}

// ===================== 3. 头部投影缓存判定器 =====================

/** 缓存查询选项 */
export interface ProjectionCacheQueryOptions {
  /** 是否允许命中低于当前注册版本号的历史格式缓存 */
  acceptLowerFormatVersion?: boolean
}

/** 显式缓存查询结果（绝不用 `null` 模糊表达未命中） */
export type ProjectionCacheLookupResult =
  | {
      readonly status: 'hit'
      readonly values: Record<string, unknown>
      readonly meta: Record<string, ProjectionMeta>
    }
  | {
      readonly status: 'unknown'
      readonly reason: string
    }

/**
 * 基于会话头部 `header.projectionCache` 的轻量缓存读取器。
 * 无需解压并重放正文事件，即可判定列表页所需的投影摘要是否命中。
 */
export class SessionProjectionCache {
  private readonly registry: SessionProjectionRegistry

  constructor(registry: SessionProjectionRegistry) {
    this.registry = registry
  }

  /**
   * 尝试直接从 `header` 读取投影缓存。
   */
  getProjectionsFromCache(
    header: PersistedSessionHeader,
    keys?: readonly string[],
    options: ProjectionCacheQueryOptions = {},
  ): ProjectionCacheLookupResult {
    const cache = header.projectionCache
    if (!cache) {
      return { status: 'unknown', reason: '会话头未携带 projectionCache' }
    }

    const targetKeys = keys ?? this.registry.summaryKeys()
    if (targetKeys.length === 0) {
      return { status: 'unknown', reason: '没有可查询的目标投影键' }
    }

    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}

    for (const key of targetKeys) {
      const entry = cache[key]
      if (!entry) {
        return { status: 'unknown', reason: `缓存缺少投影键 "${key}"` }
      }
      if (!options.acceptLowerFormatVersion && entry.stateVersion < 1) {
        return { status: 'unknown', reason: `投影键 "${key}" 版本过低 (v${entry.stateVersion})` }
      }
      if (header.formatVersion < 2 && !options.acceptLowerFormatVersion) {
        return {
          status: 'unknown',
          reason: `会话格式版本 v${header.formatVersion} 低于要求且未开启 acceptLowerFormatVersion`,
        }
      }
      values[key] = entry.value
      meta[key] = {
        stateVersion: entry.stateVersion,
        asOfSeq: entry.asOfSeq,
      }
    }

    return { status: 'hit', values, meta }
  }
}
```

<!-- END FULL-SOURCE:stage9-ex3-proj -->
