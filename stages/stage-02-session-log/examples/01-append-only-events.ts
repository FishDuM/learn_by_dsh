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
