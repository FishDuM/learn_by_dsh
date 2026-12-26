/**
 * 示例 1-2：五种事件分发模式 (emit / waterfall / parallel / serial / bail)
 *
 * 运行：pnpm stage1:ex2
 *
 * 在 DeepSeek Harness 中，不同扩展点严格约定不同的事件分发模式：
 * - `emit`: 同步广播通知（如 `session/event`），不等待异步、无返回值；
 * - `waterfall`: 洋葱中间件（如 `tools/pre-execute`、`llm/stream`），可改参、包装与短路；
 * - `parallel`: 并发扇出（如通知多个观测器），`Promise.all` 等待全部完成；
 * - `serial`: 按序串行等待（如 `agent/created`、`agent/turn-stopping`）；
 * - `bail`: 同步首个决策短路（如路由匹配、策略拦截）。
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

async function main() {
  const ctx = new MiniContext('events-demo')

  // 1. emit：同步广播——按注册顺序依次触发所有监听器，彼此独立、无返回值
  ctx.on('log', (msg: string) => console.log(`  [emit-A] 收到: ${msg}`))
  ctx.on('log', (msg: string) => console.log(`  [emit-B] 收到: ${msg}`))
  console.log('=== 1. emit 模式 ===')
  ctx.emit('log', 'Agent 已启动')

  // 2. waterfall：环绕中间件（先入后出，像洋葱一样包住核心逻辑）
  // 外层中间件1：进入时给参数加上 `[已审核]` 前缀，返回时在末尾追加 `✅`
  ctx.on('request', (text: string, next: (t?: string) => string) => {
    console.log('  [中间件1-前] 收到:', text)
    const result = next(`[已审核] ${text}`)
    console.log('  [中间件1-后] 包装结果')
    return `${result} ✅`
  })
  // 内层中间件2：命中关键词时直接 return 而不调用 `next()`，实现短路拦截
  ctx.on('request', (text: string, next: (t?: string) => string) => {
    console.log('  [中间件2-前] 收到:', text)
    if (text.includes('危险')) {
      return '⛔ 被中间件2短路拦截！'
    }
    // 未命中则原样透传参数给最终核心处理器
    return next()
  })

  // 观察点 2a：正常路径会依次打印 中间件1-前 -> 中间件2-前 -> 中间件1-后，最终返回被包装过的核心结果
  console.log('\n=== 2. waterfall 模式（正常通过）===')
  const ok = ctx.waterfall('request', ['查询天气'], (t: string) => `核心执行(${t})`)
  console.log('  最终返回:', ok)

  // 观察点 2b：短路路径不会进入 `核心执行(...)`，但外层中间件1仍会收到拦截字符串并完成收尾包装
  console.log('\n=== 2b. waterfall 模式（短路拦截）===')
  const blocked = ctx.waterfall('request', ['执行危险命令'], (t: string) => `核心执行(${t})`)
  console.log('  最终返回:', blocked)

  // 3. bail：谁先返回非 undefined 谁拍板；全都不匹配时返回 undefined
  ctx.on('route', (cmd: string) => (cmd === '/help' ? '帮助文档' : undefined))
  ctx.on('route', (cmd: string) => (cmd === '/status' ? '运行正常' : undefined))
  console.log('\n=== 3. bail 模式 ===')
  // 观察点 3：`/status` 由第二个监听器认领；`/unknown` 无人认领返回 undefined
  console.log('  /status =>', ctx.bail('route', '/status'))
  console.log('  /unknown =>', ctx.bail('route', '/unknown'))

  // 4. serial vs parallel：故意让先注册的步骤耗时更长（30ms > 5ms），直观对比完成顺序
  const trace: string[] = []
  ctx.on('boot', async () => {
    await new Promise((r) => setTimeout(r, 30))
    trace.push('step-1(慢)')
  })
  ctx.on('boot', async () => {
    await new Promise((r) => setTimeout(r, 5))
    trace.push('step-2(快)')
  })

  // 观察点 4：`serial` 会等 step-1 彻底完成后才启动 step-2，输出始终是 ['step-1(慢)', 'step-2(快)']
  console.log('\n=== 4. serial 模式（严格按注册顺序）===')
  await ctx.serial('boot')
  console.log('  执行顺序:', trace)

  // 观察点 5：`parallel` 同时启动两个任务，耗时短的 step-2 先结束，输出为 ['step-2(快)', 'step-1(慢)']
  trace.length = 0
  console.log('\n=== 5. parallel 模式（并发扇出，快的先结束）===')
  await ctx.parallel('boot')
  console.log('  完成顺序:', trace)

  // 清理实验作用域，释放全部监听器
  ctx.dispose()
}

main()
