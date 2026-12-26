#!/usr/bin/env node
/**
 * ============================================================================
 * Stage 11 · 统一 `dsh` 命令行入口（CLI）
 * ----------------------------------------------------------------------------
 * 支持参数：
 * - `--profile <web|cli|desktop|sdk|sdk-minimal>`：选择启动 Profile（默认 `web`）
 * - `--patch <file>`：应用 JSON 分层配置补丁（可重复传入）
 * - `--dump-config`：仅打印规范化后的 JSON 配置并立即退出
 * - `--web`：启动内嵌 HTML Web Studio 服务
 * ============================================================================
 */

import fs from 'node:fs'
import path from 'node:path'
import { DshLauncher, type DshProfileName } from './dsh-platform.ts'

const VALID_PROFILES = new Set<DshProfileName>(['web', 'cli', 'desktop', 'sdk', 'sdk-minimal'])

function parseArgs(argv: string[]) {
  let profile: DshProfileName = 'web'
  let dumpConfig = false
  let startWeb = false
  const patchFiles: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile' && argv[i + 1]) {
      const value = argv[++i]! as DshProfileName
      if (!VALID_PROFILES.has(value)) {
        throw new Error(`Invalid --profile "${value}". Expected one of: ${Array.from(VALID_PROFILES).join(', ')}`)
      }
      profile = value
    } else if (arg === '--patch' && argv[i + 1]) {
      patchFiles.push(argv[++i]!)
    } else if (arg === '--dump-config') {
      dumpConfig = true
    } else if (arg === '--web') {
      startWeb = true
    }
  }

  return { profile, dumpConfig, startWeb, patchFiles }
}

async function main() {
  const { profile, dumpConfig, startWeb, patchFiles } = parseArgs(process.argv.slice(2))

  const patches: Array<Record<string, unknown>> = []
  const patchLabels: string[] = []

  for (const file of patchFiles) {
    const resolved = path.resolve(process.cwd(), file)
    const raw = fs.readFileSync(resolved, 'utf8')
    patches.push(JSON.parse(raw) as Record<string, unknown>)
    patchLabels.push(file)
  }

  const launcher = new DshLauncher({ profile, patches, patchLabels })

  if (dumpConfig) {
    console.log(JSON.stringify(launcher.dumpConfig(), null, 2))
    await launcher.dispose()
    return
  }

  if (startWeb || profile === 'web') {
    const { url } = await launcher.startWebServer(0, '127.0.0.1')
    console.log(`[dsh] Web Studio (${profile}) listening at ${url}`)
    const shutdown = async () => {
      await launcher.dispose()
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    return
  }

  console.log(`[dsh] Launched profile "${profile}"`)
  console.log(JSON.stringify(launcher.dumpConfig(), null, 2))
  await launcher.dispose()
}

main().catch((err) => {
  console.error('[dsh] fatal:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
