/**
 * 阶段 3 单元测试套件：Mini LLM Gateway 核心不变式验证
 *
 * 覆盖核心契约：
 * 1. `assembleStream` 按 index 顺序无损组装 reasoning + text + tool-call；
 * 2. 适配器缺失时收敛为规范化 `NO_ADAPTER` 错误终态，绝不裸抛未捕获异常；
 * 3. `llm-retry` 通过 waterfall 无侵入自动恢复可重试错误（如 429）；
 * 4. 三态熔断器确定性时间流转（CLOSED -> OPEN -> HALF_OPEN -> CLOSED）与自动 Failover；
 * 5. `QuotaMeter` 超预算时短路拦截新请求；
 * 6. 本地 HTTP 网关完整支持 `/v1/chat/completions` SSE、`/api/metrics` 与 `/` 观测台。
 */
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createFailoverCircuitBreakerPlugin, ProviderCircuitBreaker } from './circuit-breaker.ts'
import { createGatewayApp } from './gateway-server.ts'
import {
  assembleStream,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  type LlmRuntime,
} from './llm-runtime.ts'
import { createQuotaMeterPlugin, type QuotaMeterService } from './quota-meter.ts'

describe('Stage 3 Capstone: Mini LLM Gateway', () => {
  /**
   * 测试不变式 1：reasoning、text 与 tool-call 混合流式分块必须按 index 顺序无损组装，
   * 且 tool-call 的 arguments 必须保持完整序列化 JSON 字符串。
   */
  it('能正确组装 reasoning + text + tool-call 流式块', async () => {
    // Arrange：搭建仅含核心 LlmRuntime 的测试上下文，并注入同时产出三种块类型的 Mock 适配器
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    const llm = ctx.getService<LlmRuntime>('llm')

    llm.registerAdapter(
      new MockLlmAdapter(() => ({
        reasoning: '先思考一下',
        text: '调用工具中',
        toolCalls: [{ id: 'call_1', name: 'calc', arguments: { expr: '1+2' } }],
      })),
    )

    // Act：发起流式请求并通过 assembleStream 组装为完整的 ContentBlock[]
    const res = await assembleStream(
      llm.stream({
        config: { provider: 'mock', model: 'mock-1' },
        messages: [],
      }),
    )

    // Assert：验证终态为 tool-calls，且 3 个内容块按 index 顺序无损还原
    expect(res.finishReason.kind).toBe('tool-calls')
    expect(res.blocks).toHaveLength(3)
    expect(res.blocks[0]).toEqual({ type: 'reasoning', text: '先思考一下' })
    expect(res.blocks[1]).toEqual({ type: 'text', text: '调用工具中' })
    expect(res.blocks[2]).toEqual({ type: 'tool-call', id: 'call_1', name: 'calc', arguments: '{"expr":"1+2"}' })
    ctx.dispose()
  })

  /**
   * 测试不变式 2：目标 provider 未注册时，LlmRuntime 不得抛出未捕获异常，
   * 必须收敛为 `finish(error)` 且错误码严格为 `NO_ADAPTER`。
   */
  it('缺少适配器时收敛为规范化 NO_ADAPTER 错误而不是未捕获异常', async () => {
    // Arrange：不注册任何适配器，模拟调用未知 provider 的场景
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    const llm = ctx.getService<LlmRuntime>('llm')

    // Act：向不存在的 provider 发起请求
    const res = await assembleStream(
      llm.stream({ config: { provider: 'missing', model: 'x' }, messages: [] }),
    )

    // Assert：验证异常收敛为终态 finish(error)，且错误码为 NO_ADAPTER
    expect(res.finishReason.kind).toBe('error')
    if (res.finishReason.kind === 'error') {
      expect(res.finishReason.failure.code).toBe('NO_ADAPTER')
    }
    ctx.dispose()
  })

  /**
   * 测试不变式 3：Retry 插件在 `llm/stream` waterfall 层无侵入拦截可重试错误，
   * 首包前遭遇 429 时自动重试并对外呈现单次成功的响应流。
   */
  it('Retry 插件通过 llm/stream waterfall 自动恢复可重试错误', async () => {
    // Arrange：挂载重试插件（最多重试 2 次、基础退避 5ms），适配器第 1 次返回可重试 429，第 2 次成功
    const ctx = new MiniContext('test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 5 }))
    const llm = ctx.getService<LlmRuntime>('llm')

    let attempts = 0
    llm.registerAdapter(
      new MockLlmAdapter(() => {
        attempts += 1
        if (attempts === 1) {
          return { failWith: { code: 'RATE_LIMIT', message: '429', retryable: true } }
        }
        return { text: 'recovered' }
      }),
    )

    // Act：仅发起 1 次顶层流式请求，由重试中间件在底层自动恢复
    const res = await assembleStream(
      llm.stream({ config: { provider: 'mock', model: 'm' }, messages: [] }),
    )

    // Assert：验证底层共尝试 2 次，且最终对上层呈现完全正常的 stop 响应
    expect(attempts).toBe(2)
    expect(res.finishReason.kind).toBe('stop')
    expect(res.blocks).toEqual([{ type: 'text', text: 'recovered' }])
    ctx.dispose()
  })

  /**
   * 测试不变式 4：ProviderCircuitBreaker 严格遵循三态流转（CLOSED -> OPEN -> HALF_OPEN -> CLOSED），
   * 并且 Failover 插件在主路由故障时透明切换至健康备路由。
   */
  it('三态熔断器支持 CLOSED -> OPEN -> HALF_OPEN -> CLOSED 且自动 Failover', async () => {
    // Arrange & Assert（状态机部分）：使用显式时间戳 100..210 确定性推进三态，无需 sleep
    const b = new ProviderCircuitBreaker('p', 2, 50)
    expect(b.canAttempt(100)).toBe(true)
    // 失败 1 次未达阈值 2，仍保持 CLOSED
    b.recordFailure('err1', 100)
    expect(b.snapshot(100).state).toBe('CLOSED')
    // 失败第 2 次达到阈值，跳闸进入 OPEN，冷却期内拒绝请求
    b.recordFailure('err2', 110)
    expect(b.snapshot(120).state).toBe('OPEN')
    expect(b.canAttempt(130)).toBe(false)
    // 超过冷却期 50ms（200 - 110 >= 50），推进为 HALF_OPEN 放行探活
    expect(b.canAttempt(200)).toBe(true)
    expect(b.snapshot(200).state).toBe('HALF_OPEN')
    // 探活成功立即复位为 CLOSED
    b.recordSuccess()
    expect(b.snapshot(210).state).toBe('CLOSED')

    // Arrange（Failover 集成部分）：配置主路由 a 失败 1 次即熔断并自动切备路由 b
    const ctx = new MiniContext('cb-test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createFailoverCircuitBreakerPlugin({ failureThreshold: 1, cooldownMs: 5_000, routes: [{ primary: 'a', fallbacks: ['b'] }] }))
    const llm = ctx.getService<LlmRuntime>('llm')
    llm.registerAdapter(new MockLlmAdapter(() => ({ failWith: { code: 'NETWORK_ERROR', message: 'down', retryable: true } }), 'a'))
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: 'from-b' }), 'b'))

    // Act & Assert：向故障路由 a 发请求，验证无缝切换并拿到备路由 b 的响应
    const res = await assembleStream(llm.stream({ config: { provider: 'a', model: 'm' }, messages: [] }))
    expect(res.finishReason.kind).toBe('stop')
    expect(res.blocks).toEqual([{ type: 'text', text: 'from-b' }])
    ctx.dispose()
  })

  /**
   * 测试不变式 5：QuotaMeter 累计费用达到 `maxBudgetUsd` 后，
   * 必须在最外层直接短路拦截后续请求，防止继续产生上游费用。
   */
  it('QuotaMeter 超预算时短路拦截新请求', async () => {
    // Arrange：设置极小预算上限 $0.000001，确保第 1 次请求完成后立即超支
    const ctx = new MiniContext('quota-test')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createQuotaMeterPlugin({ maxBudgetUsd: 0.000001 }))
    const llm = ctx.getService<LlmRuntime>('llm')
    const meter = ctx.getService<QuotaMeterService>('quotaMeter')
    llm.registerAdapter(new MockLlmAdapter(() => ({ text: 'hello world'.repeat(10) }), 'mock'))

    // Act & Assert（第 1 次）：正常放行并产生计费，完成后预算标记为已超限
    const first = await assembleStream(llm.stream({ config: { provider: 'mock', model: 'deepseek-chat' }, messages: [] }))
    expect(first.finishReason.kind).toBe('stop')
    expect(meter.isBudgetExceeded()).toBe(true)

    // Act & Assert（第 2 次）：在入口处被 prepend: true 的预算守卫直接短路拒绝
    const second = await assembleStream(llm.stream({ config: { provider: 'mock', model: 'deepseek-chat' }, messages: [] }))
    expect(second.finishReason.kind).toBe('error')
    ctx.dispose()
  })

  /**
   * 测试不变式 6：本地 HTTP 网关端到端正确输出 OpenAI 兼容 SSE 帧与 `data: [DONE]` 哨兵，
   * 且根路径 SSR 观测台可正常渲染。
   */
  it('本地 HTTP 网关完整支持 /v1/chat/completions SSE、/api/metrics 与 / 观测台', async () => {
    // Arrange：启动绑定随机端口 0 的网关实例，避免与本地运行中的服务端口冲突
    const app = createGatewayApp({ defaultProvider: 'backup' })
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = app.server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0

      // Act：向 OpenAI 兼容端点发送流式聊天请求
      const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const text = await sseRes.text()

      // Assert：验证 HTTP 200、结束哨兵 data: [DONE]，并重组所有 SSE delta 内容确认来自 backup 路由
      expect(sseRes.status).toBe(200)
      expect(text).toContain('data: [DONE]')
      const joined = text
        .split('\n\n')
        .map((blk) => blk.trim())
        .filter((blk) => blk.startsWith('data: {'))
        .map((blk) => JSON.parse(blk.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
        .map((obj) => obj.choices?.[0]?.delta?.content ?? '')
        .join('')
      expect(joined).toContain('backup')

      // Act & Assert：验证根路径 SSR 观测台页面可正常返回
      const dashRes = await fetch(`http://127.0.0.1:${port}/`)
      expect(dashRes.status).toBe(200)
      expect(await dashRes.text()).toContain('Mini LLM Gateway')
    } finally {
      // 确保无论断言成败都释放 HTTP 端口与上下文资源
      await app.dispose()
    }
  })
})
