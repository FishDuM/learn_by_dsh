/**
 * 示例 01：声明式 YAML 解析、Profile/Bundle/Patch 分层合成与 HMR 协调器
 * 运行命令：`pnpm stage9:ex1`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  composeProfileConfig,
  createShadowVsExplicitDemo,
  dumpComposedConfig,
  parseYaml,
  ProfileReconciler,
  unwrapPluginExports,
} from '../capstone/config-loader.ts'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-ex1-'))
try {
  // 1. 解析包含注释、引号、数组和多行块的 YAML
  const rawYaml = `
# 应用配置示例
name: "demo-agent"
settings:
  model: deepseek-chat
  temperature: 0.4
  prompt: |
    你是一个严谨的工程助手。
    回答请保持简洁清晰。
plugins:
  - name: logger
    config:
      level: debug
`
  console.log('1) parseYaml 结果:', JSON.stringify(parseYaml(rawYaml), null, 2))

  // 2. 四层配置合成：bundle -> profile -> cordis.yml -> cordis.patch.yml
  const composed = composeProfileConfig({
    profile: { name: 'dev', bundles: ['core'], settings: { temperature: 0.6 } },
    bundles: [{ name: 'core', defaults: { maxTokens: 4096, temperature: 0.2 } }],
    cordisYaml: rawYaml,
    patchYaml: 'settings:\n  temperature: 0.1\n',
  })
  console.log('\n2) 合成后配置 (--dump-config):\n', dumpComposedConfig(composed))

  // 3. 插件导出解包与影子 Proxy 对比
  const ctx = new MiniContext('ex1')
  ctx.plugin(unwrapPluginExports({ name: 'clock', apply: (c: MiniContext) => c.provide('clock', Date.now()) }))
  console.log('\n3) Shadow vs Explicit:', createShadowVsExplicitDemo(ctx, 'clock'))

  // 4. 文件驱动 HMR 协调
  const file = path.join(tmpDir, 'hot-plugin.ts')
  fs.writeFileSync(file, 'export const v = 1;\n')
  const reconciler = new ProfileReconciler({
    modules: [{ url: file, managed: true, exportVersion: '1' }],
  })
  fs.writeFileSync(file, 'export const v = 2;\n')
  console.log('\n4) HMR Reconcile:', reconciler.reconcile({ nextModules: [{ url: file, managed: true, exportVersion: '2' }] }))
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
