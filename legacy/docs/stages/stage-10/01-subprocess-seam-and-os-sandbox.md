# 10.1 子进程 Seam 与 OS 级进程沙箱：从环境变量净化到多证据失败分类

> **本讲目标**：亲手拆解本地 Agent 运行时最危险的边界——**执行外部进程**。你会实现并理解 `ctx.subprocess`（`scrubbedParentEnv` 最小权限净化与 `SubprocessOutputReader` 非消费式尾部窗口）、`ctx.sandboxPolicy`（四层策略优先级与路径合法性硬校验）、`ctx.sandbox`（macOS Seatbelt SBPL 与 Linux Bubblewrap `bwrap` 参数生成 + 失败关闭），以及避免误报的 **Postmortem 0004 多证据失败分类器**（`classifySandboxRunResult`）。
>
> **配套实验**：`pnpm stage10:ex1`

---

> **前情衔接与新生直觉**：阶段 9 替 `dsh` 修好了坚固的“机房”（配置、存储、缓存与线协议），现在阶段 10 要给它配上一双**安全干活的手**——在真实电脑上跑命令、查代码报错、开独立分支改代码。就像新手学做菜不会一上来就端热油锅一样，本阶段会引入四个看似硬核、其实非常直白的工具：**`PID / PGID`**（进程编号与进程组，用来连带清理子进程不留孤儿）、**Seatbelt / `bwrap`**（macOS 和 Linux 自带的“活动围栏”，限制命令只能碰允许的目录）、**`git worktree`**（同一仓库多开几张并行工作台，互不踩脚），以及 **LSP**（让编辑器替你精准跳定义、查类型错误的“代码裁判协议”）。如果这些词还不熟，建议先看一眼[新生起步 1：终端、文件系统与操作系统进程](/guide/freshman-camp/01-terminal-files-and-processes)和[新生起步 3：搭建 `my-dsh` 工作区、Git 生存与看懂报错](/guide/freshman-camp/03-workspace-git-and-debugging)。

## 1. 一个深夜事故：为什么“只是跑个 `grep`”也能炸出两种截然不同的故障

把编程 Agent 接到真实开发者机器上时，最容易被低估的不是模型推理，而是子进程执行层。线上曾反复出现两类看起来完全不相干、根因却都指向同一层设计缺陷的事故：

第一类是**凭证随子进程静默外泄**。用户在终端里启动宿主时，父进程环境里通常挂着 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`AWS_SECRET_ACCESS_KEY`、`GITHUB_TOKEN`，甚至上一层宿主遗留的 `DSH_*` 内部协调变量。一旦 Agent 调了一条无害的 `env` 或第三方构建脚本，这些变量就会跟着 `spawn()` 默认继承的 `process.env` 完整流进不可信子进程，轻则污染行为，重则直接把密钥打进日志文件。

第二类则是**把工具正常输出误判成“沙箱拒绝”**。某次团队给命令加上了 OS 级沙箱，随后在 stderr 里扫描 `operation not permitted` 或 `permission denied` 这类关键字：只要命中，就把本次调用标记为 `sandbox_denied` 并弹窗提示用户提权。结果没过两天，用户跑了一句搜索脚本——命令正常返回退出码 `1`（无匹配项），stderr 里却顺带打了一行 `INFO: Operation not permitted on virtual entry`。粗糙的子串扫描当场报警，Agent 以为自己撞上了沙箱策略墙，白白触发了一轮高风险提权申请。

这两起事故合起来说明一件事：**本地运行时不能直接裸调 `child_process.spawn`。** 我们需要一层显式的子进程与沙箱 Seam，把“环境净化、输出读取、策略解析、OS 隔离、失败归因”五件事各自收敛成可测试的工程契约。

![阶段 10：子进程 Seam、策略优先级与 Seatbelt/bwrap 沙箱多证据分类器](/images/stage10-sandbox-and-runner-classifier.svg)

---

## 2. `ctx.subprocess`：最小权限环境净化与非消费式输出读取

打开 `stages/stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts`，第一道防线是 `scrubbedParentEnv(parentEnv, explicitEnv, dshEnv)`。它没有采用“黑名单删掉几个已知密钥”的偷懒做法，而是先用两层规则建立干净基线，再按严格优先级叠加覆盖层：

```text
scrubbed(parentEnv)  <  explicitEnv  <  dshEnv
```

在第一步筛选父进程基线时，`scrubbedParentEnv` 会无条件丢弃所有 `DSH_*` 前缀变量——这避免外层宿主的会话 ID、内部令牌或调试开关串扰到内层子进程。对于其余变量，只有命中 `SAFE_BASE_ENV_KEYS`（例如 `PATH`、`HOME`、`USER`、`SHELL`、`TMPDIR`、`LANG`、`TERM`、`TZ`）且不命中敏感正则 `CREDENTIAL_ENV_PATTERN` 的键才会保留下来；像 `OPENAI_*`、`ANTHROPIC_*`、`DEEPSEEK_*`、`AWS_*`、`AZURE_*`、`GCP_*`、`GITHUB_TOKEN`、`NPM_TOKEN` 以及包含 `API_KEY`、`SECRET`、`PASSWORD`、`PRIVATE_KEY`、`SESSION_TOKEN`、`COOKIE` 的变量会被整批剥离。

更精巧的是第二层（调用方显式传入的 `explicitEnv`）与第三层（运行时托管的 `dshEnv`）共同遵循的 **`undefined` 墓碑语义**。在 JavaScript 里，对象属性设为 `undefined` 往往会在传给 `child_process.spawn` 时变成字符串 `"undefined"` 或干脆被忽略；而 `scrubbedParentEnv` 遇到 `value === undefined` 时会显式执行 `delete result[key]`，确保任意高优先级层都能把下层遗留变量彻底抹除。如果你希望覆盖一个父进程里本来存在的普通变量，直接传入 `{ KEEP_ME: undefined }` 即可，既不需要重建整份环境字典，也不会留下模糊的空字符串。

### 为什么输出读取器必须“非消费式”且诚实标记 `lossy`

子进程一旦启动，往往同时面对多个观察者：前台工具调用等着拿最终结果，后台任务面板隔两百毫秒拉一次增量日志，审计模块可能还想从第 0 字节回放一次。如果底层把 stdout 做成一次性消费的 `stream.read()`，谁先读走，谁就把别人的字节偷光了；如果为了防 OOM 直接用一个固定大小的环形缓冲区静默丢掉头部字节，调用方又会以为自己看到的是完整输出。

`SubprocessOutputReader` 用三个字段把这个权衡摊开在明面上：

| 字段 | 含义 | 工程作用 |
| :--- | :--- | :--- |
| `totalBytes` | 自启动以来累计接收的总字节数 | 给所有观察者提供全局单调递增的字节坐标系 |
| `windowStart` | 当前内存尾部窗口起点在全局流中的字节偏移 | 大于 `0` 就说明早期字节已经滑出内存窗口 |
| `lossy` | 当请求的 `fromByte < windowStart` 时为 `true` | 明确告知调用方本次切片存在早期丢失，绝不假装完整 |
| `spillPath` | 可选的磁盘溢写文件路径 | 每次 `append()` 同步追加落盘，发生裁剪后仍可回溯全文 |

它的 `readFrom(fromByte)` 方法不会推进任何共享游标，而是由每个调用方自己保存返回的 `nextByte`。哪怕一个慢观察者隔了很久才来读 `readFrom(0)`，它也能立刻从 `lossy: true` 和 `spillPath` 里知道“内存窗口只剩尾部 `windowBuffer`，完整内容去磁盘文件里查”。

`LocalSubprocessService` 在这两块积木之上还封装了 `resolveExecutable(command, env, cwd)`（含路径分隔符时直接检查文件与执行位 `X_OK`，否则按 `PATH` 逐目录探测，Windows 下补齐 `.exe`/`.cmd`/`.bat` 扩展名）以及可控生命周期句柄 `SubprocessHandle`（`writeStdin`、`terminate`、`waitForExit`）。注意 `waitForExit()` 内部用 `settled` 布尔位把 `error` 与 `close` 两个事件收敛到同一个 Promise，避免 `ENOENT` 时挂起或重复结算。

---

## 3. `ctx.sandboxPolicy`：四层策略优先级与路径硬校验

在决定要不要启动 OS 沙箱之前，运行时必须先回答“这次执行允许读写哪些目录、能不能联网”。很多系统把这段逻辑散落在工具函数里，结果会话配置、父代理提权令牌和命令行参数互相覆盖，排查时根本不知道最终策略从哪来。

`SandboxPolicyService` 把内置执行模式收敛为四档，并且拒绝同名覆盖（防止插件静默把 `read-only` 改成可写）：

- `read-only`：`allowWrite: false`、`allowNetwork: false`，只保留只读根；
- `workspace-write`：`allowWrite: true`、`allowNetwork: false`，默认附加 `os.tmpdir()` 作为可写临时目录；
- `workspace-write-net`：`allowWrite: true`、`allowNetwork: true`，同样附加 `os.tmpdir()`；
- `danger-full-access`：`allowWrite: true`、`allowNetwork: true`、`bypassSandbox: true`，仅用于显式授权的全权限模式。

每次调用 `resolve(input)` 时，模式来源被严格锁定为一条单向优先级链：

```text
explicit mode  >  parent token escalation  >  session sandbox/mode  >  deployment default
```

返回值 `SandboxPolicy` 里特意带上 `source: 'explicit' | 'parent' | 'session' | 'default'` 字段，方便调试和审计日志直接回答“到底是谁把模式提上去了”。所有通过 `registerWritableRoot()`、`readableRoots`、`writableRoots` 传入的路径都会经过 `assertAbsoluteSafePath()`：只要是相对路径，或者夹带 NUL 字节 `\0`，立刻抛出 `SandboxPolicyError('INVALID_PATH', ...)`。相对路径在 `chdir` 和软链接面前几乎没有安全边界可言，把校验提前到策略解析阶段，能把隐患挡在进程启动之前。

另外还有一个容易被忽略的细节：当 `modeDef.allowWrite` 为 `false`（例如 `read-only`）时，即便调用方同时传了 `writableRoots` 或 `extraWritableRoots`，`resolve()` 也会把最终的 `writableRoots` 清空。只有模式本身允许写入，目录集合才会参与合并。

---

## 4. `ctx.sandbox`：Seatbelt SBPL、Bubblewrap 与失败关闭

拿到 `SandboxPolicy` 之后，就轮到 `LocalSandboxProvider` 把策略翻译成操作系统真正认得的强制约束。不同平台对应的原生原语不同，这里直接支持两条真实后端：

1. **macOS Seatbelt（`sandbox-exec`）**：`buildSeatbeltProfile(policy)` 生成一段最小默认拒绝的 SBPL 策略文本，以 `(version 1)` 和 `(deny default)` 开头，只放行必要的 `process-exec`、`process-fork`、`signal (target self)`、`sysctl-read` 与 `file-read-metadata`；接着把 `readableRoots` 逐条转义成 `(allow file-read* (subpath "..."))`，把 `writableRoots` 转义成 `(allow file-write* (subpath "..."))`；最后根据 `policy.allowNetwork` 决定输出 `(allow network*)` 还是 `(deny network*)`。注意 `escapeSbplString()` 会提前转义反斜杠与双引号，防止包含特殊字符的目录名破坏 SBPL 语法。
2. **Linux Bubblewrap（`bwrap`）**：`buildBwrapArgv(binaryPath, argv, policy)` 依次压入 `--die-with-parent`、`--new-session`、`--unshare-pid`、`--unshare-ipc`；禁网时追加 `--unshare-net`；用 `--ro-bind` 挂载只读根目录，用 `--bind` 挂载可写根目录；最后挂载 `--proc /proc`、`--dev /dev` 并以 `--` 隔离原始 `argv`。

比参数生成更关键的是一条安全铁律：**失败关闭（Fail-Closed）**。当 `policy.bypassSandbox` 为 `false`，而当前平台探测不到 `sandbox-exec` 或 `bwrap`（或后端被显式标为 `unavailable`）时，`confine()` 绝不会“贴心地打印一条 warning 然后裸跑命令”，而是直接抛出 `SandboxUnavailableError`，错误码固定为 `'SANDBOX_UNAVAILABLE'`。在安全边界上，静默降级比直接报错危险十倍——用户以为命令跑在笼子里，实际上它已经拿到了整台机器的写权限。

---

## 5. Postmortem 0004：先查运行器规则，再判沙箱拒绝

回到开篇那起误报事故。为什么单纯在 stderr 里搜 `operation not permitted` 一定会在真实项目里翻车？因为退出码和 stderr 是**多证据组合**，不同层次的组件共用同一条文本管道：

- 工具本身可能以合法非零退出码结束（比如 `grep` 没搜到内容返回 `1`）；
- 某些运行时会在 stderr 打出与权限相关的无害提示行；
- 打包器或测试运行器自身的崩溃日志，偶尔也会顺带打印一句 `permission denied`。

为此，`ConfinedArgv` 同时携带 `denialSignatures`（后端默认拒绝特征）与可选的 `runnerFailureRule`（运行器失败规则），并由 `classifySandboxRunResult(exitCode, stderr, confined)` 按**严格不可颠倒的四步顺序**裁决：

1. **忽略大小写整行精确排除 `informationalLines`**：先把 stderr 按行切分、去首尾空白、过滤空行，再剔除与 `runnerFailureRule.informationalLines` 整行完全匹配（忽略大小写）的提示行，保留下来的才是参与后续判定的 `filteredStderrLines`。注意这里刻意用**整行精确匹配**而非子串匹配，防止一条真正包含拒绝原因的错误行因为末尾蹭了个常见提示词就被意外洗白。
2. **退出码白名单优先**：如果 `exitCode === 0`，或者 `exitCode` 命中了 `runnerFailureRule.allowedExitCodes`，直接返回 `kind: 'success'`——即便 stderr 里出现了疑似拒绝词也不误报。
3. **先匹配 `fatalSignatures`**：在过滤后的行里检查 `runnerFailureRule.fatalSignatures`，一旦命中就归类为 `kind: 'runner_failure'` 并带出 `matchedSignature`，明确告诉上层“这是工具或运行器自身崩了，别去申请沙箱提权”。
4. **最后才匹配 `denialSignatures`**：只有前两步都没命中，才检查 `confined.denialSignatures`（Seatbelt 默认含 `sandbox_apply:`、`operation not permitted`、`deny(1) file-write`、`deny(1) network`；Bubblewrap 默认含 `bwrap:`、`read-only file system`、`operation not permitted`、`permission denied`、`network is unreachable`）。命中返回 `sandbox_denied`，否则落入普通的 `command_error`。

这套判定顺序把“误报率”和“漏报率”同时锁在了可控范围里：真正的越权写入依然会被准确捕获，而 `grep` 无匹配或已知信息行再也不会制造虚惊一场。

---

## 动手实验与思考题

运行本讲配套实验，直观观察环境变量净化、Seatbelt SBPL / Bubblewrap `bwrap` 参数生成，以及 `classifySandboxRunResult` 在四种组合输入下的分类结果：

```bash
pnpm stage10:ex1
```

你还可以直接用本阶段的 CLI 检查本机环境净化结果和默认沙箱策略：

```bash
pnpm stage10:cli env
pnpm stage10:cli sandbox read-only
```

**自测思考题：**
1. 如果父进程里有 `MY_APP_API_KEY=foo`，调用方在 `explicitEnv` 中传了 `{ MY_APP_API_KEY: 'bar' }`，而 `dshEnv` 中传了 `{ MY_APP_API_KEY: undefined }`，最终 `scrubbedParentEnv` 返回的字典里会有这个键吗？为什么？
2. 为什么 `SubprocessOutputReader` 选择返回 `lossy: true` 加 `spillPath`，而不是直接把 `maxWindowBytes` 调到 100 MB？
3. 在 `classifySandboxRunResult` 中，假设我们把 `denialSignatures` 挪到 `informationalLines` 过滤之前执行，会出现什么具体的误判？

<!-- BEGIN FULL-SOURCE:stage10-ex1-sandbox -->

### 完整可运行源码（子进程 seam 与 OS 沙箱多证据分类器）

#### 示例 10-1：Seatbelt/bwrap 包装与 RunnerFailureRule 分类

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/examples/01-subprocess-and-sandbox-rules.ts`

```ts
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
```

#### 配套核心模块：subprocess-and-sandbox.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts`

```ts
/**
 * 阶段 10 核心模块 1：`ctx.subprocess` + `ctx.sandboxPolicy` + `ctx.sandbox`
 *
 * 设计不变量（对应生产级本地运行时的 4 条铁律）：
 * 1. **最小权限环境变量净化（`scrubbedParentEnv`）**：
 *    先剥离所有凭据形态变量与宿主遗留的 `DSH_*`，再按“宿主显式覆盖 env -> 运行时托管 dshEnv”
 *    顺序叠加，并严格尊重 `undefined` 墓碑（删除）语义。
 * 2. **无损感知的偏移量读取器（`SubprocessOutputReader`）**：
 *    `readFrom(fromByte)` 是非消费式读取；当历史字节被有界环形窗口裁剪时，必须诚实置位 `lossy: true`
 *    并尽量提供 `spillPath`，绝不能静默丢字节假装完整输出。
 * 3. **沙箱失败关闭（Fail-Closed）**：
 *    当目标后端（macOS Seatbelt `sandbox-exec` 或 Linux Bubblewrap `bwrap`）不可用时，
 *    `LocalSandboxProvider.confine()` 必须抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`，
 *    严禁静默退化为无沙箱直跑。
 * 4. **Postmortem 0004 多证据失败分类器（`classifySandboxRunResult`）**：
 *    必须先检查 `RunnerFailureRule`（`allowedExitCodes` + 忽略大小写整行精确排除
 *    `informationalLines` + `fatalSignatures`），再检查 `denialSignatures`。
 *    否则工具自身输出的提示语或合法非零退出码（如 `grep` 返回 1）会被误判为“沙箱拒绝”。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** 子进程环境变量字典，值为 `undefined` 时表示显式删除该键（墓碑语义）。 */
export type EnvPatch = Record<string, string | undefined>

/** 默认会被 `scrubbedParentEnv` 剥离的敏感环境变量键名正则。 */
const CREDENTIAL_ENV_PATTERN =
  /^(?:DSH_.*|.*(?:API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|CLIENT_SECRET|SESSION_TOKEN|BEARER|COOKIE|NETRC).*|AWS_.*|AZURE_.*|GCP_.*|GOOGLE_APPLICATION_CREDENTIALS|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|NPM_TOKEN|OPENAI_.*|ANTHROPIC_.*|DEEPSEEK_.*)$/i

/** 允许无条件保留的常见安全基础变量，避免路径或终端能力丢失。 */
const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TZ',
  'SYSTEMROOT',
  'COMSPEC',
])

/**
 * 净化父进程环境变量，避免将宿主 API Key、云凭证或外层 `DSH_*` 状态泄露给子进程。
 *
 * 合并优先级（从低到高）：
 * `scrubbed(parentEnv)` < `explicitEnv` < `dshEnv`
 *
 * 在任意一层中，若某键显式设为 `undefined`，则会从最终字典中删除该键（墓碑语义）。
 */
export function scrubbedParentEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  explicitEnv?: EnvPatch,
  dshEnv?: EnvPatch,
): Record<string, string> {
  const result: Record<string, string> = {}

  // 第一步：仅保留非敏感且非 DSH_ 前缀的父进程变量。
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue
    if (key.startsWith('DSH_')) continue
    if (!SAFE_BASE_ENV_KEYS.has(key) && CREDENTIAL_ENV_PATTERN.test(key)) continue
    result[key] = value
  }

  // 第二步：叠加调用方显式传入的环境变量（支持 undefined 删除）。
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  // 第三步：叠加运行时托管的 DSH 变量（最高优先级，同样支持 undefined 删除）。
  if (dshEnv) {
    for (const [key, value] of Object.entries(dshEnv)) {
      if (value === undefined) {
        delete result[key]
      } else {
        result[key] = value
      }
    }
  }

  return result
}

/** `SubprocessOutputReader.readFrom()` 的读取切片结果。 */
export interface OutputReadChunk {
  /** 本次返回切片的 UTF-8 文本。 */
  text: string
  /** 本次返回切片的原始字节。 */
  data: Buffer
  /** 调用方下次增量读取应传入的新字节偏移量。 */
  nextByte: number
  /** 当前流累计写入的总字节数。 */
  totalBytes: number
  /** 内存尾部窗口的起始全局字节偏移量（大于 0 表示早期数据已被裁剪）。 */
  windowStart: number
  /** 当 `fromByte < windowStart` 时为 true，提示调用方部分早期输出已丢失。 */
  lossy: boolean
  /** 若配置了溢写文件路径且发生裁剪，则给出完整落盘路径。 */
  spillPath?: string
}

/** `SubprocessOutputReader` 的构造选项。 */
export interface SubprocessOutputReaderOptions {
  /** 内存中保留的尾部窗口最大字节数，默认 64 KiB。 */
  maxWindowBytes?: number
  /** 可选溢写文件路径：每次追加时同步追加写入磁盘，供裁剪后回溯。 */
  spillPath?: string
}

/**
 * 非消费式、带尾部窗口与 `lossy` 标记的子进程输出读取器。
 *
 * 与一次性 `stream.read()` 不同，多个观察者（前台工具、后台任务轮询、审计日志）
 * 可以各自维护自己的字节游标调用 `readFrom(fromByte)`，互不干扰。
 */
export class SubprocessOutputReader {
  private readonly maxWindowBytes: number
  private readonly spillPath?: string
  private windowBuffer: Buffer = Buffer.alloc(0)
  private totalBytesCount = 0
  private windowStartByte = 0

  constructor(options: SubprocessOutputReaderOptions = {}) {
    this.maxWindowBytes = Math.max(1, options.maxWindowBytes ?? 64 * 1024)
    this.spillPath = options.spillPath
    if (this.spillPath) {
      fs.mkdirSync(path.dirname(this.spillPath), { recursive: true })
      fs.writeFileSync(this.spillPath, Buffer.alloc(0))
    }
  }

  /** 当前累计接收的总字节数。 */
  get totalBytes(): number {
    return this.totalBytesCount
  }

  /** 当前内存窗口起点在全局流中的字节偏移量。 */
  get windowStart(): number {
    return this.windowStartByte
  }

  /** 可选的溢写落盘路径。 */
  get spillFile(): string | undefined {
    return this.spillPath
  }

  /** 向读取器追加一段字节或 UTF-8 字符串，并在超出窗口上限时裁剪头部字节。 */
  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.length === 0) return

    if (this.spillPath) {
      fs.appendFileSync(this.spillPath, buf)
    }

    this.totalBytesCount += buf.length
    const merged = this.windowBuffer.length === 0 ? buf : Buffer.concat([this.windowBuffer, buf])

    if (merged.length > this.maxWindowBytes) {
      const overflow = merged.length - this.maxWindowBytes
      this.windowStartByte += overflow
      this.windowBuffer = Buffer.from(merged.subarray(overflow))
    } else {
      this.windowBuffer = Buffer.from(merged)
    }
  }

  /**
   * 从指定全局字节偏移量 `fromByte` 开始进行非消费式读取。
   * 如果请求的偏移量早于 `windowStart`，返回窗口内所有可读字节并置位 `lossy: true`。
   */
  readFrom(fromByte = 0): OutputReadChunk {
    const clampedFrom = Math.max(0, Math.floor(fromByte))
    const lossy = clampedFrom < this.windowStartByte
    const effectiveStart = Math.max(clampedFrom, this.windowStartByte)

    if (effectiveStart >= this.totalBytesCount) {
      return {
        text: '',
        data: Buffer.alloc(0),
        nextByte: this.totalBytesCount,
        totalBytes: this.totalBytesCount,
        windowStart: this.windowStartByte,
        lossy,
        ...(this.spillPath ? { spillPath: this.spillPath } : {}),
      }
    }

    const sliceStart = effectiveStart - this.windowStartByte
    const data = Buffer.from(this.windowBuffer.subarray(sliceStart))
    return {
      text: data.toString('utf8'),
      data,
      nextByte: this.totalBytesCount,
      totalBytes: this.totalBytesCount,
      windowStart: this.windowStartByte,
      lossy,
      ...(this.spillPath ? { spillPath: this.spillPath } : {}),
    }
  }

  /** 便捷方法：返回当前窗口内的完整 UTF-8 文本。 */
  text(): string {
    return this.windowBuffer.toString('utf8')
  }
}

/** 子进程启动参数。 */
export interface SubprocessSpawnOptions {
  /** 要执行的可执行文件路径或命令名（例如 `node` 或 `/bin/sh`）。 */
  command: string
  /** 命令行参数数组（不包含 argv[0]）。 */
  args?: string[]
  /** 工作目录，默认为 `process.cwd()`。 */
  cwd?: string
  /** 父进程环境基线，默认 `process.env`。 */
  parentEnv?: NodeJS.ProcessEnv
  /** 调用方显式覆盖的环境变量。 */
  env?: EnvPatch
  /** 运行时托管的 DSH 环境变量（最高优先级）。 */
  dshEnv?: EnvPatch
  /** 内存输出窗口最大字节数。 */
  maxOutputWindowBytes?: number
  /** 可选 stdout 溢写路径。 */
  stdoutSpillPath?: string
  /** 可选 stderr 溢写路径。 */
  stderrSpillPath?: string
  /** 可选标准输入初始内容（写入后自动关闭 stdin）。 */
  stdinText?: string
  /** 若为 true，则保持 stdin 打开供外部交互写入。 */
  keepStdinOpen?: boolean
}

/** 子进程退出结果。 */
export interface SubprocessExitResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  spawnError?: string
}

/** 运行中的子进程句柄。 */
export interface SubprocessHandle {
  readonly pid: number | undefined
  readonly stdout: SubprocessOutputReader
  readonly stderr: SubprocessOutputReader
  /** 向子进程 stdin 写入内容（仅当 `keepStdinOpen: true` 时有效）。 */
  writeStdin(text: string): boolean
  /** 发送信号终止子进程。 */
  terminate(signal?: NodeJS.Signals): boolean
  /** 等待子进程退出并拿到退出码与信号。 */
  waitForExit(): Promise<SubprocessExitResult>
}

/**
 * 本地子进程服务（`ctx.subprocess`）。
 * 统一封装可执行文件解析、环境变量净化、非消费式输出读取以及可控终止。
 */
export class LocalSubprocessService {
  /**
   * 解析命令名到可执行文件的绝对路径。
   * - 如果包含路径分隔符（或本身是绝对路径），直接检查是否存在且具备执行权限。
   * - 否则遍历 `PATH` 环境变量目录依次查找。
   */
  resolveExecutable(command: string, env: Record<string, string> = scrubbedParentEnv(), cwd = process.cwd()): string | null {
    if (!command || command.includes('\0')) return null

    const hasSeparator = command.includes('/') || command.includes('\\')
    if (hasSeparator) {
      const candidate = path.isAbsolute(command) ? command : path.resolve(cwd, command)
      return isExecutableFile(candidate) ? candidate : null
    }

    const pathVar = env.PATH ?? env.Path ?? ''
    const dirs = pathVar.split(path.delimiter).filter(Boolean)
    const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']

    for (const dir of dirs) {
      for (const ext of extensions) {
        const candidate = path.join(dir, `${command}${ext}`)
        if (isExecutableFile(candidate)) return candidate
      }
    }
    return null
  }

  /** 启动本地子进程并返回受控句柄。 */
  spawn(options: SubprocessSpawnOptions): SubprocessHandle {
    const cwd = options.cwd ?? process.cwd()
    const env = scrubbedParentEnv(options.parentEnv ?? process.env, options.env, options.dshEnv)
    const args = options.args ?? []

    const stdout = new SubprocessOutputReader({
      maxWindowBytes: options.maxOutputWindowBytes,
      spillPath: options.stdoutSpillPath,
    })
    const stderr = new SubprocessOutputReader({
      maxWindowBytes: options.maxOutputWindowBytes,
      spillPath: options.stderrSpillPath,
    })

    const child: ChildProcess = spawn(options.command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout.append(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.append(chunk)
    })

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.write(options.stdinText)
      if (!options.keepStdinOpen) {
        child.stdin.end()
      }
    } else if (!options.keepStdinOpen && child.stdin) {
      child.stdin.end()
    }

    const exitPromise = new Promise<SubprocessExitResult>((resolve) => {
      let settled = false
      const settle = (res: SubprocessExitResult): void => {
        if (settled) return
        settled = true
        resolve(res)
      }

      child.once('error', (err) => {
        stderr.append(`${err.message}\n`)
        settle({ exitCode: null, signal: null, spawnError: err.message })
      })

      child.once('close', (code, signal) => {
        settle({ exitCode: code, signal })
      })
    })

    return {
      pid: child.pid,
      stdout,
      stderr,
      writeStdin(text: string): boolean {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false
        return child.stdin.write(text)
      },
      terminate(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        if (child.exitCode !== null || child.signalCode !== null) return false
        return child.kill(signal)
      },
      waitForExit(): Promise<SubprocessExitResult> {
        return exitPromise
      },
    }
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Sandbox Policy Service (ctx.sandboxPolicy)
// ---------------------------------------------------------------------------

/** 沙箱执行模式定义。 */
export interface ExecutionModeDefinition {
  /** 模式 ID（例如 `'read-only' | 'workspace-write' | 'danger-full-access'`）。 */
  name: string
  /** 人类可读描述。 */
  description: string
  /** 是否允许写入声明的 writableRoots。 */
  allowWrite: boolean
  /** 是否允许网络访问。 */
  allowNetwork: boolean
  /** 默认附加的可写根目录（如临时目录）。 */
  defaultWritableRoots?: string[]
  /** 是否绕过 OS 级进程沙箱（仅限显式授权的全访问模式）。 */
  bypassSandbox?: boolean
}

/** 策略解析后的最终沙箱约束对象。 */
export interface SandboxPolicy {
  /** 生效模式名称。 */
  mode: string
  /** 策略来源，用于审计与调试。 */
  source: 'explicit' | 'parent' | 'session' | 'default'
  /** 允许读取的根目录列表（绝对路径，去重）。 */
  readableRoots: string[]
  /** 允许写入的根目录列表（绝对路径，去重）。 */
  writableRoots: string[]
  /** 是否允许出站/入站网络。 */
  allowNetwork: boolean
  /** 是否要求跳过 OS 沙箱约束（仅在策略允许时生效）。 */
  bypassSandbox: boolean
}

/** 会话级沙箱配置。 */
export interface SessionSandboxPreference {
  mode?: string
  sandbox?: {
    mode?: string
    writableRoots?: string[]
    readableRoots?: string[]
    allowNetwork?: boolean
  }
}

/** 父代理传递的提权令牌。 */
export interface ParentSandboxEscalation {
  mode: string
  writableRoots?: string[]
  allowNetwork?: boolean
}

/** `SandboxPolicyService.resolve()` 的输入。 */
export interface ResolveSandboxPolicyInput {
  session?: SessionSandboxPreference
  mode?: string
  parent?: ParentSandboxEscalation
  extraWritableRoots?: string[]
  extraReadableRoots?: string[]
}

/** 策略校验异常。 */
export class SandboxPolicyError extends Error {
  constructor(
    public readonly code: 'INVALID_PATH' | 'UNKNOWN_MODE' | 'MODE_EXISTS',
    message: string,
  ) {
    super(message)
    this.name = 'SandboxPolicyError'
  }
}

/**
 * 校验沙箱路径合法性：必须是绝对路径，且不得包含 NUL 字节 `\0`。
 */
function assertAbsoluteSafePath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new SandboxPolicyError('INVALID_PATH', `沙箱路径包含非法 NUL 字节或为空: ${JSON.stringify(rawPath)}`)
  }
  if (!path.isAbsolute(rawPath)) {
    throw new SandboxPolicyError('INVALID_PATH', `沙箱路径必须是绝对路径，拒绝相对路径: ${rawPath}`)
  }
  return path.normalize(rawPath)
}

/**
 * 沙箱策略服务（`ctx.sandboxPolicy`）。
 *
 * 严格遵循优先级顺序：
 * `explicit mode > parent token escalation > session sandbox/mode > deployment default`
 */
export class SandboxPolicyService {
  private readonly modes = new Map<string, ExecutionModeDefinition>()
  private readonly writableRoots = new Set<string>()
  private readonly readableRoots = new Set<string>()
  private readonly defaultMode: string

  constructor(options?: {
    defaultMode?: string
    writableRoots?: string[]
    readableRoots?: string[]
  }) {
    // 内置三种标准执行模式。
    this.registerExecutionMode({
      name: 'read-only',
      description: '严格只读模式：禁止写入工作区与网络访问',
      allowWrite: false,
      allowNetwork: false,
    })
    this.registerExecutionMode({
      name: 'workspace-write',
      description: '工作区可写模式：仅允许写入注册的可写根目录与临时目录',
      allowWrite: true,
      allowNetwork: false,
      defaultWritableRoots: [os.tmpdir()],
    })
    this.registerExecutionMode({
      name: 'workspace-write-net',
      description: '工作区可写且允许网络模式',
      allowWrite: true,
      allowNetwork: true,
      defaultWritableRoots: [os.tmpdir()],
    })
    this.registerExecutionMode({
      name: 'danger-full-access',
      description: '显式全权限模式（跳过 OS 沙箱约束）',
      allowWrite: true,
      allowNetwork: true,
      bypassSandbox: true,
    })

    this.defaultMode = options?.defaultMode ?? 'workspace-write'
    if (!this.modes.has(this.defaultMode)) {
      throw new SandboxPolicyError('UNKNOWN_MODE', `未知默认执行模式: ${this.defaultMode}`)
    }

    for (const root of options?.writableRoots ?? []) {
      this.registerWritableRoot(root)
    }
    for (const root of options?.readableRoots ?? ['/', os.tmpdir()]) {
      this.readableRoots.add(assertAbsoluteSafePath(root))
    }
  }

  /** 注册自定义执行模式；同名模式不允许覆盖（防静默降级）。 */
  registerExecutionMode(def: ExecutionModeDefinition): void {
    if (this.modes.has(def.name)) {
      throw new SandboxPolicyError('MODE_EXISTS', `执行模式已存在: ${def.name}`)
    }
    for (const root of def.defaultWritableRoots ?? []) {
      assertAbsoluteSafePath(root)
    }
    this.modes.set(def.name, { ...def })
  }

  /** 注册一个部署级可写根目录；拒绝相对路径与包含 NUL 字节的路径。 */
  registerWritableRoot(rootPath: string): string {
    const normalized = assertAbsoluteSafePath(rootPath)
    this.writableRoots.add(normalized)
    return normalized
  }

  /** 列出当前已注册的全部执行模式。 */
  listExecutionModes(): ExecutionModeDefinition[] {
    return [...this.modes.values()]
  }

  /**
   * 解析最终沙箱策略。
   * 优先级：`explicit mode > parent token escalation > session sandbox/mode > deployment default`
   */
  resolve(input: ResolveSandboxPolicyInput = {}): SandboxPolicy {
    let selectedMode: string
    let source: SandboxPolicy['source']

    if (input.mode !== undefined) {
      selectedMode = input.mode
      source = 'explicit'
    } else if (input.parent !== undefined) {
      selectedMode = input.parent.mode
      source = 'parent'
    } else if (input.session?.sandbox?.mode !== undefined) {
      selectedMode = input.session.sandbox.mode
      source = 'session'
    } else if (input.session?.mode !== undefined) {
      selectedMode = input.session.mode
      source = 'session'
    } else {
      selectedMode = this.defaultMode
      source = 'default'
    }

    const modeDef = this.modes.get(selectedMode)
    if (!modeDef) {
      throw new SandboxPolicyError('UNKNOWN_MODE', `未知执行模式: ${selectedMode}`)
    }

    const readable = new Set<string>(this.readableRoots)
    for (const r of input.session?.sandbox?.readableRoots ?? []) {
      readable.add(assertAbsoluteSafePath(r))
    }
    for (const r of input.extraReadableRoots ?? []) {
      readable.add(assertAbsoluteSafePath(r))
    }

    const writable = new Set<string>()
    if (modeDef.allowWrite) {
      for (const w of modeDef.defaultWritableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of this.writableRoots) {
        writable.add(w)
      }
      for (const w of input.session?.sandbox?.writableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of input.parent?.writableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
      for (const w of input.extraWritableRoots ?? []) {
        writable.add(assertAbsoluteSafePath(w))
      }
    }

    const allowNetwork =
      modeDef.allowNetwork ||
      Boolean(input.parent?.allowNetwork) ||
      (source === 'session' && Boolean(input.session?.sandbox?.allowNetwork))

    return {
      mode: modeDef.name,
      source,
      readableRoots: [...readable],
      writableRoots: [...writable],
      allowNetwork,
      bypassSandbox: Boolean(modeDef.bypassSandbox),
    }
  }
}

// ---------------------------------------------------------------------------
// Local Sandbox Provider (ctx.sandbox) & Postmortem 0004 Classifier
// ---------------------------------------------------------------------------

/** 当沙箱后端不可用时抛出的失败关闭错误（禁止静默降级）。 */
export class SandboxUnavailableError extends Error {
  public readonly code = 'SANDBOX_UNAVAILABLE' as const

  constructor(message: string, public readonly backend?: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}

/**
 * Postmortem 0004 的运行器失败规则：
 * 某些命令的特定退出码或 stderr 提示语属于“业务/工具自身的预期行为”，
 * 必须在沙箱拒绝特征（`denialSignatures`）之前完成匹配与排除。
 */
export interface RunnerFailureRule {
  /** 允许的退出码列表（例如 `grep` 无匹配时返回 1）。 */
  allowedExitCodes?: number[]
  /** 需要忽略大小写整行精确排除的提示行（避免误报）。 */
  informationalLines?: string[]
  /** 命中后明确归类为 `runner_failure`（而非沙箱拒绝）的特征词。 */
  fatalSignatures?: string[]
}

/** 沙箱包装后的可执行 argv 结构。 */
export interface ConfinedArgv {
  backend: 'seatbelt' | 'bwrap' | 'bypass'
  /** 真正启动的 argv 数组（`[executable, ...args]`）。 */
  argv: string[]
  /** 原始命令 argv，用于诊断与审计。 */
  originalArgv: string[]
  /** 生成的 macOS Seatbelt SBPL 策略文本（仅 seatbelt 后端）。 */
  sbplProfile?: string
  /** 生效策略快照。 */
  policy: SandboxPolicy
  /** 命中的沙箱拒绝签名（大小写不敏感子串匹配）。 */
  denialSignatures: string[]
  /** 优先于 denialSignatures 检查的运行器失败规则。 */
  runnerFailureRule?: RunnerFailureRule
}

/** 沙箱后端能力描述。 */
export interface SandboxBackendDescription {
  platform: NodeJS.Platform
  backend: 'seatbelt' | 'bwrap' | 'unavailable'
  binaryPath: string | null
  available: boolean
  reason?: string
}

/** `LocalSandboxProvider` 构造选项。 */
export interface LocalSandboxProviderOptions {
  /** 强制指定后端（测试时可在任意 OS 验证 seatbelt/bwrap 参数生成）。 */
  backend?: 'auto' | 'seatbelt' | 'bwrap' | 'unavailable'
  /** 自定义二进制探测函数（避免 CI 环境依赖真实 `sandbox-exec` / `bwrap`）。 */
  probeBinary?: (name: string) => string | null
  /** 默认附加的运行器失败规则。 */
  defaultRunnerFailureRule?: RunnerFailureRule
}

/** Seatbelt SBPL 字符串字面量转义（防注入）。 */
function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 构建真实的 macOS Seatbelt SBPL 策略文本。
 * 默认拒绝写入与网络（按 policy 放行），允许读取与基础进程执行。
 */
export function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
  ]

  for (const root of policy.readableRoots) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(root)}"))`)
  }

  for (const root of policy.writableRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`)
  }

  if (policy.allowNetwork) {
    lines.push('(allow network*)')
  } else {
    lines.push('(deny network*)')
  }

  return lines.join('\n')
}

/**
 * 构建真实的 macOS Seatbelt `sandbox-exec` 参数列表。
 */
export function buildSeatbeltArgv(
  binaryPath: string,
  argv: string[],
  policy: SandboxPolicy,
): { argv: string[]; sbplProfile: string } {
  const sbplProfile = buildSeatbeltProfile(policy)
  return {
    argv: [binaryPath, '-p', sbplProfile, ...argv],
    sbplProfile,
  }
}

/**
 * 构建真实的 Linux Bubblewrap (`bwrap`) 参数列表。
 * 使用 `--ro-bind` 挂载只读根目录、`--bind` 挂载可写根目录，并在禁网时注入 `--unshare-net`。
 */
export function buildBwrapArgv(binaryPath: string, argv: string[], policy: SandboxPolicy): string[] {
  const result: string[] = [
    binaryPath,
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
  ]

  if (!policy.allowNetwork) {
    result.push('--unshare-net')
  }

  for (const root of policy.readableRoots) {
    result.push('--ro-bind', root, root)
  }

  for (const root of policy.writableRoots) {
    result.push('--bind', root, root)
  }

  result.push('--proc', '/proc', '--dev', '/dev', '--', ...argv)
  return result
}

const DEFAULT_SEATBELT_DENIALS = [
  'sandbox_apply:',
  'operation not permitted',
  'deny(1) file-write',
  'deny(1) network',
]

const DEFAULT_BWRAP_DENIALS = [
  'bwrap:',
  'read-only file system',
  'operation not permitted',
  'permission denied',
  'network is unreachable',
]

/**
 * 本地沙箱提供者（`ctx.sandbox`）。
 * 严格遵循 fail-closed 原则：如果后端不可用，抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`。
 */
export class LocalSandboxProvider {
  private readonly forcedBackend: 'auto' | 'seatbelt' | 'bwrap' | 'unavailable'
  private readonly probeBinary: (name: string) => string | null
  private readonly defaultRunnerFailureRule?: RunnerFailureRule

  constructor(options: LocalSandboxProviderOptions = {}) {
    this.forcedBackend = options.backend ?? 'auto'
    this.probeBinary = options.probeBinary ?? defaultProbeBinary
    this.defaultRunnerFailureRule = options.defaultRunnerFailureRule
  }

  /** 描述当前平台与沙箱后端的探测状态。 */
  describe(): SandboxBackendDescription {
    if (this.forcedBackend === 'unavailable') {
      return {
        platform: process.platform,
        backend: 'unavailable',
        binaryPath: null,
        available: false,
        reason: '后端已被显式配置为 unavailable（fail-closed）',
      }
    }

    const target =
      this.forcedBackend === 'auto'
        ? process.platform === 'darwin'
          ? 'seatbelt'
          : process.platform === 'linux'
            ? 'bwrap'
            : 'unavailable'
        : this.forcedBackend

    if (target === 'seatbelt') {
      const bin = this.probeBinary('sandbox-exec')
      return bin
        ? { platform: process.platform, backend: 'seatbelt', binaryPath: bin, available: true }
        : {
            platform: process.platform,
            backend: 'unavailable',
            binaryPath: null,
            available: false,
            reason: '未找到 sandbox-exec 可执行文件',
          }
    }

    if (target === 'bwrap') {
      const bin = this.probeBinary('bwrap')
      return bin
        ? { platform: process.platform, backend: 'bwrap', binaryPath: bin, available: true }
        : {
            platform: process.platform,
            backend: 'unavailable',
            binaryPath: null,
            available: false,
            reason: '未找到 bwrap 可执行文件',
          }
    }

    return {
      platform: process.platform,
      backend: 'unavailable',
      binaryPath: null,
      available: false,
      reason: `当前平台 ${process.platform} 暂无支持的 OS 沙箱后端`,
    }
  }

  /**
   * 将原始命令 `argv` 约束到给定 `policy` 对应的沙箱后端中。
   * - 仅当 `policy.bypassSandbox === true` 时才允许直接透传。
   * - 其余情况下若后端不可用，必须抛出 `SandboxUnavailableError('SANDBOX_UNAVAILABLE')`。
   */
  confine(
    argv: string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
    runnerFailureRule?: RunnerFailureRule,
  ): ConfinedArgv {
    if (signal?.aborted) {
      throw new Error('Sandbox confine aborted before launch')
    }
    if (argv.length === 0) {
      throw new Error('Sandbox confine requires non-empty argv')
    }

    const effectiveRule = runnerFailureRule ?? this.defaultRunnerFailureRule

    if (policy.bypassSandbox) {
      return {
        backend: 'bypass',
        argv: [...argv],
        originalArgv: [...argv],
        policy,
        denialSignatures: [],
        runnerFailureRule: effectiveRule,
      }
    }

    const desc = this.describe()
    if (!desc.available || !desc.binaryPath || desc.backend === 'unavailable') {
      throw new SandboxUnavailableError(
        `[SANDBOX_UNAVAILABLE] 无法在无沙箱保护下执行命令: ${desc.reason ?? 'backend unavailable'}`,
        desc.backend,
      )
    }

    if (desc.backend === 'seatbelt') {
      const built = buildSeatbeltArgv(desc.binaryPath, argv, policy)
      return {
        backend: 'seatbelt',
        argv: built.argv,
        originalArgv: [...argv],
        sbplProfile: built.sbplProfile,
        policy,
        denialSignatures: DEFAULT_SEATBELT_DENIALS,
        runnerFailureRule: effectiveRule,
      }
    }

    return {
      backend: 'bwrap',
      argv: buildBwrapArgv(desc.binaryPath, argv, policy),
      originalArgv: [...argv],
      policy,
      denialSignatures: DEFAULT_BWRAP_DENIALS,
      runnerFailureRule: effectiveRule,
    }
  }
}

function defaultProbeBinary(name: string): string | null {
  const candidates =
    name === 'sandbox-exec'
      ? ['/usr/bin/sandbox-exec']
      : ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']
  for (const p of candidates) {
    if (isExecutableFile(p)) return p
  }
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const p = path.join(dir, name)
    if (isExecutableFile(p)) return p
  }
  return null
}

/** 沙箱运行结果分类结果。 */
export interface SandboxRunClassification {
  kind: 'success' | 'runner_failure' | 'sandbox_denied' | 'command_error'
  matchedSignature?: string
  reason: string
  /** 经过 `informationalLines` 过滤后剩余的有效 stderr 行。 */
  filteredStderrLines: string[]
}

/**
 * Postmortem 0004 多证据沙箱运行结果分类器。
 *
 * 判定顺序（严格不可颠倒）：
 * 1. 先按忽略大小写整行精确匹配，排除 `runnerFailureRule.informationalLines`；
 * 2. 若 `exitCode === 0` 或命中 `runnerFailureRule.allowedExitCodes`，直接判定为 `'success'`；
 * 3. 在过滤后的 stderr 行中检查 `runnerFailureRule.fatalSignatures`，命中则判定为 `'runner_failure'`；
 * 4. 在过滤后的 stderr 行中检查 `confined.denialSignatures`，命中则判定为 `'sandbox_denied'`；
 * 5. 其余非零退出码归类为 `'command_error'`。
 */
export function classifySandboxRunResult(
  exitCode: number | null,
  stderr: string,
  confined: Pick<ConfinedArgv, 'denialSignatures' | 'runnerFailureRule'>,
): SandboxRunClassification {
  const rule = confined.runnerFailureRule
  const informationalSet = new Set(
    (rule?.informationalLines ?? []).map((line) => line.trim().toLowerCase()),
  )

  const filteredStderrLines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !informationalSet.has(line.toLowerCase()))

  // 规则 1：允许的退出码（含 0）优先级最高，避免无害 stderr 误触发拒绝分类。
  if (exitCode === 0) {
    return {
      kind: 'success',
      reason: '退出码为 0',
      filteredStderrLines,
    }
  }
  if (exitCode !== null && rule?.allowedExitCodes?.includes(exitCode)) {
    return {
      kind: 'success',
      reason: `退出码 ${exitCode} 位于 RunnerFailureRule.allowedExitCodes 白名单中`,
      filteredStderrLines,
    }
  }

  const normalizedLines = filteredStderrLines.map((line) => line.toLowerCase())

  // 规则 2：先匹配 RunnerFailureRule.fatalSignatures（工具/运行器自身故障）。
  for (const sig of rule?.fatalSignatures ?? []) {
    const lowerSig = sig.toLowerCase()
    if (normalizedLines.some((line) => line.includes(lowerSig))) {
      return {
        kind: 'runner_failure',
        matchedSignature: sig,
        reason: `命中 RunnerFailureRule.fatalSignatures: ${sig}`,
        filteredStderrLines,
      }
    }
  }

  // 规则 3：再匹配沙箱拒绝特征。
  for (const sig of confined.denialSignatures) {
    const lowerSig = sig.toLowerCase()
    if (normalizedLines.some((line) => line.includes(lowerSig))) {
      return {
        kind: 'sandbox_denied',
        matchedSignature: sig,
        reason: `命中沙箱拒绝特征: ${sig}`,
        filteredStderrLines,
      }
    }
  }

  // 规则 4：普通命令失败。
  return {
    kind: 'command_error',
    reason: `命令以非零退出码结束 (${String(exitCode)})，未命中运行器或沙箱拒绝特征`,
    filteredStderrLines,
  }
}
```

<!-- END FULL-SOURCE:stage10-ex1-sandbox -->

---

## 前沿拓展

在生产级 Agent 基础设施里，OS 进程沙箱正从单机 `sandbox-exec` / `bwrap` 进一步向两极演进：

- **更轻的内核隔离原语**：Linux 端越来越普遍地组合 **Landlock LSM**（无需 root 或用户命名空间即可在进程内部不可逆地收紧文件系统权限）与 **seccomp-bpf**（按系统调用号白名单裁剪攻击面），避免某些容器环境禁掉 `unshare` 后 `bwrap` 无法启动的问题；
- **更强的微虚拟机边界**：当 Agent 需要执行完全不可信的第三方包安装或任意原生代码时，云端运行时通常会把隔离层级从进程沙箱抬升到 **Firecracker / Kata Containers / gVisor**，并用同一套 `SandboxPolicy` 描述抽象屏蔽底层差异。无论底层换成哪一种隔离技术，本讲建立的四条契约——最小环境净化、诚实 `lossy` 输出读取、策略 fail-closed 与多证据失败分类——都原样适用。
