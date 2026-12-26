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
