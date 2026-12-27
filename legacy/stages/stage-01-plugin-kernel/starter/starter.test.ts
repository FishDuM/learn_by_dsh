import { describe, expect, it } from 'vitest'
import { MiniContext } from './mini-cordis.ts'

describe('Stage 1 Starter：MiniCordis 插件微内核', () => {
  it('应支持服务提供、Proxy 属性读取与乱序 inject 依赖激活', () => {
    const ctx = new MiniContext('root')
    const order: string[] = []

    // 先挂载消费者插件（此时 db 与 logger 均未就绪）
    ctx.plugin({
      name: 'consumer',
      inject: ['db'],
      apply(pCtx) {
        order.push(`consumer:${pCtx.db.name}`)
      },
    })
    expect(order).toEqual([])
    expect(ctx.inspectPendingPlugins()).toHaveLength(1)

    // 再挂载提供者插件，应自动链式唤醒 consumer
    ctx.plugin({
      name: 'db-provider',
      apply(pCtx) {
        pCtx.provide('db', { name: 'sqlite' })
        order.push('db-provider')
      },
    })

    expect(ctx.db.name).toBe('sqlite')
    expect(ctx.hasService('db')).toBe(true)
    expect(order).toEqual(['consumer:sqlite', 'db-provider'])
    expect(ctx.inspectPendingPlugins()).toHaveLength(0)
  })

  it('emit 与 waterfall 应支持同步广播、prepend 抢占与短路拦截', () => {
    const ctx = new MiniContext('root')
    const trace: string[] = []

    ctx.on('msg', (text: string) => trace.push(`normal:${text}`))
    ctx.on('msg', (text: string) => trace.push(`prepend:${text}`), { prepend: true })
    ctx.emit('msg', 'hi')
    expect(trace).toEqual(['prepend:hi', 'normal:hi'])

    ctx.on('call', (x: number, next: (n?: number) => number) => {
      if (x < 0) return -1 // 短路拦截
      return next(x * 2) + 1
    })
    expect(ctx.waterfall('call', [5], (n: number) => n + 10)).toBe(21)
    expect(ctx.waterfall('call', [-3], (n: number) => n + 10)).toBe(-1)
  })

  it('parallel / serial / bail 应分别按并发、串行与首个非 undefined 短路语义工作', async () => {
    const ctx = new MiniContext('root')
    const seen: string[] = []

    ctx.on('p', async (id: string) => {
      seen.push(`p:${id}`)
    })
    await ctx.parallel('p', 'ok')
    expect(seen).toEqual(['p:ok'])

    ctx.on('s', async () => undefined)
    ctx.on('s', async () => 'first')
    ctx.on('s', async () => 'last')
    expect(await ctx.serial('s')).toBe('last')

    ctx.on('b', () => undefined)
    ctx.on('b', () => 'matched')
    ctx.on('b', () => 'never')
    expect(ctx.bail('b')).toBe('matched')
  })

  it('dispose 应按 DFS 先子后父 + LIFO 顺序回收副作用并清理父节点 children', () => {
    const ctx = new MiniContext('root')
    const log: string[] = []

    ctx.effect(() => log.push('root-1'))
    const disposePlugin = ctx.plugin({
      name: 'demo',
      apply(pCtx) {
        pCtx.effect(() => log.push('plugin-1'))
        pCtx.effect(() => log.push('plugin-2'))
        pCtx.on('ev', () => {})
      },
    })

    expect(ctx.inspectTree().children).toHaveLength(1)
    disposePlugin()
    expect(log).toEqual(['plugin-2', 'plugin-1'])
    expect(ctx.inspectTree().children).toHaveLength(0)
    expect(ctx.listEvents()).toEqual({})

    ctx.dispose()
    expect(log).toEqual(['plugin-2', 'plugin-1', 'root-1'])
    expect(ctx.disposed).toBe(true)
  })

  it('detectCircularDependencies 应检测并去重未激活插件的循环依赖', () => {
    const ctx = new MiniContext('root')
    ctx.plugin({ name: 'a', inject: ['svcB'], provides: ['svcA'], apply() {} })
    ctx.plugin({ name: 'b', inject: ['svcA'], provides: ['svcB'], apply() {} })

    const reports = ctx.detectCircularDependencies()
    expect(reports).toHaveLength(1)
    expect(reports[0]?.cycle).toHaveLength(3)
  })
})
