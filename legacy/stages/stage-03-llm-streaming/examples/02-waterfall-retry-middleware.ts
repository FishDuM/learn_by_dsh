/**
 * 示例 3-2：用 llm/stream Waterfall 实现零侵入自动重试
 *
 * 运行方式：
 *   pnpm stage3:ex2
 *
 * 演示 DeepSeek Harness 的精妙解耦：
 * 核心 `LlmRuntime` 根本不知道什么是“重试”——重试只是一个监听 `llm/stream` waterfall 的独立插件！
 *
 * 预期输出说明：
 * - 前 2 次调用返回可重试的 `RATE_LIMIT (429)` 且未产出任何可见内容，中间件自动退避并触发 `llm/retry` 事件；
 * - 第 3 次调用成功，上层调用方只发起过 1 次 `llm.stream()` 却无感拿到了最终回复。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  assembleStream,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  type LlmRuntime,
} from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 创建插件上下文，先注册核心 LlmRuntime，再叠加独立的重试中间件插件
  const ctx = new MiniContext('stage3-retry-demo')
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 3, baseDelayMs: 20 }))

  // 2. 监听重试观测事件（方便在生产环境接入告警、日志或 UI 提示条）
  ctx.on('llm/retry', (info: { attempt: number; maxRetries: number; failure: { code: string; message: string } }) => {
    console.log(`⚠️ [Retry 中间件] 第 ${info.attempt}/${info.maxRetries} 次重试，原因: ${info.failure.code} (${info.failure.message})`)
  })

  // 3. 注册故障注入适配器：利用 callIndex 模拟前两次遇到 429 限流，第 3 次恢复正常
  const llm = ctx.getService<LlmRuntime>('llm')
  llm.registerAdapter(
    new MockLlmAdapter((_, callIndex) => {
      if (callIndex < 2) {
        return {
          failWith: { code: 'RATE_LIMIT', status: 429, message: '请求过于频繁，请稍后重试', retryable: true },
        }
      }
      return { text: '🎉 经过自动重试后，成功拿到模型回复！' }
    }),
  )

  // 4. 业务层只发一次请求，自动享受透明退避重试恢复
  const res = await assembleStream(
    llm.stream({
      config: { provider: 'mock', model: 'mock-v1' },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '测试重试' }] }],
    }),
  )

  // 5. 打印最终组装结果并释放插件上下文
  console.log('最终结果:', res.blocks)
  ctx.dispose()
}

main()
