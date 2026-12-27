# 6.5 阶段 6 大作业实战：从零构建『DSH-Ext Workbench』

> **项目定位**：在阶段 5 `Mini-Claude-Code` 底座之上，零入侵挂载 **Agent Skills 渐进式披露、零依赖 MCP JSON-RPC 2.0 桥接器（支持真实 stdio 子进程与 loopback）和 `node:vm` PTC 程序化工具调用沙箱**，组装成一套可以本地离线演示、也能切到真实 API Key 运行的能力扩展工作台 **`DSH-Ext Workbench`**。
>
> **参考实现目录**：`stages/stage-06-skills-mcp-ptc/capstone/`
> **常用命令**：`pnpm stage6:capstone`（全链路协同演示）｜ `pnpm stage6:cli`（交互式终端）

---

## 1. 产品需求规格与系统架构

这个项目刻意守住了一条边界：**不改 `agent-loop.ts`、`tool-pipeline.ts` 或 `session-engine.ts` 的一行代码**。新增的三个能力生态全部通过 `ctx.plugin(...)` 挂进来，所有工具调用统一回流 Stage 4 `ctx.tools.executeBatch()`。

| 模块 | 文件名 | 核心职责 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 技能生态层 | `skills-registry.ts` | `ctx.skills`、`SKILL.md` frontmatter 解析、Scope + Rank 优先级裁决、紧凑 `<available-skills>` 目录与 `skill` 按需加载工具 | 6.1 |
| MCP 桥接层 | `mcp-bridge.ts` | `ctx.mcp`、JSON-RPC 2.0 `initialize` / `tools/list` / `tools/call`、真实 `StdioMcpTransport` 与 `LoopbackMcpTransport`、`ctx.effect()` 断连注销 | 6.2 |
| 示例 MCP 服务端 | `sample-mcp-server.ts` | 可独立运行的本地 MCP Stdio 服务器，暴露 `kv_set`、`kv_get`、`math_stats`、`server_info` | 6.2 |
| PTC 运行时 | `ptc-runtime.ts` | `ctx.ptcRuntime`、`node:vm` 无原型沙箱、跨 Realm 无损 JSON 校验、双层超时与 `AbortSignal`、`tools.*` 安全绑定回流 Stage 4 与 `run_code` 工具 | 6.3～6.4 |
| 工作台总装器 | `workbench.ts` | `createDshExtWorkbench()` 纯插件拼装 Stage 1～6 全部能力，内置 3 步协同离线剧本与 `DEEPSEEK_API_KEY` 自动切换 | 6.5 |
| 交互式终端 | `cli.ts` | 提供 `/skills`、`/mcp`、`/tools`、`/ptc <JS代码>` 与完整对话流式终端 | 6.5 |
| 全链路演示 | `demo.ts` | 自动创建临时工作区跑完 Skills 目录、真实 stdio MCP 连接、ReAct 协同审计与 PTC 读 `.env` 拦截演示 | 6.5 |
| 验收测试 | `dsh-ext.test.ts` | 5 组 Vitest 自动化测试覆盖三大生态核心不变式与端到端协同 | 验收 |

![阶段 6：Agent Skills 渐进式披露 与 MCP JSON-RPC stdio 桥接](/images/stage6-skills-and-mcp.svg)

---

## 2. 分 6 步从零实现复盘

### Step 1：先筑牢 `ctx.skills` 渐进式披露（`skills-registry.ts`）

先实现 `parseSkillFrontmatter()` 和 `SKILL_NAME_RE` kebab-case 校验，再实现 `FileSystemSkillProvider`、`InMemorySkillProvider` 与 `SkillRegistry`。重点检查三件事：
1. `renderModelCatalog()` 只渲染 `modelInvocable: true` 的 `name`、`description`、`whenToUse`，绝不泄露正文与绝对路径；
2. 宿主在首次 Turn 前调用 `await skills.warmup('root')`，确保 `system-prompt/assemble` 同步读到预热好的目录；
3. 注册 `skill` 工具时标记 `isConcurrencySafe: true`，允许模型同批并行加载多个技能。

这套 `ctx.skills` 实现完整保留了 Scope 链 + Rank 顺序双重裁决（近层直接赢、同层按 rank / 提供方顺序 / 本地顺序裁决）、`SKILL_NAME_RE` 白名单校验以及 `SkillInvocationPolicy` 双开关。如果你要把这套代码往团队内部工具演进，可以顺手加上 `SkillProviderControl.invalidate()` 和 `SKILL_INVALID_DEFINITION` 快速失败；Chokidar 分段文件监听与多机目录语义则会在第 10～11 阶段的工程化扩展中继续推进。

### Step 2：实现零依赖 MCP 协议与示例服务端（`mcp-bridge.ts` & `sample-mcp-server.ts`）

把请求分发逻辑抽成 `dispatchMcpRequest()` 纯函数，让 `LoopbackMcpTransport`（内存零开销测试）和 `StdioMcpTransport`（真实子进程管道通信）复用同一套协议状态机。

验证两条容易踩坑的约束：
1. `sample-mcp-server.ts` 绝不向 `stdout` 打印任何非 JSON-RPC 文本——所有诊断信息走 `stderr`；
2. `McpClientManager.connect()` 使用 `targetOwner.effect(() => void this.disconnect(serverId))`，保证销毁时远端工具与子进程一并清空，且 `close()` 在 `SIGTERM` 1.5 秒未退出时兜底 `SIGKILL`。

### Step 3：构建 `node:vm` PTC 沙箱并回流 Stage 4（`ptc-runtime.ts`）

重点落实四条不变式：
1. 所有异常统一收敛进 `PtcRunResult.error`（`syntax` / `runtime` / `timeout` / `abort` / `boundary`），`run()` 永不 reject；
2. `validateLosslessJson()` 使用兼容跨 Realm 的纯对象判断，避免 VM 沙箱内字面量对象因 `Object.prototype` 不相等被误判；
3. 同步 `vm` `timeout` 加异步 `Promise.race` + `AbortSignal` 双层收口，同时拦住 `while (true) {}` 和异步死等；
4. `buildToolBindings()` 排除 `run_code` 自身并把所有 `tools.*` 绑定重新投入 `ctx.tools.executeBatch()`，让审批与单调守卫完整生效。

在[阶段 11.1：MCP Streamable HTTP、ACP 与有状态 PTC](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) 中，我们会在此基础上把运行时升级为支持三个正交契约的完整形态：`programFormat`（`function-body` / `repl` / `scoped-repl` / `script`）、`stateOwner` / `release(owner)`（进程内对象身份驱动的可选状态生命周期，绝不进持久 Session），以及 `PtcRunSandbox` 的三个独立事实（`mode` / `denied` / `enforcement`）。

### Step 4：完成纯插件总装（`workbench.ts`）

对比阶段 5 的 `coding-agent.ts`，新增整套 Skills + MCP + PTC 生态只需要多挂 3 行 `ctx.plugin(...)`：

```ts
// 1. 渐进式披露技能注册表（暴露 ctx.skills 与按需加载工具 skill）
ctx.plugin(createSkillsPlugin())
// 2. MCP JSON-RPC 2.0 桥接器（暴露 ctx.mcp，远端工具自动注入 ctx.tools）
ctx.plugin(createMcpPlugin())
// 3. node:vm 隔离沙箱运行时（暴露 ctx.ptcRuntime 与批量编排工具 run_code）
ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 3000 }))
```

这个取舍的好处很直观：主干循环的复杂度没有膨胀，任意一个扩展生态想拆掉或替换时只需要动对应的插件注册行。

### Step 5：组装交互式终端与自动化演示（`cli.ts` & `demo.ts`）

在 `cli.ts` 里可以直接敲 `/ptc return await tools.mcp_demo_server_info({})` 当作 REPL 实时调试沙箱绑定与远端 MCP 工具。`demo.ts` 会自动建一个带 `.env` 假密钥和示例 `.ts` 文件的临时工作区，按顺序跑完目录发现、真实 stdio 握手、协同审计和 PTC 越权读取拦截。

### Step 6：运行验收演示、交互终端与全部单元测试

```bash
# 1. 运行 4 个独立实验
pnpm stage6:ex1
pnpm stage6:ex2
pnpm stage6:ex3
pnpm stage6:ex4

# 2. 运行全链路协同演示（Skills + 真实 stdio MCP + PTC + .env 拦截）
pnpm stage6:capstone

# 3. 运行阶段 6 全部 5 组单元测试
pnpm test stages/stage-06-skills-mcp-ptc

# 4. 启动交互式 DSH-Ext Workbench 终端
pnpm stage6:cli
```

---

### 渐进式手敲三里程碑（V1 最小核心 → V2 核心不变量 → V3 完整实现）

不要一上来就试图一口气敲完 8 个文件。按下面三个里程碑推进，每完成一步立刻跑测试验证：

| 里程碑 | 本步只做什么 | 完成判定标准 |
| :--- | :--- | :--- |
| **V1 最小核心** | 实现 `parseSkillFrontmatter()` + `InMemorySkillProvider`（`skills-registry.ts`），以及基于 `LoopbackMcpTransport` 的 `dispatchMcpRequest()`（`mcp-bridge.ts`） | 能按 `name` 发现并加载技能正文；能走完 `initialize` → `tools/list` → `tools/call` 内存往返 |
| **V2 核心不变量** | 补齐 Scope + Rank 双重裁决、`modelInvocable` 过滤、`StdioMcpTransport` 真实子进程管道与 `ctx.effect()` 断连注销，以及 `node:vm` 无原型沙箱与 `validateLosslessJson()` 跨 Realm 校验 | `deploy-checklist` 不进模型目录；断连后远端工具清空为 `[]`；`while (true) {}` 超时且返回值含函数报 `boundary` |
| **V3 完整实现** | 实现 `buildToolBindings()` 把所有 `tools.*` 回流 Stage 4 `ctx.tools.executeBatch()`，完成 `createDshExtWorkbench()` 纯插件总装、`cli.ts` 与 `demo.ts` | PTC 尝试读取 `.env` 被单调守卫拦截并返回 `GUARD_DENIED`；全链路协同测试全绿 |

#### `starter/` 红绿测试实操命令

如果你想先从骨架测试入手体验 TDD（先跑红，逐个补齐 TODO，最后全绿），直接执行：

```bash
# 运行阶段 6 starter 骨架测试（红 → 绿）
pnpm test:starter stages/stage-06-skills-mcp-ptc/starter

# 完整参考实现验收测试
pnpm test stages/stage-06-skills-mcp-ptc
```

---

## 3. 验收自检清单

- [ ] `pnpm stage6:ex1` 输出中不含 `deploy-checklist`（仅人类可见），且 `git-commit` 来自高优先级 `project-dsh`
- [ ] `pnpm stage6:ex2` 通过真实子进程握手并调用 `mcp_demo_math_stats`、`mcp_demo_kv_set`、`mcp_demo_kv_get`，断连后剩余可见工具为空数组 `[]`
- [ ] `pnpm stage6:ex3` 验证 `require` / `process` / `fetch` 均为 `undefined`、`while (true) {}` 在约 80ms 超时、返回函数报 `boundary` 错误
- [ ] `pnpm stage6:ex4` 与 `pnpm stage6:capstone` 均显示 PTC 尝试读取 `.env` 时被 Stage 4 单调守卫返回 `GUARD_DENIED`
- [ ] `pnpm test stages/stage-06-skills-mcp-ptc` 显示 `5 passed (5)`

---

## 4. 常见排雷指南

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| `StdioMcpTransport` 调用一直挂起不返回 | 服务端往 `stdout` 打印了普通调试日志，或子进程启动路径错误 | 把服务端日志改为 `console.error`，确认 `sample-mcp-server.ts` 路径与 `tsx/dist/cli.mjs` 存在 |
| PTC 返回 `{ count: 5 }` 报错“必须是纯对象或数组” | 用了 `Object.getPrototypeOf(v) === Object.prototype`，被跨 Realm 原型坑了 | 使用 `ptc-runtime.ts` 中的 `isPlainCrossRealmObject` 检查 |
| `systemPrompt.assemble()` 里没看到 `<available-skills>` | 注册 provider 后未等待异步缓存预热 | 在启动完成首个 Turn 前执行 `await skills.warmup('root')` |
| `run_code` 调用 `tools.ws_list` 后 `files.map` 报不是函数 | `ws_list` 返回的是 `{ directory, entries: string[] }` 而非裸数组 | 从 `res.entries` 读取文件名数组 |
| 大作业里 `node:vm` 挡不住恶意代码怎么办 | `node:vm` 本身不是硬安全边界 | 生产环境外包 OS 级沙箱、独立子进程内存限制或微虚拟机 |

---

## 5. 进阶拓展挑战

1. **拓展 A（接一个真实社区 MCP Server）**：用 `StdioMcpTransport` 接入 `@modelcontextprotocol/server-filesystem` 或自写的 SQLite MCP Server，确认无需修改宿主核心代码即可扩展工具。
2. **拓展 B（为 `cli.ts` 加 `/skill:<name>` 斜杠命令）**：让 `userInvocable: true` 的技能可以直接由人类在终端一键触发，打通模型和人类双入口。
3. **拓展 C（PTC 子调用追踪与相邻性）**：在 `NodeVmPtcRuntime` 中记录本次脚本内部调用的每个子工具名、耗时与成功/拦截状态，结合[阶段 11.1](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) 讲解的 `tool/ptc-dispatch` 相邻性约束，设计不插入 `additionalContexts` 的审计事件格式。

---

<!-- BEGIN FULL-SOURCE:stage6-capstone-all -->

## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）

> 下面附带 **`DSH-Ext Workbench`** 的全部 **8 个完整源文件**，没有任何省略！

#### 文件 1/8：Agent Skills 注册表 skills-registry.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/skills-registry.ts`

```ts
/**
 * 阶段 6 大作业模块 1：Agent Skills 渐进式披露注册表与本地提供方（ctx.skills）
 *
 * 对应 dsh 源码：
 * - packages/skill/skill/src/index.ts
 * - packages/skill/skill-filesystem/src/index.ts
 * - packages/skill/tool-skill/src/index.ts
 * - docs/subsystems/skills.zh.md
 *
 * 核心工程智慧（为什么 2026 年的 Agent 不再把所有 SOP 塞进 System Prompt？）：
 * 1. 渐进式披露（Progressive Disclosure）：首轮系统提示词只注入极短的 Skill 目录（name + description），
 *    只有当模型真正判断需要某个技能时，才调用 `skill({ name })` 工具按需加载完整的 SKILL.md 正文！
 *    这样即便仓库里有上百份 SOP，也不会每轮白白消耗数万 Token，也不会稀释主指令注意力。
 * 2. 分层与优先级：Scope 层（最近子作用域直接覆盖父层） + 单层内 rank 优先级：
 *    project-dsh(100) < project-agents(200) < custom(300) < user-dsh(400) < user-agents(500) < bundled(600)。
 * 3. 调用策略：通过 `modelInvocable` / `userInvocable` 清晰区分“模型可见”与“仅人类命令可见”的技能。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { PromptAssembly } from '../../stage-05-agent-loop/capstone/system-prompt.ts'

/**
 * 技能来源标识：
 * 约定内置层级为 6 档固定优先级，加上 `'runtime'` 与开放字符串联合 `(string & {})`，
 * 既能保留 TypeScript 字面量自动补全，又允许自定义插件扩展新的来源标签。
 */
export type SkillSource =
  | 'project-dsh'
  | 'project-agents'
  | 'custom'
  | 'user-dsh'
  | 'user-agents'
  | 'bundled'
  | 'runtime'
  | (string & {})

/**
 * 技能名称校验正则（严格 kebab-case）：
 * - 只能包含小写字母、数字和单个连字符 `-`；
 * - 不能以连字符开头或结尾，也不能出现连续 `--`。
 * 这样技能名可以安全地同时用作文件名、目录名、模型工具参数以及斜杠命令名，避免大小写敏感或路径注入问题。
 */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 技能调用策略（Visibility / Invocation Policy）：
 * - `modelInvocable`: 是否暴露在面向大模型的 `<available-skills>` 目录中，并允许 `skill({ name })` 工具加载；
 * - `userInvocable`: 是否允许人类用户通过前端/CLI 斜杠命令显式触发。
 * 两者正交设计，例如发布回滚清单可设为 `modelInvocable: false, userInvocable: true`，防止模型误触。
 */
export interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

/**
 * 技能轻量摘要（目录阶段唯一需要的数据，不包含耗费 Token 的 SKILL.md 正文）。
 * `rank` 数值越小优先级越高：project-dsh(100) < project-agents(200) < custom(300) < user-dsh(400) < user-agents(500) < bundled(600)。
 */
export interface SkillSummary {
  /** kebab-case 唯一技能名 */
  readonly name: string
  /** 面向模型/用户的简短职责描述（用于判断何时激活） */
  readonly description: string
  /** 可选的触发条件补充说明 */
  readonly whenToUse?: string
  /** 来源标签（如 project-dsh、bundled） */
  readonly source: SkillSource
  /** 同作用域内冲突裁决权重，数值越小越优先 */
  readonly rank: number
  /** 调用可见性策略 */
  readonly invocation: SkillInvocationPolicy
  /** 磁盘文件路径（仅本地调试/宿主内部使用，渲染给模型的目录绝不泄露此字段） */
  readonly path?: string
}

/**
 * 发现阶段产生的候选技能记录，在摘要基础上附带所属提供方名称以便后续回源读取正文。
 */
export interface SkillCandidate extends SkillSummary {
  readonly providerName: string
}

/**
 * 完整技能定义：仅在按需调用 `load()` / `skill({ name })` 时才会从磁盘或内存取出 `body`。
 */
export interface SkillDefinition extends SkillCandidate {
  readonly body: string
}

/**
 * 技能目录发现与按需加载时的上下文参数。
 */
export interface SkillLookupOptions {
  /** 目标作用域 ID（如 `'root'` 或 `'root/sub-agent'`），用于决定 Scope 覆盖链 */
  readonly scopeId?: string
  /** 可选的工作区目录 */
  readonly cwd?: string
  /** 可选的协作取消信号 */
  readonly signal?: AbortSignal
}

/**
 * 技能提供方统一契约（解耦目录发现与存储介质：本地文件系统、内存内置、远端市场均可接入）。
 * - `list()` 应尽量只返回轻量的元数据候选（或仅解析 frontmatter）；
 * - `get()` 负责真正按需加载完整 `body`。
 */
export interface SkillProvider {
  readonly name: string
  list(options: SkillLookupOptions): Promise<readonly SkillCandidate[]>
  get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>
}

/**
 * Frontmatter 解析结果：顶部键值元数据 + 去除头部后的 Markdown 正文。
 */
export interface FrontmatterParseResult {
  readonly meta: Record<string, string | boolean>
  readonly body: string
}

/**
 * 零依赖解析 `SKILL.md` 顶部的简化 YAML frontmatter。
 *
 * @param raw 原始 Markdown 文件文本
 * @returns 包含 `meta`（字符串或布尔键值表）与 `body`（修剪后的正文）的结构
 *
 * 设计考量：为了保持教学仓库零额外 YAML 依赖，这里只实现技能元数据必需的扁平 `key: value`、
 * 首尾引号剥离与 `true`/`false` 布尔字面量转换；遇到缺失或未闭合分隔线时优雅降级为纯正文。
 */
export function parseSkillFrontmatter(raw: string): FrontmatterParseResult {
  // 1. 统一换行符，确保 Windows CRLF (`\r\n`) 与 POSIX LF (`\n`) 解析行为完全一致
  const normalized = raw.replace(/\r\n/g, '\n')
  // 2. 不以 `---\n` 开头说明文件没有 frontmatter，整篇直接当作正文返回
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized.trim() }
  }
  // 3. 从第 4 个字节之后查找闭合分隔线 `\n---`；找不到同样视为无有效头部，避免截断正文
  const endIdx = normalized.indexOf('\n---', 4)
  if (endIdx === -1) {
    return { meta: {}, body: normalized.trim() }
  }
  // 4. 切片分离头部元数据文本与闭合分隔线之后的 Markdown 正文
  const headerText = normalized.slice(4, endIdx)
  const restStart = normalized.indexOf('\n', endIdx + 4)
  const body = restStart === -1 ? '' : normalized.slice(restStart + 1).trim()

  // 5. 逐行解析扁平 `key: value` 对，忽略空行、注释行与不含冒号的异常行
  const meta: Record<string, string | boolean> = {}
  for (const line of headerText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon === -1) continue
    const key = trimmed.slice(0, colon).trim()
    let val = trimmed.slice(colon + 1).trim()
    // 6. 剥离包裹值的成对单引号或双引号，再把布尔字面量转为真正的 boolean 类型
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (val === 'true') meta[key] = true
    else if (val === 'false') meta[key] = false
    else meta[key] = val
  }
  return { meta, body }
}

/**
 * 校验技能名是否符合 kebab-case 规范，非法时立刻抛出带错误码前缀的异常，尽早暴露定义错误。
 */
function validateSkillName(name: string): void {
  if (!SKILL_NAME_RE.test(name)) {
    throw new Error(`SKILL_INVALID_DEFINITION: skill 名称 "${name}" 必须是 kebab-case（例如 code-review）`)
  }
}

/**
 * 本地文件系统扫描根配置：目录路径、来源标识与优先级权重 `rank`。
 */
export interface LocalSkillRoot {
  readonly dir: string
  readonly source: SkillSource
  readonly rank: number
}

/**
 * 本地文件系统 Skill Provider：
 * 扫描每个根目录下的 `<name>/SKILL.md`（目录包，方便附带脚本或参考文件）和 `<name>.md`（扁平单文件），
 * 刻意不支持无限递归嵌套，以保证启动扫描延迟可控且目录语义清晰。
 */
export class FileSystemSkillProvider implements SkillProvider {
  readonly name: string
  private readonly roots: readonly LocalSkillRoot[]

  /**
   * @param name 当前提供方的唯一名称（在同一作用域内不可重复）
   * @param roots 待扫描的根目录清单，每个根自带 `source` 与 `rank`
   */
  constructor(name: string, roots: readonly LocalSkillRoot[]) {
    this.name = name
    this.roots = roots
  }

  /**
   * 扫描全部配置的根目录，提取每个技能的元数据摘要（不把 `body` 留在目录缓存中，贯彻渐进式披露）。
   */
  async list(): Promise<readonly SkillCandidate[]> {
    const candidates: SkillCandidate[] = []
    for (const root of this.roots) {
      // 1. 不存在的根路径直接跳过（例如项目尚未创建 `.dsh/skills` 属于正常状态）
      if (!fs.existsSync(root.dir)) continue
      const entries = fs.readdirSync(root.dir, { withFileTypes: true })
      for (const entry of entries) {
        let skillFile: string | undefined
        let fallbackName: string | undefined
        // 2. 支持两种约定布局：隐藏项（`.` 开头）一律跳过
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const candidatePath = path.join(root.dir, entry.name, 'SKILL.md')
          if (fs.existsSync(candidatePath)) {
            skillFile = candidatePath
            fallbackName = entry.name
          }
        } else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.')) {
          skillFile = path.join(root.dir, entry.name)
          fallbackName = entry.name.slice(0, -3)
        }
        if (!skillFile || !fallbackName) continue

        // 3. 解析 frontmatter，仅取元数据字段；缺省名称回退为目录名/去后缀文件名
        const raw = fs.readFileSync(skillFile, 'utf8')
        const { meta } = parseSkillFrontmatter(raw)
        const name = typeof meta.name === 'string' && meta.name ? meta.name : fallbackName
        validateSkillName(name)
        const description = typeof meta.description === 'string' ? meta.description : `${name} 技能`
        const whenToUse = typeof meta.whenToUse === 'string' ? meta.whenToUse : undefined
        // 4. 调用策略默认双开（true），只有显式写 `false` 才关闭模型或人类入口
        const invocation: SkillInvocationPolicy = {
          modelInvocable: meta.modelInvocable !== false,
          userInvocable: meta.userInvocable !== false,
        }
        candidates.push({
          name,
          description,
          ...(whenToUse ? { whenToUse } : {}),
          source: root.source,
          rank: root.rank,
          invocation,
          path: skillFile,
          providerName: this.name,
        })
      }
    }
    return candidates
  }

  /**
   * 按需从磁盘重新读取对应 `SKILL.md` 并提取正文 `body`：
   * 这样可以确保目录缓存保持极小内存占用，同时在文件内容更新后总能拿到最新指令。
   */
  async get(candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
    if (!candidate.path || !fs.existsSync(candidate.path)) return undefined
    const raw = fs.readFileSync(candidate.path, 'utf8')
    const { body } = parseSkillFrontmatter(raw)
    return { ...candidate, body }
  }
}

/**
 * 内存级虚拟 Skill Provider（适合随包内置技能与单元测试）。
 * 内部同样把轻量 `summary` 与完整 `body` 分开返回：`list()` 只吐摘要，`get()` 才拼接正文。
 */
export class InMemorySkillProvider implements SkillProvider {
  readonly name: string
  private readonly items = new Map<string, { summary: SkillCandidate; body: string }>()

  constructor(name: string) {
    this.name = name
  }

  /**
   * 注册一条内存技能；默认来源为 `bundled`、默认优先级为最低档 `600`，便于项目级/用户级文件覆盖。
   */
  add(input: {
    name: string
    description: string
    body: string
    source?: SkillSource
    rank?: number
    whenToUse?: string
    invocation?: Partial<SkillInvocationPolicy>
  }): void {
    validateSkillName(input.name)
    this.items.set(input.name, {
      summary: {
        name: input.name,
        description: input.description,
        ...(input.whenToUse ? { whenToUse: input.whenToUse } : {}),
        source: input.source ?? 'bundled',
        rank: input.rank ?? 600,
        invocation: {
          modelInvocable: input.invocation?.modelInvocable ?? true,
          userInvocable: input.invocation?.userInvocable ?? true,
        },
        providerName: this.name,
      },
      body: input.body.trim(),
    })
  }

  async list(): Promise<readonly SkillCandidate[]> {
    return [...this.items.values()].map((i) => i.summary)
  }

  async get(candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
    const found = this.items.get(candidate.name)
    if (!found) return undefined
    return { ...found.summary, body: found.body }
  }
}

/**
 * 将作用域路径（如 `'root/session/child'`）展开为从根到叶的查找链
 * `['root', 'root/session', 'root/session/child']`，以便逐层合并并让子层直接覆盖父层。
 */
function buildScopeChain(scopeId: string): string[] {
  const parts = scopeId.split('/')
  const chain: string[] = []
  for (let i = 0; i < parts.length; i++) {
    chain.push(parts.slice(0, i + 1).join('/'))
  }
  if (chain[0] !== 'root') chain.unshift('root')
  return chain
}

interface ProviderEntry {
  readonly provider: SkillProvider
  readonly order: number
}

/**
 * Skills 注册表（向宿主暴露 `ctx.skills` 服务）。
 * 核心职责：管理按作用域隔离的 `SkillProvider`、缓存合并后的生效目录、裁决跨层与同层冲突、
 * 渲染面向模型的紧凑目录，并对外暴露按需加载接口。
 */
export class SkillRegistry {
  private readonly ctx: MiniContext
  private readonly scopedProviders = new Map<string, Map<string, ProviderEntry>>()
  private readonly catalogCache = new Map<string, Map<string, { entry: ProviderEntry; candidate: SkillCandidate }>>()
  private orderSeq = 0

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 在指定作用域（默认为根作用域）注册一个 `SkillProvider`，并通过 `owner.effect()` 绑定自动注销。
   * 同一作用域内不允许重名注册；变更后会立即清空缓存并发出 `skills/change` 事件。
   */
  registerProvider(provider: SkillProvider, scopeCtx?: MiniContext): Disposer {
    const owner = scopeCtx ?? this.ctx
    const scopeId = scopeCtx ? scopeCtx.scopeId : 'root'
    let map = this.scopedProviders.get(scopeId)
    if (!map) {
      map = new Map()
      this.scopedProviders.set(scopeId, map)
    }
    if (map.has(provider.name)) {
      throw new Error(`同一作用域 "${scopeId}" 内已存在名为 "${provider.name}" 的 SkillProvider`)
    }
    // 1. 记录单调递增的注册序号 `order`，用于 rank 相同时的确定性裁决
    const entry: ProviderEntry = { provider, order: this.orderSeq++ }
    map.set(provider.name, entry)
    // 2. 使旧目录缓存失效并通知监听器预热最新目录
    this.invalidate()

    // 3. 绑定到作用域生命周期：只有确认槽位仍指向本次 entry 时才移除，防止误删后续重注册的新实例
    return owner.effect(() => {
      const current = this.scopedProviders.get(scopeId)
      if (current?.get(provider.name) === entry) {
        current.delete(provider.name)
        if (current.size === 0) this.scopedProviders.delete(scopeId)
        this.invalidate()
      }
    })
  }

  /**
   * 清空全部作用域的目录缓存，并广播 `skills/change` 事件触发宿主刷新提示词目录缓存。
   */
  invalidate(): void {
    this.catalogCache.clear()
    this.ctx.emit('skills/change')
  }

  /**
   * 发现并合并生效技能目录：
   * - 跨层：最近子作用域的同名技能直接覆盖父层（哪怕父层 rank 数字更小）；
   * - 同层：rank 数值越小越优先，其次 provider 注册顺序，再其次局部出现顺序。
   */
  async resolveCatalog(options: SkillLookupOptions = {}): Promise<Map<string, { entry: ProviderEntry; candidate: SkillCandidate }>> {
    const scopeId = options.scopeId ?? 'root'
    // 1. 命中缓存直接返回，避免每个回合都重复扫描磁盘
    const cached = this.catalogCache.get(scopeId)
    if (cached) return cached

    const merged = new Map<string, { entry: ProviderEntry; candidate: SkillCandidate }>()
    // 2. 沿 `root -> ... -> scopeId` 从外到内逐层计算胜出者
    for (const layerScope of buildScopeChain(scopeId)) {
      const providers = [...(this.scopedProviders.get(layerScope)?.values() ?? [])].sort((a, b) => a.order - b.order)
      const layerWinners = new Map<string, { entry: ProviderEntry; candidate: SkillCandidate; localOrder: number }>()
      for (const entry of providers) {
        let list: readonly SkillCandidate[]
        try {
          list = await entry.provider.list(options)
        } catch {
          // 单个提供方异常（如权限不足或网络波动）不拖垮整体技能发现流程
          continue
        }
        // 3. 在同一作用域层内按 (rank, provider.order, localOrder) 字典序择优
        list.forEach((candidate, localOrder) => {
          validateSkillName(candidate.name)
          const existing = layerWinners.get(candidate.name)
          if (
            !existing ||
            candidate.rank < existing.candidate.rank ||
            (candidate.rank === existing.candidate.rank && entry.order < existing.entry.order) ||
            (candidate.rank === existing.candidate.rank && entry.order === existing.entry.order && localOrder < existing.localOrder)
          ) {
            layerWinners.set(candidate.name, { entry, candidate, localOrder })
          }
        })
      }
      // 4. 最近作用域层的胜出项无条件覆盖父层同名项
      for (const [name, winner] of layerWinners.entries()) {
        merged.set(name, { entry: winner.entry, candidate: winner.candidate })
      }
    }

    this.catalogCache.set(scopeId, merged)
    return merged
  }

  /**
   * 返回按名称字母序排列的生效技能摘要列表（不包含正文）。
   */
  async list(options: SkillLookupOptions = {}): Promise<SkillSummary[]> {
    const catalog = await this.resolveCatalog(options)
    return [...catalog.values()]
      .map(({ candidate }) => ({
        name: candidate.name,
        description: candidate.description,
        ...(candidate.whenToUse ? { whenToUse: candidate.whenToUse } : {}),
        source: candidate.source,
        rank: candidate.rank,
        invocation: candidate.invocation,
        ...(candidate.path ? { path: candidate.path } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * 按名称查找最终胜出的候选技能，并回源调用其所属 Provider 的 `get()` 加载完整 `body`。
   */
  async load(name: string, options: SkillLookupOptions = {}): Promise<SkillDefinition | undefined> {
    const catalog = await this.resolveCatalog(options)
    const winner = catalog.get(name)
    if (!winner) return undefined
    return winner.entry.provider.get(winner.candidate, options)
  }

  /**
   * 生成面向模型的紧凑渐进式披露目录（不含正文、不含本机绝对路径、剔除 `modelInvocable: false` 项）。
   * 返回的 `<available-skills>` XML 块可直接追加进系统提示词的运行时上下文。
   */
  async renderModelCatalog(scopeId = 'root'): Promise<string> {
    const list = (await this.list({ scopeId })).filter((s) => s.invocation.modelInvocable)
    if (list.length === 0) return ''
    const lines = list.map((s) => `- \`${s.name}\`: ${s.description}${s.whenToUse ? `（适用：${s.whenToUse}）` : ''}`)
    return `<available-skills>\n当任务匹配下列技能时，请先调用 \`skill({ name })\` 按需加载完整指令：\n${lines.join('\n')}\n</available-skills>`
  }

  /**
   * 预热目录缓存（同步/异步边界的经典陷阱解法）：
   * 阶段 5 的 `system-prompt/assemble` 钩子是**同步**执行链，无法直接 `await` 磁盘扫描；
   * 因此宿主必须在启动后、首次 Turn 开始前调用一次 `await skills.warmup(scopeId)`，
   * 把渲染好的目录文本通过 `skills/catalog-ready` 事件写入插件内的同步快照 `cachedByScope`！
   * 如果忘记调用 `warmup()`，虽然 `skills/change` 触发了后台 `void registry.warmup('root')`，
   * 但紧接着发出的首轮 Turn 很可能在 Promise 完成前就装配完提示词，导致首轮模型看不到任何技能目录。
   */
  async warmup(scopeId = 'root'): Promise<string> {
    const text = await this.renderModelCatalog(scopeId)
    this.ctx.emit('skills/catalog-ready', scopeId, text)
    return text
  }
}

/**
 * `createSkillsPlugin` 的插件配置项。
 */
export interface SkillsPluginOptions {
  /** 是否自动将预热好的目录文本注入 `system-prompt/assemble` 事件（默认 `true`） */
  readonly injectCatalogToPrompt?: boolean
}

/**
 * 创建 Skills 插件：
 * 1. 注册 `ctx.skills` 服务；
 * 2. 维护同步可读的 `cachedByScope` 目录快照以配合 `system-prompt/assemble`；
 * 3. 若宿主已挂载 `ctx.tools`，自动注册只读并发安全的 `skill({ name })` 工具用于按需加载正文。
 */
export function createSkillsPlugin(options: SkillsPluginOptions = {}): PluginDefinition {
  return {
    name: 'skills-registry',
    apply(ctx) {
      const registry = new SkillRegistry(ctx)
      ctx.provide('skills', registry)

      // 1. 维护同步目录缓存，解决异步 Provider 发现与同步 Prompt 装配之间的时序鸿沟
      const cachedByScope = new Map<string, string>()
      ctx.on('skills/catalog-ready', (scopeId: string, text: string) => {
        cachedByScope.set(scopeId, text)
      })
      // 2. 提供方变更时异步触发根作用域预热；注意：首次 Turn 前仍建议显式 `await skills.warmup()`
      ctx.on('skills/change', () => {
        void registry.warmup('root')
      })

      // 3. 拦截系统提示词装配，将 `<available-skills>` 摘要追加进运行时上下文（优先当前作用域，回退到 root）
      if (options.injectCatalogToPrompt !== false) {
        ctx.on('system-prompt/assemble', (asm: PromptAssembly, input: { scopeId?: string }, next: (a: PromptAssembly) => PromptAssembly) => {
          const text = cachedByScope.get(input?.scopeId ?? 'root') ?? cachedByScope.get('root') ?? ''
          if (!text) return next(asm)
          return next({
            ...asm,
            runtimeContextText: asm.runtimeContextText ? `${asm.runtimeContextText}\n\n${text}` : text,
          })
        })
      }

      // 4. 自动向 Stage 4 工具注册表挂载按需加载入口 `skill({ name })`（纯读操作，标记为并发安全）
      if (ctx.hasService('tools')) {
        const tools = ctx.getService<ToolRegistry>('tools')
        tools.register(
          defineTool<{ name: string }>({
            name: 'skill',
            description: '按名称加载指定 Agent Skill 的完整 SKILL.md 指令正文（渐进式披露）。',
            parameters: {
              name: { type: 'string', description: 'kebab-case 技能名称', required: true },
            },
            isConcurrencySafe: true,
            async execute(args, exec) {
              const def = await registry.load(args.name, { scopeId: exec.scopeId, signal: exec.signal })
              // 二次校验 `modelInvocable`，防止模型绕过目录直接猜名加载仅人类可见的技能
              if (!def || !def.invocation.modelInvocable) {
                throw new Error(`未找到可供模型调用的技能 "${args.name}"`)
              }
              return `<skill name="${def.name}" source="${def.source}">\n${def.body}\n</skill>`
            },
          }),
        )
      }
    },
  }
}

/**
 * 根据项目根目录与可选的用户主目录，生成与 dsh 官方优先级完全一致的本地扫描根清单：
 * - `project-dsh`    (100): `<project>/.dsh/skills`（最高优先级，团队专属覆盖）
 * - `project-agents` (200): `<project>/.agents/skills`（跨 Agent 工具通用项目目录）
 * - `user-dsh`       (400): `<home>/.dsh/skills`（个人专属配置，位于 custom=300 之后）
 * - `user-agents`    (500): `<home>/.agents/skills`（跨工具个人目录，高于 bundled=600）
 */
export function defaultSkillRoots(projectRoot: string, userHome?: string): LocalSkillRoot[] {
  const roots: LocalSkillRoot[] = [
    { dir: path.join(projectRoot, '.dsh', 'skills'), source: 'project-dsh', rank: 100 },
    { dir: path.join(projectRoot, '.agents', 'skills'), source: 'project-agents', rank: 200 },
  ]
  if (userHome) {
    roots.push({ dir: path.join(userHome, '.dsh', 'skills'), source: 'user-dsh', rank: 400 })
    roots.push({ dir: path.join(userHome, '.agents', 'skills'), source: 'user-agents', rank: 500 })
  }
  return roots
}
```

#### 文件 2/8：MCP JSON-RPC 2.0 桥接器 mcp-bridge.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts`

```ts
/**
 * 阶段 6 大作业模块 2：零依赖 MCP（Model Context Protocol）JSON-RPC 2.0 桥接器（ctx.mcp）
 *
 * 为什么 MCP 在 2026 年成为 AI Agent 工具生态的“USB-C 接口”？
 * - 过去每接一个外部系统（GitHub / Postgres / 内部平台）都要手写一套 SDK 胶水代码；
 * - MCP 定义了标准化的 JSON-RPC 2.0 握手与发现协议：
 *   1. `initialize`（协议版本与能力协商）
 *   2. `tools/list`（动态获取远端工具名称、描述与 JSON Schema）
 *   3. `tools/call`（把模型调用转发给远端服务并取回结果）
 *
 * 本实现同时支持：
 * - **StdioTransport**：通过 `node:child_process` 拉起真实独立子进程，使用换行分隔 JSON-RPC 通信；
 * - **LoopbackTransport**：内存直连传输，适合零子进程开销的单元测试与内嵌扩展。
 *
 * 并且所有远端工具都会自动注册进 `ctx.tools`，享受阶段 4 完整的参数校验、审批、单调守卫与 Spill 溢写；
 * 断连或作用域销毁时，通过 `ctx.effect()` 自动注销全部远端工具！
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  defineTool,
  type ParameterPropSchema,
  type ParameterSchemaSpec,
  type ToolRegistry,
} from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * JSON-RPC 2.0 请求报文契约：
 * - `jsonrpc`: 固定字面量 `'2.0'`；
 * - `id`: 单连接内唯一递增数字，用于在异步并发回包时精准匹配对应的挂起 Promise；
 * - `method`: 远端方法名（如 `'initialize'`、`'tools/list'`、`'tools/call'`）；
 * - `params`: 可选的结构化参数对象。
 */
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

/**
 * JSON-RPC 2.0 响应报文契约：
 * 协议规定正常情况下包含 `result`，出错时包含 `error`（含标准数字错误码，如 `-32601` 方法不存在、`-32700` 解析错误）；
 * `id` 与对应请求严格一致，用于从 `pending` 映射表中取出等待者。
 */
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: number
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/**
 * 远端 MCP 工具在 `tools/list` 中声明的元信息与 JSON Schema。
 */
export interface McpToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties?: Record<string, { type?: string; description?: string; enum?: readonly (string | number | boolean)[] }>
    readonly required?: readonly string[]
  }
  readonly isConcurrencySafe?: boolean
}

/**
 * 远端 MCP `tools/call` 的返回结构：
 * 注意区分两层错误：协议层错误走 `JsonRpcResponse.error`，业务执行错误则走 `McpCallResult.isError: true`。
 */
export interface McpCallResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError?: boolean
}

/**
 * MCP 传输层抽象：屏蔽底层是子进程管道（Stdio）还是内存直连（Loopback）。
 */
export interface McpTransport {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

/**
 * MCP 服务端业务处理器接口（同时被真实 stdio 入口脚本与内存 loopback 复用）。
 */
export interface McpServerHandler {
  readonly name: string
  readonly version: string
  readonly tools: readonly McpToolSpec[]
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>
}

/**
 * 通用 JSON-RPC 分发器（供 Stdio Server 与 Loopback 共同复用）。
 *
 * @param handler 目标 MCP 服务端实现
 * @param req 已解析的 JSON-RPC 2.0 请求对象
 * @returns 始终返回合法的 JSON-RPC 2.0 响应对象（未捕获异常转为 `-32000` 服务端错误）
 */
export async function dispatchMcpRequest(handler: McpServerHandler, req: JsonRpcRequest): Promise<JsonRpcResponse> {
  try {
    // 1. 握手阶段：协商协议版本、服务端身份信息及支持的能力集
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2025-11-25',
          serverInfo: { name: handler.name, version: handler.version },
          capabilities: { tools: {} },
        },
      }
    }
    // 2. 能力发现阶段：返回当前服务端暴露的全部工具清单与 JSON Schema
    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: { tools: handler.tools },
      }
    }
    // 3. 工具调用阶段：提取名称与参数对象，交由业务处理器执行并返回结果
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '')
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>
      const out = await handler.callTool(name, args)
      return { jsonrpc: '2.0', id: req.id, result: out }
    }
    // 4. 未知方法返回 JSON-RPC 标准错误码 -32601 (Method not found)
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `未知的 MCP 方法: ${req.method}` },
    }
  } catch (err) {
    // 5. 捕获未预期异常，封装为 JSON-RPC 实现定义错误码 -32000 (Server error)
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    }
  }
}

/**
 * 内存直连传输层（零进程开销，与真实 Stdio 共享 `dispatchMcpRequest` 以保证协议语义 100% 一致）。
 */
export class LoopbackMcpTransport implements McpTransport {
  private readonly handler: McpServerHandler
  private nextId = 1

  constructor(handler: McpServerHandler) {
    this.handler = handler
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const req: JsonRpcRequest = { jsonrpc: '2.0', id: this.nextId++, method, ...(params ? { params } : {}) }
    const res = await dispatchMcpRequest(this.handler, req)
    if (res.error) throw new Error(`MCP 错误 (${res.error.code}): ${res.error.message}`)
    return res.result
  }

  async close(): Promise<void> {
    // 内存传输无子进程与管道句柄，无需额外回收
  }
}

/**
 * 真实子进程 Stdio 传输层（换行分隔 JSON-RPC 2.0，简称 NDJSON 协议帧）。
 *
 * 关键工程细节：
 * 1. 启动 `.ts` 服务端脚本时，直接定位本地 `node_modules/tsx/dist/cli.mjs` 并通过
 *    `spawn(process.execPath, [tsxCliPath, ...])` 启动——避免依赖 `npx tsx` 带来的额外 shell 层与联网开销，
 *    保证在 Node 20 / 22 / 24 全版本下零额外依赖稳定快速拉起；
 * 2. 通过 `pending` Map 关联并发请求 `id` 与对应 Promise，从容应对乱序回包；
 * 3. `stdout` 必须保持 100% 纯净，只承载 JSON-RPC 响应行。
 */
export class StdioMcpTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly rl: readline.Interface
  /** 挂起请求关联表：key 为请求 `id`，value 为该请求对应的 Promise settle 回调 */
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  private closed = false

  /**
   * @param scriptPath MCP 服务端入口脚本路径（支持 `.ts` 或已编译 `.js`）
   * @param extraArgs 透传给服务端进程的额外命令行参数
   */
  constructor(scriptPath: string, extraArgs: readonly string[] = []) {
    // 1. 解析脚本绝对路径与本地 tsx CLI 入口；`.ts` 脚本直接由当前 Node 可执行文件驱动 tsx 运行
    const resolvedScript = path.resolve(scriptPath)
    const tsxCliPath = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const args = resolvedScript.endsWith('.ts') && fs.existsSync(tsxCliPath)
      ? [tsxCliPath, resolvedScript, ...extraArgs]
      : [resolvedScript, ...extraArgs]

    // 2. 启动子进程并显式接管 stdin/stdout/stderr 三条管道，同时继承宿主环境变量
    this.child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })

    // 3. 逐行读取子进程 stdout：每行应当是一条完整 JSON-RPC 响应
    this.rl = readline.createInterface({ input: this.child.stdout })
    this.rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: JsonRpcResponse
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse
      } catch {
        // 如果服务端不小心往 stdout 打印了非 JSON 调试日志，这里只能忽略，否则会弄崩读取循环；
        // 因此服务端务必把诊断日志输出到 stderr！
        return
      }
      // 4. 根据响应 `id` 从 pending 表精准唤醒对应请求（支持并发乱序回包）并立即删除条目防泄漏
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`))
      else waiter.resolve(msg.result)
    })

    // 5. 子进程意外退出时，立刻 reject 全部挂起请求，防止调用方 Promise 永久悬空
    this.child.on('exit', (code) => {
      this.closed = true
      for (const [, waiter] of this.pending.entries()) {
        waiter.reject(new Error(`MCP 子进程已退出（code=${String(code)}）`))
      }
      this.pending.clear()
    })
  }

  /**
   * 向远端 MCP 子进程发送一条 JSON-RPC 请求并返回异步结果。
   */
  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('MCP Stdio 连接已关闭'))
    }
    const id = this.nextId++
    const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }
    return new Promise((resolve, reject) => {
      // 1. 先登记 waiter 再写入管道，避免极端情况下回包先于 Map 写入到达
      this.pending.set(id, { resolve, reject })
      // 2. 以 `\n` 结尾序列化写入子进程 stdin；写入失败时立刻清理条目并 reject
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  /**
   * 优雅关闭子进程连接：先关闭输入流并发送 `SIGTERM`，若 1.5 秒内仍未退出则兜底 `SIGKILL`，杜绝孤儿进程。
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rl.close()
    this.child.stdin.end()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolve()
      }, 1500)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      this.child.kill('SIGTERM')
    })
  }
}

/**
 * 已建立 MCP 连接的元数据快照（供 `/mcp` 等状态检查使用）。
 */
export interface McpConnectionInfo {
  readonly serverId: string
  readonly serverName: string
  readonly protocolVersion: string
  readonly toolNames: readonly string[]
}

/**
 * 将 MCP 工具声明的 JSON Schema `inputSchema` 转换为阶段 4 `defineTool` 使用的 `ParameterSchemaSpec`。
 * 对未识别的 JSON Schema 类型统一保守回退为 `'string'`。
 */
function toParameterSpec(inputSchema: McpToolSpec['inputSchema']): ParameterSchemaSpec {
  const spec: ParameterSchemaSpec = {}
  const requiredSet = new Set(inputSchema.required ?? [])
  const props = inputSchema.properties ?? {}
  for (const [key, prop] of Object.entries(props)) {
    const allowedType =
      prop.type === 'string' ||
      prop.type === 'number' ||
      prop.type === 'integer' ||
      prop.type === 'boolean' ||
      prop.type === 'array' ||
      prop.type === 'object'
        ? prop.type
        : 'string'
    const entry: ParameterPropSchema = {
      type: allowedType,
      ...(prop.description ? { description: prop.description } : {}),
      ...(requiredSet.has(key) ? { required: true } : {}),
      ...(prop.enum ? { enum: prop.enum } : {}),
    }
    spec[key] = entry
  }
  return spec
}

/**
 * MCP 客户端管理器（提供 `ctx.mcp` 服务）。
 * 负责管理多个命名 MCP 连接的握手、工具自动桥接与断连/作用域销毁时的自动注销清理。
 */
export class McpClientManager {
  private readonly ctx: MiniContext
  private readonly connections = new Map<string, { transport: McpTransport; info: McpConnectionInfo; disposers: Disposer[] }>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx
  }

  /**
   * 连接一台 MCP 服务端并完成三步曲：`initialize` 握手 -> `tools/list` 发现 -> 注入 Stage 4 `ctx.tools`。
   *
   * @param serverId 本地逻辑标识（用作工具名前缀 `mcp_<serverId>_<toolName>` 防止多服务器冲突）
   * @param transport 底层传输层实例（Stdio 或 Loopback）
   * @param ownerCtx 可选的归属作用域；销毁该作用域时会自动断开连接并卸载全部远端工具
   */
  async connect(serverId: string, transport: McpTransport, ownerCtx?: MiniContext): Promise<McpConnectionInfo> {
    if (this.connections.has(serverId)) {
      throw new Error(`MCP 服务器 "${serverId}" 已连接`)
    }
    // 1. 发起 JSON-RPC `initialize` 握手协商协议版本与客户端信息
    const init = (await transport.request('initialize', {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'mini-dsh', version: '1.0.0' },
    })) as { protocolVersion: string; serverInfo: { name: string; version: string } }

    // 2. 拉取远端暴露的工具目录
    const listed = (await transport.request('tools/list')) as { tools: McpToolSpec[] }
    const tools = this.ctx.getService<ToolRegistry>('tools')
    const targetOwner = ownerCtx ?? this.ctx
    const disposers: Disposer[] = []
    const toolNames: string[] = []

    // 3. 将每个远端工具包装进 Stage 4 `ToolRegistry`，自动获得参数校验、审批、单调守卫与 Spill 溢写能力
    for (const remoteTool of listed.tools) {
      const localName = `mcp_${serverId}_${remoteTool.name}`
      toolNames.push(localName)
      const disposeTool = tools.register(
        defineTool<Record<string, unknown>>({
          name: localName,
          description: `[MCP:${serverId}] ${remoteTool.description}`,
          parameters: toParameterSpec(remoteTool.inputSchema),
          isConcurrencySafe: remoteTool.isConcurrencySafe ?? false,
          async execute(args) {
            const res = (await transport.request('tools/call', {
              name: remoteTool.name,
              arguments: args,
            })) as McpCallResult
            const text = res.content.map((c) => c.text).join('\n')
            // 业务层失败（isError: true）转为抛出异常，交由 Stage 4 流水线封装为标准工具错误结果
            if (res.isError) throw new Error(text || 'MCP 远端工具返回错误')
            return text
          },
        }),
        ownerCtx,
      )
      disposers.push(disposeTool)
    }

    const info: McpConnectionInfo = {
      serverId,
      serverName: init.serverInfo.name,
      protocolVersion: init.protocolVersion,
      toolNames,
    }

    // 4. 通过 `ctx.effect()` 绑定作用域清理回调：无论是手动 disconnect 还是宿主/子代理 dispose，均自动注销工具并关闭子进程
    const cleanupEffect = targetOwner.effect(() => {
      void this.disconnect(serverId)
    })
    disposers.push(cleanupEffect)

    this.connections.set(serverId, { transport, info, disposers })
    return info
  }

  /**
   * 列出当前所有活跃 MCP 连接的元数据快照。
   */
  listConnections(): McpConnectionInfo[] {
    return [...this.connections.values()].map((c) => c.info)
  }

  /**
   * 断开指定 MCP 连接：先从映射表摘除防重入，再依次执行工具注销/effect 清理器，最后关闭传输层。
   */
  async disconnect(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId)
    if (!conn) return
    this.connections.delete(serverId)
    for (const d of conn.disposers) d()
    await conn.transport.close()
  }

  /**
   * 断开当前管理器名下的全部 MCP 连接。
   */
  async disconnectAll(): Promise<void> {
    for (const id of [...this.connections.keys()]) {
      await this.disconnect(id)
    }
  }
}

/**
 * 创建 MCP 桥接插件：声明依赖 `tools` 服务，并向宿主提供 `ctx.mcp` 服务。
 */
export function createMcpPlugin(): PluginDefinition {
  return {
    name: 'mcp-bridge',
    inject: ['tools'],
    apply(ctx) {
      ctx.provide('mcp', new McpClientManager(ctx))
    },
  }
}
```

#### 文件 3/8：本地 Stdio MCP 示例服务端 sample-mcp-server.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts`

```ts
/**
 * 阶段 6 大作业配套：真实可独立运行的本地 MCP Stdio 示例服务端
 *
 * 通过 stdin 接收换行分隔的 JSON-RPC 2.0 请求，通过 stdout 返回响应。
 * 注意（Stdio 协议铁律）：任何诊断日志、启动横幅或报错堆栈只能输出到 `stderr`（如 `console.error`），
 * 绝不能污染 `stdout` 的协议流！否则宿主端的 `JSON.parse()` 会把日志误判为损坏帧并丢弃，导致握手挂起。
 */

import * as readline from 'node:readline'
import { dispatchMcpRequest, type JsonRpcRequest, type McpServerHandler } from './mcp-bridge.ts'

/** 进程内示例状态：演示远端 MCP 服务可以维护跨多次工具调用的持久化会话状态 */
const kvStore = new Map<string, string>()

/**
 * 构造示例 MCP 服务端业务处理器（暴露 4 个演示工具：`kv_set`、`kv_get`、`math_stats`、`server_info`）。
 * 该函数同时被真实独立子进程（Stdio）和内存直连（Loopback）复用，确保两种传输模式的语义完全一致。
 */
export function createSampleMcpHandler(): McpServerHandler {
  return {
    name: 'dsh-sample-mcp-server',
    version: '1.0.0',
    tools: [
      // 工具 1：有状态写入操作，演示 MCP 服务如何维护跨调用共享内存状态
      {
        name: 'kv_set',
        description: '向远端 MCP 内存键值库写入一条记录',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
            value: { type: 'string', description: '值内容' },
          },
          required: ['key', 'value'],
        },
        // 写操作会修改共享 Map 状态，显式标记为非并发安全，提示 Stage 4 调度器串行执行
        isConcurrencySafe: false,
      },
      // 工具 2：幂等只读查询操作，可与其他只读工具并行派发
      {
        name: 'kv_get',
        description: '从远端 MCP 内存键值库读取指定键',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
          },
          required: ['key'],
        },
        // 纯读操作可与其他只读工具并行执行
        isConcurrencySafe: true,
      },
      // 工具 3：纯计算聚合工具，常与 PTC 脚本配合完成多文件统计摘要
      {
        name: 'math_stats',
        description: '计算一组数字的个数、总和、平均值、最小值与最大值',
        inputSchema: {
          type: 'object',
          properties: {
            numbers: { type: 'array', description: '数值数组' },
          },
          required: ['numbers'],
        },
        isConcurrencySafe: true,
      },
      // 工具 4：无参数健康/环境探针，用于确认远端独立进程的运行版本与当前键数
      {
        name: 'server_info',
        description: '返回 MCP 服务端运行时元数据',
        inputSchema: { type: 'object', properties: {} },
        isConcurrencySafe: true,
      },
    ],
    /**
     * 执行具体的远端工具逻辑。
     * 参数缺失或校验不通过时返回 `isError: true`，让客户端将其作为业务级工具错误呈现给模型或 PTC 脚本。
     */
    async callTool(name, args) {
      // 1. 写入键值：统一转为字符串存入 Map
      if (name === 'kv_set') {
        const key = String(args.key)
        const value = String(args.value)
        kvStore.set(key, value)
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key, value }) }] }
      }
      // 2. 读取键值：显式返回 exists 布尔值，区分“键不存在”与“空字符串值”
      if (name === 'kv_get') {
        const key = String(args.key)
        const found = kvStore.get(key)
        return { content: [{ type: 'text', text: JSON.stringify({ key, exists: found !== undefined, value: found ?? null }) }] }
      }
      // 3. 数值统计：过滤掉非有限数（如 NaN / Infinity / 非数字），为空时返回业务错误
      //    注意这里返回 `isError: true` 而非抛出协议错误，以便模型或 PTC 脚本理解并修正输入参数
      if (name === 'math_stats') {
        const raw = Array.isArray(args.numbers) ? args.numbers : []
        const nums = raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        if (nums.length === 0) {
          return { isError: true, content: [{ type: 'text', text: 'numbers 必须包含至少一个有限数字' }] }
        }
        const sum = nums.reduce((a, b) => a + b, 0)
        // 统一序列化为 JSON 文本块（MCP 规范的 standard text content 形态），
        // PTC 绑定层会自动 `JSON.parse()` 还原为结构化对象
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: nums.length,
                sum,
                avg: Number((sum / nums.length).toFixed(2)),
                min: Math.min(...nums),
                max: Math.max(...nums),
              }),
            },
          ],
        }
      }
      // 4. 元数据探针：可用于验证真实独立子进程的 Node 版本与键总数
      if (name === 'server_info') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ server: 'dsh-sample-mcp-server', node: process.version, keys: kvStore.size }),
            },
          ],
        }
      }
      // 5. 未注册的工具名返回业务错误而非崩溃退出
      return { isError: true, content: [{ type: 'text', text: `未知远端工具: ${name}` }] }
    },
  }
}

// 仅当本文件作为独立子进程入口被直接执行时才启动 stdin/stdout 循环，
// 被测试或 workbench.ts import 时不会意外劫持宿主进程的 stdin！
const isEntrypoint = process.argv[1]?.endsWith('sample-mcp-server.ts')
if (isEntrypoint) {
  const handler = createSampleMcpHandler()
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      // 1. 解析单行 JSON-RPC 2.0 请求报文（NDJSON 协议帧以换行符 `\n` 分隔）
      const req = JSON.parse(trimmed) as JsonRpcRequest
      // 2. 交由通用分发器处理并生成严格对应的响应对象（复用与 Loopback 完全相同的路由逻辑）
      const res = await dispatchMcpRequest(handler, req)
      // 3. 独占 stdout 输出单行 JSON + 换行符（禁止在此混入任何 `console.log` 调试文本）
      //    若需要排查服务端问题，务必改用 `console.error(...)` 写往 stderr 通道
      process.stdout.write(`${JSON.stringify(res)}\n`)
    } catch (err) {
      // 4. JSON 解析失败时按协议返回标准错误码 -32700 (Parse error)，
      //    因为未能解析出请求 `id`，规范约定此处回填 `id: 0`（或 null）且保持服务循环存活
      const errRes = {
        jsonrpc: '2.0',
        id: 0,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      }
      process.stdout.write(`${JSON.stringify(errRes)}\n`)
    }
  })
}
```

#### 文件 4/8：PTC 隔离沙箱运行时 ptc-runtime.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts`

```ts
/**
 * 阶段 6 大作业模块 3：PTC 程序化工具调用运行时（ctx.ptcRuntime）
 *
 * 对应 dsh 源码：
 * - packages/ptc-runtime/ptc-runtime/src/types.ts
 * - docs/subsystems/ptc-runtime.zh.md
 *
 * 核心设计亮点：
 * 1. **错误是数据字段，不是异常**：`run()` 始终 resolve `PtcRunResult`，失败信息放在 `result.error` 中，
 *    调用方只需检查 `if (res.error)`，永不被用户脚本/模型代码的语法错误或死循环拖垮主进程。
 * 2. **无损 JSON 边界校验**：程序返回值与宿主 `tools.*` 入参/出参必须通过严格 JSON 边界校验，
 *    拒绝 `function`、`symbol`、`undefined`、`NaN`/`Infinity` 与循环引用！
 * 3. **安全绑定回流**：沙箱内没有任何 `fs`、`process`、`fetch`、`require`；
 *    `tools.*` 异步绑定 100% 回流到 Stage 4 `ctx.tools.executeBatch()`，审批与单调守卫绝不可能被绕过！
 * 4. **双层超时 + AbortSignal**：`node:vm` 的 `timeout` 拦住同步死循环，`Promise.race` 拦住异步挂起。
 */

import * as vm from 'node:vm'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'

/**
 * 严格的无损 JSON 值联合类型（排除 `undefined`、`function`、`symbol`、`bigint` 及各类非纯对象实例）。
 */
export type PtcJsonValue =
  | null
  | boolean
  | number
  | string
  | PtcJsonValue[]
  | { [key: string]: PtcJsonValue }

/**
 * 沙箱内 `console.log/warn/error` 捕获的单条输出记录。
 */
export interface PtcOutput {
  readonly channel: 'stdout' | 'stderr'
  readonly text: string
}

/**
 * PTC 失败结构化分类（错误即数据字段，`run()` 永远不 throw/reject）：
 * - `'syntax'`: 脚本编译期语法错误（例如括号未闭合）
 * - `'runtime'`: 脚本运行期抛错，或调用受守卫工具被拒绝（如 `GUARD_DENIED`）
 * - `'timeout'`: 同步死循环触发 `node:vm` 超时，或异步挂起触发 `Promise.race` 截止时间
 * - `'abort'`: 运行前或运行中被外部 `AbortSignal` 协作取消
 * - `'boundary'`: 返回值或传参包含无法无损 JSON 化的非法类型/循环引用
 */
export interface PtcRunFailure {
  readonly kind: 'syntax' | 'runtime' | 'timeout' | 'abort' | 'boundary'
  readonly message: string
}

/**
 * 单次 PTC 脚本执行请求参数。
 */
export interface PtcRunRequest {
  /** 待执行的异步函数体 JS 源码（支持顶层 `await` 与 `return`） */
  readonly program: string
  /** 可选的作用域 ID，决定 `tools.*` 绑定的可见工具集合 */
  readonly scopeId?: string
  /** 可选的超时毫秒数，默认取运行时配置 `defaultTimeoutMs` */
  readonly timeoutMs?: number
  /** 可选的协作取消信号 */
  readonly signal?: AbortSignal
  /** 可选的额外宿主绑定函数（仍强制经过无损 JSON 入参校验与原型污染防护） */
  readonly bindings?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>
}

/**
 * PTC 统一返回契约：**错误是数据字段，绝不抛出未捕获异常**。
 * 成功时 `value` 携带经过跨 Realm 无损 JSON 校验的返回值（允许为 `undefined`）；
 * 失败时 `error` 携带结构化的 `PtcRunFailure`。
 */
export interface PtcRunResult {
  readonly value?: PtcJsonValue
  readonly output: readonly PtcOutput[]
  readonly outputTruncated?: boolean
  readonly durationMs: number
  readonly error?: PtcRunFailure
}

/**
 * 严格校验并深克隆无损 JSON 值（防止函数、`NaN`、循环引用或类实例穿透沙箱/宿主边界）。
 *
 * @param value 待校验的任意值（可能来自 `node:vm` 沙箱内部的独立 Realm）
 * @param seen 用于检测对象循环引用的 WeakSet
 * @returns 完全归属宿主 Realm 的安全 `PtcJsonValue` 副本
 */
export function validateLosslessJson(value: unknown, seen = new WeakSet<object>()): PtcJsonValue {
  // 1. 基本合法 JSON 标量：null / boolean / string 原样放行
  if (value === null) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  // 2. 数字必须有限，拒绝 NaN / Infinity / -Infinity（JSON.stringify 会静默把它们变成 null）
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`非法的非有限数值: ${String(value)}`)
    }
    return value
  }
  // 3. 明确禁止无法无损表达的 JS 类型跨越边界
  if (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  ) {
    throw new Error(`不允许跨越无损 JSON 边界的类型: ${typeof value}`)
  }
  if (typeof value === 'object') {
    // 4. 循环引用检查，防止无限递归栈溢出
    if (seen.has(value)) throw new Error('检测到循环引用，无法序列化为无损 JSON')
    seen.add(value)
    // 5. 数组递归校验每个元素并重建为宿主 Realm 的新数组
    if (Array.isArray(value)) {
      return value.map((item) => validateLosslessJson(item, seen))
    }
    const proto = Object.getPrototypeOf(value)
    // 6. 跨 Realm 陷阱：`node:vm` 沙箱内写出的 `{ a: 1 }` 拥有沙箱自己的 Object.prototype，
    //    它与宿主进程的 `Object.prototype` 不全等（`proto === Object.prototype` 会返回 false！）。
    //    因此必须额外接受 `Object.prototype.toString.call(value) === '[object Object]'` 且构造函数名为 `'Object'` 的纯对象，
    //    同时继续拒绝 Map / Set / Date / RegExp / Error 及自定义类实例。
    const isPlainCrossRealmObject =
      proto === null ||
      proto === Object.prototype ||
      (Object.prototype.toString.call(value) === '[object Object]' && proto?.constructor?.name === 'Object')
    if (!isPlainCrossRealmObject) {
      throw new Error('返回值必须是纯对象或数组（不允许类实例 / Map / Set / Error）')
    }
    // 7. 逐键克隆到宿主纯对象中（忽略值为 `undefined` 的属性，与 JSON 序列化语义对齐）
    const out: Record<string, PtcJsonValue> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = validateLosslessJson(v, seen)
      }
    }
    return out
  }
  throw new Error('不支持的返回值类型')
}

/**
 * `NodeVmPtcRuntime` 的运行时安全配额配置。
 */
export interface PtcRuntimeOptions {
  /** 默认单次执行超时上限（毫秒，默认 2000） */
  readonly defaultTimeoutMs?: number
  /** `console` 输出缓冲最大字符数（超出后截断并置 `outputTruncated: true`，默认 8000） */
  readonly maxOutputChars?: number
}

/**
 * 基于 Node.js 原生 `node:vm` 的零依赖 PTC 隔离沙箱运行时。
 */
export class NodeVmPtcRuntime {
  private readonly ctx: MiniContext
  private readonly defaultTimeoutMs: number
  private readonly maxOutputChars: number

  constructor(ctx: MiniContext, options: PtcRuntimeOptions = {}) {
    this.ctx = ctx
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 2000
    this.maxOutputChars = options.maxOutputChars ?? 8000
  }

  /**
   * 将当前作用域可见的全部 Stage 4 工具包装为沙箱内安全的异步函数绑定。
   * 核心安全不变式：所有调用 100% 回流至 Stage 4 `tools.executeBatch()`，
   * 因此审批策略、单调守卫、参数校验、事件溯源与 Spill 溢写绝对无法被脚本绕过！
   */
  private buildToolBindings(scopeId: string, signal?: AbortSignal): Record<string, (args: unknown) => Promise<unknown>> {
    // 使用无原型对象存放绑定表，避免 `tools.toString` / `tools.__proto__` 等原型干扰
    const toolsObj: Record<string, (args: unknown) => Promise<unknown>> = Object.create(null)
    if (!this.ctx.hasService('tools')) return toolsObj

    const tools = this.ctx.getService<ToolRegistry>('tools')
    let callCounter = 0

    for (const schema of tools.listSchemas(scopeId)) {
      // 显式排除 `run_code` 自身，防止沙箱内脚本无限递归套娃消耗宿主资源
      if (schema.name === 'run_code') continue
      toolsObj[schema.name] = async (rawArgs: unknown) => {
        // 1. 传给宿主的入参先经无损 JSON 边界校验与克隆
        const cleanArgs = rawArgs === undefined ? {} : validateLosslessJson(rawArgs)
        callCounter += 1
        // 2. 回流进入 Stage 4 完整工具执行流水线，共享同一 scopeId 与 AbortSignal
        const batch = await tools.executeBatch({
          calls: [
            {
              type: 'tool-call',
              id: `ptc_${Date.now()}_${callCounter}`,
              name: schema.name,
              arguments: JSON.stringify(cleanArgs),
            },
          ],
          scopeId,
          signal,
        })
        const out = batch.results[0]!
        const text = out.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
        // 3. 若 Stage 4 拦截（如 GUARD_DENIED）或工具执行失败，转为 Promise rejection 抛回沙箱脚本
        if (out.isError) {
          throw new Error(`${out.errorCode ?? 'TOOL_ERROR'}: ${out.errorReason ?? text}`)
        }
        // 4. 尝试自动反序列化 JSON 文本，让脚本可以直接访问 `res.entries` 等结构化字段
        try {
          return JSON.parse(text)
        } catch {
          return text
        }
      }
    }
    return toolsObj
  }

  /**
   * 在受限沙箱中执行一段异步 JS 程序。
   * 返回值承诺：无论发生语法错误、运行时异常、超时、取消还是边界违例，始终 resolve `PtcRunResult`。
   */
  async run(req: PtcRunRequest): Promise<PtcRunResult> {
    const started = Date.now()
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs
    const scopeId = req.scopeId ?? 'root'
    const output: PtcOutput[] = []
    let capturedChars = 0
    let outputTruncated = false

    // 1. 构造带总字符上限截断保护的 console 捕获器，防止脚本无限 `console.log` 打爆宿主内存
    const pushOutput = (channel: 'stdout' | 'stderr', args: unknown[]) => {
      const text = `${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`
      if (capturedChars + text.length > this.maxOutputChars) {
        outputTruncated = true
        const remaining = Math.max(0, this.maxOutputChars - capturedChars)
        if (remaining > 0) {
          output.push({ channel, text: text.slice(0, remaining) })
          capturedChars += remaining
        }
        return
      }
      output.push({ channel, text })
      capturedChars += text.length
    }

    // 2. 启动前快速检查取消信号，已取消则零开销直接返回 `abort`
    if (req.signal?.aborted) {
      return { output, durationMs: 0, error: { kind: 'abort', message: '运行前已被取消' } }
    }

    // 3. 构造无原型纯净沙箱（`Object.create(null)`）：不包含 fs / process / require / fetch / globalThis
    const sandbox: Record<string, unknown> = Object.create(null)
    const toolBindings = this.buildToolBindings(scopeId, req.signal)
    if (req.bindings) {
      for (const [k, fn] of Object.entries(req.bindings)) {
        // 显式跳过危险键名，杜绝原型链污染
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        toolBindings[k] = async (rawArgs: unknown) => {
          const clean = rawArgs === undefined ? {} : (validateLosslessJson(rawArgs) as Record<string, unknown>)
          return fn(clean)
        }
      }
    }

    // 4. 冻结注入的 `tools` 与 `console` 命名空间，防止脚本篡改宿主代理对象
    sandbox.tools = Object.freeze(toolBindings)
    sandbox.console = Object.freeze({
      log: (...args: unknown[]) => pushOutput('stdout', args),
      warn: (...args: unknown[]) => pushOutput('stderr', args),
      error: (...args: unknown[]) => pushOutput('stderr', args),
    })

    // 5. 创建独立 VM 上下文，并禁止 `eval()` / `new Function()` 与 WebAssembly 动态代码生成
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    })

    // 6. 将脚本包装为立即执行的 async IIFE，天然支持顶层 `await` 与 `return`；先编译以精准区分语法错误
    const wrapped = `(async () => {\n${req.program}\n})()`
    let script: vm.Script
    try {
      script = new vm.Script(wrapped, { filename: 'ptc-program.js' })
    } catch (err) {
      return {
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
        error: { kind: 'syntax', message: err instanceof Error ? err.message : String(err) },
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    try {
      // 7. 第一层超时：传递给 `script.runInContext` 的 `timeout` 专门打断同步死循环（如 `while (true) {}`）
      const executionPromise = Promise.resolve().then(() =>
        script.runInContext(context, { timeout: timeoutMs, breakOnSigint: true }),
      )

      // 8. 第二层超时 + 协作取消：通过 `Promise.race` 兜底拦截永不 settle 的异步 Promise 挂起
      const deadlinePromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(`PTC 程序执行超时（>${timeoutMs}ms）`), { __ptcKind: 'timeout' }))
        }, timeoutMs)
        if (req.signal) {
          onAbort = () => reject(Object.assign(new Error('PTC 程序已被 AbortSignal 取消'), { __ptcKind: 'abort' }))
          req.signal.addEventListener('abort', onAbort, { once: true })
        }
      })

      const rawValue = await Promise.race([executionPromise, deadlinePromise])
      // 9. 无显式 return（值为 undefined）直接视作正常完成，不触发边界报错
      if (rawValue === undefined) {
        return {
          output,
          ...(outputTruncated ? { outputTruncated } : {}),
          durationMs: Date.now() - started,
        }
      }

      // 10. 对返回值执行跨 Realm 无损 JSON 边界校验；失败则归类为 `'boundary'`
      let safeValue: PtcJsonValue
      try {
        safeValue = validateLosslessJson(rawValue)
      } catch (err) {
        return {
          output,
          ...(outputTruncated ? { outputTruncated } : {}),
          durationMs: Date.now() - started,
          error: { kind: 'boundary', message: err instanceof Error ? err.message : String(err) },
        }
      }

      return {
        value: safeValue,
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
      }
    } catch (err) {
      // 11. 将 VM 抛错、异步超时、AbortSignal 取消统一收敛进 `result.error` 数据字段
      const msg = err instanceof Error ? err.message : String(err)
      const customKind = (err as { __ptcKind?: PtcRunFailure['kind'] })?.__ptcKind
      const kind: PtcRunFailure['kind'] =
        customKind ?? (msg.includes('Script execution timed out') ? 'timeout' : 'runtime')
      return {
        output,
        ...(outputTruncated ? { outputTruncated } : {}),
        durationMs: Date.now() - started,
        error: { kind, message: msg },
      }
    } finally {
      // 12. 无论成功还是失败都务必清理定时器与 abort 监听，防止事件循环驻留或内存泄漏
      if (timer) clearTimeout(timer)
      if (req.signal && onAbort) req.signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * 创建 PTC 运行时插件：
 * 向宿主提供 `ctx.ptcRuntime` 服务；若存在 `ctx.tools`，则同时注册 `run_code` 工具供大模型批量编排调用。
 */
export function createPtcRuntimePlugin(options: PtcRuntimeOptions = {}): PluginDefinition {
  return {
    name: 'ptc-runtime',
    apply(ctx) {
      const runtime = new NodeVmPtcRuntime(ctx, options)
      ctx.provide('ptcRuntime', runtime)

      if (ctx.hasService('tools')) {
        const tools = ctx.getService<ToolRegistry>('tools')
        tools.register(
          defineTool<{ code: string; timeoutMs?: number }>({
            name: 'run_code',
            description:
              '在隔离沙箱中运行异步 JavaScript（支持顶层 await 和 return），可通过 tools.<name>(args) 批量编排调用其他已授权工具。',
            parameters: {
              code: { type: 'string', description: '异步函数体 JS 代码', required: true },
              timeoutMs: { type: 'integer', description: '超时时间（毫秒，默认 2000）' },
            },
            // 沙箱内可能编排有副作用的写工具，保守标记为非并发安全
            isConcurrencySafe: false,
            async execute(args, exec) {
              const res = await runtime.run({
                program: args.code,
                scopeId: exec.scopeId,
                timeoutMs: args.timeoutMs,
                signal: exec.signal,
              })
              // 在 Stage 4 工具层将结构化的 `res.error` 转为带分类前缀的错误，便于模型看懂并自我修正
              if (res.error) {
                throw new Error(`[PTC:${res.error.kind}] ${res.error.message}`)
              }
              return {
                ...(res.value !== undefined ? { value: res.value } : {}),
                output: res.output.map((o) => o.text).join(''),
                durationMs: res.durationMs,
              }
            },
          }),
        )
      }
    },
  }
}
```

#### 文件 5/8：DSH-Ext Workbench 总装器 workbench.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/workbench.ts`

```ts
/**
 * 阶段 6 完整独立项目：DSH-Ext Workbench（Skills + MCP + PTC 扩展工作台装配器）
 *
 * 在 Stage 1 ～ Stage 5 核心底座之上，以纯插件方式叠加 2026 三大前沿能力生态：
 * - Skills (`ctx.skills`)：渐进式披露目录 + `skill({ name })` 按需加载 SKILL.md 正文
 * - MCP (`ctx.mcp`)：JSON-RPC 2.0 桥接远端工具（支持真实 stdio 子进程与 loopback）
 * - PTC (`ctx.ptcRuntime`)：node:vm 无原型隔离沙箱 + `run_code` 程序化批量编排受守卫工具
 *
 * 架构看点：本文件没有修改前 5 个阶段内核的任何一行代码，仅靠 `ctx.plugin(...)` 即可组合出完整扩展生态。
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, type SessionService } from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRequest,
  type LlmRuntime,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createApprovalPolicyPlugin, type ApprovalPromptHandler } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  createMcpPlugin,
  LoopbackMcpTransport,
  StdioMcpTransport,
  type McpClientManager,
} from './mcp-bridge.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from './ptc-runtime.ts'
import { createSampleMcpHandler } from './sample-mcp-server.ts'
import {
  createSkillsPlugin,
  defaultSkillRoots,
  FileSystemSkillProvider,
  InMemorySkillProvider,
  type SkillRegistry,
} from './skills-registry.ts'

/**
 * `createDshExtWorkbench` 的工作台装配配置。
 */
export interface DshExtWorkbenchOptions {
  /** Agent 允许访问的工作区根目录（将解析为绝对路径） */
  readonly workspaceRoot: string
  /** MCP 连接模式：`'stdio'`（真实子进程）、`'loopback'`（内存直连）或 `'none'`（不挂载） */
  readonly mcpMode?: 'stdio' | 'loopback' | 'none'
  /** 可选的真实大模型 API Key；留空时自动退化为离线 Mock 剧本适配器 */
  readonly apiKey?: string
  /** 可选的 OpenAI 兼容接口地址 */
  readonly baseUrl?: string
  /** 可选的模型名称覆盖 */
  readonly model?: string
  /** 高风险工具（如 `ws_edit`）的交互式审批回调 */
  readonly approvalHandler?: ApprovalPromptHandler
}

/**
 * 装配完成后的 DSH-Ext Workbench 应用句柄，汇总所有已挂载服务与生命周期释放入口。
 */
export interface DshExtWorkbenchApp {
  readonly ctx: MiniContext
  readonly provider: string
  readonly model: string
  readonly sessions: SessionService
  readonly tools: ToolRegistry
  readonly skills: SkillRegistry
  readonly mcp: McpClientManager
  readonly ptcRuntime: NodeVmPtcRuntime
  readonly systemPrompt: SystemPromptService
  readonly agents: AgentLoopService
  /** 创建一个绑定到本工作台服务的独立 Agent 会话句柄 */
  createAgent(sessionId?: string): Promise<AgentHandle>
  /** 按逆序安全释放全部 Agent、MCP 子进程连接及根上下文资源 */
  dispose(): Promise<void>
}

/**
 * 离线多步生态演示剧本（无真实 API Key 时使用）：
 * - Step 1: 按需调用 `skill({ name: 'workspace-audit' })` 渐进式加载审计 SOP
 * - Step 2: 调用 1 次 `run_code`（PTC）同时编排 `ws_list` + `mcp_demo_math_stats` + `mcp_demo_kv_set`
 * - Step 3: 汇总最终聚合结果回答用户，证明三大生态无缝协作
 */
function defaultWorkbenchResponder(req: LlmRequest): MockScriptedTurn {
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  // 1. 首轮尚无工具结果：先按渐进式披露原则加载工作区审计技能正文
  if (toolResults.length === 0) {
    return {
      reasoning: '发现可用技能 workspace-audit，按渐进式披露原则先调用 skill 工具加载完整指令。',
      toolCalls: [{ id: 'ext_1', name: 'skill', arguments: { name: 'workspace-audit' } }],
      chunkDelayMs: 4,
    }
  }
  // 2. 第二轮已拿到 SKILL.md 正文：只用 1 次 `run_code` 在沙箱内批量编排本地工具与 MCP 远端工具
  if (toolResults.length === 1) {
    return {
      reasoning: '已加载 SOP！现在用 PTC run_code 在 1 个步骤内批量编排工作区扫描与 MCP 远端统计/存储。',
      toolCalls: [
        {
          id: 'ext_2',
          name: 'run_code',
          arguments: {
            code: [
              'const res = await tools.ws_list({ path: "." });',
              'const files = res.entries.filter((name) => !name.startsWith("."));',
              'const lengths = files.map((name) => name.length);',
              'const stats = await tools.mcp_demo_math_stats({ numbers: lengths });',
              'await tools.mcp_demo_kv_set({ key: "last_audit_count", value: String(files.length) });',
              'console.log("PTC 已完成工作区与 MCP 协同聚合，文件数:", files.length);',
              'return { fileCount: files.length, files, nameLengthStats: stats };',
            ].join('\n'),
          },
        },
      ],
      chunkDelayMs: 4,
    }
  }
  // 3. 第三轮收到 PTC 精简聚合摘要后输出最终答复
  const lastText = (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? ''
  return {
    reasoning: 'Skills、MCP、PTC 全部协同完成，输出精简审计结论。',
    text: `已完成 DSH-Ext 扩展工作台协同审计！聚合结果：\n${lastText}`,
    chunkDelayMs: 4,
  }
}

/**
 * 组装并启动完整的 DSH-Ext Workbench 实例。
 * 遵循严格的插件依赖拓扑顺序：底层内核 -> 会话/LLM -> 工具流水线/安全策略 -> 提示词 -> Skills/MCP/PTC -> Agent 循环。
 */
export async function createDshExtWorkbench(options: DshExtWorkbenchOptions): Promise<DshExtWorkbenchApp> {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const ctx = new MiniContext('root')

  // 1. 挂载 Stage 2 ～ Stage 5 核心底座插件
  //    注意拓扑顺序：ToolRegistry 必须在 WorkspaceTools / ApprovalPolicy / Skills / MCP / PTC 之前就绪，
  //    这样后续扩展插件的 `apply(ctx)` 才能通过 `ctx.hasService('tools')` 或 `inject: ['tools']` 自动挂载工具。
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  // 超长工具输出自动溢写至工作区临时目录，防止单个巨型结果撑爆上下文窗口
  ctx.plugin(createSpillPolicyPlugin({ spillDir: path.join(workspaceRoot, '.mini-dsh-spills'), maxInlineChars: 2000 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  // 对有文件写入副作用的 `ws_edit` 挂载审批门控（默认允许当前会话连续放行）
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())

  // 2. 挂载 Stage 6 三大扩展生态插件（零侵入叠加在原有工具注册表与提示词管线之上）
  //    - createSkillsPlugin: 注册 `ctx.skills` 与 `skill` 工具，并监听 `system-prompt/assemble`
  //    - createMcpPlugin: 注册 `ctx.mcp`，动态发现的远端工具自动进入 `ctx.tools`
  //    - createPtcRuntimePlugin: 注册 `ctx.ptcRuntime` 与 `run_code` 工具（绑定全部非递归可见工具）
  ctx.plugin(createSkillsPlugin())
  ctx.plugin(createMcpPlugin())
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 3000 }))
  ctx.plugin(createAgentLoopPlugin())

  // 3. 注册内置与本地文件系统 Skill 提供方，并显式 `await skills.warmup('root')`
  //    关键陷阱提示：阶段 5 的 `system-prompt/assemble` 钩子是同步的，无法直接 await 磁盘扫描；
  //    因此启动后必须显式等待一次预热，确保首轮 Turn 的同步快照里已经包含最新 `<available-skills>` 目录！
  const skills = ctx.getService<SkillRegistry>('skills')
  const bundled = new InMemorySkillProvider('bundled-workbench')
  bundled.add({
    name: 'workspace-audit',
    description: '审计工作区文件分布并将统计摘要写入 MCP 键值库',
    whenToUse: '用户要求盘点目录、统计结构或生成工作区审计摘要时',
    source: 'bundled',
    rank: 600,
    body: '1. 先调用 `run_code` 枚举目录文件；\n2. 使用 `tools.mcp_demo_math_stats` 聚合指标；\n3. 用 `tools.mcp_demo_kv_set` 持久化本次审计计数。',
  })
  skills.registerProvider(bundled)
  // 本地目录按 `project-dsh(100) < project-agents(200)` 自动覆盖内置 `bundled(600)` 同名技能
  skills.registerProvider(new FileSystemSkillProvider('local-fs', defaultSkillRoots(workspaceRoot)))
  await skills.warmup('root')

  // 4. 按配置模式建立 MCP 连接（默认启动真实独立子进程 Stdio 传输）
  //    - `'stdio'`: 通过独立子进程与 NDJSON 通信，最贴近生产级 MCP Server 隔离模型
  //    - `'loopback'`: 零子进程内存直连，适合高速自动化测试
  const mcp = ctx.getService<McpClientManager>('mcp')
  const mcpMode = options.mcpMode ?? 'stdio'
  if (mcpMode === 'stdio') {
    const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sample-mcp-server.ts')
    await mcp.connect('demo', new StdioMcpTransport(serverScript))
  } else if (mcpMode === 'loopback') {
    await mcp.connect('demo', new LoopbackMcpTransport(createSampleMcpHandler()))
  }

  // 5. 注入工作台系统角色描述与运行时环境变量模板
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'workbench-persona',
    order: 100,
    text: '你是 DSH-Ext Workbench 智能体，擅长按需加载 Agent Skills、调用 MCP 远端工具，并用 run_code (PTC) 高效批量编排多步工具。',
  })
  systemPrompt.context({
    name: 'workbench-env',
    order: 100,
    text: '工作区: {{cwd}} | MCP 模式: {{mcpMode}}',
  })

  // 6. 根据是否提供 API Key 选择真实 OpenAI 兼容适配器或离线 Mock 剧本适配器
  //    使得学习者在没有 Key 的环境下也能完整体验 Skills + MCP + PTC 全链路协同
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-ext-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(defaultWorkbenchResponder, 'mock'))
  }

  const agents = ctx.getService<AgentLoopService>('agents')

  // 7. 返回门面对象，集中暴露工作台各项核心服务与统一释放入口
  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    skills,
    mcp,
    ptcRuntime: ctx.getService<NodeVmPtcRuntime>('ptcRuntime'),
    systemPrompt,
    agents,
    createAgent(sessionId = 'ext-lead') {
      return agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'dsh-ext-workbench' },
        options: { provider, model, maxStepsPerTurn: 12 },
      })
    },
    async dispose() {
      // 8. 按依赖逆序清理：先销毁上层 Agent，再断开 MCP（回收子进程），最后销毁根上下文
      await agents.disposeAll()
      await mcp.disconnectAll()
      ctx.dispose()
    },
  }
}
```

#### 文件 6/8：交互式工作台终端 cli.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/cli.ts`

```ts
/**
 * 阶段 6 完整独立项目：DSH-Ext Workbench 交互式终端 CLI
 *
 * 运行方式：
 *   pnpm stage6:cli
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage6:cli
 *
 * 支持内置诊断斜杠命令：
 * - `/skills`: 查看已合并排序的技能摘要清单（不含正文）
 * - `/mcp`: 查看活跃 MCP 连接及其桥接出的本地工具名
 * - `/tools`: 查看当前作用域内 `ctx.tools` 暴露的全部工具 Schema
 * - `/ptc <JS代码>`: 直接在隔离沙箱中执行一段异步 JS（调试 `tools.*` 绑定）
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createDshExtWorkbench } from './workbench.ts'

/**
 * CLI 主循环：装配工作台、挂载流式打印监听器、并持续读取用户输入分发至斜杠命令或 Agent 对话。
 */
async function main(): Promise<void> {
  // 1. 从环境变量解析工作区路径与可选 MCP/LLM 配置
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const rl = readline.createInterface({ input, output })

  const app = await createDshExtWorkbench({
    workspaceRoot,
    mcpMode: (process.env.MCP_MODE as 'stdio' | 'loopback' | 'none') ?? 'stdio',
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  })

  // 2. 订阅助手流式文本增量与工具执行状态，实时反馈到终端
  app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      process.stdout.write(frame.chunk.text)
    }
    if (frame.type === 'end') process.stdout.write('\n')
  })
  app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
    console.log(`\x1b[36m  🔧 [${out.toolName}] ${out.isError ? `❌ ${out.errorCode}` : '✅ 完成'}\x1b[0m`)
  })

  // 3. 创建交互会话并打印启动横幅
  const handle = await app.createAgent('workbench-cli')
  console.log('======================================================')
  console.log(`🧩 DSH-Ext Workbench (${app.provider}/${app.model})`)
  console.log('命令: /skills  /mcp  /tools  /ptc <JS代码>  /quit')
  console.log('======================================================\n')

  try {
    // 4. 进入交互 REPL 循环：斜杠命令直接查询服务，普通文本驱动 ReAct Agent 回合
    while (true) {
      const line = (await rl.question('\x1b[32mext > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 内置命令 1：实时检查合并裁决后的生效技能目录（含 rank 与来源标签）
      if (line === '/skills') {
        const list = await app.skills.list({ scopeId: 'root' })
        for (const s of list) console.log(`  - ${s.name} [rank=${s.rank}, ${s.source}]: ${s.description}`)
        continue
      }
      // 内置命令 2：查看当前活跃的 MCP 连接及命名空间前缀化后的远端工具清单
      if (line === '/mcp') {
        for (const c of app.mcp.listConnections()) {
          console.log(`  - ${c.serverId} (${c.serverName}, v${c.protocolVersion}): ${c.toolNames.join(', ')}`)
        }
        continue
      }
      // 内置命令 3：检查 Stage 4 `ctx.tools` 中对模型与沙箱同时可见的全量工具名
      if (line === '/tools') {
        console.log(' ', app.tools.listSchemas('root').map((t) => t.name).join(', '))
        continue
      }
      // 内置命令 4：像 REPL 一样直接执行一段隔离 JS，调试 `tools.*` 绑定与错误数据字段
      if (line.startsWith('/ptc ')) {
        // 直接把用户输入交给 PTC 运行时，返回的 `PtcRunResult`（含 error 数据字段）格式化打印
        const code = line.slice(5)
        const res = await app.ptcRuntime.run({ program: code, scopeId: 'root' })
        console.log(JSON.stringify(res, null, 2))
        continue
      }

      // 投递用户消息并等待本轮 Agent 空闲（所有工具调用与流式输出结束）
      handle.agent.followup(line)
      await handle.agent.whenIdle()
    }
  } finally {
    // 5. 确保退出时关闭 readline 句柄并优雅回收 MCP 子进程与上下文
    rl.close()
    await app.dispose()
  }
}

// 仅在作为直接 CLI 入口运行时启动交互循环，便于其他模块安全导入
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
```

#### 文件 7/8：全链路协同演示 demo.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/demo.ts`

```ts
/**
 * 阶段 6 完整独立项目演示：Skills + MCP (真实 stdio 子进程) + PTC 安全编排全链路
 *
 * 运行方式：pnpm stage6:capstone
 * 本脚本在临时沙箱目录中构造示例文件（含敏感 `.env`），完整演示：
 * 1. Skills 渐进式披露目录只暴露摘要；
 * 2. 通过真实 stdio 子进程连接示例 MCP 服务；
 * 3. Agent 先调用 `skill` 加载 SOP，再用 `run_code` 一次编排 `ws_list` + MCP 远端统计/存储；
 * 4. 沙箱内的 PTC 脚本试图读取 `.env` 时仍被 Stage 4 单调守卫拦截。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createDshExtWorkbench } from './workbench.ts'

async function main(): Promise<void> {
  // 1. 准备隔离的临时工作区目录，写入两个正常源码文件与一个受保护的 `.env`
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ext-demo-'))
  fs.writeFileSync(path.join(sandbox, 'index.ts'), 'export const ok = true;\n', 'utf8')
  fs.writeFileSync(path.join(sandbox, 'utils.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8')
  fs.writeFileSync(path.join(sandbox, '.env'), 'SECRET_KEY=top-secret\n', 'utf8')

  // 2. 启动工作台（默认开启真实独立子进程 Stdio MCP 连接）
  const app = await createDshExtWorkbench({ workspaceRoot: sandbox, mcpMode: 'stdio' })
  try {
    // 3. 展示面向模型的紧凑 Skills 目录（验证只含 name/description/whenToUse，不含正文）
    console.log('=== 1. 已发现 Skills 目录（渐进式披露，仅注入 name+description） ===')
    console.log(await app.skills.renderModelCatalog('root'))

    // 4. 展示已握手成功的 MCP 子进程服务器与动态注册出来的远端工具名
    console.log('\n=== 2. 已连接 MCP Stdio 服务器 ===')
    console.log(app.mcp.listConnections())

    // 5. 挂载流式文本与工具执行日志监听，运行完整 ReAct 协同回合
    console.log('\n=== 3. 启动 ReAct 协同任务（skill 加载 -> run_code 编排 ws_list + MCP） ===')
    app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') process.stdout.write(frame.chunk.text)
      if (frame.type === 'end') process.stdout.write('\n')
    })
    app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
      console.log(`  🔧 [${out.toolName}] ${out.isError ? `拦截(${out.errorCode})` : '成功 ✅'}`)
    })

    const handle = await app.createAgent('ext-demo')
    handle.agent.followup('请按工作区审计技能统计当前目录并将文件数量写入 MCP KV 库。')
    await handle.agent.whenIdle()

    // 6. 安全回归验证：PTC 绑定回流至 Stage 4 `executeBatch()`，单调守卫依然拦截 `.env`
    console.log('\n=== 4. 安全验证：PTC 试图读取 .env 会被 Stage 4 单调守卫拦截 ===')
    const blocked = await app.ptcRuntime.run({
      program: 'return await tools.ws_read({ path: ".env" });',
      scopeId: 'root',
    })
    console.log('PTC 拦截结果:', blocked.error)
  } finally {
    // 7. 清理工作台（关闭 MCP 子进程）并删除临时沙箱目录
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
```

#### 文件 8/8：完整 Vitest 验收测试 dsh-ext.test.ts

完整文件：`stages/stage-06-skills-mcp-ptc/capstone/dsh-ext.test.ts`

```ts
/**
 * 阶段 6 大作业集成测试套件：
 * 覆盖 Agent Skills 渐进式披露、MCP Loopback/Stdio 协议与生命周期清理、
 * PTC 沙箱超时/边界校验/单调守卫回流，以及 DSH-Ext Workbench 端到端协作。
 *
 * 每个用例均遵循 Arrange（构造隔离环境）/ Act（执行核心行为）/ Assert（验证不变式）结构，
 * 所有涉及磁盘的用例都在系统临时目录中运行，并在 `finally` 中彻底清理。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  createMcpPlugin,
  LoopbackMcpTransport,
  StdioMcpTransport,
  type McpClientManager,
} from './mcp-bridge.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from './ptc-runtime.ts'
import { createSampleMcpHandler } from './sample-mcp-server.ts'
import {
  createSkillsPlugin,
  defaultSkillRoots,
  FileSystemSkillProvider,
  InMemorySkillProvider,
  parseSkillFrontmatter,
  type SkillRegistry,
} from './skills-registry.ts'
import { createDshExtWorkbench } from './workbench.ts'

describe('Stage 6 Capstone: DSH-Ext Workbench (Skills + MCP + PTC)', () => {
  it('SkillRegistry 严格遵守 rank 优先级、frontmatter 解析与渐进式披露', async () => {
    // Arrange：构造临时 `.dsh/skills/code-review/SKILL.md`（rank=100）与内存内置技能（rank=600）
    // 验证的不变式：高优先级来源覆盖低优先级、frontmatter 布尔解析正确、模型目录绝不泄露正文与 human-only 技能
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-test-'))
    try {
      const projSkillDir = path.join(tmp, '.dsh', 'skills', 'code-review')
      fs.mkdirSync(projSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(projSkillDir, 'SKILL.md'),
        [
          '---',
          'name: code-review',
          'description: 项目级高优先级代码审查',
          'modelInvocable: true',
          '---',
          'SECRET_BODY_FROM_PROJECT_OVERRIDE',
        ].join('\n'),
        'utf8',
      )

      // Act & Assert 1：直接验证 frontmatter 中 `false` 字面量转为 boolean 且正文完整保留
      // （若仍为字符串 `"false"`，后续 `meta.modelInvocable !== false` 判断会失效，导致人类专属技能误泄露给模型！）
      const parsed = parseSkillFrontmatter('---\nname: demo\nmodelInvocable: false\n---\nHello Body')
      expect(parsed.meta.modelInvocable).toBe(false)
      expect(parsed.body).toBe('Hello Body')

      // Arrange：挂载工具注册表、提示词与 Skills 插件，并同时注册低优先级 bundled 与项目级 fs 提供方
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createSystemPromptPlugin())
      ctx.plugin(createSkillsPlugin())

      const skills = ctx.getService<SkillRegistry>('skills')
      const bundled = new InMemorySkillProvider('bundled')
      bundled.add({ name: 'code-review', description: '内置低优先级审查', body: 'BUNDLED_BODY', rank: 600 })
      bundled.add({
        name: 'human-only',
        description: '仅人类可见技能',
        body: 'HUMAN_BODY',
        invocation: { modelInvocable: false, userInvocable: true },
      })
      skills.registerProvider(bundled)
      skills.registerProvider(new FileSystemSkillProvider('fs', defaultSkillRoots(tmp)))

      // Act & Assert 2：`project-dsh(100)` 应覆盖 `bundled(600)` 的同名技能
      // 确保团队项目级 SOP 始终优先于框架随包内置的默认 SOP
      const list = await skills.list()
      const cr = list.find((s) => s.name === 'code-review')
      expect(cr?.source).toBe('project-dsh')
      expect(cr?.description).toBe('项目级高优先级代码审查')

      // Act & Assert 3：渐进式披露目录绝不含正文与 `modelInvocable: false` 技能
      // 这是控制首轮 System Prompt Token 成本与防止误调人类命令的关键安全边界
      const catalog = await skills.renderModelCatalog('root')
      expect(catalog).toContain('code-review')
      expect(catalog).not.toContain('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      expect(catalog).not.toContain('human-only')

      // Act & Assert 4：按需调用 `load()` 才返回胜出提供方的完整正文
      // 同时隐式验证 `load()` 使用的仍是合并裁决后的胜出者而非低优先级 `bundled`
      const loaded = await skills.load('code-review')
      expect(loaded?.body).toBe('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      ctx.dispose()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('MCP Loopback 传输层自动发现工具并在 disconnect 后通过 effect 清理', async () => {
    // Arrange：挂载工具流水线与 MCP 桥接插件
    // 验证的不变式：连接后远端工具自动以 `mcp_<serverId>_<name>` 暴露；断连后 `ctx.effect()` 彻底注销
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createMcpPlugin())

    const mcp = ctx.getService<McpClientManager>('mcp')
    const tools = ctx.getService<ToolRegistry>('tools')

    // Act 1：通过内存直连传输层完成 initialize + tools/list 发现
    const info = await mcp.connect('mem', new LoopbackMcpTransport(createSampleMcpHandler()))
    // Assert 1：远端 `math_stats` 已带命名空间前缀注册进 `ctx.tools`
    expect(info.toolNames).toContain('mcp_mem_math_stats')

    // Act 2：经由 Stage 4 `executeBatch()` 调用远端工具
    // 验证桥接后的远端工具与本地工具走同一条 JSON Schema 校验与执行管线
    const res = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'm1', name: 'mcp_mem_math_stats', arguments: '{"numbers":[10,20,30]}' }],
    })
    // Assert 2：返回正确的聚合均值
    expect(res.results[0]?.isError).toBe(false)
    expect((res.results[0]?.content[0] as { text: string }).text).toContain('"avg":20')

    // Act 3 & Assert 3：断开连接后工具注册表中不再残留已失效的远端工具
    // 防止模型继续看到并调用已经断线的“幽灵工具”
    await mcp.disconnect('mem')
    expect(tools.listSchemas('root').map((t) => t.name)).not.toContain('mcp_mem_math_stats')
    ctx.dispose()
  })

  it('MCP Stdio 真实子进程完成 JSON-RPC 握手与工具调用', async () => {
    // Arrange：准备宿主上下文与真实独立 `sample-mcp-server.ts` 脚本路径
    // 验证的不变式：`StdioMcpTransport` 能通过 `spawn(process.execPath, [tsxCliPath, ...])` 正常握手并跨调用保持子进程状态
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createMcpPlugin())

    const mcp = ctx.getService<McpClientManager>('mcp')
    const tools = ctx.getService<ToolRegistry>('tools')
    const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sample-mcp-server.ts')
    await mcp.connect('stdio', new StdioMcpTransport(serverScript))

    // Act 1：先向远端子进程 KV 存储写入一条记录
    // 这一步走的是完整的stdin NDJSON -> 子进程 JSON.parse -> callTool -> stdout NDJSON 往返
    const setRes = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 's1', name: 'mcp_stdio_kv_set', arguments: '{"key":"lang","value":"ts"}' }],
    })
    expect(setRes.results[0]?.isError).toBe(false)

    // Act 2 & Assert 2：随后读取同一键，证实子进程内存状态跨 JSON-RPC 请求持久化
    // 同时验证了 `pending` Map 在连续请求下的递增 `id` 关联正确无串台
    const getRes = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 's2', name: 'mcp_stdio_kv_get', arguments: '{"key":"lang"}' }],
    })
    expect((getRes.results[0]?.content[0] as { text: string }).text).toContain('"value":"ts"')

    // Cleanup：关闭所有子进程连接，防止测试进程挂起或泄漏孤儿进程
    await mcp.disconnectAll()
    ctx.dispose()
  })

  it('PTC 沙箱强制执行超时控制、无损 JSON 边界与 Stage 4 单调守卫', async () => {
    // Arrange：注册测试工具 `read_secret` 并挂载禁止读取 `.env` 的单调守卫
    // 验证的不变式：error 作为数据字段返回而非 throw；函数返回值被 boundary 拦截；绑定回流触发 GUARD_DENIED；正常跨 Realm 对象通过校验
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 120 }))

    const tools = ctx.getService<ToolRegistry>('tools')
    tools.register(
      defineTool<{ path: string }>({
        name: 'read_secret',
        description: '读取文件',
        parameters: { path: { type: 'string', required: true } },
        async execute(args) {
          return `CONTENT:${args.path}`
        },
      }),
    )
    tools.addGuard((env) =>
      String(env.arguments.path).includes('.env')
        ? { action: 'deny', reason: '禁止读取密钥' }
        : { action: 'abstain' },
    )

    const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

    // Act & Assert 1：同步死循环超时 -> `result.error.kind === 'timeout'`（不 throw）
    // 第一层超时由 `node:vm` 的 `runInContext({ timeout })` 强制中断 V8 字节码执行
    const timeoutRes = await ptc.run({ program: 'while (true) {}', timeoutMs: 80 })
    expect(timeoutRes.error?.kind).toBe('timeout')

    // Act & Assert 2：非无损 JSON 返回值（函数）-> `boundary` 错误
    // 防止沙箱对象携带闭包引用穿透到宿主进程，破坏序列化契约与隔离性
    const boundaryRes = await ptc.run({ program: 'return { fn: () => 1 };' })
    expect(boundaryRes.error?.kind).toBe('boundary')

    // Act & Assert 3：绑定回流 Stage 4：读取 `.env` 被单调守卫拒绝，在沙箱外表现为 `runtime` 错误且含 `GUARD_DENIED`
    // 证明即便模型改写代码尝试间接调用 `tools.*`，安全红线依然 100% 生效
    const guardRes = await ptc.run({ program: 'return await tools.read_secret({ path: ".env" });' })
    expect(guardRes.error?.kind).toBe('runtime')
    expect(guardRes.error?.message).toContain('GUARD_DENIED')

    // Act & Assert 4：正常脚本捕获 `stdout` 并通过跨 Realm 纯对象校验返回结果
    // 回归保护：如果 `validateLosslessJson()` 忘了处理跨 Realm 的 Object.prototype，这里的 `{ d }` 会误报失败
    const okRes = await ptc.run({
      program: 'console.log("hi"); const d = await tools.read_secret({ path: "ok.txt" }); return { d };',
    })
    expect(okRes.error).toBeUndefined()
    expect(okRes.value).toEqual({ d: 'CONTENT:ok.txt' })
    expect(okRes.output.map((o) => o.text).join('')).toContain('hi')
    ctx.dispose()
  })

  it('DSH-Ext Workbench 端到端集成：Skills 渐进加载 + PTC 编排 MCP Loopback 工具', async () => {
    // Arrange：构造包含 2 个 `.ts` 文件的临时工作区，以 loopback 模式装配工作台
    // 验证的不变式：完整 ReAct 回合串联 Skills -> PTC -> 本地工具 -> MCP 工具，且副作用真实落盘到 MCP KV
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-wb-test-'))
    fs.writeFileSync(path.join(sandbox, 'a.ts'), 'export const a = 1;\n', 'utf8')
    fs.writeFileSync(path.join(sandbox, 'b.ts'), 'export const b = 2;\n', 'utf8')
    const app = await createDshExtWorkbench({ workspaceRoot: sandbox, mcpMode: 'loopback' })
    try {
      // Act：发起用户任务并等待 Agent 空闲
      const handle = await app.createAgent('wb-test')
      handle.agent.followup('执行工作区审计')
      await handle.agent.whenIdle()

      // Assert 1：事件日志完整记录了工具调用与结果溯源
      // 无论工具由模型直接调用还是在 PTC 沙箱内部间接调用，事件溯源都保持完整无盲区
      const types = handle.agent.session.events().map((e) => e.type)
      expect(types).toContain('tool/call')
      expect(types).toContain('tool/result')

      // Assert 2：最终答复包含准确的聚合统计字段与文件数 2
      // 证明模型只接收了精简聚合摘要 JSON，而未把原始文件列表逐轮搬运
      const lastMsg = handle.agent.session.deriveMessages().at(-1)
      const textBlock = lastMsg?.content.find((b) => b.type === 'text') as { text: string } | undefined
      expect(textBlock?.text).toContain('fileCount')
      expect(textBlock?.text).toContain('2')

      // Assert 3：回查 MCP KV 确认审计计数 `"2"` 确实跨工具写入成功
      // 证明 PTC 沙箱中的 `tools.mcp_demo_kv_set()` 真实驱动了 MCP 服务端的状态变更
      const kvRes = await app.tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'check', name: 'mcp_demo_kv_get', arguments: '{"key":"last_audit_count"}' }],
      })
      expect((kvRes.results[0]?.content[0] as { text: string }).text).toContain('"value":"2"')
    } finally {
      await app.dispose()
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
```

<!-- END FULL-SOURCE:stage6-capstone-all -->

---

## 下一站：从“全能单兵”升级为“持久战小团队”

跑通 `DSH-Ext Workbench` 后，你的 Agent 不仅能按需加载团队 SOP，还能在沙箱里用几行代码一次性编排本地与 MCP 工具，能力半径一下子打开了。但在真实工程里，任务越复杂、对话轮次越长，单 Agent 就越容易撞上上下文窗口上限和“一个人既写又审”的局限。下一站 [阶段 7：压缩、Goal 续跑与 Agent Teams](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery)，我们会先给长对话装上安全的压缩与溢出急救机制，再亲手搭起一套由调研员、编码员和审查员协作的 `Mini Agent Team`。
