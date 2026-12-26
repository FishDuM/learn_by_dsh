# 2.2 一条日志，两张视图：`SurfaceOp` 无损遮蔽与 `deriveMessages()` 纯函数投影

> **本讲目标**：彻底理解 `deepseek-harness` 会话模型里最精妙的设计——**Surface（模型表层视图）与 Transcript（人类完整对话记录）分离**。读完本讲，你将掌握 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的位置区间语义、为什么“历史替换绝不等于删除日志”、`surfaceGeneration` 代数递增如何通知上游重建系统提示词，以及为什么 `deriveMessages()` 必须是一个纯净、确定性、无副作用的投影函数。
>
> **配套实验**：`pnpm stage2:ex2`

---

## 1. 上下文压缩时的两难困局：省钱 vs 不丢记录

在真实 AI Agent 产品里，几乎一定会遇到下面这个看似矛盾的冲突：

- **大模型的诉求**：上下文窗口有限、长历史贵且会分散注意力（Lost in the Middle）。我希望把第 1～20 轮琐碎的读文件、调试报错和探索过程浓缩成一段 300 字的高密度摘要！
- **人类用户的诉求**：我只是让它帮我压缩记忆好继续干活，我**绝不允许**它把我刚才聊的 20 轮历史从界面上抹掉！明天我还要回来翻看第 8 轮它是怎么定位那个 Bug 的！
- **工程审计的诉求**：合规与排查要求保留完整、未经涂改的历史轨迹，甚至要能对比“压缩前模型看到了什么”和“压缩后模型看到了什么”。

如果只维护一份 `messages[]` 数组，这三个诉求是**死敌**——你压缩了就丢历史，保留了就爆窗口。

**`deepseek-harness` 的解法极其优雅：只写一份只增不删的事件日志，但在消息类事件上多挂一个小小的标记字段 `surfaceOp`！**

![阶段 2：仅追加日志与双视图派生模型](/images/stage2-event-sourced-session.svg)

---

## 2. 拆解 `surfaceOp`：位置跨度 replace 的精妙语义

打开 `stages/stage-02-session-log/capstone/session-engine.ts`，看 `SurfaceOp` 的定义：

```ts
// Surface 操作标记：
// - append: 追加到模型可见视图末尾（消息类事件默认）
// - replace: 在当前 Surface 数组位置跨度上原地替换 [startSeq, endSeq] 旧节点（不删原日志）
export type SurfaceOp =
  | { readonly op: 'append' }
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
```

并不是所有事件类型都能携带 `surfaceOp`，我们用显式集合 `SURFACE_ELIGIBLE_TYPES` 做严格准入校验：

```ts
// 白名单：只有这 4 类会产生 LLM 消息的事件，才允许携带 surfaceOp 进入模型表层
const SURFACE_ELIGIBLE_TYPES = new Set<SessionEventType>([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
```

只有这 4 种**会产生大模型消息**的事件，才能加入模型可见视图（Surface）：
- 当调用 `session.append('user/message', data)` 且不传第三个参数时，默认自动赋予 `{ op: 'append' }`，追加到表层末尾；
- 当执行上下文压缩时，调用 `session.append('user/message', summaryData, { op: 'replace', startSeq, endSeq })`——**在底层日志里它依然是追加在最末尾的新事件（比如 `seq=42`），但它在逻辑表层上把 `[startSeq, endSeq]` 这一整段旧节点原地替换掉了！**

### 深入理解一个极其反直觉的边界细节：`startSeq` 可以大于 `endSeq`！

这是读 `reference/deepseek-harness/docs/subsystems/compaction.zh.md` 时最让人拍案叫绝的细节之一！

假设你的会话已经压缩过 **第 1 次** 了：
1. 原始消息 `seq=1` 到 `seq=8` 被新追加的摘要节点 **`seq=12`** 原地替换。现在 Surface 的节点顺序是：
   `[seq=0, seq=12, seq=13, seq=14, seq=15]`
2. 过了十轮，上下文又满了，你需要做 **第 2 次压缩**——想要把 `[seq=12, seq=13, seq=14]` 压成新摘要 `seq=20`。
3. 正常情况下 `12 < 14`，但如果第 1 次压缩替换后，紧接着被选中替换的区间是从 **`seq=12`（老位置、高 seq）** 到 **`seq=9`（新位置、低 seq，假设某个更早存在的节点未被第一次替换）** 呢？

**因此，`{ op: 'replace', startSeq, endSeq }` 表达的不是“数值区间 `startSeq <= n <= endSeq`”，而是“当前 Surface 数组上的位置跨度 `startIdx <= idx <= endIdx`”！**

看看 `Session.surfaceNodes()` 的实现，精准使用了 `findIndex` 来按 **Surface 位置** 定位边界：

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

而在 `append()` 写入前，我们同样用当前 `this.surfaceNodes()` 校验 `startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx`——从源头杜绝写入一个指向空气或顺序颠倒的无效 `replace` 标记！

---

## 3. 双视图对比：`deriveMessages()` vs `transcript()`

现在看同一份 `Session` 如何同时服务两个完全不同的消费方：

### 视图 A：专供大模型的 `deriveMessages()`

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

留意两个和官方 `dsh` 完全一致的防御细节：
1. **空 `system/message` 保留在日志与 Surface 中，但不产出 LLM 消息**（这样第 0 号系统节点槽位始终稳固存在，未来有指令更新时可以直接定位）；
2. **空 `assistant/message` 不进入派生历史**（防止某些模型返回空文本后在多轮历史里形成非法空消息）。

### 视图 B：专供人类回看与前端渲染的 `transcript()`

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

**只挑 `surfaceOp.op === 'append'` 的原始事件！**
这意味着：
- 压缩产生的新摘要（`op === 'replace'`）是“给模型看的内部记忆浓缩”，**不会突然凭空跳进人类聊天界面里吓用户一跳**；
- 被压缩遮蔽的旧消息（`op === 'append'`）依然稳稳待在 `transcript()` 里，用户向上滚动随时能看到一字不差的原始记录！

---

## 4. `surfaceGeneration`：一个被严重低估的代数信号

在 `Session` 类里，每当有 `replace` 事件成功追加，`this._surfaceGeneration += 1`。这个小小的单调递增整数有什么妙用？

在阶段 5 的 `AgentLoop` 中，循环会比较 `session.surfaceGeneration !== this.lastSurfaceGen`：
- 如果没变，说明前面历史只是正常尾部追加，继续复用缓存的系统提示词与运行时上下文（**保住 KV Cache！**）；
- 如果变了，说明刚发生过一次上下文压缩！旧的系统增量可能被遮蔽掉了，循环就知道：**“下一轮请求前必须把最新完整的系统提示词和动态上下文重新写入/归并到新表层上！”**

这就是 `deepseek-harness` 能在“压缩后不丢系统指令、不丢工作目录上下文”背后的核心联动机关。

---

## 5. 反面踩坑对比：如果 `deriveMessages()` 里偷偷做了副作用会怎样？

```ts
// ❌ 致命反模式：在 deriveMessages() 投影函数中顺手截断字符串或读当前时间
deriveMessages() {
  return this.surfaceNodes().map((ev) => ({
    ...ev.data.message,
    text: ev.data.message.text + `\n[读取于 ${Date.now()}]`, // 非确定性！
  }))
}
// 后果：每次重算结果都不一样！Prefix Cache 100% 击穿！回放无法复现线上问题！
```

**铁律：`deriveMessages()` 必须是纯函数**——给定完全相同的事件日志，今天跑、明天跑、在开发机跑、在 CI 跑，输出的 `Message[]` 必须字节级完全相同！

---

## 6. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/core/session/src/surface.ts`：
- 官方导出了完全同名的 `isSurfaceEligibleType()`、`isSurfaceEvent()` 和 **`isAppendSurfaceEvent()`**；
- 官方还支持 **插件自有纯消息投影（`SessionMessageProjection`）**，比如图片省略插件 `compaction-image-offload` 会写入一条不含 `surfaceOp` 的 `image/offload` 决策事件，在投影阶段把历史消息里的巨型图片替换成轻量占位符，原消息和原附件依然毫发无损！

---

## 7. 动手实验与思考题

运行本讲实验脚本，亲眼对比压缩前后 `session.length`、`session.transcript().length` 与 `session.deriveMessages().length`：

```bash
pnpm stage2:ex2
```

**思考题：**
1. 如果在一次长会话中先后执行了 3 次 `surfaceOp: replace` 压缩，第 3 次压缩后的 `transcript()` 会变短、变长还是保持只包含原始对话消息？
2. 为什么我们在 `Session.append()` 中禁止 `turn/start`、`tool/call` 这类非消息事件携带 `surfaceOp`？
3. 在 `Session.surfaceNodes()` 的实现里，如果一段会话有 10,000 条事件，每次调用 `deriveMessages()` 都从头遍历会不会慢？你会怎么在 `Session` 内部维护增量缓存来把耗时降到 O(1)？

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

## 8. 2026 前沿拓展实验室

1. **为什么“非破坏性替换”是 Agent 可观测性的基石？** 在 2026 年的复杂编码 Agent 中，用户越来越需要“透明理解 Agent 为什么忘了某个早先约定”。借助 `Stage 2` 大作业中的 **Session TimeMachine Web 回放器**，你可以给被压缩遮蔽的事件打上紫色虚线边框和 `已被压缩遮蔽` 徽章，一眼看清模型此刻到底“看见了什么、遗忘了什么”！
2. **动手挑战**：打开 `stages/stage-02-session-log/capstone/session-engine.ts`，试着给 `Session` 增加一个 `shadowedEvents(): SessionEvent[]` 方法，返回所有“曾进入过 Surface、但后来被 `replace` 遮蔽掉”的事件列表。
3. **下一讲预告**：**[2.3 JSONL 追加落盘、崩溃尾部修复与 `v0 → v1` 版本无损迁移](/stages/stage-02/03-jsonl-persistence-and-crash-recovery)**！
