/**
 * 示例 01：环境变量净化、沙箱策略优先级、Seatbelt/bwrap 参数构建与 Postmortem 0004 分类器
 * 运行方式：`pnpm stage10:ex1`
 */

import * as os from 'node:os'
import * as path from 'node:path'
import {
  LocalSandboxProvider,
  SandboxPolicyService,
  classifySandboxRunResult,
  scrubbedParentEnv,
} from '../capstone/subprocess-and-sandbox.ts'

const workspace = path.resolve(os.tmpdir(), 'dsh-ex1-workspace')

// 1. 剥离敏感变量与宿主 DSH_*，并展示 undefined 墓碑语义。
const env = scrubbedParentEnv(
  {
    PATH: '/usr/bin:/bin',
    DEEPSEEK_API_KEY: 'sk-should-be-stripped',
    DSH_PARENT_FLAG: '1',
    DEBUG: '1',
  },
  { DEBUG: undefined, APP_MODE: 'test' },
  { DSH_CHILD_ID: 'worker-01' },
)
console.log('1. scrubbedParentEnv:', env)

// 2. 策略优先级解析：explicit > parent > session > default
const policySvc = new SandboxPolicyService({ defaultMode: 'read-only', writableRoots: [workspace] })
const policy = policySvc.resolve({
  session: { mode: 'read-only' },
  parent: { mode: 'workspace-write' },
})
console.log('2. resolved policy:', policy)

// 3. 跨平台安全预览：分别生成 macOS Seatbelt SBPL 与 Linux bwrap argv。
const sb = new LocalSandboxProvider({
  backend: 'seatbelt',
  probeBinary: () => '/usr/bin/sandbox-exec',
}).confine(['/bin/ls', workspace], policy, undefined, {
  allowedExitCodes: [1],
  informationalLines: ['NOTE: benign stderr line'],
  fatalSignatures: ['fatal runner panic'],
})
const bw = new LocalSandboxProvider({
  backend: 'bwrap',
  probeBinary: () => '/usr/bin/bwrap',
}).confine(['/bin/ls', workspace], policy)

console.log('3. Seatbelt SBPL preview:\n' + sb.sbplProfile)
console.log('4. Linux bwrap argv:', bw.argv)

// 4. Postmortem 0004 多证据分类
console.log(
  '5. classify allowed exit:',
  classifySandboxRunResult(1, 'operation not permitted', sb),
)
console.log(
  '6. classify runner_failure before denial:',
  classifySandboxRunResult(2, 'NOTE: benign stderr line\nfatal runner panic\noperation not permitted', sb),
)
console.log(
  '7. classify real denial:',
  classifySandboxRunResult(137, 'operation not permitted', sb),
)
