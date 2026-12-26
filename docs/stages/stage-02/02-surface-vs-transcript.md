# 2.2 一条日志，两张视图：`SurfaceOp` 无损遮蔽与 `deriveMessages()` 纯函数投影

> **本讲目标**：掌握 `deepseek-harness` 会话模型的核心分工——**Surface（模型表层视图）与 Transcript（人类完整对话记录）分离**。读完本讲，你将理解 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的位置区间语义、`surfaceGeneration` 代数递增如何驱动系统提示词重建、`deriveMessages()` 的纯函数约束，以及 **`ctx.sessionProjections` 单一读面与“冷读是最后手段”** 的防御模式。
>
> **配套实验**：`pnpm stage2:ex2`

---

## 1. 上下文压缩后的排查现场：模型省钱了，用户记录去哪了？

想象一个真实工单：Agent 跑了 20 轮排查后上下文逼近上限，压缩插件把第 1～20 轮的读文件和调试输出浓缩成一段 300 字摘要。紧接着两个问题同时冒了出来：

- **用户问**：“我向上翻聊天记录，第 8 轮它是怎么定位那个并发 Bug 的，怎么整段没了？”
- **开发者问**：“我记得第 2 轮读过 `README.md` 里的约束，为什么第 15 轮模型说不知道？它到底是压根没读到，还是读到后被压缩遮蔽了？”

如果系统只维护一份 `messages[]` 数组，这三个诉求互相打架：压缩就丢历史，保留就爆窗口，审计也对比不出“压缩前模型看到了什么”和“压缩后模型看到了什么”。

`deepseek-harness` 的做法很克制：底层只保留一份只增不删的事件日志，在消息类事件上多挂一个可选标记 `surfaceOp`。

![阶段 2：仅追加日志与双视图派生模型](/images/stage2-event-sourced-session.svg)

---

## 2. 拆解 `surfaceOp`：位置跨度 replace 的语义

打开 `stages/stage-02-session-log/capstone/session-engine.ts`，看 `SurfaceOp` 的定义：

```ts
// Surface 操作标记：
// - append: 追加到模型可见视图末尾（消息类事件默认）
// - replace: 在当前 Surface 数组位置跨度上原地替换 [startSeq, endSeq] 旧节点（不删原日志）
export type SurfaceOp =
  | { readonly op: 'append' }
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
```

并不是所有事件类型都能携带 `surfaceOp`，我们用显式白名单 `SURFACE_ELIGIBLE_TYPES` 做准入校验：

```ts
// 白名单：只有这 4 类会产生 LLM 消息的事件，才允许携带 surfaceOp 进入模型表层
const SURFACE_ELIGIBLE_TYPES = new Set<SessionEventType>([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
```

- 调用 `session.append('user/message', data)` 且省略第三个参数时，默认赋予 `{ op: 'append' }`，追加到表层末尾。
- 执行上下文压缩时，调用 `session.append('user/message', summaryData, { op: 'replace', startSeq, endSeq })`——在底层日志里它依然是追加在最末尾的新事件（例如 `seq=42`），但在逻辑表层上把 `[startSeq, endSeq]` 这段旧节点原地替换掉了。

下面这张图按时间顺序走了一遍从 `seq 0` 到 `seq 6` 的 `replace` 替换过程，以及同一个日志如何派生出 `deriveMessages()` 和 `transcript()`：

![阶段 2：Append-Only 日志、surfaceOp 替换与持久化世代演进](/images/stage2-surface-replace-walkthrough.svg)

### 一个反直觉但关键的边界：`startSeq` 可以大于 `endSeq`

在上下文压缩的设计里，最容易写错的假设就是“区间必须满足 `startSeq <= endSeq`”。

假设会话已经压缩过第 1 次：
1. 原始消息 `seq=1` 到 `seq=8` 被新追加的摘要节点 **`seq=12`** 原地替换。现在 Surface 数组里的节点顺序是：
   `[seq=0, seq=12, seq=13, seq=14, seq=15]`
2. 过了十轮，上下文又满了，第 2 次压缩如果选中的是 Surface 上“老位置、高 seq”的节点（如 `seq=12`）到另一个较早写入却仍留在后续位置的节点（如某个低 seq 节点），**数值上 `startSeq > endSeq`，但位置索引上 `startIdx <= endIdx`！**

因此 `{ op: 'replace', startSeq, endSeq }` 表达的不是数值区间，而是**当前 Surface 数组上的位置跨度 `startIdx <= idx <= endIdx`**。`Session.surfaceNodes()` 用 `findIndex` 按位置定位边界：

```ts
/**
 * 重放日志中的 surfaceOp，计算当前模型可见表层节点列表。
 * 关键：replace 按 Surface 数组的位置索引（findIndex）替换，而非按 seq 数值大小比较！
 */
surfaceNodes(): SessionEvent[] {
  const nodes: SessionEvent[] = []
  for (const ev of this.log) {
    // 跳过无 surfaceOp 的纯控制流/审计事件
    if (!ev.surfaceOp) continue
    const op = ev.surfaceOp
    if (op.op === 'append') {
      // 追加到当前活跃表层末尾
      nodes.push(ev)
    } else {
      // 定位起止事件在当前表层中的下标，闭区间整体替换为当前摘要事件
      const startIdx = nodes.findIndex((n) => n.seq === op.startSeq)
      const endIdx = nodes.findIndex((n) => n.seq === op.endSeq)
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, ev)
      }
    }
  }
  return nodes
}
```

在 `append()` 写入前，我们同样校验 `startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx`，防止把指向空气或方向颠倒的 `replace` 落盘。

**性能权衡**：上面的教学实现每次调用 `surfaceNodes()` 都要从头遍历日志，`O(n)`。对话几百条时完全无感；到上万条时，应当在 `Session` 内部维护增量表层数组或注册成 projection State（见第 5 节）。

---

## 3. 双视图对比：`deriveMessages()` vs `transcript()`

同一份 `Session` 同时服务两个消费方：

### 视图 A：给模型的 `deriveMessages()`

```ts
/** 纯函数投影：仅从当前活跃 surfaceNodes() 生成发送给 LLM 的消息历史 */
deriveMessages(): Message[] {
  const messages: Message[] = []
  for (const ev of this.surfaceNodes()) {
    switch (ev.type) {
      case 'system/message': {
        const msg = (ev.data as SessionEventMap['system/message']).message
        // 空 system 消息保留槽位占位，但不产出空消息发给模型
        if (msg.content.length > 0) messages.push(msg)
        break
      }
      case 'user/message':
        messages.push((ev.data as SessionEventMap['user/message']).message)
        break
      case 'assistant/message': {
        const msg = (ev.data as SessionEventMap['assistant/message']).message
        // 与 dsh 一致：空内容的 assistant 消息不进入派生历史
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
```

两个与官方 `dsh` 一致的细节：
1. **空 `system/message` 保留在日志与 Surface 中，但不产出 LLM 消息**：这样第 0 号系统节点槽位始终稳固存在，后续更新指令时可以直接定位。
2. **空 `assistant/message` 不进入派生历史**：避免某些模型返回空文本后在多轮历史里形成非法空消息。

### 视图 B：给人类回看的 `transcript()`

```ts
/** 人类完整记录：直接扫描原始 log，只取 surfaceOp.op === 'append' 的消息事件 */
transcript(): Message[] {
  const result: Message[] = []
  for (const ev of this.log) {
    // 跳过无 surfaceOp 的纯日志事件，以及 op === 'replace' 的内部压缩摘要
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
```

只挑 `surfaceOp.op === 'append'` 的原始事件，带来两个直接效果：压缩摘要（`op === 'replace'`）不会突然插进聊天界面吓用户一跳；被压缩遮蔽的旧消息依然留在 `transcript()` 里，往上滚动仍能看到原文。

---

## 4. `surfaceGeneration` 与纯函数约束

在 `Session` 类里，每当有 `replace` 事件成功追加，`this._surfaceGeneration += 1`。阶段 5 的 `AgentLoop` 会比对 `session.surfaceGeneration !== this.lastSurfaceGen`：

- 没变：说明只是正常尾部追加，继续复用缓存的系统提示词与动态上下文，保住 KV Cache。
- 变了：说明刚发生过一次上下文压缩，旧的系统增量可能已经被遮蔽掉了，下一轮请求前必须把最新完整的系统提示词和动态上下文重新写入新表层。

同时，`deriveMessages()` 必须是纯函数：

```ts
// 反模式：在投影函数中读当前时间或修改文本
deriveMessages() {
  return this.surfaceNodes().map((ev) => ({
    ...ev.data.message,
    text: ev.data.message.text + `\n[读取于 ${Date.now()}]`,
  }))
}
// 后果：每次重算输出都不同，Prefix Cache 失效，回放无法复现线上请求。
```

给定同一份事件日志，无论何时何地运行 `deriveMessages()`，输出都必须字节级一致。

---

## 5. 防御模式：`ctx.sessionProjections` 单一读面与“冷读是最后手段”

当你把会话模型接到 UI、列表页或子服务时，很容易顺手再写一条读取路径——比如组件里自己发请求拉全量事件再在前端 `.reduce()` 一遍。为了防止两条读路径分叉，`dsh` 定了两条硬规则（完整实现见 **[阶段 9.3（`/stages/stage-09/03-session-projections-and-cache`）](/stages/stage-09/03-session-projections-and-cache)** 的同步折叠、`Object.is` 跳过与 checkpoint 缓存）：

### 规则 A：Projection 是唯一的读取与计算路径

同一个问题如果同时存在两条答案（一条从注册的 projection 单元**推送**，一条由消费方自行**拉取**并重算），两者迟早分叉，界面可能渲染出日志早已不再支持的值。

在 `dsh` 中，派生值由所属服务通过 `ProjectionDefinition` 注册到 `ctx.sessionProjections`：

- 同步 `init` / `apply` 折叠生成 host `State`，所属服务经领域方法暴露。
- 可选的 `wire.view` 把 `State` 映射为客户端可见的 Projection 值，客户端只读已发布值。
- `stateVersion` 从 `1` 起算；状态字段或折叠语义变更时递增版本（仅向后兼容且经测试的可选字段扩展例外）。同一 key 以不同版本注册两次会直接抛错，而不是静默合并。
- 历史读取 API（如 `ReadonlySessionData.eventAt`、`snapshotEvents`、`Session.ownEvents`）已废弃，禁止新增生产代码引用；确需读取原始事件负载时，显式使用 `await ReadonlySessionData.readEvents()`。

### 规则 B：冷读是最后手段（显式 `'unknown'`，不静默读全日志）

渲染会话列表时，如果某一行没有命中的 projection 缓存，**不能**在 `else` 分支里静默改走 `coldReadCompleteLog(session)`：

```ts
type ListingView =
  | { kind: 'cached'; snapshot: ProjectionSnapshot }
  | { kind: 'unknown' }

function readListing(header: SessionHeader, keys: readonly ProjectionKey[]): ListingView {
  const cached = ctx.sessionProjections.getProjectionsFromCache(header, keys)
  return cached === undefined ? { kind: 'unknown' } : { kind: 'cached', snapshot: cached }
}
```

官方明确移除了“小会话可以全读”的例外。缓存缺失必须返回调用方显式处理的 `{ kind: 'unknown' }`，打开完整日志必须是调用方点名触发的独立操作——否则一次列表刷新遇到几个未命中行，就会把慢路径变成常规路径。

---

## 6. 进阶表层投影与插件扩展点

在后续阶段（压缩与多模态附件处理）中，我们还会在此基础上增加两层扩展能力：
- 复用同一套 `isSurfaceEligibleType()`、`isSurfaceEvent()` 和 `isAppendSurfaceEvent()` 判定谓词，保证各插件对表层边界的理解一致。
- 支持注册**纯消息投影（`SessionMessageProjection`）**：例如图片省略插件 `compaction-image-offload` 会写入一条无 `surfaceOp` 的 `image/offload` 决策事件，在投影阶段把历史消息里的巨型图片替换成轻量占位符，原消息和原附件保持原样。

而用于侧边栏和列表页的高速投影缓存（`ctx.sessionProjections` 同步折叠、`Object.is` 跳过冗余写回与 checkpoint 持久化），我们将在 **[阶段 9.3](/stages/stage-09/03-session-projections-and-cache)** 亲手搭建。

---

## 7. 动手实验与思考题

运行本讲实验，对比压缩前后 `session.length`、`session.transcript().length` 与 `session.deriveMessages().length`：

```bash
pnpm stage2:ex2
```

**思考题：**
1. 如果在一次长会话中先后执行了 3 次 `surfaceOp: replace` 压缩，第 3 次压缩后的 `transcript()` 会变短、变长，还是保持只包含原始对话消息？
2. 为什么我们在 `Session.append()` 中禁止 `turn/start`、`tool/call` 这类非消息事件携带 `surfaceOp`？
3. 在 `dsh` 的会话列表页里，为什么当 `getProjectionsFromCache()` 返回 `undefined` 时，宁可让 UI 先显示 `'unknown'` 状态，也不允许在 `else` 分支直接打开完整日志？

---

<!-- BEGIN FULL-SOURCE:stage2-ex2 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 2-2：Surface Replace 无损遮蔽对比实验

完整文件：`stages/stage-02-session-log/examples/02-derive-and-surface-replace.ts`

```ts
/**
 * 示例 2-2：Surface Replace（不删日志的“无损遮蔽”）
 *
 * 运行：pnpm stage2:ex2
 *
 * 对比“人类看到的对话记录（transcript）”与“模型看到的上下文（deriveMessages）”：
 * 当上下文过长需要压缩时，我们向日志追加一条带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的摘要消息。
 * 原日志丝毫无损（人类历史完整保留），而模型下次请求只会看到浓缩后的摘要！
 */

import { Session } from '../capstone/session-engine.ts'

// 1. 创建会话并写入两轮对话，同时保存第 1 轮事件句柄 u1、a1 以便稍后指定 replace 位置区间
const session = new Session('demo-surface')

const u1 = session.append('user/message', {
  turn: 1,
  step: 1,
  message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '第一轮：讲讲 TypeScript 泛型' }] },
})
const a1 = session.append('assistant/message', {
  turn: 1,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: '泛型允许你在定义函数或类时不预先指定具体类型...' }] },
})
session.append('user/message', {
  turn: 2,
  step: 1,
  message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: '第二轮：那协变和逆变呢？' }] },
})

// 压缩前：模型看到全部 3 条消息（u1 / a1 / u2）
console.log('压缩前 -> 模型看到的消息数:', session.deriveMessages().length)

// 2. 向日志尾部追加一条摘要事件，并通过 surfaceOp.replace 在逻辑表层上遮蔽 [u1.seq, a1.seq]
//    注意：这不是删除旧事件，而是在重放 surfaceNodes() 时用摘要节点原地替换该位置跨度
session.append(
  'user/message',
  {
    turn: 2,
    step: 1,
    message: {
      role: 'user',
      id: 'summary-1',
      source: 'compaction-summary',
      content: [{ type: 'text', text: '[历史摘要] 用户已学习 TypeScript 泛型基础概念。' }],
    },
  },
  { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
)

// 3. 对比三个关键数字：
//    - 原始日志 session.length 从 3 增长到 4（只增不减！）
//    - 人类记录 session.transcript().length 仍为 3（只含原始 append 消息，不含内部摘要）
//    - 模型视图 session.deriveMessages().length 缩减为 2（[历史摘要] + 第二轮新问题）
console.log('压缩后 -> 原始日志总事件数（只增不减！）:', session.length)
console.log('压缩后 -> 人类完整记录 transcript 条数:', session.transcript().length)
console.log('压缩后 -> 模型可见 deriveMessages 条数:', session.deriveMessages().length)
console.log('\n模型现在看到的消息：')
for (const m of session.deriveMessages()) {
  console.log(`  [${m.role}]`, (m.content[0] as { text?: string })?.text)
}
```

<!-- END FULL-SOURCE:stage2-ex2 -->

---

## 8. 拓展实验与下一步

1. **为什么“非破坏性替换”方便排查？** 在本阶段的 Session TimeMachine Web 回放器里，被压缩遮蔽的事件会标上紫色虚线边框和 `已被压缩遮蔽` 标签，你可以一眼对照模型此刻“看到了什么、被遮蔽了什么”。
2. **动手挑战**：打开 `stages/stage-02-session-log/capstone/session-engine.ts`，给 `Session` 增加 `shadowedEvents(): SessionEvent[]` 方法，返回所有曾进入过 Surface、后来被 `replace` 遮蔽掉的事件。
3. **下一讲**：[2.3 JSONL 追加落盘、崩溃尾部修复与 `v0 → v1` 版本无损迁移](/stages/stage-02/03-jsonl-persistence-and-crash-recovery)。
