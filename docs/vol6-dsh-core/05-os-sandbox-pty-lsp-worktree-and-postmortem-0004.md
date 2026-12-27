# 05 OS 沙箱、PTY/LSP、Worktree 与 Postmortem 0004

当 Agent 从“只会读写文件的助手”进化成“能自己跑编译、起测试、查类型报错、并行开分支干活的工程执行体”时，它开始直接与操作系统的进程表、文件系统权限、网络栈和 Git 仓库打交道。这一层的任何疏漏都不再只是“回答得不太好”，而可能演变成真实的环境损坏：一条拼错的命令删掉工作区外的文件、一个没被回收的后台 dev server 永远占着端口、或者一次错误的重试分类让沙箱故障被误判成“用户脚本写错了”并在无保护状态下静默重试。

`@my-dsh/runtime` 承担的正是这些脏活与硬边界：以 **Seatbelt SBPL / Bubblewrap (bwrap) 的 fail-closed OS 沙箱**锁死进程权限；通过 **Postmortem 0004 与 `RunnerFailureRule`** 把“沙箱自身故障”和“命令业务失败”严格拆开；提供统一的 Shell / Terminal PTY / Jobs 进程管理；内嵌基于 `ts.createLanguageService` 的实时 LSP 服务；构建真实的 `git worktree` 隔离池与 SSH `ExecHost`；并在长程任务编排层落地 **配对平衡压缩（Pair-Balanced Compaction）、Goal CAS、Subagents 与 `AgentTeam` DAG**。

---

## Seatbelt SBPL / Bubblewrap：Fail-Closed 的操作系统沙箱

纯应用层的命令黑名单（例如正则匹配 `rm -rf /`）在安全工程里几乎等价于纸糊的门：只需换一个变量拼接、子壳调用、或者写进临时 Python 脚本就能轻易绕过。真正可靠的隔离必须下沉到**操作系统内核边界**：

- **macOS**：使用 `sandbox-exec` 配合动态生成的 **Seatbelt SBPL（Sandbox Profile Language）** 策略文件，默认 `(deny default)`，仅显式放行工作区目录写入、必要的只读系统库与可控临时目录，并按策略关闭出站网络。
- **Linux**：使用 **Bubblewrap（`bwrap`）** 创建独立的 Mount/PID/IPC/Network 命名空间，将根目录与系统工具以 `--ro-bind` 只读挂载，仅将目标工作区与隔离 `TMPDIR` 以 `--bind` 可写挂载，并在需要禁网时开启 `--unshare-net`。

这套沙箱设计遵循一条不容妥协的铁律——**Fail-Closed（失败即拒绝）**：如果当前平台找不到可用的 `sandbox-exec` 或 `bwrap`，或者策略生成失败、沙箱启动器自身报错，运行时**绝不能**悄悄降级为“在宿主机裸跑命令”。它必须立即拒绝执行并把明确的环境错误返回给上层，直到用户显式切换到非沙箱模式或修复沙箱依赖。

---

## Postmortem 0004：`RunnerFailureRule` 与失败归因错位

有了 Fail-Closed 沙箱后，工程团队很快遇到了另一起极具迷惑性的真实事故（**Postmortem 0004**）。

**发生了什么？** 在一次 macOS 系统升级与受限容器测试中，`sandbox-exec` 在启动阶段因为一条非法的 SBPL 规则语法错误直接退出并返回了非零退出码 `71`（stderr 中包含 `sandbox-exec: line 12: syntax error`）。然而，当时的命令执行器只看了 `exitCode !== 0`，就把这次启动失败原封不动地打包成了普通的 `tool_result: { isError: false, exitCode: 71, stderr: "..." }` 回传给模型。结果，模型以为是自己写的 shell 命令语法有问题，开始一遍又一遍地改写命令、换 `bash`、加引号、甚至试图用 `chmod` 或 `sudo` 去“修复权限”——在白白烧掉十几轮 token 后才被迫停下。

**根因：** 执行器缺少对**“基础设施/沙箱自身故障（Runner Failure）”**与**“被执行命令的业务失败（Command Failure）”**的分类边界。退出码为 `1` 且 stderr 是 `AssertionError` 属于业务失败，应该交给模型去修代码；而退出码为 `71` / `125` / `ENOENT` 且 stderr 命中 `sandbox-exec:` 或 `bwrap:` 启动错误，属于 **Runner Failure**，此时沙箱根本没有成功拉起目标命令！

![OS 沙箱 Fail-Closed 策略与 Postmortem 0004 RunnerFailureRule 分类器](/images/v6-sandbox-pm0004-classifier.svg)

修复方案是引入显式、可测试的 **`RunnerFailureRule` 分类器**，将每次执行结束后的信号严格分流为三种结局：

```ts
export type ExecutionOutcome =
  | { kind: 'ok'; exitCode: 0 }
  | { kind: 'command_failure'; exitCode: number; signal?: string }
  | { kind: 'runner_failure'; ruleId: string; reason: string; retryable: boolean }

export interface RunnerFailureRule {
  id: string
  match: (exitCode: number | null, stderr: string, spawnErrorCode?: string) => boolean
  reason: string
  retryable: boolean
}

export const DEFAULT_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [
  {
    id: 'seatbelt-syntax-or-init',
    match: (code, stderr) =>
      (code === 65 || code === 71) && /sandbox-exec:/i.test(stderr),
    reason: 'macOS Seatbelt sandbox failed to initialize profile',
    retryable: false,
  },
  {
    id: 'bwrap-namespace-denied',
    match: (code, stderr) =>
      code !== 0 && /bwrap:\s*(Creating new namespace failed|Can't mount|Failed to)/i.test(stderr),
    reason: 'Linux bubblewrap namespace or mount setup failed',
    retryable: false,
  },
  {
    id: 'runner-binary-missing',
    match: (_code, _stderr, errCode) => errCode === 'ENOENT' || errCode === 'EACCES',
    reason: 'Sandbox runner binary is missing or not executable',
    retryable: false,
  },
]

export function classifyExecution(
  exitCode: number | null,
  stderr: string,
  rules: readonly RunnerFailureRule[] = DEFAULT_RUNNER_FAILURE_RULES,
  signal?: string,
  spawnErrorCode?: string,
): ExecutionOutcome {
  for (const rule of rules) {
    if (rule.match(exitCode, stderr, spawnErrorCode)) {
      return {
        kind: 'runner_failure',
        ruleId: rule.id,
        reason: rule.reason,
        retryable: rule.retryable,
      }
    }
  }
  if (exitCode === 0) return { kind: 'ok', exitCode: 0 }
  return { kind: 'command_failure', exitCode: exitCode ?? -1, signal }
}
```

一旦命中 `runner_failure`，工具管道会立刻将其标记为不可由模型自行改命令绕过的环境异常（`retryable: false`），向用户和诊断日志精准报告命中了哪条 `ruleId`，绝不诱导模型做无谓的命令试错，也绝不退回到宿主机裸跑。

---

## Shell、Terminal PTY、Jobs 与实时 TypeScript LSP

在沙箱之上，`@my-dsh/runtime` 把进程与代码智能能力抽象为四类协作服务：

- **非交互 Shell 执行器**：用于短生命周期、有明确退出码与超时的命令（构建、测试、Git 操作），强制把子进程放进独立进程组（Process Group，`detached: true`）。超时或用户取消时，向整个 `-pgid` 发送 `SIGTERM` 并在宽限期后补 `SIGKILL`，彻底杜绝“杀掉了 `pnpm test`，底下的 `node` 子进程却还在后台疯跑”的孤儿进程泄漏。
- **交互式 Terminal PTY**：借助伪终端（PTY）支持 ANSI 颜色、光标控制、全屏 TUI 程序与实时键盘输入回显，并支持 `resize(cols, rows)` 与输出环形缓冲（ring buffer），让前端重连后依然能看到最近的终端画面。
- **后台 Jobs 管理器**：对于开发服务器、监听编译或耗时较长的基准测试，支持以 `jobId` 异步托管，提供 `list`、`logs`（增量游标读取）、`sendInput` 与 `kill` 四个标准操作，并在会话 `Scope` 销毁时自动清理关联进程。
- **实时 `ts.createLanguageService` LSP**：相比每次改完一行代码就冷启动一次 `tsc --noEmit`（动辄数秒），常驻内存的 `ts.createLanguageService` 复用增量编译图与文件快照版本号（`version`）。模型或编辑器刚写完一个文件，只需更新对应快照版本，就能在毫秒级拿到精确的诊断错误（diagnostics）、定义跳转（definition）、引用查找（references）与悬停类型（hover）。

---

## 真实 `git worktree` 隔离池与 SSH `ExecHost`

当我们需要多个子 Agent 并行尝试不同修复方案，或者同时跑“重构模块 A”和“排查模块 B 的测试失败”时，让它们共享同一个工作目录必然导致相互覆盖和 `git index.lock` 冲突。`@my-dsh/runtime` 的 **Worktree Pool** 为每个隔离任务按需创建真实的 `git worktree add --detach`（或独立分支 worktree），复用主仓库的 `.git/objects` 对象库，磁盘开销极小，却拥有完全独立的工作树、暂存区与 `node_modules` 链接策略。

任务完成后，主控流程可以安全地比较各 worktree 的 `git diff` 与测试通过率，只合入获胜方案，再通过 `git worktree remove --force` 与 `git worktree prune` 干净回收目录。

与此同时，为了支持远程开发机与 GPU 训练节点，`@my-dsh/runtime` 把“在哪里执行命令和读写文件”抽象为 **`ExecHost`** 接口（本地实现 `LocalExecHost` 与远程实现 `SshExecHost`）。上层的 Shell、文件读写和沙箱策略只需面向 `ExecHost` 编程，无需关心目标文件是在本机 SSD 上还是通过 SSH 多路复用连接（`ControlMaster`）触达的远端工作站上。

---

## 配对平衡压缩、Goal CAS、Subagents 与 `AgentTeam` DAG

在长程多步骤任务中，上下文窗口、目标状态和子任务协作同样需要严格的不变量保护。

![Git Worktree 隔离池、配对平衡压缩与 AgentTeam DAG](/images/v6-worktree-compaction-dag.svg)

1. **配对平衡压缩（Pair-Balanced Compaction）**：这是压缩器最容易犯的致命错误——如果盲目按“保留最近 10 条消息”去切分历史，很容易把第 11 条的 `assistant(tool_call id="c9")` 切进摘要里，却把第 10 条的 `tool(tool_call_id="c9")` 留在保留区。下一轮发给 LLM API 时，服务商会因为出现“孤儿 `tool_result`”直接返回 HTTP 400。配对平衡压缩在确定切分点时，会强制**把所有 `tool_call` 与其对应的全部 `tool_result` 绑定为不可拆分的原子组**：切分边界只能落在完整配对之外的干净消息间隙上。

```ts
export interface CompactableMessage {
  id: string
  role: 'user' | 'assistant' | 'tool'
  toolCallIds?: string[]
  toolCallId?: string
}

export function findSafeCompactionBoundary(
  messages: readonly CompactableMessage[],
  targetSplitIndex: number,
): number {
  let idx = Math.max(0, Math.min(targetSplitIndex, messages.length))
  // 向右推进，直到保留区头部不再出现任何孤儿 tool 结果
  while (idx < messages.length && messages[idx].role === 'tool') {
    idx += 1
  }
  // 检查切分点左侧是否仍有未闭合的 tool_call id 在右侧被引用
  const emittedBefore = new Set<string>()
  for (let i = 0; i < idx; i++) {
    for (const id of messages[i].toolCallIds ?? []) {
      emittedBefore.add(id)
    }
  }
  const hasDanglingPair = messages
    .slice(idx)
    .some((m) => m.role === 'tool' && m.toolCallId !== undefined && emittedBefore.has(m.toolCallId))

  if (hasDanglingPair) {
    let lastRelated = idx
    for (let i = idx; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'tool' && m.toolCallId && emittedBefore.has(m.toolCallId)) {
        lastRelated = i + 1
      }
    }
    return lastRelated
  }
  return idx
}
```

2. **Goal CAS（Compare-And-Swap 目标状态机）**：在多个并发子任务或后台事件同时更新当前会话的顶层目标状态（如 `active -> paused -> completed`）时，使用带版本号的 CAS 更新（`updateGoal(expectedVersion, patch)`）。如果版本号已过期，更新立即失败并要求调用方重读最新状态，避免旧事件把已经完成的任务状态重新写回 `running`。
3. **Subagents（隔离上下文子代理）**：主代理可以把独立的高噪研究任务（如遍历几十个文件定位某个 bug）派发给拥有独立上下文窗口与 `Scope` 的子代理。子代理干完活后只向主代理返回一份凝练结论，主代理的上下文不会被大量中间搜索日志污染。
4. **`AgentTeam` DAG 调度器**：对于存在显式依赖关系的多任务协作（例如“先写接口契约 -> 并行实现前端组件与后端服务 -> 最后汇总跑端到端测试”），`AgentTeam` 把任务建模为有向无环图（DAG）。启动前先做拓扑排序与环检测（Cycle Detection），运行时按就绪集合（in-degree 为 0）并发派发到独立 `worktree` 与子代理，任一前置节点失败则按策略阻塞下游并清晰上报失败链路。

---

## 动手练习

1. **验证 Postmortem 0004 分类器**：调用本章的 `classifyExecution`，分别传入：(a) `exitCode: 71, stderr: "sandbox-exec: line 8: unknown token"`；(b) `exitCode: 1, stderr: "FAIL src/auth.test.ts"`；(c) `exitCode: null, spawnErrorCode: "ENOENT"`。断言三者分别被准确分类为 `runner_failure`、`command_failure` 与 `runner_failure`。
2. **测试配对平衡压缩边界**：构造一段包含 `[user, assistant(toolCallIds: ['c1','c2']), tool('c1'), tool('c2'), assistant]` 的 5 条消息，分别测试 `targetSplitIndex = 2` 与 `targetSplitIndex = 3`，断言 `findSafeCompactionBoundary` 都不会把 `tool('c1')` 或 `tool('c2')` 与前面的 `assistant` 拆散。
3. **编写 DAG 环检测**：实现一个接收 `nodes: Array<{ id: string; deps: string[] }>` 的 `topologicalSort` 函数，测试在传入 `A -> B -> A` 循环依赖时能够确定性地抛出错误，而在传入钻石依赖（`A -> B, A -> C, B+C -> D`）时能正确输出分层就绪批次。
4. **思考题**：如果 `SshExecHost` 在执行长命令中途发生短暂网络闪断，为什么直接重连并重新下发同一条写操作命令是不安全的？你会如何在协议层为远程命令引入任务 ID 与输出游标续读？
