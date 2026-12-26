/**
 * 示例 7-1：工具配对平衡检查、旧工具结果剪枝与无损压缩实验
 *
 * 运行：pnpm stage7:ex1
 */

import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { CompactionService, isToolPairingBalancedAt } from '../capstone/compaction.ts'

/**
 * 实验主流程：构造含超长工具输出的历史会话，直观对比错误切割点与安全切割点，
 * 再执行两段式压缩并验证“原始审计日志零丢失、Surface 可见节点已浓缩”。
 */
async function main(): Promise<void> {
  // 1. 构造一段模拟线上慢查询排查的多轮会话（含 system + 成对 tool-call/result + 后续问答）
  const s = new Session('cmp-ex1')
  s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'System Prompt' }] } })
  s.append('user/message', { turn: 1, step: 1, message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '请帮我排查线上慢查询' }] } })
  s.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read_log', arguments: '{}' }] },
  })
  // 刻意写入超过 900 字符的旧日志结果，用来触发 pruneOldToolResults 低成本剪枝
  s.append('tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool-result', toolCallId: 'tc1', toolName: 'read_log', content: [{ type: 'text', text: `SQL_TRACE:${'A'.repeat(900)}` }] },
  })
  s.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '已找到索引缺失问题' }] } })
  s.append('user/message', { turn: 2, step: 1, message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: '请给出建索引 SQL' }] } })

  // 2. 配对平衡检测：演示为什么不能按固定索引随便 slice()
  //    index=3 会把 assistant(tc1) 和 tool/result(tc1) 拆散（false）；index=4 才完整闭合（true）
  const nodes = s.surfaceNodes()
  console.log('=== 1. 配对平衡检测 ===')
  console.log('在 index=3 处切割（拆开 tool-call 与 tool/result）:', isToolPairingBalancedAt(nodes, 3))
  console.log('在 index=4 处切割（完整成对）:', isToolPairingBalancedAt(nodes, 4))

  // 3. 执行压缩：保留尾部最近 2 个节点不动，对早期超 300 字符工具输出先剪枝再做摘要替换
  const cmp = new CompactionService({ keepRecentNodes: 2, pruneToolResultChars: 300 })
  const res = await cmp.compactNow(s, 2)
  // 4. 对比“总审计事件数”与“Surface 节点数”：
  //    总事件数反而因追加了剪枝/摘要/锁事件而增加，但模型实际看到的 Surface 节点显著变少且 Token 骤降
  console.log('\n=== 2. 压缩结果（保留原日志 + Surface 无损替换） ===')
  console.log(res)
  console.log('总审计事件数:', s.length, '| 当前模型可见 Surface 节点数:', s.surfaceNodes().length)
}

main()
