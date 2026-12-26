/**
 * 阶段 10 CLI 工具（`pnpm stage10:cli`）
 * 支持子命令：`env` | `sandbox` | `shell` | `plan` | `help`
 */

import {
  LocalSandboxProvider,
  LocalShellExecutor,
  SandboxPolicyService,
  parsePlanCommand,
  scrubbedParentEnv,
} from './local-runtime.ts'

async function main(): Promise<void> {
  const [, , cmd = 'help', ...rest] = process.argv

  switch (cmd) {
    case 'env': {
      const cleaned = scrubbedParentEnv(process.env)
      console.log(`已保留环境变量数量: ${Object.keys(cleaned).length}`)
      console.log(Object.keys(cleaned).sort().join(', '))
      return
    }
    case 'sandbox': {
      const mode = rest[0] ?? 'workspace-write'
      const policySvc = new SandboxPolicyService({ writableRoots: [process.cwd()] })
      const policy = policySvc.resolve({ mode })
      const provider = new LocalSandboxProvider()
      console.log('SandboxBackend:', provider.describe())
      console.log('ResolvedPolicy:', policy)
      return
    }
    case 'shell': {
      const script = rest.join(' ') || 'echo "dsh stage10 ready"'
      const shell = new LocalShellExecutor()
      const res = await shell.run({ command: script, timeoutMs: 5_000 })
      process.stdout.write(res.stdout)
      process.stderr.write(res.stderr)
      process.exitCode = res.exitCode ?? 1
      return
    }
    case 'plan': {
      const input = rest.join(' ') || '/plan'
      console.log(parsePlanCommand(input))
      return
    }
    default: {
      console.log('用法: pnpm stage10:cli <env|sandbox|shell|plan|help> [args...]')
    }
  }
}

void main()
