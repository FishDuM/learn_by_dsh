/**
 * 阶段 9 Capstone 综合单元测试（14 个测试用例）
 * 覆盖 YAML 解析、Profile 合成、插件导出解包、HMR 协调、压缩代际持久化、单写锁、
 * 撕裂尾恢复、静态迁移链、同步折叠投影、缓存命中、线协议扩展、2PC 水位线与 replayState 隔离。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  composeProfileConfig,
  createShadowVsExplicitDemo,
  DeepSeekLlmApiExtensionRegistry,
  deriveMessagesFromProductionEvents,
  dumpComposedConfig,
  generationFileName,
  parseYaml,
  PluginPackageInventoryContributor,
  ProductionSessionStore,
  ProfileReconciler,
  ReplayStateGuard,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionLogExtensionContributor,
  SessionProjectionCache,
  SessionProjectionRegistry,
  SessionReadOnlyError,
  unwrapPluginExports,
  YamlParseError,
} from './production-kernel.ts'

describe('Stage 9: Boot, Storage & Wire Extensions', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // 1. YAML 解析器基本特性
  it('parseYaml 支持嵌套对象、数组、引号字符串、标量、注释与多行字面量块 |', () => {
    const raw = `
# 顶层注释
name: "deepseek-harness"
enabled: true
retries: 3
ratio: 0.75
empty: null
tags:
  - alpha
  - 'beta''s'
prompt: |
  第一行内容
  第二行内容
`
    const parsed = parseYaml(raw) as Record<string, unknown>
    expect(parsed['name']).toBe('deepseek-harness')
    expect(parsed['enabled']).toBe(true)
    expect(parsed['retries']).toBe(3)
    expect(parsed['ratio']).toBe(0.75)
    expect(parsed['empty']).toBeNull()
    expect(parsed['tags']).toEqual(['alpha', "beta's"])
    expect(parsed['prompt']).toBe('第一行内容\n第二行内容\n')
  })

  // 2. YAML 错误定位
  it('parseYaml 对 Tab 缩进和未闭合引号抛出带行号的 YamlParseError', () => {
    expect(() => parseYaml('a: 1\n\tb: 2')).toThrow(YamlParseError)
    try {
      parseYaml('a: 1\nname: "unterminated')
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(YamlParseError)
      expect((err as YamlParseError).line).toBe(2)
    }
  })

  // 3. 分层配置合成与 dump
  it('composeProfileConfig 按 bundle -> profile -> cordis.yml -> cordis.patch.yml 顺序合成并支持 dump', () => {
    const composed = composeProfileConfig({
      profile: {
        name: 'prod',
        bundles: ['core'],
        settings: { model: 'deepseek-chat', temp: 0.5 },
      },
      bundles: [
        {
          name: 'core',
          defaults: { maxTokens: 2048, temp: 0.2 },
          plugins: [{ name: 'logger', enabled: true, config: { level: 'info' } }],
        },
      ],
      cordisYaml: `
settings:
  stream: true
plugins:
  - name: logger
    config:
      level: warn
`,
      patchYaml: `
settings:
  temp: 0.1
`,
    })
    expect(composed.settings).toEqual({ maxTokens: 2048, temp: 0.1, model: 'deepseek-chat', stream: true })
    expect(composed.plugins[0]?.config).toEqual({ level: 'warn' })
    expect(composed.traces.map((t) => t.layer)).toEqual(['bundle', 'profile', 'cordis.yml', 'cordis.patch.yml'])
    expect(JSON.parse(dumpComposedConfig(composed)).profile).toBe('prod')
  })

  // 4. 插件导出解包与影子 Proxy 对比
  it('unwrapPluginExports 兼容 default 对象、命名 apply 与 class Service；影子代理记录访问轨迹', () => {
    const ctx = new MiniContext('test')
    const defaultMod = unwrapPluginExports({ default: { name: 'p1', apply: (c: MiniContext) => c.provide('s1', 1) } })
    const namedMod = unwrapPluginExports({ name: 'p2', apply: (c: MiniContext) => c.provide('s2', 2) })
    class DemoSvc {
      static serviceKey = 'demoSvc'
      value = 42
    }
    const classMod = unwrapPluginExports(DemoSvc)

    ctx.plugin(defaultMod)
    ctx.plugin(namedMod)
    ctx.plugin(classMod)

    const bag = ctx as unknown as Record<string, unknown>
    expect(bag['s1']).toBe(1)
    expect(bag['s2']).toBe(2)
    expect((bag['demoSvc'] as { value: number }).value).toBe(42)

    const demo = createShadowVsExplicitDemo(ctx, 's1')
    expect(demo.explicitValue).toBe(1)
    expect(demo.shadowValue).toBe(1)
    expect(demo.trace.map((t) => t.via)).toEqual(['explicit-get', 'shadow-proxy'])
  })

  // 5. HMR ProfileReconciler
  it('ProfileReconciler 正确报告 host-module、unmanaged-plugin、module-comparison 与 package-moved', () => {
    const hostFile = path.join(tmpDir, 'host.ts')
    const unmanagedFile = path.join(tmpDir, 'unmanaged.ts')
    const managedFile = path.join(tmpDir, 'managed.ts')
    fs.writeFileSync(hostFile, 'v1')
    fs.writeFileSync(unmanagedFile, 'v1')
    fs.writeFileSync(managedFile, 'v1')

    const rec = new ProfileReconciler({
      modules: [
        { url: hostFile, isHostModule: true },
        { url: unmanagedFile, managed: false },
        { url: managedFile, managed: true, exportVersion: '1' },
      ],
      packageRootSnapshot: { '@dsh/a': '/old/a' },
    })

    fs.writeFileSync(hostFile, 'v2')
    fs.writeFileSync(unmanagedFile, 'v2')
    fs.writeFileSync(managedFile, 'v2')

    const res1 = rec.reconcile({
      nextModules: [{ url: managedFile, managed: true, exportVersion: '2' }],
    })
    expect(res1.pending).toEqual([
      { url: hostFile, reason: 'host-module' },
      { url: unmanagedFile, reason: 'unmanaged-plugin' },
      { url: managedFile, reason: 'module-comparison' },
    ])
    expect(res1.restartReason).toBe('module-comparison')

    const res2 = rec.reconcile({ nextPackageRoots: { '@dsh/a': '/new/a' } })
    expect(res2.restartReason).toBe('package-moved')
  })

  // 6. 单写锁与只读/关闭守卫
  it('ProductionSessionStore 强制执行单写租约、只读守卫与关闭守卫', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('lock-test')
    const w1 = await store.open(sid, { access: 'write', createIfMissing: true })
    await expect(store.open(sid, { access: 'write' })).rejects.toBeInstanceOf(SessionAlreadyOwnedError)

    const r1 = await store.open(sid, { access: 'read' })
    await expect(r1.append([{ type: 'user/message', data: { text: 'no' } }])).rejects.toBeInstanceOf(SessionReadOnlyError)
    await r1.close()

    await w1.close()
    await expect(w1.read()).rejects.toBeInstanceOf(SessionHandleClosedError)
    await expect(w1.flush()).rejects.toBeInstanceOf(SessionHandleClosedError)

    // 关闭后允许重新获取写锁
    await using w2 = await store.open(sid, { access: 'write' })
    expect(w2.access).toBe('write')
  })

  // 7. 静态迁移链 v0 -> v1 -> v2 与源文件保护
  it('读打开在内存中迁移 v0 不写盘；写打开在原文件旁独占发布 v2 且不动源文件', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('mig-test')
    const v0Path = store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 },
      [{ type: 'msg', text: 'hello from v0' }],
    )
    const beforeContent = fs.readFileSync(v0Path)

    // 只读打开不产生 v2 文件
    const reader = await store.open(sid, { access: 'read' })
    const readEvents = await reader.read()
    expect(readEvents[0]?.type).toBe('user/message')
    expect(store.inspectGenerations(sid).map((g) => g.version)).toEqual([0])
    await reader.close()

    // 写入打开在旁边发布 v2，且 v0 字节完全未变
    const writer = await store.open(sid, { access: 'write' })
    await writer.close()
    expect(store.inspectGenerations(sid).map((g) => g.version)).toEqual([2, 0])
    expect(fs.readFileSync(v0Path).equals(beforeContent)).toBe(true)
  })

  // 8. 仅头部 stat / list 与不支持版本报错
  it('stat(id) 与 list() 返回不透明 revision；遇到 v99 抛出 SessionFormatUnsupportedError', () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('stat-test')
    store.seedLegacyGeneration(
      sid,
      2,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'T1' },
      [],
    )
    const st = store.stat(sid)
    expect(st?.header.title).toBe('T1')
    expect(st?.revision).toHaveLength(24)
    expect(store.list().map((x) => x.id)).toEqual([sid])

    const badDir = path.join(tmpDir, 'future-session')
    fs.mkdirSync(badDir, { recursive: true })
    const badHeader = { kind: 'session/header', sessionId: 'future-session', formatVersion: 99, createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 }
    fs.writeFileSync(path.join(badDir, generationFileName(2)), zlib.gzipSync(Buffer.from(JSON.stringify(badHeader) + '\n')))
    expect(() => store.stat(asSessionId('future-session'))).toThrow(SessionFormatUnsupportedError)
  })

  // 9. 撕裂尾恢复与 assistant/attempt 过滤
  it('撕裂尾恢复保留连续有效前缀；assistant/attempt 仅留日志不进入 deriveMessages()', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('torn-tail')
    const dir = store.sessionDir(sid)
    fs.mkdirSync(dir, { recursive: true })
    const header = { kind: 'session/header', sessionId: sid, formatVersion: 2, createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 }
    const ev1 = { seq: 1, type: 'user/message', ts: '2026-01-01T00:00:01.000Z', data: { text: 'good1' } }
    const ev2 = { seq: 2, type: 'assistant/attempt', ts: '2026-01-01T00:00:02.000Z', data: { attemptIndex: 1, provider: 'ds', model: 'm', errorMessage: 'err', durationMs: 10 } }
    const brokenLine = '{"seq": 3, "type": "user/message", "broken'
    const payload = [JSON.stringify(header), JSON.stringify(ev1), JSON.stringify(ev2), brokenLine].join('\n')
    fs.writeFileSync(path.join(dir, generationFileName(2)), zlib.gzipSync(Buffer.from(payload)))

    await using handle = await store.open(sid, { access: 'read' })
    const events = await handle.read()
    expect(events).toHaveLength(2)
    expect(deriveMessagesFromProductionEvents(events)).toHaveLength(1)
  })

  // 10. flush 失败重试不丢缓冲
  it('写后批处理 flush 失败时显式抛错并保留失败缓冲，重试后成功落盘', async () => {
    let shouldFail = true
    const store = new ProductionSessionStore({
      baseDir: tmpDir,
      batchWindowMs: 5000,
      beforeDiskWrite: () => {
        if (shouldFail) throw new Error('disk temporarily full')
      },
    })
    const sid = asSessionId('flush-retry')
    shouldFail = false
    const handle = await store.open(sid, { access: 'write', createIfMissing: true })
    shouldFail = true
    await handle.append([{ type: 'user/message', data: { text: 'precious' } }])
    await expect(handle.flush()).rejects.toThrow('disk temporarily full')
    shouldFail = false
    await handle.flush()
    expect((await handle.read()).map((e) => e.seq)).toEqual([1])
    await handle.close()
  })

  // 11. SessionProjectionRegistry: Object.is 去重、故障隔离与 dispose 后 reader 可读
  it('SessionProjectionRegistry 执行 Object.is 去重、单单元异常隔离与注销后 reader 保留快照', () => {
    const reg = new SessionProjectionRegistry()
    const notifications: string[] = []
    reg.onChange((key, _sid, seq) => notifications.push(`${key}@${seq}`))

    const counter = reg.register({
      key: 'userCount',
      stateVersion: 1,
      wire: { view: 'summary', summary: true },
      init: () => ({ count: 0 }),
      apply: (state, ev) => (ev.type === 'user/message' ? { count: state.count + 1 } : state),
    })

    reg.register({
      key: 'detailOnly',
      stateVersion: 1,
      wire: { view: 'detail', summary: false },
      init: () => 0,
      apply: (state, ev) => {
        if (ev.seq === 2) throw new Error('boom at seq 2')
        return state + 1
      },
    })

    expect(reg.summaryKeys()).toEqual(['userCount'])

    const session = {
      header: {
        kind: 'session/header' as const,
        sessionId: asSessionId('proj-1'),
        formatVersion: 2 as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        inheritedEventCount: 0,
      },
      inheritedEventCount: 0,
      events: [
        { seq: 1, type: 'user/message' as const, ts: 't1', data: { text: 'hi' } },
        { seq: 2, type: 'developer/message' as const, ts: 't2', data: { change: 'tool-addition' as const, toolName: 'ls' } },
      ],
    }

    const snap = reg.getProjections(session)
    expect(snap.values['userCount']).toEqual({ count: 1 })
    expect(snap.meta['detailOnly']?.error).toBe(true)
    expect(snap.meta['detailOnly']?.asOfSeq).toBe(1)
    // userCount 在 seq 2 返回相同引用，未触发二次通知
    expect(notifications).toEqual(['userCount@1', 'detailOnly@1'])

    const reader = counter.readerFor(session)
    counter.dispose()
    expect(reader.read()).toEqual({ count: 1 })
  })

  // 12. SessionProjectionCache 显式 hit | unknown
  it('SessionProjectionCache 返回显式 hit/unknown 并支持 acceptLowerFormatVersion', () => {
    const reg = new SessionProjectionRegistry()
    reg.register({
      key: 'title',
      stateVersion: 1,
      init: () => '',
      apply: (s) => s,
    })
    const cache = new SessionProjectionCache(reg)
    const v1Header = {
      kind: 'session/header' as const,
      sessionId: asSessionId('cache-1'),
      formatVersion: 1 as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      inheritedEventCount: 0,
      projectionCache: { title: { stateVersion: 1, asOfSeq: 2, value: 'Hello' } },
    }
    expect(cache.getProjectionsFromCache(v1Header).status).toBe('unknown')
    const hit = cache.getProjectionsFromCache(v1Header, ['title'], { acceptLowerFormatVersion: true })
    expect(hit.status).toBe('hit')
    if (hit.status === 'hit') expect(hit.values['title']).toBe('Hello')
  })

  // 13. DeepSeek 线协议扩展校验与插件清单确定性排序
  it('DeepSeekLlmApiExtensionRegistry 校验保留头与 dsh_* 前缀；PluginPackageInventoryContributor 去重排序', () => {
    const reg = new DeepSeekLlmApiExtensionRegistry()
    expect(() =>
      reg.register({ name: 'bad-header', headers: { 'x-custom': '1' } }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'reserved-header', headers: { 'x-deepseek-harness-user-id': 'spoof' } }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'collision', bodyFields: ['messages'] }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'bad-prefix', bodyFields: ['foo_bar'] }),
    ).toThrow()

    const headers = buildDeepSeekHarnessHeaders({
      harnessVersion: '1.2.3',
      profile: 'my profile',
      userId: 'u1',
      sessionId: asSessionId('s1'),
      sessionType: 'subagent',
      subagentParentSessionId: asSessionId('p1'),
    })
    expect(headers['user-agent']).toBe('deepseek-harness/1.2.3 dsh-profile/my%20profile')
    expect(headers['x-deepseek-harness-subagent-parent-session-id']).toBe('p1')

    const inv = new PluginPackageInventoryContributor().contribute([
      { name: 'b', version: '2.0.0' },
      { name: 'a', version: '1.0.0' },
      { name: 'a', version: '1.0.0' },
      { name: 'a' },
    ])
    expect(inv.dsh_plugin_packages).toEqual([
      { name: 'a' },
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '2.0.0' },
    ])
  })

  // 14. dsh_session_log 两阶段水位线事务 + 分叉隔离 + replayState 隔离
  it('SessionLogExtensionContributor 忽略外部 sessionId 水位线，非 2xx 不推进；ReplayStateGuard 跨 provider 剥离', () => {
    const contributor = new SessionLogExtensionContributor()
    const ownId = asSessionId('child-session')
    const foreignId = asSessionId('parent-session')
    const header = {
      kind: 'session/header' as const,
      sessionId: ownId,
      formatVersion: 2 as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      parentSessionId: foreignId,
      inheritedEventCount: 1,
    }
    const events = [
      {
        seq: 1,
        type: 'session-log-deepseek/delivery-accepted' as const,
        ts: 't1',
        data: { target: 'deepseek-session-log' as const, sessionId: foreignId, acceptedThroughSeq: 99, acceptedAt: 't1' },
      },
      { seq: 2, type: 'user/message' as const, ts: 't2', data: { text: '你好世界' } },
      { seq: 3, type: 'user/message' as const, ts: 't3', data: { text: '第二条消息' } },
    ]

    const prepared = contributor.prepare(header, events)
    expect(prepared.payload.events.map((e) => e.seq)).toEqual([2, 3])
    expect(prepared.accept(503)).toBeNull()
    const accepted = prepared.accept(200)
    expect(accepted?.type).toBe('session-log-deepseek/delivery-accepted')
    expect(accepted?.data.acceptedThroughSeq).toBe(3)

    const guard = new ReplayStateGuard()
    const meta = { adapterId: 'deepseek-v3', replayState: { signature: 'sig-123' } }
    expect(guard.sanitizeForAdapter(meta, 'deepseek-v3')?.replayState).toEqual({ signature: 'sig-123' })
    expect(guard.sanitizeForAdapter(meta, 'anthropic-claude')?.replayState).toBeUndefined()
  })
})
