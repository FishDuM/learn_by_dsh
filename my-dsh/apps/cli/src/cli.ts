import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  composeConfig,
  type ComposedConfig,
  type ConfigLayer,
} from '../../../packages/core/src/index.ts'

export const SUPPORTED_PROFILES = ['web', 'cli', 'desktop', 'sdk', 'sdk-minimal'] as const
export type DshProfile = (typeof SUPPORTED_PROFILES)[number]

export interface ParsedCliArgs {
  readonly profile: DshProfile
  readonly patchFile?: string
  readonly dumpConfig: boolean
  readonly prompt?: string
  readonly withReviewPlugin: boolean
  readonly tui: boolean
}

function isDshProfile(value: string): value is DshProfile {
  return (SUPPORTED_PROFILES as readonly string[]).includes(value)
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let profile: DshProfile = 'cli'
  let patchFile: string | undefined
  let dumpConfig = false
  let prompt: string | undefined
  let withReviewPlugin = false
  let tui = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue

    if (arg === '--profile') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('Missing value for --profile')
      }
      if (!isDshProfile(value)) {
        throw new Error(
          `Unsupported profile "${value}". Expected one of: ${SUPPORTED_PROFILES.join(', ')}`,
        )
      }
      profile = value
    } else if (arg === '--patch') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('Missing value for --patch')
      }
      patchFile = value
    } else if (arg === '--dump-config') {
      dumpConfig = true
    } else if (arg === '--prompt') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('Missing value for --prompt')
      }
      prompt = value
    } else if (arg === '--with-review-plugin') {
      withReviewPlugin = true
    } else if (arg === '--tui') {
      tui = true
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`)
    }
  }

  return {
    profile,
    ...(patchFile !== undefined ? { patchFile } : {}),
    dumpConfig,
    ...(prompt !== undefined ? { prompt } : {}),
    withReviewPlugin,
    tui,
  }
}

const PROFILE_OVERLAYS: Readonly<Record<DshProfile, Record<string, unknown>>> = {
  web: {
    surface: 'web',
    ui: {
      theme: 'warm-editorial',
      views: ['ui-chat', 'ui-trajectory'],
      sidebar: true,
    },
    server: {
      host: '127.0.0.1',
      port: 3000,
    },
  },
  cli: {
    surface: 'cli',
    ui: {
      theme: 'terminal-ansi',
      interactive: true,
      approvalBar: true,
    },
  },
  desktop: {
    surface: 'desktop',
    security: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
    host: {
      ephemeralPort: true,
      isolatedProfile: true,
    },
  },
  sdk: {
    surface: 'sdk',
    runtime: {
      streaming: true,
      toolExecution: true,
      sessionPersistence: true,
    },
  },
  'sdk-minimal': {
    surface: 'sdk-minimal',
    runtime: {
      streaming: true,
      toolExecution: false,
      sessionPersistence: false,
    },
  },
}

export function buildProfileLayers(
  args: ParsedCliArgs,
  patchContent?: { readonly name: string; readonly source: string | Record<string, unknown> },
): readonly ConfigLayer[] {
  const layers: ConfigLayer[] = [
    {
      kind: 'profile',
      name: 'default',
      source: {
        app: 'my-dsh',
        profile: args.profile,
        model: {
          provider: 'deepseek',
          name: 'deepseek-reasoner',
        },
        plugins: ['core', 'session'],
      },
    },
    {
      kind: 'profile',
      name: args.profile,
      source: PROFILE_OVERLAYS[args.profile],
    },
  ]

  if (args.withReviewPlugin) {
    layers.push({
      kind: 'bundle',
      name: 'review-plugin',
      source: {
        reviewPlugin: {
          enabled: true,
          mode: 'diff-approval',
        },
      },
    })
  }

  if (patchContent !== undefined) {
    layers.push({
      kind: 'patch',
      name: patchContent.name,
      source: patchContent.source,
    })
  }

  return layers
}

function loadPatchFile(patchFile: string): {
  readonly name: string
  readonly source: string | Record<string, unknown>
} {
  const resolved = path.resolve(patchFile)
  const raw = readFileSync(resolved, 'utf8')
  const name = path.basename(resolved)
  if (resolved.endsWith('.json')) {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Patch JSON file must contain an object: ${patchFile}`)
    }
    return { name, source: parsed as Record<string, unknown> }
  }
  return { name, source: raw }
}

export function composeProfileConfig(args: ParsedCliArgs): ComposedConfig {
  const patch = args.patchFile !== undefined ? loadPatchFile(args.patchFile) : undefined
  const layers = buildProfileLayers(args, patch)
  return composeConfig(layers)
}

export async function runCli(
  argv: readonly string[],
  io: {
    readonly stdout?: (text: string) => void
    readonly stderr?: (text: string) => void
  } = {},
): Promise<number> {
  const writeOut = io.stdout ?? ((text: string) => process.stdout.write(`${text}\n`))
  const writeErr = io.stderr ?? ((text: string) => process.stderr.write(`${text}\n`))

  let args: ParsedCliArgs
  try {
    args = parseCliArgs(argv)
  } catch (err) {
    writeErr(err instanceof Error ? err.message : String(err))
    return 1
  }

  let composed: ComposedConfig
  try {
    composed = composeProfileConfig(args)
  } catch (err) {
    writeErr(err instanceof Error ? err.message : String(err))
    return 1
  }

  if (args.dumpConfig) {
    writeOut(JSON.stringify(composed, null, 2))
    return 0
  }

  if (args.tui) {
    const [{ render }, React, { ChatTuiApp }] = await Promise.all([
      import('ink'),
      import('react'),
      import('./ChatTuiApp.tsx'),
    ])
    const instance = render(
      React.createElement(ChatTuiApp, {
        initialState: {
          profile: args.profile,
          status: 'ready',
          messages: args.prompt
            ? [
                { id: 'm1', role: 'user', content: args.prompt },
                {
                  id: 'm2',
                  role: 'assistant',
                  content: `Composed profile "${args.profile}" with ${composed.layerOrder.length} layers.`,
                },
              ]
            : [],
          pendingApproval: {
            id: 'ap-1',
            toolName: 'apply_patch',
            summary: 'Update greeting in README.md',
            diff: [
              '@@ -1,2 +1,2 @@',
              '-Hello world',
              '+Hello dsh TUI',
            ].join('\n'),
          },
        },
      }),
    )
    await instance.waitUntilExit()
    return 0
  }

  const output = {
    profile: args.profile,
    layers: composed.layerOrder,
    withReviewPlugin: args.withReviewPlugin,
    prompt: args.prompt ?? null,
    status: 'ready',
  }
  writeOut(JSON.stringify(output, null, 2))
  return 0
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
