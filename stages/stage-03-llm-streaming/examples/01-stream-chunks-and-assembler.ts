/**
 * 示例 3-1：统一 StreamChunk 流式协议与 StreamAssembler
 *
 * 运行方式：
 *   pnpm stage3:ex1
 *
 * 实验目标：
 * 观察大模型如何通过同一套 `StreamChunk` 协议依次/交错输出：
 * 1. reasoning（深度思考过程）
 * 2. text（最终回答）
 * 3. tool-call（带原始 JSON 参数的工具调用）
 * 并由 `assembleStream` 自动组装为完整的 `ContentBlock[]`。
 *
 * 预期输出说明：
 * - 实时阶段：先看到灰色思考文本逐段打印，再看到正文，最后看到工具调用 JSON 参数碎片；
 * - 组装阶段：输出 `finishReason: { kind: 'tool-calls' }`、估算的 Token 用量与 3 个有序内容块。
 */

import { assembleStream, MockLlmAdapter } from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 构造离线剧本：同时包含 reasoning、text 与 toolCall，并以 10ms 帧延迟模拟真实打字机流
  const mock = new MockLlmAdapter(() => ({
    reasoning: '用户想知道北京的天气，我应该先调用 get_weather 工具查询。',
    text: '我来帮你查一下北京今天的天气。',
    toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Beijing', unit: 'celsius' } }],
    chunkDelayMs: 10,
  }))

  // 2. 消费流式分块：利用第二个参数 onChunk 回调在终端实时渲染增量内容
  console.log('=== 开始接收 StreamChunk 流 ===')
  const assembled = await assembleStream(
    mock.stream({
      config: { provider: 'mock', model: 'mock-r1' },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '北京天气如何？' }] }],
    }),
    (chunk) => {
      // 使用 ANSI 转义序列把深度思考渲染为灰色，与正式回答区分开
      if (chunk.type === 'reasoning-delta') process.stdout.write(`\x1b[90m${chunk.text}\x1b[0m`)
      if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
      // 收到 block-start 时立即打印块类型标题，体现占位提示能力
      if (chunk.type === 'block-start') process.stdout.write(`\n[${chunk.blockType} 开始] `)
      if (chunk.type === 'tool-call-delta') process.stdout.write(chunk.argumentsDelta)
    },
  )

  // 3. 打印流组装完成的终态摘要：验证零碎 delta 已被无损拼装成结构化 ContentBlock[]
  console.log('\n\n=== 组装完成的结果 ===')
  console.log('FinishReason:', assembled.finishReason)
  console.log('Usage:', assembled.usage)
  console.log('Blocks:', JSON.stringify(assembled.blocks, null, 2))
}

main()
