/**
 * 示例 04：DeepSeek 线协议扩展、`dsh_plugin_packages` 与两阶段水位线事务
 * 运行命令：`pnpm stage9:ex4`
 */

import { asSessionId } from '../capstone/production-persistence.ts'
import {
  buildDeepSeekHarnessHeaders,
  DeepSeekLlmApiExtensionRegistry,
  PluginPackageInventoryContributor,
  ReplayStateGuard,
  SessionLogExtensionContributor,
} from '../capstone/wire-extensions.ts'

const registry = new DeepSeekLlmApiExtensionRegistry()
registry.register({
  name: 'metrics',
  headers: { 'x-deepseek-harness-trace-mode': 'compact' },
  bodyFields: ['dsh_custom_metrics'],
  contributeBody: () => ({ dsh_custom_metrics: { latencyBudgetMs: 1500 } }),
})

const sid = asSessionId('ex4-session')
const headers = buildDeepSeekHarnessHeaders({
  harnessVersion: '0.9.0',
  profile: 'default',
  userId: 'user-7',
  sessionId: sid,
  pluginHeaders: registry.collectPluginHeaders(),
})
console.log('1) 标准请求头:', headers)

const inventory = new PluginPackageInventoryContributor().contribute([
  { name: '@dsh/session', version: '1.0.0' },
  { name: '@dsh/boot' },
  { name: '@dsh/session', version: '1.0.0' },
])
console.log('2) 去重排序后的 dsh_plugin_packages:', inventory)

const body = registry.buildExtendedBody({ model: 'deepseek-chat', messages: [], ...inventory })
console.log('3) 扩展后的请求体:', body)

const logContrib = new SessionLogExtensionContributor()
const header = {
  kind: 'session/header' as const,
  sessionId: sid,
  formatVersion: 2 as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  inheritedEventCount: 0,
}
const prepared = logContrib.prepare(header, [
  { seq: 1, type: 'user/message', ts: 't1', data: { text: '你好' } },
  { seq: 2, type: 'user/message', ts: 't2', data: { text: '第二句' } },
])
console.log('4) 非 2xx (500) accept:', prepared.accept(500))
console.log('5) 2xx (200) accept:', prepared.accept(200))

const guard = new ReplayStateGuard()
const meta = { adapterId: 'deepseek-v3', replayState: { token: 'opaque' } }
console.log('6) 跨 provider 隔离:', guard.sanitizeForAdapter(meta, 'other-provider'))
