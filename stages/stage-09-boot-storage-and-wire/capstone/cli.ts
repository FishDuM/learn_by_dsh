/**
 * 阶段 9 Capstone 命令行工具
 *
 * 支持参数：
 * - `--dump-config`        输出分层合成后的完整配置 JSON
 * - `--profile <name>`     指定运行画像名（默认 `default`）
 * - `--inspect-generations` 在临时目录演示并打印 v0 -> v2 代际文件结构
 * - `--demo-wire`          演示 DeepSeek 线协议扩展头、`dsh_plugin_packages` 与 2PC 水位线
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  createProductionKernel,
} from './production-kernel.ts'

function readFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) return undefined
  return args[idx + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const profileName = readFlagValue(args, '--profile') ?? 'default'
  const wantsDump = args.includes('--dump-config')
  const wantsInspect = args.includes('--inspect-generations')
  const wantsWire = args.includes('--demo-wire')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage9-cli-'))
  try {
    const kernel = createProductionKernel({
      storageDir: tmpDir,
      configInput: {
        profile: {
          name: profileName,
          version: '1.0.0',
          bundles: ['core'],
          settings: { model: 'deepseek-chat', profile: profileName },
        },
        bundles: [
          {
            name: 'core',
            defaults: { maxTokens: 4096, logLevel: 'info' },
            plugins: [{ name: 'session-persistence', enabled: true }],
          },
        ],
      },
    })

    if (wantsDump) {
      console.log(kernel.dumpConfig())
    }

    if (wantsInspect) {
      const sid = asSessionId('cli-gen-demo')
      kernel.store.seedLegacyGeneration(
        sid,
        0,
        { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'CLI 代际演示' },
        [{ type: 'msg', text: 'v0 原始记录' }],
      )
      await using handle = await kernel.store.open(sid, { access: 'write' })
      await handle.flush()
      console.log(
        JSON.stringify(
          {
            sessionId: sid,
            generations: kernel.store.inspectGenerations(sid).map((g) => ({
              version: g.version,
              file: path.basename(g.filePath),
              sizeBytes: g.sizeBytes,
            })),
          },
          null,
          2,
        ),
      )
    }

    if (wantsWire) {
      const sid = asSessionId('cli-wire-demo')
      const headers = buildDeepSeekHarnessHeaders({
        harnessVersion: '1.0.0',
        profile: profileName,
        userId: 'cli-user',
        sessionId: sid,
        sessionType: 'primary',
      })
      const packages = kernel.packageInventory.contribute([
        { name: '@dsh/boot', version: '1.0.0' },
        { name: '@dsh/session' },
      ])
      console.log(JSON.stringify({ headers, ...packages }, null, 2))
    }

    if (!wantsDump && !wantsInspect && !wantsWire) {
      console.log(
        '用法: pnpm stage9:cli -- [--dump-config] [--profile <name>] [--inspect-generations] [--demo-wire]',
      )
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
