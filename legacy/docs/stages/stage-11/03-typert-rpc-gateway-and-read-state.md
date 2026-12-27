# 11.3 Typert 类型化 RPC 网关、连接代次与独立读状态

> **本讲目标**：搭建 `dsh` 多端通信的控制面——用可合并扩展的 `TypertRegistry` 让 **wire lookup 声明与运行时 resolver 解耦**，用 `TypertGateway` & `createRemoteClient` 实现带连接代次（`generation`）、`ready` 首帧握手与断线逻辑流自动重开的 RPC 通道，并用 `SessionReferenceManager` 与 `SessionReadStateStore` 守住内存驱逐铁律与已读状态边界。
>
> **配套实验**：`pnpm stage11:ex4`

---

## 1. 为什么多端控制面不能只靠手写 REST 路由？

当只有 Web Studio 一个前端时，写几个 `GET /api/sessions`、`POST /api/messages` 还能勉强应付。但一旦同时面对浏览器、桌面 Electron、嵌入式 SDK 与外部自动化客户端，手写散装 HTTP 路由就会迅速失控：

1. **契约与实现耦合过紧**：某个插件热卸载时，对应的路由和类型定义一起消失，网关只能笼统返回 `404 Not Found`，客户端根本分不清“这个方法压根不存在”还是“方法声明合法但提供方暂时下线了”；
2. **断线重连缺乏代次概念**：网络闪断后，旧连接上的事件帧和新连接上的流数据交错抵达，UI 状态很容易被迟到的老帧覆盖；
3. **资源回收与业务状态混作一团**：用户把某个会话标记为“已读”或“手动未读”，如果粗暴地往会话事件日志里追加一条记录，就会污染模型上下文甚至破坏 KV Cache 前缀；而如果在还有在途流请求时就把空闲会话从内存驱逐，则会导致回调写空。

![阶段 11：Typert 类型化 RPC 网关、连接代次重连与会话读状态](/images/stage11-typert-rpc-and-reconnect.svg)

`stages/stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts` 用五个小而清晰的模块把这些问题全部收口。

---

## 2. 可合并扩展的 `TypertRegistry`：声明留存，resolver 可热卸载

在文件顶部，模块导出了两个刻意保持为空的接口：

```ts
export interface TypertLookupMap {}
export interface TypertContextMap {}
```

这是 TypeScript 插件生态中经典的 **Declaration Merging（声明合并）** 扩展点：各个功能包可以通过 `declare module './typert-gateway.ts'` 无侵入地向映射表注入自己的强类型 lookup 与上下文定义，而内核本身无需反向依赖任何具体业务插件。

### 核心不变量：卸载 resolver 时保留 wire lookup 声明

打开 `TypertRegistry.registerResolver()` 的源码，你会看到一条非常克制却极具工程价值的生命周期规则：

```ts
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
```

注意两点细节：

1. **只删执行体，保留声明**：调用返回的卸载函数后，`hasResolver(name)` 变为 `false`，但 `hasDeclaration(name)` 依然为 `true`。这样协议层的 wire 契约不会随插件热插拔而漂移，网关可以对“已知但暂未就绪”的 lookup 给出精准诊断；
2. **引用身份守卫**：删除前先判断 `this.resolvers.get(name) === resolver`。如果新版本插件已经抢先注册了新的 resolver，老版本迟到的 disposer 绝对不会把新注册项误删掉。

### `InvocationDescriptor` 与双向 `RemoteStream`

对于可执行的方法，`TypertRegistry.registerInvocation()` 统一使用 `InvocationDescriptor` 同时描述一元调用（`'unary'`）与流式调用（`'stream'`）。每个描述符必须自带：

- 严格运行时参数校验函数 `validateArgs: (value: unknown) => value is Args`（类型守卫，拒绝只依赖编译期类型擦除的裸调用）；
- 执行处理器 `handler(args, { signal, generation })`，同时拿到带外取消信号 `AbortSignal` 与当前连接代次 `generation`。

而 `RemoteStream<Out, In>` 则把长连接数据流抽象成四个最小操作：`streamId`、`generation`、`onData(listener)` 与 `send(frame)` / `close()`。

---

## 3. `TypertGateway` 与 `createRemoteClient`：代次握手与逻辑流重开

网络永远是不可靠的，`TypertGateway` 的设计核心就是把“重连”变成一等公民，而不是事后打补丁。

### `$events` 首帧固定为 `ready`

每次客户端调用 `gateway.openConnection()` 时，网关都会把单调递增的 `generation` 加一，并在客户端调用 `subscribe()` 的瞬间**同步发出首帧**：

```ts
listener({
  type: 'ready',
  generation: gen,
  serverTime: Date.now(),
})
```

这就像 TCP 三次握手之外的应用层代次信标：只要客户端收到 `ready`，就明确知道新的连接代次已经建立，并可以据此丢弃来自旧代次的过期状态或触发恢复动作。

### 断线重连后自动重开独立逻辑流

看 `createRemoteClient(gateway)` 内部维护的 `logicalStreams`：每个通过 `client.openStream(topic)` 打开的流都拥有稳定的 `streamId` 和 `closed` 标记。当 `client.reconnect()` 被触发时：

1. 客户端先退订旧连接并向网关申请新的 `generation`；
2. 收到新代次的 `ready` 帧且 `isReconnect === true` 时，遍历所有尚未关闭的 `logicalStreams`；
3. 自动把这些逻辑流重新登记到 `reopenedStreams`，并向监听器广播 `{ type: 'stream-reopened', generation, streamId, topic }` 帧。

对于上层 UI 而言，底层通道断了又连，但“我正在盯着的会话输出流”并不需要用户手动刷新页面就能自动恢复。

### 作用域化 `ctx.remote.$on()` 瀑布流事件转发

`gateway.$on(topic, middleware)` 允许多个中间件按注册顺序包裹同一个事件主题，形成异步洋葱/瀑布流管道：

```ts
await mw(topic, currentPayload, async (nextPayload) => {
  if (nextPayload !== undefined) currentPayload = nextPayload
  await runAt(index + 1)
})
```

每个中间件既可以检查或改写 `payload` 后调用 `next(nextPayload)` 向下传递，也可以直接不调 `next()` 实现短路拦截。只有穿过了整条中间件链的最终载荷，才会被封装成 `{ type: 'event', generation, topic, payload }` 推送给所有已订阅的 `$events` 连接。

### 带外 `AbortSignal` 取消

在 `gateway.invoke()` 里，除了入口处先检查一次 `effectiveSignal.aborted` 之外，执行体还通过 `Promise.race` 与 `effectiveSignal.addEventListener('abort', ..., { once: true })` 绑定。即便某个慢速 RPC 处理器内部没有主动轮询 `signal`，调用方一旦触发 abort，RPC 也会在第一时间以明确原因拒绝返回。

---

## 4. `SessionReferenceManager`：内存驱逐铁律

多端同时打开几十个历史会话时，宿主不可能把所有会话对象永远钉死在内存中；但反过来，如果只是凭“最近 5 分钟没人点”就贸然清理，很可能会把一个正在跑长任务的后台会话撕碎。

`SessionReferenceManager` 用两个正交计数器守住了一条极其严格的驱逐铁律：

- **`refCount`**：当前有多少个视图、客户端标签页或订阅者正持有该会话引用（通过 `acquire(sessionId)` 获取幂等释放函数）；
- **`inflight`**：当前有多少个异步操作、工具调用或流写入正在该会话上执行（通过 `beginInflight(sessionId)` 获取幂等结束函数）。

只有当 **`refCount === 0 && inflight === 0`** 同时成立时，`canEvict(sessionId)` 才会返回 `true`，`evictIdle()` 才会将其从 `entries` 热集中移除并记入 `evictedHistory`。

两个释放回调内部都带有 `let released = false` / `let ended = false` 的幂等保护：即使上层在 `finally` 和错误分支里重复调用了两次释放函数，计数也绝不会因为多次减一而出现错位。

---

## 5. `SessionReadStateStore`：与模型历史彻底解耦的已读状态

“这个会话还有没有我没看的新回复？”“上次运行失败的红点我点过确认了吗？”——这些是纯粹的**人机交互注意力状态**，与模型对话上下文没有任何关系。

`SessionReadStateStore` 为每个会话独立维护四个轻量字段：

| 字段 | 含义 |
| :--- | :--- |
| `completedTurn` | 宿主已完成的最新 Turn 编号 |
| `readTurn` | 用户已阅读到的 Turn 编号 |
| `failed` | 最近一次运行是否处于未确认的失败状态 |
| `manualUnread` | 用户是否手动把该会话标回未读 |

派生未读角标的纯函数规则非常干净：

```ts
return state.manualUnread || state.completedTurn > state.readTurn || state.failed
```

三种动作 `mark(sessionId, action)` 覆盖了全部常见交互：

- `'read'`：把 `readTurn` 推进到 `completedTurn`，同时清除 `manualUnread` 与 `failed`；
- `'unread'`：把 `manualUnread` 置为 `true`（即使没有新消息也保留红点提醒）；
- `'acknowledge'`：确认已知晓失败或进度，清除 `failed` 并保证 `readTurn >= completedTurn`。

最后，`follow(listener)` 遵循我们在 Stage 8 确立的实时订阅黄金范式：**订阅瞬间先发送全量 `baseline` 帧，随后再增量推送 `changed` 帧**。任何刚连接上或刚重连成功的 UI 面板，只需这一条流就能无缝同步所有会话的角标状态，绝不会漏掉连接前发生的变更，也绝不会往不可变的会话事件日志里写入一个多余字节。

---

## 6. 动手实验与思考题

运行配套实验 `pnpm stage11:ex4`，逐一确认以下输出：

1. `TypertRegistry` 卸载 `workspace` 的 resolver 后，控制台打印 `卸载 resolver 后声明仍存在: true`；
2. `createRemoteClient` 调用 `reconnect()` 后，连接代次递增为 `2`，`reopenedStreams` 自动包含之前打开的 `session.events` 逻辑流 ID；
3. `SessionReadStateStore.follow()` 首帧收到 `type: 'baseline'`，随后随着 `recordTurnCompleted('s-1', 1)` 和 `mark('s-1', 'read')` 依次收到两条 `type: 'changed'` 增量帧。

**自测思考题：**
1. 如果在 `TypertRegistry.registerResolver()` 返回的卸载函数中去掉 `if (this.resolvers.get(name) === resolver)` 这个守卫，热重载并发场景下会出现什么难以复现的竞态 bug？
2. 为什么 `SessionReferenceManager` 必须同时检查 `refCount === 0` **和** `inflight === 0`？请举出一个 `refCount === 0` 但 `inflight === 1` 的真实业务场景（提示：用户关掉了浏览器标签页）。
3. 如果某天团队决定支持多用户协作，每个人有各自独立的已读红点，需要修改底层不可变会话日志的 Schema 吗？为什么？

---

## 7. 2026 前沿拓展实验室

在 `typert-gateway.ts` 构建的控制面之上，生产级多端平台通常还会继续叠加三层增强：

- **基于 Schema 编译期的端到端代码生成**：配合 `TypertLookupMap` 与 `InvocationDescriptor`，可以在构建期自动从服务端描述符生成 TypeScript 客户端 SDK 与 JSON Schema / Zod 校验器，彻底消灭前后端手动对齐字段名的成本。
- **传输无关的多路复用帧协议**：当前 `createRemoteClient` 直接在内存里对接 `TypertGateway`。若要跨进程或跨公网运行，只需在两者之间插入一层 WebSocket 或 HTTP/2 双工传输适配器，保持 `ready` 首帧、`generation` 代次和 `stream-reopened` 语义完全不变。
- **已读状态的跨端游标同步与持久化**：在多设备同时登录场景下，可以把 `SessionReadStateStore` 的 `changed` 事件按 `sessionId + deviceId` 落盘到轻量 SQLite 表，并用 `Math.max(local.readTurn, remote.readTurn)` 做无冲突 CRDT（无冲突复制数据类型，多端合并结果一致）。

---

<!-- BEGIN FULL-SOURCE:stage11-ex4-typert -->

### 完整可运行源码（Typert 远程调用网关、连接代际与阅读状态）

#### 示例 11-4：Typert RPC、Slots 与双视图

完整文件：`stages/stage-11-protocols-and-multi-surface/examples/04-typert-rpc-and-slots.ts`

```ts
/**
 * 示例 04：Typert RPC 网关、连接代次重连与 ui-slots 独立双视图
 *
 * 演示要点：
 * 1. `TypertRegistry` 卸载 resolver 后仍保留 lookup wire 声明；
 * 2. 客户端重连自增连接代次并自动重开未关闭的逻辑流；
 * 3. `ui-slots` 优先级排序，以及 `buildChatView` 与 `buildTrajectoryView` 共享原始日志但不共享显示模型。
 */

import {
  TypertGateway,
  createRemoteClient,
  SessionReadStateStore,
} from '../capstone/typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  type RawSessionLogEntry,
} from '../capstone/dsh-platform.ts'

async function main() {
  const gateway = new TypertGateway()
  gateway.registry.declareLookup({ name: 'workspace', wireKey: 'ws_id' })
  const unload = gateway.registry.registerResolver('workspace', () => ({ id: 'ws-01' }))
  unload()
  console.log('卸载 resolver 后声明仍存在:', gateway.registry.hasDeclaration('workspace'))

  gateway.registry.registerInvocation({
    name: 'ping',
    mode: 'unary',
    validateArgs: (v): v is { text: string } =>
      typeof v === 'object' && v !== null && typeof (v as { text?: unknown }).text === 'string',
    handler: ({ text }) => `pong:${text}`,
  })

  const client = createRemoteClient(gateway)
  const stream = client.openStream<string>('session.events')
  console.log('RPC 结果:', await client.invoke<{ text: string }, string>('ping', { text: 'dsh' }))
  client.reconnect()
  console.log('重连后代次:', client.generation, '已重开逻辑流:', client.reopenedStreams)
  stream.close()
  client.dispose()

  const readState = new SessionReadStateStore()
  const unsub = readState.follow((frame) => console.log('[read-state]', frame))
  readState.recordTurnCompleted('s-1', 1)
  readState.mark('s-1', 'read')
  unsub()

  const slots = new SlotRegistry()
  slots.declareSlot({ slotId: 'sidebar.item', ownerPlugin: 'core', cardinality: 'multiple', scope: 'global' })
  slots.contribute({ id: 'a', slotId: 'sidebar.item', ownerPlugin: 'p1', priority: 1, value: 'Low' })
  slots.contribute({ id: 'b', slotId: 'sidebar.item', ownerPlugin: 'p2', priority: 100, value: 'High' })
  console.log('Slots 解析顺序:', slots.resolve('sidebar.item').map((s) => s.value))

  const logs: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: '跑一下测试', timestamp: 1 },
    { id: '2', type: 'tool_call', toolName: 'vitest', input: {}, durationMs: 200, timestamp: 2 },
    { id: '3', type: 'assistant', text: '全部通过！', timestamp: 3 },
  ]
  console.log('ui-chat 气泡数:', buildChatView(logs).messageCount)
  console.log('ui-trajectory 步骤数:', buildTrajectoryView(logs).steps.length)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 配套核心模块：typert-gateway.ts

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

<!-- END FULL-SOURCE:stage11-ex4-typert -->
