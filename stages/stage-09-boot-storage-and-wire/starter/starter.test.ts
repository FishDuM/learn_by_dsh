/**
 * 阶段 9 Starter TDD 测试套件（6 个核心契约测试）
 * 完成 `starter/` 下 4 个模块的 TODO 实现后，运行 `pnpm test:starter` 验证全部通过。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeProfileConfig, parseYaml } from './config-loader.ts'
import { asSessionId, generationFileName, ProductionSessionStore } from './production-persistence.ts'
import { SessionProjectionCache, SessionProjectionRegistry } from './session-projections.ts'
import {
  buildDeepSeekHarnessHeaders,
  DeepSeekLlmApiExtensionRegistry,
  PluginPackageInventoryContributor,
  ReplayStateGuard,
} from './wire-extensions.ts'

describe('Stage 9 Starter TDD', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-starter-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('1. parseYaml 解析嵌套对象与数组', () => {
    const out = parseYaml('name: demo\nitems:\n  - a\n  - b\n') as Record<string, unknown>
    expect(out['name']).toBe('demo')
    expect(out['items']).toEqual(['a', 'b'])
  })

  it('2. composeProfileConfig 分层合并 patch 覆盖 profile', () => {
    const cfg = composeProfileConfig({
      profile: { name: 'dev', settings: { temp: 0.7 } },
      patchYaml: 'settings:\n  temp: 0.2\n',
    })
    expect(cfg.settings['temp']).toBe(0.2)
  })

  it('3. generationFileName 映射 v0/v1/v2 文件名', () => {
    expect(generationFileName(0)).toBe('session.jsonl.gz')
    expect(generationFileName(1)).toBe('session.v1.jsonl.gz')
    expect(generationFileName(2)).toBe('session.v2.jsonl.gz')
  })

  it('4. ProductionSessionStore 打开并读取空会话', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const handle = await store.open(asSessionId('s1'), { access: 'write', createIfMissing: true })
    expect(await handle.read()).toEqual([])
    await handle.close()
  })

  it('5. SessionProjectionRegistry & Cache 基础契约', () => {
    const reg = new SessionProjectionRegistry()
    reg.register({
      key: 'count',
      stateVersion: 1,
      init: () => 0,
      apply: (s) => s + 1,
    })
    const cache = new SessionProjectionCache(reg)
    expect(reg.summaryKeys()).toContain('count')
    expect(
      cache.getProjectionsFromCache({
        kind: 'session/header',
        sessionId: asSessionId('c1'),
        formatVersion: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        inheritedEventCount: 0,
      }).status,
    ).toBe('unknown')
  })

  it('6. DeepSeek 线协议头、包清单去重与 replayState 隔离', () => {
    const reg = new DeepSeekLlmApiExtensionRegistry()
    expect(() => reg.register({ name: 'bad', bodyFields: ['messages'] })).toThrow()
    const headers = buildDeepSeekHarnessHeaders({
      harnessVersion: '1.0.0',
      profile: 'default',
      userId: 'u1',
      sessionId: asSessionId('s1'),
    })
    expect(headers['user-agent']).toContain('deepseek-harness/1.0.0')
    expect(
      new PluginPackageInventoryContributor().contribute([
        { name: 'a', version: '1.0.0' },
        { name: 'a' },
      ]).dsh_plugin_packages[0],
    ).toEqual({ name: 'a' })
    expect(
      new ReplayStateGuard().sanitizeForAdapter({ adapterId: 'p1', replayState: { x: 1 } }, 'p2')?.replayState,
    ).toBeUndefined()
  })
})
