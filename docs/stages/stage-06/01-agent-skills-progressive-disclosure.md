# 6.1 Agent Skills 渐进式披露：分层优先级、`SKILL.md` 与 `ctx.skills`

> **本讲目标**：彻底理解 2026 年 AI Agent 生态中 **Agent Skills（技能包）** 为什么能够彻底替代“臃肿不堪的万能 System Prompt”！这一讲我们将从第一性原理出发，亲手实现与 `deepseek-harness` 官方 `ctx.skills` 同源的 **分层优先级注册表、零依赖 `SKILL.md` YAML frontmatter 解析器、调用策略隔离与 `skill({ name })` 按需加载机制**。
>
> **配套实验**：`pnpm stage6:ex1`

---

## 1. 痛点引入：为什么“把 30 份团队 SOP 全塞进 System Prompt”是一场灾难？

当你刚做完阶段 5 的 `Mini-Claude-Code`，团队一定会兴奋地提需求：
- “帮我加一份 Git 提交规范！”
- “帮我加一份数据库迁移审查清单！”
- “帮我加一份 React 性能排查手册！”
- “帮我加一份 Kubernetes 故障诊断流程！”

新手最本能的做法是把这 30 份文档全部拼进 `systemPrompt.section()`。结果一周后就会遭遇三大灾难：

1. **首轮 Token 账单暴涨**：即使你只是问一句“把变量 `a` 重命名为 `b`”，每次请求都得白白为 25,000 Token 的无关手册付钱；
2. **注意力稀释（Lost in the Middle）**：几十份互斥规则混在同一个窗口里，模型写代码时把数据库规则误套到 CSS 文件上；
3. **跨项目污染**：不同仓库的提交规范、发布流程不一样，硬编码在宿主代码里的提示词根本无法按项目覆盖。

2026 年行业与 `deepseek-harness` 给出的标准解法是：**Agent Skills 渐进式披露（Progressive Disclosure）**！

![阶段 6：Agent Skills 渐进式披露 与 MCP JSON-RPC stdio 桥接](/images/stage6-skills-and-mcp.svg)

---

## 2. 第一性原理：渐进式披露的“两段式加载”模型

渐进式披露的核心思想非常朴素，就像你去图书馆找书不会把整座书库搬回家一样：

| 阶段 | 注入给模型的内容 | Token 开销 | 发生时机 |
| :--- | :--- | :---: | :--- |
| **阶段 ①：目录索引** | `<available-skills>` 紧凑列表，**仅含 `name`、`description`、`whenToUse`**，**绝不含正文与本机绝对路径** | 约 100～400 Token | 随 `system-prompt/assemble` 挂载 |
| **阶段 ②：按需加载** | 调用 `skill({ name: "git-commit" })` 取回完整 `SKILL.md` 正文 | 仅对真正命中的 1 个技能付费 | 模型判断任务需要时 |

**关键工程红利**：
- 哪怕你本地安装了 **100 个技能**，只要每个技能的一句话描述只有 20 个 Token，目录总成本也才 2,000 Token；
- **更重要的是 KV Cache 保护**：本实现把 `<available-skills>` 挂载在 `runtimeContextText` 而非修改最开头的静态 `systemText`！即使工作区新增了一个技能文件，开头的静态人设与安全规则缓存前缀依然稳如磐石！

---

## 3. 分层与优先级：Scope 链 + Rank 顺序双重裁决

在真实研发团队中，技能往往同时存在于多个位置：随包内置一份通用模板、你的用户主目录一份个人偏好、当前代码仓库一份团队强制规范。**如果它们同名（例如都叫 `git-commit`），谁应该赢？**

`deepseek-harness` (`docs/subsystems/skills.zh.md`) 制定了极其清晰的双重裁决规则：

1. **跨 Scope 层（近层胜远层）**：按作用域链从根向下合并（例如 `root` → `root/agent-1` → `root/agent-1/sub-1`），**最近子作用域层的同名技能直接覆盖父层**，无需比较 `rank`。
2. **同 Scope 层（Rank 升序）**：在同一个层内，依次按以下优先级胜出：
   - **`rank` 数值越小越优先**：
     - `100`：`project-dsh`（`<projectRoot>/.dsh/skills`）
     - `200`：`project-agents`（`<projectRoot>/.agents/skills`）
     - `300`：`custom`（自定义配置目录）
     - `400`：`user-dsh`（`<home>/.dsh/skills`）
     - `500`：`user-agents`（`<home>/.agents/skills`）
     - `600`：`bundled`（随包内置默认技能）
   - 同 `rank` 时按 `SkillProvider` 注册先后顺序胜出；
   - 同提供方内按扫描局部顺序胜出。

同时，每一个技能名称都必须通过严格的 **kebab-case 校验**（`^[a-z0-9]+(?:-[a-z0-9]+)*$`），拒绝空格、大写或路径分隔符 `../`，从根源封死名称注入与目录穿越！

---

## 4. `SKILL.md` 文件格式与 `SkillInvocationPolicy`

本地提供方支持两种直观的文件布局（刻意**不支持**深层递归 `**/SKILL.md`，避免在大仓库里误扫 `node_modules` 或测试用例）：
- **目录包模式**：`.dsh/skills/git-commit/SKILL.md`（方便同目录附带参考模板、脚本资产）
- **扁平文件模式**：`.dsh/skills/git-commit.md`（极简轻量）

顶部采用简化 YAML frontmatter 声明元数据：

```markdown
---
name: git-commit
description: 项目专属 Conventional Commit 提交规范
whenToUse: 当用户要求编写 commit message 或提交代码时
modelInvocable: true
userInvocable: true
---
## 提交规范正文（仅按需加载！）
1. 标题必须采用 feat/fix/docs/refactor 前缀；
2. 正文说明改动动机与验证命令。
```

**别小看 `modelInvocable` 与 `userInvocable` 这两个布尔值！**
- 像 `deploy-checklist` 这种“必须由人类在终端输入斜杠命令主动触发、绝不能让 AI 自行乱跑”的技能，只要设置 `modelInvocable: false`，它就会从模型的 `<available-skills>` 目录**和** `skill({ name })` 工具里同时隐身；
- 反过来，一些只用于后台辅助模型的内部指南，可以设置 `userInvocable: false`，避免把用户的命令菜单塞满噪音！

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`skills-registry.ts`） |
| :--- | :--- | :--- |
| 把 `candidate.path` 绝对路径写进模型目录 | 泄漏宿主机用户名与目录结构，还诱导模型绕过 `skill` 工具直接用 `read_file` 读取 | `renderModelCatalog()` 严格只渲染 `name`、`description`、`whenToUse` |
| 某一个远程 SkillProvider 挂掉就抛出异常中断 `list()` | 一个内网文档源抖动，导致整台 Agent 彻底失去所有本地技能 | 单个提供方异常时隔离降级，其余健康提供方照常生效 |
| 异步监听 `skills/change` 刷新缓存但启动时不等待 | 进程刚启动的第 1 轮对话可能看到空的技能目录 | 提供 `await skills.warmup('root')`，宿主在首个 Turn 前等待缓存预热 |
| 使用未校验的文件名直接 `path.join` | 恶意模型传 `skill({ name: "../../.env" })` 直接读取敏感文件 | 先查 `catalog.get(name)` 已发现清单 + 校验 `SKILL_NAME_RE` 白名单 |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/` 阅读，你会看到工业级实现与我们精简版之间的一致脉络：
- `packages/skill/skill/src/index.ts`：`ctx.skills` 注册表、宿主 + scope 双层结构与 `skills/change` 失效事件；
- `packages/skill/skill-filesystem/src/index.ts`：6 档 rank 扫描顺序、Chokidar 文件监听与 Git 根目录探测；
- `packages/skill/tool-skill/src/index.ts`：面向模型的 `skill` 工具与紧凑目录渲染；
- **重要细节差异**：官方还引入了 `SkillProviderObservation.complete`（区分权威完整发现与不可缓存的不完整观测），以及注册作用域内的 `SkillProviderControl.invalidate()`，防止已被注销的旧提供方误清缓存。

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage6:ex1`，对照输出确认三件事：
1. 项目级 `git-commit`（rank `100`）成功覆盖了内置同名技能（rank `600`）；
2. `human-only` / `deploy-checklist` 技能没有出现在 `<available-skills>` 模型目录中；
3. 调用 `skill({ name: "git-commit" })` 后，才第一次拿到 `<skill name="git-commit" source="project-dsh">` 包裹的完整正文！

**自测思考题：**
1. 如果一个子作用域（`root/agent-reviewer`）注册了一个 `rank = 600` 的 `bundled` 技能 `git-commit`，而父层 `root` 有一个 `rank = 100` 的 `project-dsh` 技能 `git-commit`，最终哪个会胜出？为什么？
2. 为什么 `skill` 工具的 `isConcurrencySafe` 被安全地标记为 `true`？当模型同时想加载 `git-commit` 和 `code-review` 两个技能时会发生什么？
3. 如果某用户在运行中往 `.dsh/skills/` 新建了一个 `SKILL.md`，需要怎么让 `SkillRegistry` 立刻感知变化？

---

<!-- BEGIN FULL-SOURCE:stage6-ex1-skills -->

### 完整可运行源码（Skills 注册表与渐进式披露实验）

#### 示例 6-1：Skills frontmatter、优先级与渐进式披露

完整文件：`stages/stage-06-skills-mcp-ptc/examples/01-skills-progressive-disclosure.ts`

```ts
/**
 * 示例 6-1：Agent Skills 渐进式披露与分层优先级实验
 *
 * 运行：pnpm stage6:ex1
 *
 * 本实验直观演示三件事：
 * 1. 同名技能 `git-commit` 同时存在于 `project-dsh(rank=100)` 与 `bundled(rank=600)` 时，前者胜出；
 * 2. 面向模型的 `<available-skills>` 目录只含简短摘要，不含正文，也不含 `modelInvocable: false` 技能；
 * 3. 只有显式调用 `skill({ name: 'git-commit' })` 工具后，完整的 `SKILL.md` 正文才会被按需返回。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import {
  createSkillsPlugin,
  defaultSkillRoots,
  FileSystemSkillProvider,
  InMemorySkillProvider,
  type SkillRegistry,
} from '../capstone/skills-registry.ts'

async function main(): Promise<void> {
  // 1. 创建临时工作区并写入一个项目级 `.dsh/skills/git-commit/SKILL.md`（对应最高优先级 rank=100）
  //    这种“顶部 frontmatter 放短描述 + 正文放长 SOP”的布局是 Agent Skills 生态的标准契约
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-ex1-'))
  try {
    const skillDir = path.join(workspace, '.dsh', 'skills', 'git-commit')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: git-commit',
        'description: 项目专属 Conventional Commit 提交规范',
        'whenToUse: 当用户要求编写 commit message 或提交代码时',
        '---',
        '## 提交规范正文（仅按需加载！）',
        '1. 标题必须采用 feat/fix/docs/refactor 前缀；',
        '2. 正文说明改动动机与验证命令。',
      ].join('\n'),
      'utf8',
    )

    // 2. 挂载 Stage 4 工具注册表与 Stage 6 Skills 插件（插件会自动注册 `skill` 工具）
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSkillsPlugin())

    // 3. 注册两个提供方：低优先级内存内置技能（rank=600）与本地文件系统根扫描
    const skills = ctx.getService<SkillRegistry>('skills')
    const bundled = new InMemorySkillProvider('bundled')
    bundled.add({
      name: 'git-commit',
      description: '内置通用提交规范（应被 project-dsh 覆盖）',
      body: '内置旧规范',
      rank: 600,
    })
    // `modelInvocable: false` 表示仅允许人类用户通过斜杠命令调用，对大模型彻底隐藏
    bundled.add({
      name: 'deploy-checklist',
      description: '仅人类斜杠命令可见的发布清单',
      body: '发布前确认回滚预案',
      invocation: { modelInvocable: false, userInvocable: true },
    })
    skills.registerProvider(bundled)
    skills.registerProvider(new FileSystemSkillProvider('local', defaultSkillRoots(workspace)))

    // 4. 观察输出 1：目录中应显示 project-dsh 版本的描述，且不含正文和 `deploy-checklist`
    //    对比“整篇塞入 System Prompt”：首轮仅消耗数十 Token，只有命中需求才展开详情
    console.log('=== 1. 面向模型的紧凑目录（不含正文、不含 human-only） ===')
    console.log(await skills.renderModelCatalog('root'))

    // 5. 观察输出 2：经由 Stage 4 工具流水线调用 `skill({ name: 'git-commit' })`，按需取回完整正文
    //    返回结果以 `<skill name="..." source="...">` XML 标签包裹，便于模型清晰区分SOP来源
    console.log('\n=== 2. 通过 skill 工具按需加载完整 SKILL.md ===')
    const tools = ctx.getService<ToolRegistry>('tools')
    const batch = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 's1', name: 'skill', arguments: '{"name":"git-commit"}' }],
    })
    console.log((batch.results[0]?.content[0] as { text: string }).text)
    ctx.dispose()
  } finally {
    // 6. 清理临时目录，保持环境整洁
    fs.rmSync(workspace, { recursive: true, force: true })
  }
}

main()
```

#### 配套核心模块：skills-registry.ts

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

<!-- END FULL-SOURCE:stage6-ex1-skills -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（热监听）**：用 `fs.watch`（或 `chokidar`）监听 `.dsh/skills/` 目录变更，自动调用 `skills.invalidate()` 实现技能热重载；
2. **拓展 B（资源目录挂载）**：给目录包技能新增 `resourceBase` 字段（对齐官方 `dsh-skill-badge`），让技能正文可以引用同目录下的只读参考脚本或 JSON 模板；
3. **拓展 C（用户斜杠命令联动）**：把 `userInvocable: true` 的技能自动映射为阶段 6 CLI 里的 `/skill:<name>` 快捷命令，打通人机双入口！
