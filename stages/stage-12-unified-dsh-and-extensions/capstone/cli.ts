/**
 * 阶段 12 大作业：统一 `dsh` CLI 入口（cli.ts）
 *
 * 支持参数：
 * - `--profile web|cli|desktop|sdk|sdk-minimal`
 * - `--patch <file>`（支持 YAML 文件覆盖）
 * - `--dump-config`（输出分层合成后的完整配置并退出）
 * - `--web`（启动内嵌纸墨风 Web Studio HTTP 服务）
 * - `--port <n>`（Web 服务端口，默认 0 自动分配）
 * - `--prompt <text>`（运行单次完整 12 层端到端对话并打印结果）
 * - `--with-review-plugin`（零内核修改挂载全栈 `code-review-plugin`）
 * - `--workspace <dir>`（指定工作区目录）
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DshProfileName } from '../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import { createCodeReviewPlugin } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh } from './unified-runtime.ts'

const VALID_PROFILES = new Set<DshProfileName>(['web', 'cli', 'desktop', 'sdk', 'sdk-minimal'])

export interface ParsedCliArgs {
  profile: DshProfileName
  patchFile?: string
  dumpConfig: boolean
  web: boolean
  port: number
  prompt?: string
  withReviewPlugin: boolean
  workspaceDir?: string
}

/** 零依赖解析 CLI 参数 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let profile: DshProfileName = 'cli'
  let patchFile: string | undefined
  let dumpConfig = false
  let web = false
  let port = 0
  let prompt: string | undefined
  let withReviewPlugin = false
  let workspaceDir: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--profile' && argv[i + 1]) {
      const candidate = argv[++i]! as DshProfileName
      if (!VALID_PROFILES.has(candidate)) {
        throw new Error(`不支持的 profile: "${candidate}"（可选: web, cli, desktop, sdk, sdk-minimal）`)
      }
      profile = candidate
    } else if (arg === '--patch' && argv[i + 1]) {
      patchFile = argv[++i]!
    } else if (arg === '--dump-config') {
      dumpConfig = true
    } else if (arg === '--web') {
      web = true
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]!)
      if (!Number.isInteger(port) || port < 0) {
        throw new Error(`无效端口号: ${port}`)
      }
    } else if (arg === '--prompt' && argv[i + 1]) {
      prompt = argv[++i]!
    } else if (arg === '--with-review-plugin') {
      withReviewPlugin = true
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceDir = argv[++i]!
    }
  }

  return {
    profile,
    patchFile,
    dumpConfig,
    web,
    port,
    prompt,
    withReviewPlugin,
    workspaceDir,
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const patchYaml = args.patchFile
    ? fs.readFileSync(path.resolve(args.patchFile), 'utf8')
    : undefined

  const dsh = await createUnifiedDsh({
    profile: args.profile,
    workspaceDir: args.workspaceDir,
    patchYaml,
    apiKey: process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? process.env.OPENAI_BASE_URL,
  })

  if (args.withReviewPlugin) {
    dsh.useExtension(createCodeReviewPlugin())
  }

  if (args.dumpConfig) {
    console.log(dsh.dumpConfig())
    await dsh.dispose()
    return
  }

  if (args.prompt) {
    const res = await dsh.runPrompt(args.prompt)
    console.log(`=== my-dsh (${args.profile}) 回复 ===`)
    console.log(res.reply)
    console.log(`持久化文件: ${res.persistedPath}`)
    console.log(`轨迹步骤数: ${res.trajectoryView.steps.length} | 未读数: ${res.unreadCount}`)
  }

  if (args.web) {
    const info = await dsh.startWebServer(args.port)
    console.log(`my-dsh Web Studio 已启动: ${info.url}`)
    const shutdown = async () => {
      await dsh.dispose()
      process.exit(0)
    }
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
    return
  }

  if (!args.prompt) {
    console.log(`my-dsh (${args.profile}) 已就绪，注册服务数: ${dsh.ctx.listServices().length}`)
    console.log('提示: 使用 --prompt "运行 ts 诊断"、--web 或 --dump-config 体验完整功能。')
  }

  await dsh.dispose()
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[my-dsh cli error]', err)
    process.exit(1)
  })
}
