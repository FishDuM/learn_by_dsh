/**
 * 示例 3-4：三态熔断器（CLOSED / OPEN / HALF_OPEN）+ 主备路由自动 Failover
 *
 * 运行方式：
 *   pnpm stage3:ex4
 *
 * 预期输出说明：
 * - 请求 #1、#2：primary 连续故障达到阈值 2，每次自动 Failover 至 backup，第 2 次后熔断器跳闸为 OPEN；
 * - 请求 #3：冷却期（80ms）内直接触发 `llm/breaker-skip`，不再浪费时间请求故障主节点；
 * - 等待 100ms 冷却到期且 primary 恢复后：第 4 次请求进入 HALF_OPEN 探活并成功，熔断器自动归位 CLOSED。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createFailoverCircuitBreakerPlugin, type FailoverCircuitBreakerService } from '../capstone/circuit-breaker.ts'
import { assembleStream, createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../capstone/llm-runtime.ts'

async function main(): Promise<void> {
  // 1. 挂载核心运行时与熔断转移插件（连续失败 2 次跳闸，冷却 80ms，primary -> backup）
  const ctx = new MiniContext('failover-demo')
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(
    createFailoverCircuitBreakerPlugin({
      failureThreshold: 2,
      cooldownMs: 80,
      routes: [{ primary: 'primary', fallbacks: ['backup'] }],
    }),
  )

  // 2. 订阅故障转移与熔断跳过事件，直观展示状态机每一次保护动作
  ctx.on('llm/failover', (info: { from: string; to: string }) => {
    console.log(`  🔁 [Failover] 主路由 "${info.from}" 失败，已自动切换至备路由 "${info.to}"`)
  })
  ctx.on('llm/breaker-skip', (info: { provider: string; state: string }) => {
    console.log(`  ⛔ [Breaker] 路由 "${info.provider}" 状态为 ${info.state}，跳过主路由直连备路由！`)
  })

  const llm = ctx.getService<LlmRuntime>('llm')
  const cb = ctx.getService<FailoverCircuitBreakerService>('circuitBreaker')

  // 3. 用布尔开关控制主节点健康状态，配合永远健康的 backup 节点演练完整自愈周期
  let primaryHealthy = false
  llm.registerAdapter(
    new MockLlmAdapter(() => {
      if (!primaryHealthy) {
        return { failWith: { code: 'NETWORK_ERROR', status: 503, message: '主节点维护中', retryable: true } }
      }
      return { text: '✅ 主路由 primary 已恢复健康并响应！' }
    }, 'primary'),
  )
  llm.registerAdapter(new MockLlmAdapter(() => ({ text: '🛡️ 备路由 backup 接管响应！' }), 'backup'))

  // 4. 第一阶段：连续发送 3 次请求，观察 CLOSED -> OPEN 跳闸以及短路跳过行为
  console.log('=== 第 1~3 次请求：主路由故障 -> 触发熔断 OPEN -> 第 3 次直接跳过主路由 ===')
  for (let i = 1; i <= 3; i++) {
    const res = await assembleStream(llm.stream({ config: { provider: 'primary', model: 'm1' }, messages: [] }))
    console.log(`  请求 #${i} 结果:`, (res.blocks[0] as { text?: string })?.text)
  }
  console.log('  当前熔断器快照:', cb.snapshots())

  // 5. 第二阶段：模拟主节点恢复并等待冷却期到期，观察 HALF_OPEN 探活成功后回到 CLOSED
  console.log('\n=== 等待冷却到期 & 主路由恢复，触发 HALF_OPEN 探活 -> 回到 CLOSED ===')
  primaryHealthy = true
  await new Promise((r) => setTimeout(r, 100))
  const recovered = await assembleStream(llm.stream({ config: { provider: 'primary', model: 'm1' }, messages: [] }))
  console.log('  恢复请求结果:', (recovered.blocks[0] as { text?: string })?.text)
  console.log('  恢复后熔断器快照:', cb.snapshots())

  ctx.dispose()
}

main()
