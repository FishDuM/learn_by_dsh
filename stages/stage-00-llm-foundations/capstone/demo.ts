/**
 * 阶段 0 大作业端到端非交互演示：
 * 自动运行 3 轮对话 -> 修改 System Prompt 触发一次 KV Cache 击穿 -> 打印总统计 -> 生成 Markdown 报告预览
 *
 * 运行：pnpm stage0:capstone
 * 演示输出重点观察：
 * - 第 1 轮为冷启动（KV 命中 = 0%）；
 * - 第 2、3 轮随着稳定前缀累积，命中率逐步攀升且 TTFT 明显降低；
 * - 第 4 轮修改 System Prompt 后，`systemPromptChanged` 变为 `true`，命中率瞬间归零。
 */

import { DshChatSession } from './cli.ts'
import { exportSessionMarkdown } from './session-markdown.ts'
import { OfflineSimulatorClient } from './sse-client.ts'

/**
 * 编排并执行 4 轮端到端演示脚本，验证离线模拟器、会话状态机与 Markdown 导出闭环。
 */
async function main(): Promise<void> {
  // 1. 初始化离线模拟器（分块延迟设为 0 加快脚本结束，保留 40ms Prefill 基础延迟以体现缓存对 TTFT 的影响）
  const client = new OfflineSimulatorClient({ chunkDelayMs: 0, prefillDelayMs: 40 })
  const session = new DshChatSession(client, 'deepseek-reasoner')

  // 预置 3 轮递进提问，覆盖流式解码、前缀缓存原理与避坑总结
  const prompts = [
    '什么是 SSE 流式传输？为什么要用 TextDecoder？',
    '请进一步解释 KV Cache 前缀缓存为什么能省钱？',
    '再帮我总结刚才两轮里最容易踩的 2 个坑。',
  ]

  console.log('=== dsh-chat-cli 阶段 0 大作业端到端演示 ===\n')

  // 2. 连续发送 3 轮对话：实时用灰色字体打印 reasoning 思考流，并只摘要展示回答首行与单轮指标
  for (const p of prompts) {
    console.log(`👤 用户 > ${p}`)
    const m = await session.send(p, {
      onReasoning: (d) => process.stdout.write(`\x1b[90m${d}\x1b[0m`),
      // 演示脚本保持输出紧凑，正文从已落盘的 session.messages 中截取首行预览
      onText: () => {},
    })
    const lastReply = session.messages.at(-1)?.content ?? ''
    console.log(`\n🤖 助手 > ${lastReply.split('\n')[0]}...`)
    console.log(
      `   ↳ [指标] TTFT=${m.ttftMs}ms | In=${m.inputTokens} | KV命中=${m.cachedTokens} (${(m.cacheHitRate * 100).toFixed(1)}%) | 费用=\$${m.costUsd.toFixed(6)}\n`,
    )
  }

  // 3. 人为篡改第 0 条 System Prompt，直观复现“改开头一个字导致前缀缓存全军覆没”的雪崩效应
  console.log('⚠️ 现在刻意修改 System Prompt，演示第 4 轮缓存击穿现象：')
  session.setSystemPrompt('你是一位非常幽默的 AI 导师（已变更系统提示词）。')
  const broken = await session.send('能再讲讲缓存击穿吗？')
  console.log(
    `   ↳ [击穿后] systemPromptChanged=${broken.systemPromptChanged} | KV命中=${broken.cachedTokens} (${(broken.cacheHitRate * 100).toFixed(1)}%) | TTFT=${broken.ttftMs}ms\n`,
  )

  // 4. 将完整会话导出为 Markdown 报告并打印前 18 行（元数据头部与累计命中率）
  const md = exportSessionMarkdown(session.toSnapshot())
  console.log('=== 导出的 Markdown 报告前 18 行预览 ===')
  console.log(md.split('\n').slice(0, 18).join('\n'))
  console.log('\n🎉 演示完成！运行 `pnpm stage0:cli` 可进入完整交互式终端体验！')
}

main()
