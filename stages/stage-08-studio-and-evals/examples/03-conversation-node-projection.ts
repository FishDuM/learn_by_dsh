/**
 * 示例 8-3：ConversationProjector 把底层事件与实时草稿组装成前端卡片节点
 *
 * 运行：pnpm stage8:ex3
 *
 * 实验目标与预期输出：
 * - 验证纯函数投影器零 I/O 就能把底层事件流转换为 UI 卡片 JSON 快照；
 * - 输出中可看到：
 *   1. `tool/call`（seq=1）与 `tool/result`（seq=2）被原地折叠为同一张 `status: "completed"` 的 tool 卡片；
 *   2. 末尾叠加了一张带 `live: true` 标记的 assistant 草稿节点，同时携带 `reasoning` 与 `text`；
 *   3. `lastSeq` 仍保持为最后一条持久事件序号 `2`，不受瞬态草稿影响。
 */

import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { applyLiveChunk, projectConversation } from '../capstone/conversation-projector.ts'

// 1. 构造一条包含 user/message、tool/call 与 tool/result 的持久事件日志（seq 分别为 0、1、2）。
const s = new Session('proj-ex3')
s.append('user/message', {
  turn: 1,
  step: 1,
  message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '检查 index.ts' }] },
})
s.append('tool/call', { turn: 1, step: 1, callId: 't1', name: 'ws_read', arguments: '{"path":"index.ts"}' })
s.append('tool/result', {
  turn: 1,
  step: 1,
  message: { role: 'tool-result', toolCallId: 't1', toolName: 'ws_read', content: [{ type: 'text', text: 'export const ok = true' }] },
})

// 2. 模拟下一步 (turn=1, step=2) 正在流式产出的思考链与正文分块，折叠进瞬态草稿。
let draft = applyLiveChunk(undefined, 1, 2, { type: 'reasoning-delta', index: 0, text: '代码很简洁，直接回复。' })
draft = applyLiveChunk(draft, 1, 2, { type: 'text-delta', index: 1, text: 'index.ts 状态正常！' })

// 3. 调用纯函数投影器生成完整 ConversationSnapshot 并格式化打印，便于直观检查节点结构。
const snapshot = projectConversation({ sessionId: s.id, events: s.events(), liveDraft: draft, status: 'running' })
console.log(JSON.stringify(snapshot, null, 2))
