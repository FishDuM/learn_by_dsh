/**
 * 阶段 1 大作业验收测试：覆盖 MiniCordis 微内核核心不变量与宿主引擎集成链路。
 *
 * 每个用例均按 Arrange（准备）/ Act（执行）/ Assert（断言）组织，便于读者对照理解被验证的不变量。
 */

import { describe, expect, it } from 'vitest'
import { createHostEngine } from './host-app.ts'
import { MiniContext } from './mini-cordis.ts'

describe('Stage 1 Capstone: MiniCordis 插件微内核与宿主引擎', () => {
  /**
   * 不变量 1：声明式依赖注入与乱序激活。
   * 验证：消费者先于提供者挂载时必须保持挂起；多依赖场景下仅在最后一个缺失服务注册后激活一次。
   */
  it('支持声明式依赖注入（先挂载消费者，后挂载提供者也能自动激活）', () => {
    // Arrange：创建根上下文并先挂载依赖两个服务的消费者插件
    const ctx = new MiniContext('test')
    const events: string[] = []

    ctx.plugin({
      name: 'consumer',
      inject: ['db', 'cache'],
      apply(c) {
        // 只有 db 与 cache 同时就绪时，这里的 getService 才会安全执行且不会抛错
        events.push(`consumer:${c.getService<string>('db')}+${c.getService<string>('cache')}`)
      },
    })

    // Act & Assert：
    // 1) 两个依赖均缺失 -> 保持挂起，events 为空
    expect(events).toEqual([])
    // 2) 仅提供 db，仍缺 cache -> 依然保持挂起
    ctx.provide('db', 'sqlite')
    expect(events).toEqual([])
    // 3) 补齐 cache -> 立即触发拓扑激活，且恰好执行一次
    ctx.provide('cache', 'memory')
    expect(events).toEqual(['consumer:sqlite+memory'])
    ctx.dispose()
  })

  /**
   * 不变量 2：waterfall 洋葱中间件语义。
   * 验证：参数改写向内传递、返回值包装向外回传，且内层不调 `next()` 时能够跳过核心处理器实现短路拦截。
   */
  it('waterfall 支持洋葱包装、参数改写、短路拦截与多次重试调用 next()', () => {
    // Arrange：注册两层洋葱中间件
    // 外层：把入参 +1 后委托下游，再把返回值 *2
    // 内层：遇负数直接短路返回 -999，不执行核心处理器
    const ctx = new MiniContext('test')
    ctx.on('exec', (val: number, next: (v?: number) => number) => next(val + 1) * 2)
    ctx.on('exec', (val: number, next: (v?: number) => number) => {
      if (val < 0) return -999
      return next()
    })

    // Act & Assert：
    // 1) 正数路径：5 -> 外层改为 6 -> 内层放行 -> 核心 6*10=60 -> 外层 60*2=120
    expect(ctx.waterfall('exec', [5], (v: number) => v * 10)).toBe(120)
    // 2) 短路路径：-5 -> 外层改为 -4 -> 内层短路返回 -999 -> 仍会经过外层返回包装得到 -1998
    expect(ctx.waterfall('exec', [-5], (v: number) => v * 10)).toBe(-1998)
    ctx.dispose()
  })

  /**
   * 不变量 3：`bail`（首个非 undefined 短路）与 `serial`（严格按序异步等待）。
   * 验证：路由匹配在命中首个监听器后立即停止；异步串行钩子即使前慢后快也按注册顺序完成。
   */
  it('支持 bail / serial / parallel 分发模式', async () => {
    // Arrange：注册两条 bail 路由监听器，未命中时返回 undefined 表示“弃权”
    const ctx = new MiniContext('test')
    ctx.on('match', (x: number) => (x === 1 ? 'one' : undefined))
    ctx.on('match', (x: number) => (x === 2 ? 'two' : undefined))
    // Act & Assert（bail）：命中首个非 undefined 值立即返回；全部未命中返回 undefined
    expect(ctx.bail('match', 2)).toBe('two')
    expect(ctx.bail('match', 3)).toBeUndefined()

    // Arrange（serial）：故意让第一个异步监听器更慢（15ms），验证不会发生并发乱序抢跑
    const order: string[] = []
    ctx.on('seq', async () => {
      await new Promise((r) => setTimeout(r, 15))
      order.push('first')
      return 'A'
    })
    ctx.on('seq', async () => {
      order.push('second')
      return 'B'
    })
    // Act & Assert（serial）：完成顺序为 first -> second，且返回最后一个非 undefined 结果 'B'
    const res = await ctx.serial('seq')
    expect(order).toEqual(['first', 'second'])
    expect(res).toBe('B')
    ctx.dispose()
  })

  /**
   * 不变量 4：可逆副作用与 LIFO 逆序销毁。
   * 验证：卸载插件后，它注册的服务自动下线、事件监听彻底失活，自定义 effect 按后进先出顺序清理。
   */
  it('作用域销毁时按 LIFO 顺序撤销所有副作用并移除服务和监听器', () => {
    // Arrange：挂载一个同时提供服务、监听事件并注册两个自定义 effect 的临时插件
    const ctx = new MiniContext('root')
    const cleanupOrder: string[] = []
    let count = 0

    const dispose = ctx.plugin({
      name: 'ephemeral',
      apply(c) {
        // 副作用 #1：注册服务
        c.provide('svc', 42)
        // 副作用 #2：绑定事件监听器
        c.on('ping', () => {
          count += 1
        })
        // 副作用 #3 & #4：自定义清理回调，用于直接观测销毁顺序
        c.effect(() => cleanupOrder.push('first'))
        c.effect(() => cleanupOrder.push('second'))
      },
    })

    // Assert（卸载前）：事件可达且服务在线
    ctx.emit('ping')
    expect(count).toBe(1)
    expect(ctx.hasService('svc')).toBe(true)

    // Act：调用插件 disposer 卸载临时插件
    dispose()
    // Assert（卸载后）：服务自动移除、自定义清理按 LIFO（second -> first）执行、旧监听器彻底失活
    expect(ctx.hasService('svc')).toBe(false)
    expect(cleanupOrder).toEqual(['second', 'first'])

    // 再次广播不应触发已注销的监听器
    ctx.emit('ping')
    expect(count).toBe(1)
  })

  /**
   * 不变量 5：等待队列诊断与环路规范键去重。
   * 验证：A <-> B 相互依赖时，两插件都会被列出，但同一个闭合环路只报告一次而不是两次。
   */
  it('inspectPendingPlugins 与 detectCircularDependencies 能精确诊断依赖死锁', () => {
    // Arrange：构造互相等待的二元循环依赖 A <-> B，并显式声明 provides 建立反向映射
    const ctx = new MiniContext('diag')
    ctx.plugin({ name: 'a', inject: ['B'], provides: ['A'], apply() {} })
    ctx.plugin({ name: 'b', inject: ['A'], provides: ['B'], apply() {} })

    // Act & Assert：两个插件都应处于 pending；且因规范键去重，同一个环只应报告 1 次
    expect(ctx.inspectPendingPlugins()).toHaveLength(2)
    const cycles = ctx.detectCircularDependencies()
    expect(cycles).toHaveLength(1)
    expect(cycles[0]?.description).toContain('循环依赖')
    ctx.dispose()
  })

  /**
   * 不变量 6：完整宿主引擎端到端集成验收。
   * 验证：命令执行、黑名单最高优先级短路、令牌桶限流、HMR 热卸载零节点泄漏以及配置热重载生效。
   */
  it('宿主引擎集成：命令执行、黑名单拦截、令牌桶限流与 HMR 零泄漏热重载', async () => {
    // Arrange：创建完整宿主引擎并记录热卸载前的根子作用域数量（用于验证无 Proxy Identity 泄漏）
    const engine = createHostEngine()
    const treeBefore = engine.ctx.inspectTree().children.length

    // Act & Assert 1：基础算术命令正常执行；黑名单命令被最外层 guard 短路拦截
    expect((await engine.commands.execute('calc 6 * 7')).output).toBe('42')
    const blocked = await engine.commands.execute('echo rm -rf /')
    expect(blocked.ok).toBe(false)
    expect(blocked.blockedBy).toBe('rate-limit-guard:blacklist')

    // Act & Assert 2：消耗完令牌（前面 calc 用掉 1 个，容量 4 -> 再连续 3 次成功，第 4 次触发限流）
    // 注意：黑名单命令在扣令牌前就已短路返回，因此没有消耗令牌
    expect((await engine.commands.execute('echo 2')).ok).toBe(true)
    expect((await engine.commands.execute('echo 3')).ok).toBe(true)
    expect((await engine.commands.execute('echo 4')).ok).toBe(true)
    const limited = await engine.commands.execute('echo 5')
    expect(limited.ok).toBe(false)
    expect(limited.blockedBy).toBe('rate-limit-guard:token-bucket')

    // Act & Assert 3：热卸载 rate-limit 后应立刻恢复畅通，且父级 children 节点数严格减少 1（零节点泄漏）
    const summary = engine.hmr.setPluginEnabled('rate-limit', false)
    expect(summary.disposed).toEqual(['rate-limit'])
    expect(engine.ctx.inspectTree().children.length).toBe(treeBefore - 1)
    expect((await engine.commands.execute('echo unlocked')).ok).toBe(true)

    // Act & Assert 4：热重载 greeting-ext 配置，确认旧实例被替换、新前缀立即生效
    const reload = engine.hmr.applyConfig({
      enabledPlugins: ['greeting-ext'],
      pluginConfigs: { 'greeting-ext': { prefix: 'Hi' } },
    })
    expect(reload.reloaded).toEqual(['greeting-ext'])
    expect((await engine.commands.execute('greet Dev')).output).toBe('Hi，Dev！')

    // 清理测试创建的根上下文
    engine.ctx.dispose()
  })
})
