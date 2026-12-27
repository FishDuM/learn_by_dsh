/**
 * 阶段 9 Capstone 综合演示：启动配置 + 压缩代际存储 + 同步投影 + 线协议两阶段事务
 * 运行命令：`pnpm stage9:capstone`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  createProductionKernel,
  createShadowVsExplicitDemo,
  deriveMessagesFromProductionEvents,
  ProfileReconciler,
} from './production-kernel.ts'

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage9-demo-'))
  try {
    console.log('=== 阶段 9 生产级内核全链路演示 ===\n')

    // 1. 声明式配置合成（bundle -> profile -> cordis.yml -> cordis.patch.yml）
    const kernel = createProductionKernel({
      storageDir: tmpDir,
      configInput: {
        profile: {
          name: 'studio-prod',
          version: '2.0.0',
          bundles: ['base-agent'],
          settings: { model: 'deepseek-chat', temperature: 0.7 },
        },
        bundles: [
          {
            name: 'base-agent',
            defaults: { maxTokens: 4096, temperature: 0.2 },
            plugins: [{ name: 'logger', enabled: true, config: { level: 'info' } }],
          },
        ],
        cordisYaml: `
# 主配置层
settings:
  stream: true
plugins:
  - name: logger
    config:
      level: debug
`,
        patchYaml: `
# 本地覆盖补丁
settings:
  temperature: 0.3
`,
      },
    })

    console.log('1) 合成配置 (traces):', kernel.config.traces.map((t) => `${t.layer}:${t.source}`).join(' -> '))
    console.log('   最终 settings:', JSON.stringify(kernel.config.settings))

    // 2. 显式 ctx.get 与可追踪影子 Proxy 对比
    const shadowDemo = createShadowVsExplicitDemo(kernel.ctx, 'sessionProjections')
    console.log('2) 显式/影子读取对比:', shadowDemo.summary)

    // 3. 文件驱动 HMR 协调器演示
    const modPath = path.join(tmpDir, 'plugin-a.ts')
    fs.writeFileSync(modPath, 'export const version = 1;\n')
    const reconciler = new ProfileReconciler({
      modules: [{ url: modPath, managed: true, exportVersion: 'v1' }],
    })
    fs.writeFileSync(modPath, 'export const version = 2;\n')
    const recResult = reconciler.reconcile({
      nextModules: [{ url: modPath, managed: true, exportVersion: 'v2' }],
    })
    console.log('3) HMR 协调结果:', JSON.stringify(recResult))

    // 4. 压缩代际持久化 + 迁移 + 排除 log-only 事件
    const sid = asSessionId('demo-session-01')
    kernel.store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: '迁移前 v0 会话' },
      [{ type: 'msg', text: '你好，这是一条 v0 历史消息' }],
    )
    console.log('4) 迁移前代际文件:', kernel.store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))

    const handle = await kernel.store.open(sid, { access: 'write' })
    await handle.append([
      { type: 'developer/message', data: { change: 'tool-addition', toolName: 'read_file' } },
      {
        type: 'assistant/attempt',
        data: { attemptIndex: 1, provider: 'deepseek', model: 'deepseek-chat', errorMessage: '429', durationMs: 120 },
      },
      {
        type: 'assistant/message',
        data: {
          provider: 'deepseek',
          model: 'deepseek-chat',
          content: [{ type: 'text', text: '已成功读取 v0 并迁移到 v2！' }],
          stream: [{ offsetMs: 15, kind: 'text', delta: '已成功' }],
        },
      },
    ])
    await handle.flush()
    const allEvents = await handle.read()
    console.log('   迁移后并存代际文件:', kernel.store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    console.log(
      `   事件总数=${allEvents.length}，模型可见消息数=${deriveMessagesFromProductionEvents(allEvents).length} (已排除 assistant/attempt)`,
    )

    // 5. 同步折叠投影与缓存
    const msgCountHandle = kernel.sessionProjections.register({
      key: 'messageCount',
      stateVersion: 1,
      wire: { view: 'summary', summary: true },
      init: () => 0,
      apply: (state, ev) => (ev.type === 'user/message' || ev.type === 'assistant/message' ? state + 1 : state),
    })
    const snap = kernel.sessionProjections.getProjections({
      header: handle.header,
      inheritedEventCount: handle.inheritedEventCount,
      events: allEvents,
    })
    console.log('5) 投影快照:', JSON.stringify(snap))
    msgCountHandle.dispose()

    // 6. DeepSeek 线协议扩展与两阶段水位线事务
    const headers = buildDeepSeekHarnessHeaders({
      harnessVersion: '0.9.0',
      profile: kernel.config.profile,
      userId: 'user-42',
      sessionId: sid,
    })
    const pkgField = kernel.packageInventory.contribute([
      { name: '@dsh/core', version: '1.0.0' },
      { name: '@dsh/core', version: '1.0.0' },
      { name: '@dsh/core' },
    ])
    const prepared = kernel.sessionLogExtension.prepare(handle.header, allEvents)
    const watermark = prepared.accept(200)
    console.log('6) 线协议 user-agent:', headers['user-agent'])
    console.log('   dsh_plugin_packages:', JSON.stringify(pkgField.dsh_plugin_packages))
    console.log('   2PC accept(200) 水位线:', watermark ? watermark.data.acceptedThroughSeq : 'none')

    await handle.close()
    console.log('\n=== 演示完成（全部临时文件将在 finally 清理）===')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
