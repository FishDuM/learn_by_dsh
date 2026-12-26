/**
 * 阶段 3 完整独立项目演示：Mini LLM Gateway 端到端闭环
 *
 * 运行方式：
 *   pnpm stage3:capstone
 *
 * 一次验证：
 * 1. 自动重试中间件（llm-retry）：主路由瞬时 503 时自动重试一次；
 * 2. 主路由连续故障触发三态熔断器 OPEN + 秒切 backup 路由（跳过故障主路由）；
 * 3. QuotaMeter 实时统计 Token / TTFT / 美元费用；
 * 4. 启动本地 HTTP OpenAI 兼容网关并真实发一次 fetch SSE 请求验证！
 */

import { createGatewayApp } from './gateway-server.ts'
import { assembleStream, MockLlmAdapter } from './llm-runtime.ts'

async function main(): Promise<void> {
  // 1. 初始化网关实例：默认走 primary 路由，并设置 $0.50 演示预算上限
  const app = createGatewayApp({ defaultProvider: 'primary', maxBudgetUsd: 0.5 })

  // 2. 注册一个持续返回 503 可重试错误的 primary 适配器，用来观察“重试 -> 跳闸 OPEN -> 切备”全过程
  app.llm.registerAdapter(
    new MockLlmAdapter(() => ({
      failWith: { code: 'NETWORK_ERROR', status: 503, message: '模拟主集群抖动', retryable: true },
    }), 'primary'),
  )

  // 3. 订阅弹性工程观测事件，在终端直观打印每次故障转移与熔断短路动作
  app.ctx.on('llm/failover', (info: { from: string; to: string }) => {
    console.log(`  🔁 [Failover] ${info.from} -> ${info.to}`)
  })
  app.ctx.on('llm/breaker-skip', (info: { provider: string; state: string }) => {
    console.log(`  ⛔ [Breaker] 跳过 ${info.provider} (${info.state})`)
  })

  // 4. 连续发送 3 次请求：
  //    预期现象：前 2 次触发 primary 重试后失败并切换至 backup；第 2 次结束时 primary 熔断器跳闸 OPEN；
  //    第 3 次直接命中 breaker-skip，零等待秒切 backup！
  console.log('=== 1. 连续发送 3 次请求：验证重试 -> 熔断 -> 自动切备 ===')
  for (let i = 1; i <= 3; i++) {
    const res = await assembleStream(
      app.llm.stream({
        config: { provider: 'primary', model: 'deepseek-chat' },
        messages: [{ role: 'user', id: `u${i}`, source: 'user', content: [{ type: 'text', text: `第 ${i} 条网关请求` }] }],
      }),
    )
    console.log(`  请求 #${i}:`, (res.blocks[0] as { text?: string })?.text)
  }

  // 5. 启动本地 HTTP 网关（传入端口 0 由操作系统分配空闲随机端口，避免端口冲突）
  console.log('\n=== 2. 启动本地 HTTP 网关并发送真实 OpenAI 兼容 SSE 请求 ===')
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const addr = app.server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  // 6. 使用原生 fetch 向本地 `/v1/chat/completions` 发送真实流式请求，验证 SSE 编码帧格式
  const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      stream: true,
      messages: [{ role: 'user', content: '你好，测试本地网关 SSE！' }],
    }),
  })
  const rawSse = await sseRes.text()
  console.log('  HTTP 状态:', sseRes.status, '| Content-Type:', sseRes.headers.get('content-type'))
  console.log('  收到 SSE 帧摘要:', rawSse.split('\n\n').slice(0, 2).join(' | '))

  // 7. 请求 `/api/metrics` 查看累计请求、Token、费用与熔断器状态快照
  const metricsRes = await fetch(`http://127.0.0.1:${port}/api/metrics`)
  const metrics = await metricsRes.json()
  console.log('\n=== 3. 观测台实时指标 ===')
  console.log(JSON.stringify(metrics, null, 2))

  // 8. 优雅释放 HTTP 服务与插件上下文
  await app.dispose()
  console.log('\n🎉 阶段 3 大作业演示完成！运行 `pnpm stage3:server` 可启动常驻观测台！')
}

main()
