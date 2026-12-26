# 2.1 告别 `messages.push()`：事件溯源与“模型可见即已记录”铁律

> **本讲目标**：彻底理解为什么所有生产级 AI Agent 最终都会抛弃“直接维护一个 `messages[]` 数组”的写法，转向 **Event Sourcing（事件溯源）**。读完本讲，你将掌握 `SessionEventMap` 可辨识联合设计、连续 `seq` 序号不变式、JSON 无损深冻结防篡改，以及 `deepseek-harness` 著名的铁律——**Model-visible is logged（模型可见即已记录）**。
>
> **配套实验**：`pnpm stage2:ex1`

---

## 1. 为什么直接维护 `const messages = []` 必然走向失控？

在阶段 0 的 `dsh-chat-cli` 里，我们曾用一个简单的 `messages: ChatMessage[]` 数组保存对话。对于一个纯聊天终端来说，这足够清爽；但当你开始把它升级成真正的 **Agent**，不出两周就会撞上 4 堵死墙：

1. **过程事实无处安放**：一次模型请求在成功前经历了 2 次 429 重试、中间触发了一次超时取消、最后发起了一个工具调用却因参数 JSON 损坏被拦截。这些事实**绝对不能**放进给模型看的 `messages[]` 里（会污染上下文甚至导致 HTTP 400），但**必须**留在历史记录里供排查、计费和回放！
2. **压缩即不可逆销毁**：上下文快满了，你执行 `messages.splice(1, 20, summaryMsg)` 把旧消息删掉换成了摘要。大模型确实轻松了，可用户在界面上往上翻聊天记录时，早先的 20 条对话凭空蒸发了！
3. **内存引用意外篡改**：某个插件拿到了 `messages[3]`，随手 `msg.content += "\n[debug]"`——不仅污染了后续每一轮推理，还当场击穿了你的 **Prefix Cache**！更糟的是，你在日志里根本查不出是谁改的！
4. **崩溃与分叉无解**：进程跑到一半崩溃，数组里没有边界标记；想从第 4 步切出一个平行分支试另一种重构方案，深拷贝整个数组无法表达“哪些是继承来的旧历史，哪些是新分支的工作”。

---

## 2. 第一性原理：什么是 Event Sourcing（事件溯源）？

传统的 CRUD 状态思维只保存**“当前世界长什么样”**（比如覆盖更新 `messages[]`）；而 **Event Sourcing（事件溯源）** 的思维彻底反了过来：

> **唯一真源（Source of Truth）是一份“只追加、永不修改、永不删除”的不可变事件日志（Append-only Log）。**
> 任何时刻你想知道“现在模型应该看到哪些消息”，只需要把日志从头到尾喂给一个**纯函数 `deriveMessages(log)`**，重新投影计算出来！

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

请体会这个架构带来的 4 个“免费超能力”：
- **100% 可回放与审计**：任意一个历史轮次的模型请求，都可以仅凭日志精确重建（确定性调试神器）；
- **记录与展示彻底解耦**：失败重试、工具调用参数原文、审批结果、压缩事务锁全都能作为一等事件记录在案，丝毫不污染 LLM 上下文；
- **天然支持时光倒流与 Fork**：想回到第 3 步？只要取 `log.slice(0, seq + 1)` 就能无损还原那一刻的世界！
- **天然契合磁盘持久化**：每次 `append()` 只需往文件末尾追加一行 JSONL，写入速度是 O(1)，绝不用每次重写整个历史文件！

![阶段 2：仅追加日志与双视图派生模型](/images/stage2-event-sourced-session.svg)

---

## 3. 用 TypeScript 打造类型安全的事件词汇表

打开 `stages/stage-02-session-log/capstone/session-engine.ts`，看看我们如何设计 `SessionEventMap`：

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

### 为什么 `SessionEvent<T>` 用了泛型关联，而不是 `data: unknown`？

因为当你调用 `session.append('tool/call', { ... })` 时，TypeScript 会立刻锁定载荷类型，漏写 `callId` 或把 `arguments` 误写成对象都会在**编译期直接红线报错**！同时，每条事件携带两个公共元数据：
- **`seq: number`**：严格从 `0` 开始连续递增（`seq === log.length`），绝不允许跳号或重复；
- **`time: number`**：Epoch 毫秒时间戳，便于耗时计算与时间线回放。

---

## 4. 不可变性的双保险：无损 JSON 校验 + 深冻结

在很多团队的 Agent 代码里，一个极难排查的隐蔽 Bug 是：某段逻辑往事件对象里塞进了 `Error` 实例、`Map`、`BigInt`、函数或循环引用。内存里运行看似一切正常，可等到进程重启从磁盘回放时，一半字段静默丢失了！

我们在 `Session.append()` 中强制通过 `cloneAndFreezeJson()` 把住入口大门：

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

这个小小的守门函数同时完成了 **3 件大事**：
1. **断绝外部引用污染**：即使调用方在 `append()` 之后继续修改原对象，日志里的历史事件也纹丝不动；
2. **保证 100% JSON 可持久化**：内存里的对象结构与落盘到 JSONL 再读回来的对象结构**比特级等价**；
3. **运行时深冻结**：在严格模式下，任何插件试图直接篡改 `event.data.xxx = ...` 都会当场抛 `TypeError`，第一时间暴露 Bug！

---

## 5. 反面踩坑对比：为什么不能把“调用日志”混写成消息？

```ts
// ❌ 错误做法：为了记录“请求失败重试了一次”，往 messages 里塞一条系统提示
messages.push({ role: 'system', content: '上一轮调用 API 429 失败，正在重试' })
// 后果：浪费 Token、污染模型注意力，还击穿了 Prefix Cache！

// ✅ 正确做法（dsh 事件溯源）：追加一条纯日志事件 assistant/attempt（无 surfaceOp）
session.append('assistant/attempt', {
  turn: 1,
  step: 1,
  status: 'retried',
  error: 'HTTP 429 Too Many Requests',
})
// 审计与 UI 都能完整看到重试历史，而 deriveMessages() 会完全跳过它，模型视野干干净净！
```

---

## 6. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/subsystems/session.zh.md` 与 `packages/core/session/src/types.ts`：
- 官方 `SessionEventMap` 甚至支持通过 **TypeScript Declaration Merging（声明合并）** 由外部插件扩展专属事件（例如压缩插件合并 `compaction/*`，钩子插件合并 `hook/invoked` / `hook/result`），核心包完全不需要提前认识它们！
- 官方还通过品牌类型 `SessionSeq`、`SessionLogOffset` 严格区分“事件下标”和“前缀长度”，避免差一错误（off-by-one bug）。
- 每个 `assistant/message` 都内嵌了紧凑带时间戳的原始流记录 `AssistantStreamRecord[]`，连流式输出节奏都能 100% 精确回放！

---

## 7. 动手实验与思考题

运行本讲实验脚本，亲眼观察 `log-only` 事件与 `append` 事件如何共同组成日志、又如何经由 `deriveMessages()` 投影出纯净的模型历史：

```bash
pnpm stage2:ex1
```

**思考题：**
1. 如果我们试图把一个包含 `fn: () => {}` 的对象传给 `session.append()`，会发生什么？为什么 `JSON.stringify` 会把 `undefined` 或函数静默吞掉而不是报错，我们在什么场景下需要更严格的校验？
2. 为什么 `tool/call` 是纯日志事件（不直接进模型消息），而 `assistant/message` 里已经包含了 `tool-call` 块？这样做有什么好处？
3. 在 `Session.append()` 中，如果我们先通知 `this.listeners` 再 `this.log.push(event)` 会产生什么可怕后果？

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

## 8. 2026 前沿拓展实验室

1. **为什么现代 Agent 评测（Evals）离不开事件溯源？** 2026 年做高质量 Agent 开发，不再靠“肉眼聊两句觉得挺聪明”，而是靠 **Trace Replay（轨迹回放）**：把真实线上报错的 `session.v1.jsonl` 拖回本地，在完全相同的历史前缀下重跑新提示词或新模型，精准量化回归指标！
2. **动手挑战**：试着给 `Session.append()` 增加一个可选校验：如果 `event.data` 里包含 `Date`、函数或 `Symbol` 时直接抛错拒绝（提示：参考递归 `isLosslessJson(value)` 检查，这正是 `dsh` 真实采用的运行时校验策略！）。
3. **下一讲预告**：**[2.2 一条日志，两张视图：`SurfaceOp` 无损遮蔽与 `deriveMessages()` 纯函数投影](/stages/stage-02/02-surface-vs-transcript)**！
