# 04 SDK、确定性评测门禁与四起官方事故复盘（0001–0004）

前几章完成了 CLI、Web Studio 和 Electron 桌面端三个面向人类用户的入口。但在真实研发组织里，Agent 同样需要被**其他程序**稳定地调用（CI 机器人、内部研发门户、批量重构脚本），也需要一套不依赖“我觉得这次跑得还不错”的客观评测门禁。更现实的是，哪怕你把架构画得再工整，生产环境依然会暴露单元测试抓不到的深层集成缺陷。

本章做两件事：第一，拆解 **`DshSdkClient`** 与确定性 **`EvalHarness`** 如何让 Agent 变成可嵌入、可回归、可纳入 CI 阻断的工程组件；第二，把 **Postmortem 0001 至 0004** 这四起真实发生的官方事故放在同一张矩阵里做统一复盘，分析它们为什么都能穿透“高行覆盖率单元测试”，以及每一起事故最终如何固化为一条会真正失败的回归测试。

---

## `DshSdkClient`：面向程序调用的类型安全客户端

很多团队在尝试自动化调用 Agent 时，第一步是直接用 `child_process.exec('dsh --prompt "..."')` 拼字符串再解析终端输出。这种做法很快就会在三个地方崩塌：输出里混入了 ANSI 颜色码和进度条导致 JSON 解析失败；无法在单次长任务中接收流式进度或精准传递 `AbortSignal`；并发调用时缺少统一的错误码分类和会话隔离契约。

`DshSdkClient` 提供了与 CLI/Web 共享同一套协议层的轻量 TypeScript SDK。它的设计遵循三个克制的原则：

1. **传输无关（Transport-Agnostic）**：同一个客户端接口既可以直连本地进程内的运行时适配器（用于单元测试和嵌入式脚本），也可以通过 HTTP/SSE 或 ACP NDJSON 连接到远端/本地常驻的 `dsh` 服务宿主。调用方无需因为部署拓扑变化而重写业务代码。
2. **显式生命周期与取消传播**：每一次 `run()` 或 `stream()` 调用都接受标准 `AbortSignal`，并返回结构化的回合结果（最终文本、工具调用摘要、token 用量、结束原因与 `sessionId`）。取消信号会一路穿透到 LLM HTTP 请求与底层工具子进程组，避免调用方超时放弃后，后台 Agent 仍在继续改代码。
3. **稳定错误语义**：把网络超时、鉴权失败、沙箱不可用（`SANDBOX_UNAVAILABLE`）、未知工具（`UNKNOWN_TOOL`）与模型循环熔断等错误映射为可判别的枚举码，绝不要求业务代码去用正则表达式匹配人类可读的英文报错句子。

![DshSdkClient 调用链路与确定性 EvalHarness CI 门禁](/images/v7-sdk-and-eval-harness.svg)

```ts
export interface SdkRunRequest {
  readonly prompt: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly signal?: AbortSignal
  readonly maxTurns?: number
}

export interface SdkToolSummary {
  readonly toolName: string
  readonly ok: boolean
  readonly errorCode?: string
  readonly durationMs: number
}

export interface SdkRunResult {
  readonly sessionId: string
  readonly outputText: string
  readonly toolCalls: readonly SdkToolSummary[]
  readonly inputTokens: number
  readonly outputTokens: number
  readonly finishReason: 'stop' | 'max_turns' | 'aborted' | 'error'
}

export interface DshSdkTransport {
  executeRun(req: SdkRunRequest): Promise<SdkRunResult>
}

export class DshSdkClient {
  constructor(private readonly transport: DshSdkTransport) {}

  async run(req: SdkRunRequest): Promise<SdkRunResult> {
    if (!req.prompt.trim()) {
      throw new Error('DshSdkClient.run requires a non-empty prompt')
    }
    if (req.signal?.aborted) {
      return {
        sessionId: req.sessionId ?? 'aborted',
        outputText: '',
        toolCalls: [],
        inputTokens: 0,
        outputTokens: 0,
        finishReason: 'aborted',
      }
    }
    return this.transport.executeRun(req)
  }
}
```

对于需要连续追问的多轮自动化任务，`DshSdkClient` 会显式要求复用返回的 `sessionId`（并在任务结束后提供 `dispose()` 释放会话租约）。这种显式状态归属让 CI 流水线里的几十个并发 PR 审查任务彼此完全隔离，不会出现串上下文或互相覆盖工作区的问题。

---

## 确定性 `EvalHarness`：把 Agent 质量变成 CI 可阻断的硬指标

传统软件工程依靠单元测试断言 `f(x) === y`，但 Agent 的真实推理链路带有模型随机性、外部 API 延迟与工具副作用。如果在每一次 PR 的 CI 里都直接调用线上大模型并靠肉眼判断输出“像不像对的”，评测很快就会因为费用高、波动大、运行慢而被工程师跳过。

`EvalHarness` 采用**双层确定性门禁**解决这个问题：

- **第一层：无密钥确定性回放层（Keyless Deterministic CI Gate）**：每一个核心评测用例（fixture）由三部分组成——受控初始工作区快照、预置的回放响应序列（或局部脚本化 mock adapter）以及**独立于文本快照的语义断言**。它不需要 API key，几秒钟内就能在每次 PR 上跑完，重点检验：工具注册是否完整、配置是否按预期加载、沙箱分类器是否正确、是否出现 `UNKNOWN_TOOL` 或死循环熔断、以及事件日志结构是否合法。
- **第二层：真实模型周期性基准层（Nightly / Release Benchmark）**：使用固定的公开或内部任务集（代码修复、日志诊断、多文件重构），统计任务通过率（`pass@1`）、平均工具调用步数、token 成本与 P95 延迟，并与上一版基线比较，防止提示词或路由策略改动导致隐性退化。

下面这段 `EvalHarness` 判定逻辑特意加入了一条从 **Postmortem 0002** 学来的硬性语义守卫：哪怕输出文本与历史快照完全一致，只要轨迹中出现了 `UNKNOWN_TOOL` 或超出预算的重复失败，评测门禁依然直接判定为失败。

```ts
export interface EvalCaseExpectation {
  readonly mustCallTools?: readonly string[]
  readonly forbidErrorCodes?: readonly string[]
  readonly maxTurns: number
  readonly requireStopFinish: boolean
}

export interface EvalCaseVerdict {
  readonly caseId: string
  readonly passed: boolean
  readonly failures: readonly string[]
}

export function evaluateRunResult(
  caseId: string,
  result: SdkRunResult,
  expected: EvalCaseExpectation,
): EvalCaseVerdict {
  const failures: string[] = []
  const forbidden = new Set(expected.forbidErrorCodes ?? ['UNKNOWN_TOOL', 'SANDBOX_UNAVAILABLE'])

  if (expected.requireStopFinish && result.finishReason !== 'stop') {
    failures.push(`Expected finishReason "stop", got "${result.finishReason}"`)
  }
  if (result.toolCalls.length > expected.maxTurns) {
    failures.push(`Tool calls ${result.toolCalls.length} exceeded maxTurns ${expected.maxTurns}`)
  }
  for (const call of result.toolCalls) {
    if (call.errorCode && forbidden.has(call.errorCode)) {
      failures.push(`Forbidden errorCode "${call.errorCode}" from tool "${call.toolName}"`)
    }
  }
  for (const requiredTool of expected.mustCallTools ?? []) {
    if (!result.toolCalls.some((c) => c.toolName === requiredTool && c.ok)) {
      failures.push(`Required tool "${requiredTool}" did not succeed`)
    }
  }

  return {
    caseId,
    passed: failures.length === 0,
    failures,
  }
}
```

这里体现了一个常被忽略的工程观念：**快照比对（snapshot testing）证明的是“输出与上次录制一致”，而不是“上次录制是对的”**。如果不加上 `forbidErrorCodes` 这类独立语义断言，一次批量刷新快照就可能把系统性故障悄悄固定成新的“标准答案”。

---

## 四起官方事故复盘（Postmortem 0001–0004）统一矩阵

把四起官方复盘并排摆在一起看，会发现一个令人清醒的共同特征：**它们全部通过了高覆盖率的单元测试，全部是在真实入口路径或真实系统边界上才暴露出来的**。下表将四起事故的根因、误导信号、修复措施与对应回归测试收拢在同一视角下：

![Postmortem 0001 至 0004 根因、盲区与回归测试防护矩阵](/images/v7-four-postmortems-matrix.svg)

| 事故编号 | 表象症状 | 真实根因 | 为什么原测试没抓住 | 固化的回归防护 |
| --- | --- | --- | --- | --- |
| **PM-0001** | ACP 连接 `session/new` 与 `session/load` 崩溃，报 `cannot get property without inject` | (1) `export default apply` 让 Loader `unwrapExports` 丢弃了同级命名导出 `inject`；(2) 可选服务通过 traceable shadow 代理按仅向祖先的 fiber 遍历读取失败 | 单元测试手动构造 `{ name, inject, apply }` 并平铺挂在根上下文，绕开了真实 Loader 与 shadow 边界 | 删除默认导出；可选服务统一改用 `ctx.get(name)`；新增无密钥子进程 `session/new` 真实 stdio E2E 测试并显式设置 `TSX_TSCONFIG_PATH` |
| **PM-0002** | 七个文件系统快照场景全部调用失败，返回 `UNKNOWN_TOOL` | `cordis.yml` 在配置项元数据 `disabled` 上误用 `!!js`；该字段当时未被插值，原始表达式对象恒为 truthy，导致文件系统插件永久禁用 | 快照刷新把通用的失败工具卡片与 `UNKNOWN_TOOL` 当成新预期输出接受下来，只证明了确定性回放 | 改用显式固定全权限 overlay `fs.cordis.yml`；静态校验脚本拒绝非法位置的 `!!js`；快照框架与 `EvalHarness` 显式拒绝 `UNKNOWN_TOOL` |
| **PM-0003** | Web agent 把白屏页面和替代端口（3334）当作验收成功，未验证用户原本打开的 3081 | 缺少当前 GUI origin 与运行模式身份信息；裸 Vite 在缺少 `window.__DSH_BOOT__` 时仍返回 HTTP 200；通过 shell `&` 绕过受管后台任务 | 只检查传输层 HTTP 200，未验证真实宿主注入与原页面状态；早期测试依赖进程超时而非自然快速失败 | 通过提示词与 `$DSH_WEB_URL` 发布规范 URL；独立 Vite 服务模式在 `listen()` 前主动拒绝启动；补齐真实路径的同端口构建与 HMR 测试 |
| **PM-0004** | 旧版 Landlock ABI 上，`ripgrep` 无匹配退出码 1 被误判为 `SANDBOX_UNAVAILABLE` | 共享前缀 `landlock-run:` 同时用于无害部分强制执行通知与退出码 125 的致命失败；宽泛子串匹配把子进程正常退出码错归给 launcher | Mock 提供方从不模拟“先打印信息性通知再以非零码退出”；真实内核测试在完整 ABI 主机上被跳过 | 引入结构化 `RunnerFailureRule`：先精确排除信息性通知行，再要求允许退出码与逐行致命证据同时成立；新增确定性模拟边界测试与组合快照 |

把这四起事故浓缩成四条可直接用于日常代码评审的工程准则：

1. **测试必须走真实入口路径（PM-0001）**：覆盖率证明的是“代码行被执行过”，不是“产品按交付方式启动后能工作”。哪怕核心操作不调用大模型，也至少要有一条无密钥子进程测试穿过真实的模块加载器与服务拓扑。
2. **语法合法不等于语义生效，快照刷新不等于正确性审查（PM-0002）**：凡是允许表达式或动态标签的配置层，都要明确记录并静态校验求值作用域；语义上绝不应该发生的错误码（如 `UNKNOWN_TOOL`）必须在断言层硬阻断。
3. **传输就绪不等于应用就绪（PM-0003）**：HTTP 200、构建成功、进程存在、目标页面真正更新，是四个彼此独立的事实。自动化验收必须锚定确切的 origin 和受管任务生命周期，不能用替代服务证明原服务已经生效。
4. **归因需要多重证据合取（PM-0004）**：共享日志前缀不是协议。区分“通知”与“致命错误”必须结合精确排除规则与退出状态码门控，而且适配器绝不能用粗糙的通用错误吞掉下层结构化的真实原因。

---

## 小结

`DshSdkClient` 让 Agent 能够被其他程序以强类型、可取消、错误语义稳定的方式集成；`EvalHarness` 则通过无密钥确定性回放与语义硬断言，把质量验收前移到每一次 PR。四起官方复盘提醒我们：最昂贵的缺陷往往不出现在算法公式里，而是隐藏在加载器约定、配置插值边界、服务身份缺失与带内日志误归因之中——而只有沿着真实入口编写会失败的回归测试，这些教训才会真正留下来。

---

## 动手练习

1. **测试 `DshSdkClient` 的前置取消**：创建一个已经调用过 `controller.abort()` 的 `AbortController`，传入 `client.run({ prompt: 'test', signal: controller.signal })`，断言返回值 `finishReason === 'aborted'` 且底层 `transport.executeRun` 从未被调用。
2. **复现 PM-0002 语义拦截**：构造一份模拟 `SdkRunResult`（`finishReason: 'stop'`，但某条工具调用带有 `errorCode: 'UNKNOWN_TOOL'`），传入 `evaluateRunResult`，确认返回 `passed === false` 并准确列出失败原因。
3. **用代码演练 PM-0004 分类规则**：写一个纯函数 `classifyLandlock(exitCode, stderr)`，分别测试以下三种输入：(a) `exitCode = 1`，`stderr = 'landlock-run: partial enforcement (older Landlock ABI)'`；(b) `exitCode = 125`，`stderr = 'landlock-run: failed to apply ruleset'`；(c) `exitCode = 125`，`stderr = 'landlock-run: partial enforcement (older Landlock ABI)\nchild exited 125'`。验证只有 (b) 被判为致命沙箱故障。
4. **自查你手头的测试套件**：挑一个你最近写过的模块，检查它的集成测试是否绕过了真实加载器、环境变量或配置合并路径，并写下至少一条无需外部密钥即可在 CI 中稳定运行的真实路径回归测试方案。
