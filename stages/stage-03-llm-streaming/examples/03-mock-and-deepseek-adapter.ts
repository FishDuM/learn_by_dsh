/**
 * 示例 3-3：一套代码无缝切换 Mock 与真实 DeepSeek API
 *
 * 运行方式：
 *   pnpm stage3:ex3
 *
 * 切换机制（Seam 能力抽象的价值）：
 * - 未配置 `DEEPSEEK_API_KEY` 时：自动挂载 `MockLlmAdapter`（零成本、零网络门槛体验完整流式链路）；
 * - 配置了 `DEEPSEEK_API_KEY` 时：自动挂载 `OpenAICompatibleAdapter` 连接真实 DeepSeek！
 * 下方的业务调用代码 `llm.stream(...)` 与 `assembleStream(...)` 无需改动一行！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  assembleStream,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRuntime,
} from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 初始化上下文并获取 LlmRuntime 服务句柄
  const ctx = new MiniContext('stage3-adapter-switch')
  ctx.plugin(createLlmRuntimePlugin())
  const llm = ctx.getService<LlmRuntime>('llm')

  // 2. 依据环境变量决定运行时要装配哪个适配器及默认模型名
  const apiKey = process.env.DEEPSEEK_API_KEY
  const provider = apiKey ? 'deepseek' : 'mock'
  const model = apiKey ? (process.env.DEEPSEEK_MODEL ?? 'deepseek-chat') : 'mock-chat'

  // 3. 在装配边界注入对应实现：真实 SSE 适配器或离线 Mock 适配器
  if (apiKey) {
    console.log('🌐 检测到 DEEPSEEK_API_KEY，使用真实 DeepSeek SSE 适配器...')
    llm.registerAdapter(
      new OpenAICompatibleAdapter({
        apiKey,
        baseUrl: process.env.DEEPSEEK_BASE_URL,
      }),
    )
  } else {
    console.log('🧪 未检测到 DEEPSEEK_API_KEY，使用离线 Mock 适配器（同样完整支持流式输出）...')
    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        text: '你好！我是运行在离线 Mock 模式下的助手。只要在 .env 中填入 DEEPSEEK_API_KEY，无需改一行业务代码即可切换真实大模型！',
      })),
    )
  }

  // 4. 业务调用完全与具体提供方解耦：只面向统一的 StreamChunk 协议流式渲染
  const res = await assembleStream(
    llm.stream({
      config: { provider, model },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '用一句话自我介绍' }] }],
    }),
    (chunk) => {
      if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    },
  )

  // 5. 打印 Token 用量（真实模式下来自服务端 usage 帧，离线模式下来自启发式估算）并清理上下文
  console.log('\n\nUsage:', res.usage)
  ctx.dispose()
}

main()
