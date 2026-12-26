/**
 * Stage 11 · Capstone 综合测试套件
 * 覆盖：Stateful PTC、MCP Streamable HTTP、ACP 子进程桥、Vixie Cron、
 * ScheduleService、WebhookRuntime & GitHub HMAC、Typert RPC 网关、
 * SessionReference/ReadState、ui-slots 与独立双视图、Desktop IPC、DshLauncher/SDK。
 */

import { describe, it, expect, afterEach } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
  AcpSubprocessBridge,
} from './protocols-hub.ts'
import {
  parseCron,
  nextCronTime,
  ScheduleService,
  ScheduleConflictError,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from './automation-triggers.ts'
import {
  TypertRegistry,
  TypertGateway,
  createRemoteClient,
  SessionReferenceManager,
  SessionReadStateStore,
} from './typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  DesktopHostIpcCoordinator,
  DshLauncher,
  DshSdkClient,
  type RawSessionLogEntry,
} from './dsh-platform.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('Stage 11 Capstone · Protocols & Multi-Surface', () => {
  it('1. StatefulPtcRuntime isolates state by object identity and emits tool/ptc-dispatch audit trace', async () => {
    const rt = new StatefulPtcRuntime()
    const ownerA = { id: 'a' }
    const ownerB = { id: 'b' }
    cleanups.push(() => {
      rt.release(ownerA)
      rt.release(ownerB)
    })

    const r1 = await rt.run('state.total = await callTool("sum", { x: 2, y: 3 }); return state.total', {
      stateOwner: ownerA,
      programFormat: 'function-body',
      tools: {
        sum: (args) => {
          const { x, y } = args as { x: number; y: number }
          return x + y
        },
      },
    })
    expect(r1.value).toBe(5)
    expect(r1.sandbox).toEqual({ mode: 'vm-isolated', denied: false, enforcement: 'advisory' })
    expect(r1.auditTrace[0]?.type).toBe('tool/ptc-dispatch')

    const r2 = await rt.run('state.total + 10', { stateOwner: ownerA, programFormat: 'repl' })
    expect(r2.value).toBe(15)

    const r3 = await rt.run('return state.total ?? null', { stateOwner: ownerB, programFormat: 'scoped-repl' })
    expect(r3.value).toBeNull()

    expect(rt.release(ownerA)).toBe(true)
    expect(rt.hasState(ownerA)).toBe(false)
    expect(rt.activeOwnerCount).toBe(1)
  })

  it('2. StatefulPtcRuntime denies restricted host capabilities and supports script mode', async () => {
    const rt = new StatefulPtcRuntime()
    await expect(
      rt.run('process.exit(1)', { sandboxMode: 'restricted', programFormat: 'script' }),
    ).rejects.toThrow(/denied/i)

    const ok = await rt.run('21 * 2', { sandboxMode: 'restricted', programFormat: 'script' })
    expect(ok.value).toBe(42)
    expect(ok.sandbox.enforcement).toBe('enforced')
  })

  it('3. McpStreamableHttpServer & Client support JSON and SSE framing across tools/resources/prompts', async () => {
    const server = new McpStreamableHttpServer()
    server.registerTool({
      name: 'multiply',
      description: 'Multiply two numbers',
      handler: ({ a, b }) => Number(a) * Number(b),
    })
    server.registerResource({
      uri: 'dsh://spec/11',
      name: 'Spec 11',
      read: () => 'stage-11-ok',
    })
    server.registerPrompt({
      name: 'greet',
      description: 'Greeting prompt',
      render: ({ name }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: `Hello ${name}` } }],
      }),
    })

    const { url } = await server.start(0)
    cleanups.push(() => server.close())

    const client = new McpStreamableHttpClient(url)
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('multiply')

    const callSse = await client.callTool('multiply', { a: 6, b: 7 }, { preferSse: true })
    expect(callSse.structuredContent).toBe(42)

    const resources = await client.listResources()
    expect(resources.resources[0]?.uri).toBe('dsh://spec/11')
    const content = await client.readResource('dsh://spec/11', { preferSse: true })
    expect(content.contents[0]?.text).toBe('stage-11-ok')

    const prompts = await client.listPrompts()
    expect(prompts.prompts[0]?.name).toBe('greet')
    const rendered = await client.getPrompt('greet', { name: 'dsh' })
    expect(rendered.messages[0]?.content.text).toBe('Hello dsh')
  })

  it('4. AcpSubprocessBridge exchanges real NDJSON messages and disposes gracefully', async () => {
    const scriptPath = path.resolve(__dirname, 'sample-acp-agent.ts')
    const bridge = new AcpSubprocessBridge(scriptPath)
    cleanups.push(() => bridge.dispose().then(() => undefined))

    const notifications: string[] = []
    bridge.onNotification((n) => notifications.push(n.method))

    await bridge.start()
    const init = await bridge.request<{ agentInfo: { name: string } }>('initialize')
    expect(init.agentInfo.name).toBe('dsh-sample-acp-agent')

    const created = await bridge.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const res = await bridge.request<{ reply: string }>('session/prompt', {
      sessionId: created.sessionId,
      prompt: 'test-acp',
    })
    expect(res.reply).toContain('test-acp')
    expect(notifications).toContain('session/update')

    const exit = await bridge.dispose()
    expect(exit.forced).toBe(false)
    expect(bridge.isRunning).toBe(false)
  })

  it('5. Vixie Cron preserves dom/dow OR-when-both-restricted vs AND-when-wildcard and timezone', () => {
    const bothRestricted = parseCron('0 9 15 * 1')
    expect(bothRestricted.dom.wildcard).toBe(false)
    expect(bothRestricted.dow.wildcard).toBe(false)

    // 2026-01-05 是周一（满足 dow=1，不满足 dom=15），OR 语义下应命中
    const nextOr = nextCronTime('0 9 15 * 1', new Date('2026-01-04T00:00:00Z'), 'UTC')
    expect(nextOr.toISOString()).toBe('2026-01-05T09:00:00.000Z')

    // dom 为通配符时按 AND 匹配，且尊重 Asia/Shanghai (UTC+8)
    const nextTz = nextCronTime('0 9 * * *', new Date('2026-01-05T00:30:00Z'), 'Asia/Shanghai')
    expect(nextTz.toISOString()).toBe('2026-01-05T01:00:00.000Z')
  })

  it('6. ScheduleService enforces optimistic concurrency, catch-up-latest-only, bounded history, and persistence', async () => {
    const tmpFile = path.join(os.tmpdir(), `dsh-sched-${Date.now()}.json`)
    cleanups.push(() => fs.rmSync(tmpFile, { force: true }))

    let clock = 1_000_000
    const service = new ScheduleService({
      persistPath: tmpFile,
      minDeliveryIntervalMs: 1000,
      maxHistorySize: 2,
      now: () => clock,
    })
    cleanups.push(() => service.dispose())

    const job = service.create({
      name: 'heartbeat',
      timing: { kind: 'every', intervalMs: 5000 },
      target: 'new_once',
    })

    // 乐观并发冲突
    expect(() => service.update(job.id, job.updatedAt - 1, { name: 'stale' })).toThrow(
      ScheduleConflictError,
    )

    // 推进 25s，错过多次触发但只补最新一次
    clock += 25_000
    const delivered = await service.runDue(clock)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.missedCount).toBeGreaterThanOrEqual(3)

    // 从持久化文件恢复
    const reloaded = new ScheduleService({ persistPath: tmpFile, now: () => clock })
    cleanups.push(() => reloaded.dispose())
    expect(reloaded.get(job.id)?.name).toBe('heartbeat')
  })

  it('7. WebhookRuntime isolates failing rules, freezes deliveries, and drains on disposer', async () => {
    const runtime = new WebhookRuntime()
    let goodRan = false
    let drained = false

    const d1 = runtime.register({
      id: 'failing-rule',
      handler: () => {
        throw new Error('boom')
      },
    })
    const d2 = runtime.register({
      id: 'good-rule',
      handler: async (delivery, signal) => {
        expect(Object.isFrozen(delivery)).toBe(true)
        goodRan = true
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 40)
          signal.addEventListener('abort', () => {
            clearTimeout(t)
            drained = true
            resolve()
          })
        })
      },
    })

    runtime.dispatch({
      id: 'del-1',
      provider: 'github',
      event: 'push',
      receivedAt: Date.now(),
      headers: {},
      payload: { ok: true },
    })

    await d2()
    await d1()
    expect(goodRan).toBe(true)
    expect(drained).toBe(true)
    expect(runtime.getErrors()).toHaveLength(1)
  })

  it('8. GitHubWebhookAdapter validates X-Hub-Signature-256 on raw bytes before JSON parse and returns 202', async () => {
    const runtime = new WebhookRuntime()
    const seen: unknown[] = []
    const disposeRule = runtime.register({
      id: 'gh-listener',
      provider: 'github',
      event: 'issues',
      handler: (d) => {
        seen.push(d.payload)
      },
    })
    const adapter = new GitHubWebhookAdapter({ secret: 'top-secret', runtime })
    const { url } = await adapter.start(0)
    cleanups.push(async () => {
      await disposeRule()
      await adapter.close()
    })

    // 即使 body 不是合法 JSON，错误签名也必须先返回 401
    const badRes = await fetch(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-event': 'issues' },
      body: 'not-json{',
    })
    expect(badRes.status).toBe(401)

    // 合法签名返回 202 并异步触发规则
    const body = Buffer.from(JSON.stringify({ action: 'opened' }))
    const validSig = `sha256=${crypto.createHmac('sha256', 'top-secret').update(body).digest('hex')}`
    const okRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-hub-signature-256': validSig,
      },
      body,
    })
    expect(okRes.status).toBe(202)
    await new Promise((r) => setTimeout(r, 30))
    expect(seen).toEqual([{ action: 'opened' }])
  })

  it('9. TypertRegistry retains lookup wire declarations after resolver unloads & Gateway handles reconnects', async () => {
    const registry = new TypertRegistry()
    registry.declareLookup({ name: 'session', wireKey: 'session_id' })
    const unloadResolver = registry.registerResolver('session', () => ({ id: 's-1' }))
    expect(registry.resolveLookup('session')).toEqual({ id: 's-1' })
    unloadResolver()
    expect(registry.hasResolver('session')).toBe(false)
    expect(registry.hasDeclaration('session')).toBe(true)

    const gateway = new TypertGateway(registry)
    gateway.registry.registerInvocation({
      name: 'echo',
      mode: 'unary',
      validateArgs: (v): v is { msg: string } =>
        typeof v === 'object' && v !== null && typeof (v as { msg?: unknown }).msg === 'string',
      handler: async ({ msg }) => msg.toUpperCase(),
    })

    const client = createRemoteClient(gateway)
    cleanups.push(() => client.dispose())

    expect(client.readyFrames[0]?.type).toBe('ready')
    expect(client.generation).toBe(1)
    expect(await client.invoke<{ msg: string }, string>('echo', { msg: 'hi' })).toBe('HI')
    await expect(client.invoke('echo', { bad: 1 })).rejects.toThrow(/Invalid arguments/i)

    const stream = client.openStream<string>('logs')
    client.reconnect()
    expect(client.generation).toBe(2)
    expect(client.reopenedStreams).toContain(stream.streamId)
    stream.close()
  })

  it('10. SessionReferenceManager enforces refCount === 0 && inflight === 0 and ReadStateStore emits baseline then changed', () => {
    const refs = new SessionReferenceManager()
    const rel = refs.acquire('s1')
    const end = refs.beginInflight('s1')

    expect(refs.evictIdle()).toEqual([])
    rel()
    // inflight 仍大于 0，绝不能驱逐
    expect(refs.evictIdle()).toEqual([])
    end()
    expect(refs.evictIdle()).toEqual(['s1'])

    const store = new SessionReadStateStore()
    const frames: string[] = []
    const unsub = store.follow((f) => frames.push(f.type))
    cleanups.push(unsub)

    store.recordTurnCompleted('s1', 2)
    expect(store.isUnread('s1')).toBe(true)
    store.mark('s1', 'read')
    expect(store.isUnread('s1')).toBe(false)
    store.mark('s1', 'unread')
    expect(store.isUnread('s1')).toBe(true)
    store.recordFailed('s1', true)
    store.mark('s1', 'acknowledge')
    expect(store.get('s1').failed).toBe(false)

    expect(frames[0]).toBe('baseline')
    expect(frames.slice(1).every((t) => t === 'changed')).toBe(true)
  })

  it('11. SlotRegistry enforces ownership, cardinality, priority and dual views share no display model', () => {
    const slots = new SlotRegistry()
    slots.declareSlot({ slotId: 'composer.right', ownerPlugin: 'core', cardinality: 'single', scope: 'session' })
    slots.contribute({ id: 'low', slotId: 'composer.right', ownerPlugin: 'p1', priority: 1, value: 'Low' })
    slots.contribute({ id: 'high', slotId: 'composer.right', ownerPlugin: 'p2', priority: 10, value: 'High' })

    const resolved = slots.resolve<string>('composer.right', 'session')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.value).toBe('High')

    expect(() =>
      slots.declareSlot({ slotId: 'composer.right', ownerPlugin: 'intruder', cardinality: 'multiple', scope: 'session' }),
    ).toThrow(/already declared/i)

    const entries: RawSessionLogEntry[] = [
      { id: '1', type: 'user', text: 'Run check', timestamp: 100 },
      { id: '2', type: 'tool_call', toolName: 'test', input: {}, durationMs: 50, timestamp: 110 },
      { id: '3', type: 'tool_result', toolName: 'test', output: { pass: true }, durationMs: 10, timestamp: 120 },
      { id: '4', type: 'assistant', text: 'All green', timestamp: 130 },
    ]
    const chat = buildChatView(entries)
    const traj = buildTrajectoryView(entries)
    expect(chat.surface).toBe('ui-chat')
    expect(traj.surface).toBe('ui-trajectory')
    expect(chat.bubbles).toHaveLength(2)
    expect(traj.steps).toHaveLength(4)
    expect(chat as unknown).not.toBe(traj as unknown)
  })

  it('12. DesktopHostIpcCoordinator, DshLauncher Web Studio & DshSdkClient work end-to-end', async () => {
    const desktop = new DesktopHostIpcCoordinator()
    const launcher = new DshLauncher({
      profile: 'web',
      patches: [{ model: 'deepseek-reasoner' }],
      patchLabels: ['override.json'],
    })
    const sdk = new DshSdkClient({ profile: 'sdk-minimal' })
    cleanups.push(async () => {
      await sdk.dispose()
      await launcher.dispose()
      await desktop.shutdown()
    })

    const boot = await desktop.boot({ DSH_DESKTOP: '1' })
    expect(boot.port).toBeGreaterThan(0)
    expect(desktop.messages.map((m) => m.type)).toEqual(['boot-inject', 'ready'])

    const dumped = launcher.dumpConfig()
    expect(dumped.model).toBe('deepseek-reasoner')
    expect(dumped.patchesApplied).toEqual(['override.json'])

    const web = await launcher.startWebServer(0)
    const html = await (await fetch(web.url)).text()
    expect(html).toContain('ui-chat')
    expect(html).toContain('ui-trajectory')

    const sdkCfg = sdk.connect()
    expect(sdkCfg.profile).toBe('sdk-minimal')
    expect(sdk.isConnected).toBe(true)
  })
})
