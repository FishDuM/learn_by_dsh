# 2.1 告别 `messages.push()`：事件溯源与“模型可见即已记录”

> **本讲目标**：弄清楚为什么生产级 Agent 迟早会放弃直接维护 `messages[]` 数组，转而使用 **Event Sourcing（事件溯源）**。读完本讲，你会掌握 `SessionEventMap` 的可辨识联合设计、连续 `seq` 不变式、JSON 无损深冻结，以及 `deepseek-harness` 的核心约束——**Model-visible is logged（模型可见即已记录）**。
>
> **配套实验**：`pnpm stage2:ex1`
>
> **前情衔接与新生直觉**：有了阶段 1 的插件排插，各路功能终于能各司其职；但它们要协作，还得共享同一份可靠的历史记录。你可以把这一阶段要建的会话日志想象成**银行的流水账本**——发生过的事绝不用橡皮擦抹掉重写，而是永远在末尾追加新的一行，需要知道“当前余额”时再从头算一遍。这样哪怕半途断电，也能靠完整流水恢复现场。对 JSONL 追加写不太熟的话，可以先看看 [新生起步 2：网络、HTTP、SSE 与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)；想了解断电时怎么不写碎文件，可以看 [新生起步 4：事件循环、闭包与崩溃一致性](/guide/freshman-camp/04-event-loop-closures-and-crash-safety)。

---

## 1. 从一次难查的 HTTP 400 说起

假设你的 Coding Agent 跑到第 12 轮，突然被模型接口打了回票：`HTTP 400 invalid message sequence`。你翻遍控制台只看到两行报错：几分钟前触发过两次 429 重试，随后又取消了一次工具调用。可你手里只有 `const messages: ChatMessage[] = []`——根本说不清是重试逻辑往里塞了脏数据，还是某个插件顺手改了 `messages[3].content`。

在阶段 0 的 `dsh-chat-cli` 里，直接维护 `messages[]` 足够清爽；但升级成多轮、可插拔、要落盘的 Agent 后，很快会撞上四道墙：

1. **过程事实无处安放**：请求在成功前经历了 2 次 429 重试、一次流式取消、一次参数 JSON 损坏的工具调用拦截。这些事实**不能**混进发给模型的 `messages[]`（会污染上下文甚至触发 HTTP 400），但排查、计费和回放**必须**保留它们。
2. **压缩等于销毁**：上下文快满时执行 `messages.splice(1, 20, summaryMsg)`，模型确实轻松了，可用户在界面上往上翻，早先 20 轮排查记录凭空消失。
3. **内存引用被悄悄篡改**：某个监听器拿到 `messages[3]` 后直接 `msg.content += '\n[debug]'`。后续每一轮推理都被污染，Prefix Cache 当场失效，事后还查不出是谁改的。
4. **崩溃与分叉无解**：进程半途被杀，数组里没有轮次开闭标记；想从第 4 步切出一条分支试另一种重构方案，深拷贝整个数组无法区分“哪些是继承来的旧历史，哪些是新分支的工作”。

---

## 2. 事件溯源模型：只追加日志是唯一真源

CRUD 状态思维只存“当前长什么样”（覆盖更新 `messages[]`）；事件溯源把方向反了过来：

> **唯一真源（Source of Truth）是一份只追加、不原地修改、不删除的不可变事件日志。**
> 想知道此刻模型应该看到哪些消息，就把日志从头喂给纯函数 `deriveMessages(log)` 重新计算。

```text
不可变事件日志（只增不删，唯一真源）：
  [seq=0] turn/start         { turn: 1 }
  [seq=1] step/start         { turn: 1, step: 1 }
  [seq=2] system/message     { ... }                  (surfaceOp: append)
  [seq=3] user/message       { "什么是事件溯源？" }    (surfaceOp: append)
  [seq=4] assistant/attempt  { status: 'retried' }    (仅日志，不进模型历史)
  [seq=5] assistant/message  { "事件溯源就是..." }     (surfaceOp: append)
  [seq=6] step/end           { turn: 1, step: 1 }
  [seq=7] turn/end           { turn: 1, reason: 'completed' }

                        │
                        ▼  纯函数 deriveMessages()
给大模型看的最终消息列表（可随时重算，零副作用）：
  [system]    ...
  [user]      什么是事件溯源？
  [assistant] 事件溯源就是...
```

这套结构带来四个务实的工程收益：

- **可回放与审计**：任意历史轮次的模型请求都能仅凭日志重建，排查线上问题不再靠复现运气。
- **记录与上下文解耦**：失败重试、工具调用参数原文、审批结果、压缩事务锁都可以作为一等事件落盘，不影响 LLM 上下文。
- **天然支持时光倒流与 Fork**：回到第 3 步只需截取前缀 `log.slice(0, seq + 1)`，不需要给可变状态写一堆回滚补丁。
- **契合顺序追加存储**：每次 `append()` 只需往文件末尾追加一行 JSONL，单次写入开销是 `O(1)`，不用反复重写整个历史文件。

**代价也要提前摆在桌面上**：只追加日志比裁剪后的 `messages[]` 更占磁盘与内存，每次读取视图都要付出投影计算成本。但在 LLM 调用以百毫秒到秒级计时的交互场景下，这点开销远比“线上出了问题还原不出当时发了什么请求”便宜得多。

![阶段 2：仅追加日志与双视图派生模型](/images/stage2-event-sourced-session.svg)

---

## 3. 类型安全的事件词汇表：`SessionEventMap`

打开 `stages/stage-02-session-log/capstone/session-engine.ts`，教学版 `SessionEventMap` 浓缩了核心事件结构：

```ts
// 事件名称 -> 载荷类型的强类型映射表（编译期锁定字段结构，避免 data: unknown）
export interface SessionEventMap {
  // 轮次与步骤边界事件（纯控制流，不进入模型消息视图）
  'turn/start': { turn: number }
  'turn/end': { turn: number; reason: TurnEndReason; detail?: string }
  'step/start': { turn: number; step: number }
  'step/end': { turn: number; step: number }
  // 消息类事件（默认赋予 surfaceOp: { op: 'append' }，投影给大模型）
  'system/message': { turn: number; step: number; message: SystemMessage }
  'user/message': { turn: number; step: number; message: UserMessage }
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage        // 观测统计元数据，不进入发给模型的 content
    interrupted?: true        // 流式输出被中断时置为 true
  }
  // 失败/重试/取消审计事件（仅留痕，不污染模型上下文）
  'assistant/attempt': {
    turn: number
    step: number
    status: 'failed' | 'retried' | 'cancelled'
    error?: string
  }
  // 工具调用与执行结果（tool/call 为纯日志留痕，tool/result 会进入 Surface）
  'tool/call': {
    turn: number
    step: number
    callId: string
    name: string
    arguments: string         // 保留原始 JSON 字符串，确保无损溯源
  }
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { code: string; reason?: string }
  }
  // 上下文压缩事务事件（成对标记防并发与崩溃后死锁）
  'compaction/start': { turn: number | null; compactionId: string }
  'compaction/summary': {
    compactionId: string
    shadowedRange: { startSeq: number; endSeq: number }
    shadowedSeqs: number[]
    estimatedTokensBefore: number
    estimatedTokensAfter: number
  }
  'compaction/end': { turn: number | null; compactionId: string; error?: string }
  // 生命周期界碑：分隔继承/修复/迁移的历史前缀与当前新写入
  'session/end-seed': { inherited?: true; parentSessionId?: string }
}
```

### 为什么用泛型关联 `SessionEvent<T>`，而不是 `data: unknown`？

调用 `session.append('tool/call', { ... })` 时，TypeScript 会直接锁定载荷字段：漏写 `callId` 或把 `arguments` 传成对象，编译期就能拦下来。同时每条事件携带两个公共字段：

- **`seq: number`**：严格从 `0` 开始连续递增（`seq === log.length`），不允许跳号或重复。
- **`time: number`**：Epoch 毫秒时间戳，用于耗时统计与时间线排序。

---

## 4. 不可变性的双保险：无损 JSON 校验 + 深冻结

Agent 团队里常见一类隐蔽 Bug：某段逻辑往事件对象里塞了 `Error` 实例、`Map`、`BigInt`、函数或循环引用。内存态跑起来似乎一切正常，等进程重启从 JSONL 回放时，一半字段静默蒸发了。

我们在 `Session.append()` 入口强制经过 `cloneAndFreezeJson()`：

```ts
/** 校验数据为无损 JSON 并递归深冻结，断绝外部引用污染并防止运行期篡改 */
function cloneAndFreezeJson<T>(value: T): T {
  // 1. 序列化检验：循环引用或 BigInt 会立即抛错
  const json = JSON.stringify(value)
  // 2. 顶层值若为 undefined/function/symbol，stringify 会返回 undefined，显式拦截
  if (json === undefined) {
    throw new Error('事件数据无法序列化为 JSON')
  }
  // 3. 反序列化获得完全断开引用的新对象树
  const cloned = JSON.parse(json) as T
  // 4. 递归冻结所有嵌套层，保证内存态事件不可变
  return deepFreeze(cloned)
}

function deepFreeze<T>(obj: T): T {
  // 跳过已冻结节点，避免重复递归并兼容共享引用
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val)
    }
  }
  return obj
}
```

这个函数守住三条底线：

1. **断绝外部引用污染**：调用方在 `append()` 之后继续修改原对象，日志里的历史事件不受影响。
2. **保证可持久化等价性**：内存对象与落盘再读回的对象在结构上一致。
3. **运行期暴露篡改**：严格模式下任何插件试图写 `event.data.xxx = ...`，都会当场抛 `TypeError`。

**权衡与边界**：`JSON.stringify` 会静默丢弃对象属性里的 `undefined` 或函数，而不是抛错；另外 `cloneAndFreezeJson` 对几 MB 的工具输出会有一次完整的序列化与递归冻结开销。在更严格的生产路径里，通常会补上专门的 `isJsonValue` 运行时递归校验，直接拦截非法类型而不依赖先 `stringify` 再 `parse`。

---

## 5. `assistant/message` 与 `assistant/attempt`：别把重试混进模型历史

先看最容易踩的写法：

```ts
// 反模式：为了记录“请求失败重试了一次”，往 messages 里塞一条系统提示
messages.push({ role: 'system', content: '上一轮调用 API 429 失败，正在重试' })
// 后果：浪费 Token、分散模型注意力，还破坏了 Prefix Cache。

// 正确做法：追加一条纯日志事件 assistant/attempt（无 surfaceOp）
session.append('assistant/attempt', {
  turn: 1,
  step: 1,
  status: 'retried',
  error: 'HTTP 429 Too Many Requests',
})
// 审计与 UI 能看到完整重试轨迹，deriveMessages() 会直接跳过它。
```

`dsh` 在这两类事件的分工上走得更细：

- **`assistant/message`**：对应一次真正进入模型表层的回复。它除了携带 `message`、`usage?`（与回复同生共死，不另设单独 usage 事件）之外，还**内嵌了 `stream: AssistantStreamRecord[]`**——精确带时间戳的紧凑原始流记录，**不合并 delta 边界**。如果用户在中途取消了生成，已流式送达的文本/推理前缀会以 `interrupted: true` 固化为 `assistant/message`，尚未派发的工具调用则不会出现；这样消费方无需靠 turn 边界去反推是否中断。
- **`assistant/attempt`**：对应一次**没有提交表层消息**的模型尝试——失败、重试、取消或流错误，只要到达了 settlement（终结状态），就把紧凑原始流 `stream: AssistantStreamRecord[]` 完整内嵌进这条纯日志事件里。持久化因此能做到“每次尝试一条耐久结算记录”，既保留现场，又不给模型伪造一条并不存在的历史消息。

---

## 6. 进阶事件语义与类型安全边界

随着后续阶段接入工具增量、流式回放与持久化层，这套事件模型还会自然长出三处更细的设计：

1. **`developer/message` 与 `headerSeq`**：当某个增量工具集合在会话中途发生变化（增删工具）时，官方会记录一条 `developer/message { turn, step, message, headerSeq?: SessionSeq }`。只要包含工具**新增**，`headerSeq` 就必须指向此前定义这些工具的 `request/header` 事件序列号——确保离线重建请求时不会出现“工具出现了却找不到 schema”的断层。
2. **仅日志的 `request/header` 与 `request/context`**：`request/header` 在派发请求前记录完整请求头快照（支持 `startsSeries: true` 标记新请求序列）；`request/context` 只在路由、容量或系统提示更新模式变化时追加，不参与请求重构与 header 相等性判断。
3. **声明合并与品牌类型**：`SessionEventMap` 允许插件通过 TypeScript declaration merging 扩展事件（如 `compaction/*`、`hook/invoked` / `hook/result`）；同时用品牌类型 `SessionSeq` 与 `SessionLogOffset` 区分“事件下标”和“前缀长度”，从类型层面防住 off-by-one。

---

## 7. 动手实验与思考题

运行本讲实验，对比 `log-only` 事件与 `append` 事件如何共同组成日志，又如何经由 `deriveMessages()` 投影出纯净的模型历史：

```bash
pnpm stage2:ex1
```

**思考题：**
1. 如果往 `session.append()` 传入 `{ fn: () => {} }`，教学版的 `cloneAndFreezeJson()` 会如何处理？为什么生产级 `dsh` 需要专门的 `isJsonValue()` 递归校验？
2. 为什么 `tool/call` 是纯日志事件（不直接进模型消息），而 `assistant/message` 里已经包含了 `tool-call` 块？这样做对审计和重建分别有什么好处？
3. 在 `Session.append()` 中，如果先把事件推送给 `this.listeners`，再执行 `this.log.push(event)`，会出现什么竞态或状态不一致？

---

<!-- BEGIN FULL-SOURCE:stage2-ex1 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 2-1：仅追加事件日志与纯函数派生历史

完整文件：`stages/stage-02-session-log/examples/01-append-only-events.ts`

```ts
/**
 * 示例 2-1：仅追加事件日志与纯函数派生历史
 *
 * 运行：pnpm stage2:ex1
 *
 * 体验 DeepSeek Harness 的“模型可见即已记录”原则：
 * 我们不直接 push 到 messages[] 数组，而是向 Session 追加结构化事件，
 * 再通过 session.deriveMessages() 纯函数推导出发送给大模型的消息列表。
 */

import { Session } from '../capstone/session-engine.ts'

// 1. 创建一个空会话，内部只维护一份仅追加、不可变的 event log
const session = new Session('demo-append-only')

// 2. 依次追加一轮完整生命周期事件：
//    - turn/start、step/start、step/end、turn/end 属于纯控制流事件（log-only），不会发给模型
//    - system/message、user/message、assistant/message 属于消息类事件，默认获得 surfaceOp: { op: 'append' }
session.append('turn/start', { turn: 1 })
session.append('step/start', { turn: 1, step: 1 })
session.append('system/message', {
  turn: 1,
  step: 1,
  message: { role: 'system', content: [{ type: 'text', text: '你是一个严谨的编程导师。' }] },
})
session.append('user/message', {
  turn: 1,
  step: 1,
  message: {
    role: 'user',
    id: 'msg-1',
    source: 'user',
    content: [{ type: 'text', text: '什么是事件溯源？' }],
  },
})
session.append('assistant/message', {
  turn: 1,
  step: 1,
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: '事件溯源就是把状态变更记录成不可变的事件日志，当前状态从日志回放派生。' }],
  },
  // usage 作为计费与观测元数据挂在事件载荷上，不会污染发给模型的 message.content
  usage: { inputTokens: 28, outputTokens: 32 },
})
session.append('step/end', { turn: 1, step: 1 })
session.append('turn/end', { turn: 1, reason: 'completed' })

// 3. 观察原始日志：预期共 7 条事件，seq 从 0 严格连续递增到 6；
//    其中 4 条显示 surface=log-only，3 条消息事件显示 surface=append
console.log('=== 1. 原始仅追加日志（共', session.length, '条事件）===')
for (const ev of session.events()) {
  console.log(`  seq=${ev.seq} type=${ev.type} surface=${ev.surfaceOp?.op ?? 'log-only'}`)
}

// 4. 观察纯函数投影结果：预期只有 3 条消息（system / user / assistant），
//    所有控制流事件与 usage 统计都被干净过滤掉了
console.log('\n=== 2. 派生给 LLM 的消息历史（共', session.deriveMessages().length, '条）===')
for (const msg of session.deriveMessages()) {
  console.log(`  [${msg.role}]`, JSON.stringify(msg.content))
}
```

<!-- END FULL-SOURCE:stage2-ex1 -->

---

## 8. 拓展实验与下一步

1. **Trace Replay（轨迹回放）与 Agent 评测**：线上排查问题不再靠口述复现。把报错会话的 `session.v1.jsonl` 拉回本地，在完全相同的历史前缀下重跑新提示词或新模型，才能对回归改动做定量比较。
2. **动手挑战**：试着给 `Session.append()` 加一个前置校验：当 `event.data` 里出现 `Date`、函数或 `Symbol` 时直接抛错拒绝（参考递归 `isJsonValue(value)`），而不是交给 `JSON.stringify` 悄悄丢字段。
3. **下一讲**：[2.2 一条日志，两张视图：`SurfaceOp` 无损遮蔽与 `deriveMessages()` 纯函数投影](/stages/stage-02/02-surface-vs-transcript)。
