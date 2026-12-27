import { describe, expect, it } from 'vitest'
import {
  Context,
  Scope,
  SettingsRegistry,
  composeConfig,
  dumpComposedConfig,
  parseYamlSubset,
  unwrapPluginExports,
  type ContextWithServices,
} from './index.ts'

describe('@my-dsh/core Context & Scope', () => {
  it('supports Proxy property lookup and provide/get', () => {
    const ctx = new Context() as ContextWithServices<{
      logger: { log: (msg: string) => string }
    }>
    const logger = { log: (msg: string) => `[log] ${msg}` }

    expect(ctx.has('logger')).toBe(false)
    expect(ctx.logger).toBeUndefined()

    ctx.provide('logger', logger)
    expect(ctx.has('logger')).toBe(true)
    expect(ctx.get('logger')).toBe(logger)
    expect(ctx.logger.log('ready')).toBe('[log] ready')
    expect('logger' in ctx).toBe(true)
  })

  it('activates inject callbacks only after all dependencies are provided', () => {
    const ctx = new Context()
    const events: string[] = []

    ctx.inject(['db', 'cache'], (childCtx) => {
      events.push(`activated:${childCtx.get<string>('db')}:${childCtx.get<string>('cache')}`)
      return () => {
        events.push('disposed:plugin')
      }
    })

    expect(events).toEqual([])
    ctx.provide('db', 'sqlite')
    expect(events).toEqual([])
    ctx.provide('cache', 'memory')
    expect(events).toEqual(['activated:sqlite:memory'])
  })

  it('disposes child scopes before parent and runs effect disposers in LIFO order', async () => {
    const order: string[] = []
    const root = new Scope('root')
    root.effect(() => () => {
      order.push('root-1')
    })
    root.effect(() => () => {
      order.push('root-2')
    })

    const child = root.createChild('child')
    child.effect(() => () => {
      order.push('child-1')
    })
    child.effect(() => () => {
      order.push('child-2')
    })

    await root.dispose()
    // 幂等校验
    await root.dispose()

    expect(order).toEqual(['child-2', 'child-1', 'root-2', 'root-1'])
  })

  it('supports all 5 event dispatch modes: emit, parallel, serial, bail, waterfall', async () => {
    const ctx = new Context()
    const emitSeen: string[] = []
    ctx.on('ping', (msg) => {
      emitSeen.push(`a:${String(msg)}`)
    })
    ctx.on('ping', (msg) => {
      emitSeen.push(`b:${String(msg)}`)
    })
    ctx.emit('ping', 'hi')
    expect(emitSeen).toEqual(['a:hi', 'b:hi'])

    const parallelStart: string[] = []
    ctx.on('par', async () => {
      parallelStart.push('p1')
      await Promise.resolve()
      return 1
    })
    ctx.on('par', async () => {
      parallelStart.push('p2')
      return 2
    })
    expect(await ctx.parallel('par')).toEqual([1, 2])
    expect(parallelStart).toEqual(['p1', 'p2'])

    const serialOrder: string[] = []
    ctx.on('ser', async () => {
      serialOrder.push('s1-start')
      await new Promise((r) => setTimeout(r, 10))
      serialOrder.push('s1-end')
      return 'first'
    })
    ctx.on('ser', async () => {
      serialOrder.push('s2-start')
      return 'second'
    })
    expect(await ctx.serial('ser')).toEqual(['first', 'second'])
    expect(serialOrder).toEqual(['s1-start', 's1-end', 's2-start'])

    const bailCalls: string[] = []
    ctx.on('bail', () => {
      bailCalls.push('b1')
      return undefined
    })
    ctx.on('bail', () => {
      bailCalls.push('b2')
      return 'hit'
    })
    ctx.on('bail', () => {
      bailCalls.push('b3')
      return 'never'
    })
    expect(await ctx.bail('bail')).toBe('hit')
    expect(bailCalls).toEqual(['b1', 'b2'])

    ctx.on('wf', (val) => `${String(val)}->step1`)
    ctx.on('wf', (val) => `${String(val)}->step2`)
    ctx.on('wf', () => undefined)
    expect(await ctx.waterfall('wf', 'init')).toBe('init->step1->step2')
  })

  it('auto-unsubscribes event listeners when scope disposes', async () => {
    const ctx = new Context()
    const child = ctx.fork('temp')
    let count = 0
    child.on('tick', () => {
      count++
    })

    ctx.emit('tick')
    expect(count).toBe(1)

    await child.dispose()
    ctx.emit('tick')
    expect(count).toBe(1)
  })
})

describe('@my-dsh/core config-loader', () => {
  it('reproduces Postmortem 0001 and recovers dropped inject on default export', () => {
    const rawModule = {
      name: 'memory-plugin',
      inject: ['storage', 'llm'],
      default: function apply(ctx: Context) {
        ctx.provide('memoryReady', true)
      },
    }

    // 复现 bug：只取 default 会静默丢失命名空间上的 inject
    const buggy = unwrapPluginExports(rawModule, { reproducePostmortem0001: true })
    expect(buggy.plugin.inject).toEqual([])

    // 修复模式：自动合并并给出明确告警
    const fixed = unwrapPluginExports(rawModule)
    expect(fixed.recoveredFromDefaultDrop).toBe(true)
    expect(fixed.warning).toContain('Postmortem 0001')
    expect(fixed.plugin.name).toBe('memory-plugin')
    expect(fixed.plugin.inject).toEqual(['storage', 'llm'])

    // 集成验证：使用修复后的描述符不会在依赖就绪前激活
    const ctx = new Context()
    ctx.plugin(fixed.plugin)
    expect(ctx.has('memoryReady')).toBe(false)
    ctx.provide('storage', {})
    expect(ctx.has('memoryReady')).toBe(false)
    ctx.provide('llm', {})
    expect(ctx.get('memoryReady')).toBe(true)
  })

  it('parses YAML subset, composes profile/bundle/patch layers, and dumps provenance', () => {
    const profileYaml = `
# 基础配置文件
llm:
  model: deepseek-chat
  temperature: 0.2
  timeoutMs: 30000
features:
  - shell
  - read
`
    const bundleYaml = `
llm:
  temperature: 0.5
  stream: true
`
    const patchYaml = `
llm:
  model: deepseek-reasoner
features: [shell, read, grep]
`
    expect(parseYamlSubset(profileYaml)['llm']).toEqual({
      model: 'deepseek-chat',
      temperature: 0.2,
      timeoutMs: 30000,
    })

    const composed = composeConfig([
      { kind: 'profile', name: 'base', source: profileYaml },
      { kind: 'bundle', name: 'agent', source: bundleYaml },
      { kind: 'patch', name: 'local', source: patchYaml },
    ])

    expect(composed.data).toEqual({
      llm: {
        model: 'deepseek-reasoner',
        temperature: 0.5,
        timeoutMs: 30000,
        stream: true,
      },
      features: ['shell', 'read', 'grep'],
    })
    expect(composed.sources['llm.model']).toBe('patch:local')
    expect(composed.sources['llm.temperature']).toBe('bundle:agent')
    expect(composed.sources['llm.timeoutMs']).toBe('profile:base')

    const dumped = dumpComposedConfig(composed)
    expect(dumped).toContain('# layers: profile:base -> bundle:agent -> patch:local')
    expect(dumped).toContain('model: deepseek-reasoner # from patch:local')
    expect(dumped).toContain('timeoutMs: 30000 # from profile:base')
  })

  it('validates and notifies typed SettingsRegistry changes with Object.is skip', () => {
    const settings = new SettingsRegistry({
      maxRetries: {
        defaultValue: 3,
        validate: (v) => (v < 0 || v > 10 ? '必须在 0..10 之间' : undefined),
      },
      model: {
        defaultValue: 'deepseek-chat',
      },
    })

    const changes: Array<[number, number]> = []
    const unsub = settings.onChange('maxRetries', (next, prev) => {
      changes.push([prev, next])
    })

    settings.set('maxRetries', 3)
    expect(changes).toEqual([])

    settings.set('maxRetries', 5)
    expect(changes).toEqual([[3, 5]])

    expect(() => settings.set('maxRetries', 99)).toThrow('校验失败')
    expect(settings.get('maxRetries')).toBe(5)

    unsub()
    settings.reset('maxRetries')
    expect(settings.get('maxRetries')).toBe(3)
    expect(changes).toEqual([[3, 5]])
  })
})
