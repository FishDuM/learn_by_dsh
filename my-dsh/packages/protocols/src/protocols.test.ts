import { createHmac } from 'node:crypto'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  AcpNdjsonBridge,
  BrowserUseLoopGuard,
  McpStreamableHttpClient,
  ScheduleService,
  SessionReadStateStore,
  SessionReferenceManager,
  SkillRegistry,
  SlotRegistry,
  StatefulPtcRuntime,
  TypertGateway,
  TypertRegistry,
  WebhookRuntime,
  createMcpHttpHandler,
  verifyGitHubSignature,
} from './index.ts'

describe('@my-dsh/protocols ext-protocols', () => {
  it('supports SkillRegistry progressive disclosure', () => {
    const reg = new SkillRegistry()
    reg.register({
      name: 'refactor-ts',
      description: 'TypeScript 重构准则',
      tags: ['ts', 'code'],
      instructions: 'Step 1: check types. Step 2: preserve contracts.',
    })
    const idx = reg.listIndex('ts')
    expect(idx).toHaveLength(1)
    expect(idx[0]?.name).toBe('refactor-ts')
    expect('instructions' in (idx[0] ?? {})).toBe(false)

    const loaded = reg.loadSkill('refactor-ts')
    expect(loaded?.instructions).toContain('check types')
  })

  it('serves MCP Streamable HTTP POST /mcp with JSON and SSE negotiation', async () => {
    const handler = createMcpHttpHandler({
      serverName: 'dsh-mcp',
      serverVersion: '1.0.0',
      tools: [
        {
          name: 'echo',
          description: 'Echo text',
          inputSchema: { type: 'object' },
          handler: (args) => `echo:${String(args.text)}`,
        },
      ],
      resources: [
        {
          uri: 'mem://readme',
          name: 'Readme',
          mimeType: 'text/plain',
          read: () => 'hello resource',
        },
      ],
      prompts: [
        {
          name: 'summarize',
          description: 'Summarize input',
          render: (args) => `Summarize: ${String(args.topic)}`,
        },
      ],
    })

    const server = http.createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as AddressInfo
      const client = new McpStreamableHttpClient(`http://127.0.0.1:${addr.port}/mcp`)

      const init = await client.request('initialize')
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('dsh-mcp')
      expect(client.getSessionId()).toBeTruthy()

      const toolRes = await client.request(
        'tools/call',
        { name: 'echo', arguments: { text: 'ok' } },
        { preferSse: true },
      )
      expect((toolRes.result as { content: Array<{ text: string }> }).content[0]?.text).toBe('echo:ok')

      const resRead = await client.request('resources/read', { uri: 'mem://readme' })
      expect((resRead.result as { contents: Array<{ text: string }> }).contents[0]?.text).toBe('hello resource')

      const promptGet = await client.request('prompts/get', {
        name: 'summarize',
        arguments: { topic: 'cron' },
      })
      expect((promptGet.result as { messages: Array<{ content: { text: string } }> }).messages[0]?.content.text).toBe(
        'Summarize: cron',
      )
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('isolates StatefulPtcRuntime state per owner via WeakMap and enforces vm timeout', () => {
    const ptc = new StatefulPtcRuntime(80)
    const ownerA = { id: 'A' }
    const ownerB = { id: 'B' }

    expect(ptc.run(ownerA, 'state.count = (state.count || 0) + 1; state.count').value).toBe(1)
    expect(ptc.run(ownerA, 'state.count = (state.count || 0) + 1; state.count').value).toBe(2)
    expect(ptc.run(ownerB, 'state.count = (state.count || 0) + 1; state.count').value).toBe(1)

    const timeoutRes = ptc.run(ownerA, 'while (true) {}', {}, 40)
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.error).toMatch(/timed out/i)
  })

  it('bridges ACP NDJSON messages across fragmented chunks', async () => {
    const sent: string[] = []
    const notifications: string[] = []
    const bridge = new AcpNdjsonBridge(
      (line) => sent.push(line),
      (msg) => {
        if (msg.method) notifications.push(msg.method)
      },
    )

    const pending = bridge.sendRequest('ping', { ts: 1 })
    expect(sent[0]).toContain('"method":"ping"')

    bridge.feedChunk('{"method":"heartbeat"}\n{"id":1,"re')
    const resp = await (() => {
      bridge.feedChunk('sult":{"ok":true}}\n')
      return pending
    })()

    expect(notifications).toEqual(['heartbeat'])
    expect(resp.result).toEqual({ ok: true })
  })

  it('trips BrowserUseLoopGuard on repeated identical and alternating GUI loops (Postmortem 0003)', () => {
    const guard = new BrowserUseLoopGuard({ maxIdenticalRepeats: 3 })
    const obsA = { action: 'click', target: '#submit', screenshotHash: 'h1' }
    const obsB = { action: 'click', target: '#retry', screenshotHash: 'h2' }

    expect(guard.record(obsA).tripped).toBe(false)
    expect(guard.record(obsA).tripped).toBe(false)
    const trip1 = guard.record(obsA)
    expect(trip1.tripped).toBe(true)
    expect(trip1.reason).toBe('IDENTICAL_LOOP')

    guard.reset()
    expect(guard.record(obsA).tripped).toBe(false)
    expect(guard.record(obsB).tripped).toBe(false)
    expect(guard.record(obsA).tripped).toBe(false)
    const trip2 = guard.record(obsB)
    expect(trip2.tripped).toBe(true)
    expect(trip2.reason).toBe('ALTERNATING_LOOP')
  })
})

describe('@my-dsh/protocols automation and typert', () => {
  it('implements Vixie Cron dom/dow OR semantics', () => {
    const cron = new ScheduleService()
    // 2026-12-25 是星期五（dow=5），2026-12-15 是星期二（dow=2）
    // 表达式 "0 9 15 * 5" 同时限制 dom=15 与 dow=5，按 Vixie OR 语义二者任一满足即触发
    expect(cron.matches('0 9 15 * 5', new Date(2026, 11, 15, 9, 0))).toBe(true)
    expect(cron.matches('0 9 15 * 5', new Date(2026, 11, 25, 9, 0))).toBe(true)
    expect(cron.matches('0 9 15 * 5', new Date(2026, 11, 16, 9, 0))).toBe(false)

    const next = cron.nextRun('0 9 15 * 5', new Date(2026, 11, 15, 9, 0))
    expect(next.getDate()).toBe(18) // 2026-12-18 为星期五
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(0)
  })

  it('verifies GitHub HMAC-SHA256 signatures with timingSafeEqual and deduplicates deliveries', async () => {
    const secret = 'top-secret'
    const body = JSON.stringify({ action: 'opened' })
    const sig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

    expect(verifyGitHubSignature(body, secret, sig)).toBe(true)
    expect(verifyGitHubSignature(body, secret, 'sha256=deadbeef')).toBe(false)

    const runtime = new WebhookRuntime(secret)
    let count = 0
    runtime.on('pull_request', () => {
      count += 1
      return 'handled'
    })

    const bad = await runtime.handle({
      rawBody: body,
      signatureHeader: 'sha256=bad',
      eventName: 'pull_request',
      deliveryId: 'd1',
    })
    expect(bad.status).toBe(401)

    const first = await runtime.handle({
      rawBody: body,
      signatureHeader: sig,
      eventName: 'pull_request',
      deliveryId: 'd1',
    })
    expect(first.accepted).toBe(true)
    expect(first.result).toBe('handled')

    const dup = await runtime.handle({
      rawBody: body,
      signatureHeader: sig,
      eventName: 'pull_request',
      deliveryId: 'd1',
    })
    expect(dup.accepted).toBe(false)
    expect(dup.reason).toBe('DUPLICATE_DELIVERY')
    expect(count).toBe(1)
  })

  it('retains Typert wire declarations after unload and fences stale gateway generations', () => {
    const reg = new TypertRegistry()
    reg.register({ typeId: 'chat.Delta', moduleId: 'mod-chat', version: 1, fields: ['text'] })
    expect(reg.unloadModule('mod-chat')).toBe(1)
    const decl = reg.getDeclaration('chat.Delta')
    expect(decl?.status).toBe('unloaded')
    expect(decl?.fields).toEqual(['text'])

    const gw = new TypertGateway()
    const c1 = gw.openConnection('conn-1')
    expect(gw.acceptFrame('conn-1', c1.generation).reason).toBe('NOT_READY')
    expect(gw.sendReady('conn-1', c1.generation).accepted).toBe(true)
    expect(gw.acceptFrame('conn-1', c1.generation).accepted).toBe(true)

    const c2 = gw.openConnection('conn-1')
    expect(c2.generation).toBeGreaterThan(c1.generation)
    expect(gw.acceptFrame('conn-1', c1.generation).reason).toBe('STALE_GENERATION')
    expect(gw.sendReady('conn-1', c2.generation).accepted).toBe(true)
    expect(gw.acceptFrame('conn-1', c2.generation).accepted).toBe(true)
  })

  it('enforces SessionReferenceManager eviction law, SessionReadStateStore, and SlotRegistry cardinality', () => {
    const refs = new SessionReferenceManager()
    refs.retain('s1')
    refs.beginInflight('s1')
    expect(refs.tryEvict('s1')).toBe(false)
    refs.release('s1')
    expect(refs.tryEvict('s1')).toBe(false)
    refs.endInflight('s1')
    expect(refs.tryEvict('s1')).toBe(true)

    const reads = new SessionReadStateStore()
    expect(reads.markRead('s1', 'c1', 5)).toBe(5)
    expect(reads.markRead('s1', 'c1', 3)).toBe(5) // 单调推进
    expect(reads.unreadCount('s1', 'c1', 8)).toBe(3)

    const slots = new SlotRegistry()
    slots.defineSlot('header', 'single')
    slots.defineSlot('toolbar', 'multiple')
    slots.register('header', { id: 'h1', value: 'title' })
    expect(() => slots.register('header', { id: 'h2', value: 'dup' })).toThrow(/single/)
    slots.register('toolbar', { id: 't1', value: 'save' })
    slots.register('toolbar', { id: 't2', value: 'run' })
    expect(slots.getItems('toolbar')).toHaveLength(2)
  })
})
