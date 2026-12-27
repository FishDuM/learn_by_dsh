# 6.1 Agent Skills 渐进式披露：分层优先级、`SKILL.md` 与 `ctx.skills`

> **本讲范围**：在代码库里按需加载团队 SOP，而不是把所有文档都塞进 system prompt。这一讲从一次真实的 Token 账单和规则串味问题出发，拆解与 `deepseek-harness` 官方 `ctx.skills` 同源的分层优先级注册表、`SKILL.md` 解析、`SkillInvocationPolicy` 调用策略，以及完整观测与失效控制契约。
>
> **配套实验**：`pnpm stage6:ex1`

> **前情衔接与新生直觉**：做完阶段 5 的 `Mini-Claude-Code`，你已经拥有一个能独立改文件的单兵编程助手了。但团队里很快会想给它塞更多“新本事”——比如几十份项目规范文档，或者别人写好的外部小工具。全硬编码进主程序既臃肿又难维护，所以阶段 6 要教你两套扩展绝招：像翻手册一样按需加载的 **Agent Skills**，以及把外部程序当作独立子进程插进来的 **MCP**。后者本质上就是用 `stdin/stdout` 管道一行行传递 JSON 消息（NDJSON），顺手回顾一下 [新生起步 1：终端、文件系统与操作系统进程](/guide/freshman-camp/01-terminal-files-and-processes) 和 [新生起步 2：网络、HTTP、SSE 流式响应与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)，后面写桥接器就像搭积木一样清楚。

---

## 1. 从一次线上事故说起：30 份 SOP 塞进 System Prompt 之后

做完阶段 5 的 `Mini-Claude-Code`，团队很快会提出一串看似合理的需求：把 Git 提交规范加进去，把数据库迁移清单加进去，再把 React 性能排查手册和 Kubernetes 诊断流程一并加上。最省事的做法是全拼进 `systemPrompt.section()`。上线跑了一周，通常会出现三个很具体的问题：

1. **首轮成本线性膨胀**：用户只问“把变量 `a` 重命名为 `b`”，请求里却固定背着 25,000 Token 的无关手册。哪怕模型支持前缀缓存，冷启动、缓存失效和跨模型切换时这笔费用依然实打实发生。
2. **规则互相串味（Lost in the Middle）**：几十份指令平铺在同一个窗口里，数据库命名约束偶尔会漂移到 CSS 文件里，越靠后的条款越容易被忽略。
3. **跨仓库无法覆盖**：每个项目的提交格式、发布审批链都不一样，写死在宿主里的提示词没有“按项目覆盖默认模板”的机制，改一个仓库就得发一版 Agent。

工程上的解药不是把提示词写得更短，而是把**发现（Discovery）**和**加载（Loading）**拆开——这就是 **Agent Skills 渐进式披露（Progressive Disclosure）**。

![阶段 6：Agent Skills 渐进式披露 与 MCP JSON-RPC stdio 桥接](/images/stage6-skills-and-mcp.svg)

---

## 2. 两段式加载模型与 KV Cache 保护

两段式加载的思路很直接，和文件系统里“先 `ls` 看目录，需要哪份再 `cat` 哪份”没有区别：

| 阶段 | 注入给模型的内容 | 典型 Token 开销 | 触发时机 |
| :--- | :--- | :---: | :--- |
| 第一阶段：目录索引 | `<available-skills>` 列表，仅包含 `name`、`description`、`whenToUse`，不含正文与本机绝对路径 | 约 100～400 Token | 随 `system-prompt/assemble` 挂载 |
| 第二阶段：按需加载 | 调用 `skill({ name: "git-commit" })` 取回对应 `SKILL.md` 的完整正文 | 只为真正命中的那 1 个技能付费 | 模型判断当前任务需要时 |

这里有一个很容易被忽略但收益很大的细节：**目录应该挂在哪个槽位？** 本教程把 `<available-skills>` 放在 `runtimeContextText`，而不是修改最开头的静态 `systemText`。这样即使你在开发途中往 `.dsh/skills/` 里新建了一个文件，最前面的人设、工具声明和安全红线依然保持字节级一致，KV Cache 前缀不会因为一次目录变化整段作废。

这个设计的代价也得说清楚：如果模型在第一阶段没有从 `description` 里判断出该调用某个技能，它就不会触发第二阶段。所以 `description` 和 `whenToUse` 的写法非常关键——它们不是给人类看的宣传语，而是路由信号。

---

## 3. Scope 链与 Rank 顺序的双重裁决

同一个名字的技能（比如 `git-commit`）很可能同时出现在三个地方：随包内置一份通用模板、用户主目录一份个人偏好、当前仓库一份强制规范。谁应该生效？

`deepseek-harness`（`docs/subsystems/skills.zh.md`）沿用了工具注册表在 `dsh-scope` 上确立的“宿主 + 按 scope”分层模型，采用两条简洁的裁决规则：

1. **跨 Scope 层：近层直接胜出**。提供方注册会落入调用方上下文 scope 对应的层——宿主行和仓库插件落入全局层，由 agent preset 常驻挂载的插件落入该 preset 的层。读取时将全局层与观察 scope 的链合并（例如 `root` -> `root/agent-1` -> `root/agent-1/sub-1`），最近层的同名条目直接赢，不再比较 `rank`。发现缓存以解析后的 scope 链为键，因此空会话重组、重设 scope 父级不需要变更注册表，下一次读取就能看到正确结果。
2. **同 Scope 层：依次按 rank、提供方顺序、本地顺序裁决**。在单层内，本地提供方按下面 6 档固定 `rank` 扫描根目录（数值越小越优先）：

| Rank | Source | 扫描根目录 |
| :---: | :--- | :--- |
| 100 | `project-dsh` | `<projectRoot>/.dsh/skills` |
| 200 | `project-agents` | `<projectRoot>/.agents/skills` |
| 300 | `custom` | `Config.customSkillDirs` |
| 400 | `user-dsh` | `<dshHome>/skills` |
| 500 | `user-agents` | `<agentsHome>/skills` |
| 600 | `bundled` | 配置了 `Config.bundledSkillDir` 时使用该目录 |

![阶段 6：Skills Scope 链与 Rank 优先级裁决](/images/stage6-skill-scope-precedence.svg)

项目根目录是包含 `.git` 的最近祖先目录，找不到时退回当前 `cwd`。当 `ctx.fs` 可用时，向上探测 `.git` 走文件系统服务，这样远程或沙箱工作区不会悄悄穿透回宿主文件系统边界。另外，用户 DSH 根目录会跳过 `.system` 子目录，本地提供方也不凭空合成内置系统技能。

身份校验方面，每个技能名必须符合 kebab-case：`^[a-z0-9]+(?:-[a-z0-9]+)*$`。拒绝空格、大写、路径分隔符和 `../`，既避免目录穿越，也避免不同操作系统大小写不敏感引发的同名歧义。

---

## 4. `SKILL.md` 格式、调用策略与提供方可靠性契约

### 4.1 两种布局，刻意不做深层递归

本地提供方只接受两种布局：
- **目录包**：`<name>/SKILL.md`（适合旁边放参考模板、脚本或示例 JSON）；
- **扁平文件**：`<name>.md`（适合只有几十行文本的轻量规范）。

官方刻意**不支持** `**/SKILL.md` 深层递归扫描。在大仓库里做递归扫描很容易误扫 `node_modules`、测试夹具或别人 fork 下来的示例工程，启动延迟和误报率都会失控。

文件顶部用简化 YAML frontmatter 声明元数据：

```markdown
---
name: git-commit
description: 项目专属 Conventional Commit 提交规范
whenToUse: 当用户要求编写 commit message 或提交代码时
modelInvocable: true
userInvocable: true
---
## 提交规范正文（仅按需加载）
1. 标题必须采用 feat/fix/docs/refactor 前缀；
2. 正文说明改动动机与验证命令。
```

### 4.2 `SkillInvocationPolicy`：模型入口和人类入口分开控制

`SkillInvocationPolicy` 把两个开关规范化为布尔值 `modelInvocable` 和 `userInvocable`，不让任意 frontmatter 字段污染领域模型。

- 像 `deploy-checklist` 这种“只许人类通过斜杠命令主动触发、不要让模型自己跑”的清单，设为 `modelInvocable: false`。它会同时从模型的 `<available-skills>` 目录和 `skill({ name })` 工具里隐身。
- 面向后台辅助流程的内部指引，可以设为 `userInvocable: false`，避免人类命令菜单塞满噪音。

### 4.3 完整观测、快速失败与注册级失效控制

如果只写一个“返回 `SkillCandidate[]`”的玩具注册表，生产环境很快会碰到三个棘手问题：某一个远程源抖动怎么办？有人返回了非法定义怎么办？插件被热重载注销后，旧的定时器还拿着引用调用 `invalidate()` 怎么办？

官方 `dsh` 在契约层把这三个问题拆得很清楚：

1. **`SkillProviderObservation.complete`（权威完整 vs 不可缓存的不完整观测）**：`SkillProvider.list()` 返回纯数组只是“完整发现”的简写。当某个根目录读取失败、watcher 故障或某个远程源 `list()` 被拒绝时，提供方可以显式返回 `{ candidates, complete: false }`——系统照样把可用的候选项暴露出来供直接加载，但**绝不把这份残缺结果写入发现缓存**，以免一次瞬时抖动把缺项钉死在缓存里。如果发现进行期间提供方代次发生了变化，系统会重试一次；若再次变化，则返回最新候选项并将结果标为不完整、不予缓存。
2. **`SKILL_INVALID_DEFINITION` 快速失败**：与“某个源暂时不可达”不同，格式错误的候选项属于契约违规。注册表会以带错误码 `SKILL_INVALID_DEFINITION` 的 `SkillError` 立即快速失败，不会静默吞掉坏数据让排查无从下手。
3. **`SkillProviderControl.invalidate()` 注册作用域生命周期信号**：每个提供方工厂都会拿到一个注册作用域内的控制对象，包含 `signal: AbortSignal` 和 `invalidate: () => void`。只有在**这一次精确注册仍处于活动状态**时，`invalidate()` 才会清除已完成目录并发出不带过滤条件和 diff 的 `skills/change` 事件；一旦注册失败或被 dispose，`signal` 立即中止，旧注册再怎么触发也不会误清同层新提供方的缓存。

另外，文件监听方面，官方用 Chokidar 监视现有根目录中直属 bundle 和平铺条目的增删改（缺失的根目录从最近现有祖先逐段跟踪），面向模型的 `write` 和 `edit` 观测会在路径相关时同步失效，而宿主 watcher 兜底 IDE、Git 和外部脚本的修改。

---

## 5. 反面踩坑对比

| 反面做法 | 实际后果 | 本实现 / 官方做法 |
| :--- | :--- | :--- |
| 把 `candidate.path` 绝对路径写进模型目录 | 泄漏宿主机用户名与目录结构，还会诱导模型跳过 `skill` 工具直接 `read_file` | `renderModelCatalog()` 严格只输出 `name`、`description`、`whenToUse` |
| 单个远程提供方报错就让整个 `list()` 抛异常 | 一个内网文档源抖动，整台 Agent 连本地技能都用不了 | 单源隔离降级，结果标为 `complete: false` 且不缓存 |
| 发现结果格式错误时静默跳过 | 团队写了错别字或非法名称，永远不知道为什么技能没出现 | 抛出带 `SKILL_INVALID_DEFINITION` 的 `SkillError` 快速失败 |
| 不区分注册代次直接暴露全局 `invalidate()` | 旧提供方异步回调在重注册后误清新目录 | 绑定 `SkillProviderControl`，仅当前精确注册有效时允许失效 |
| 用未校验的 `name` 直接 `path.join` | 模型传 `../../.env` 直接越权读敏感文件 | 先查已发现清单 + 校验 `SKILL_NAME_RE` kebab-case 白名单 |

---

## 6. 契约总览与后续演进路线

回顾本讲落地的三个核心模块（全部源码见下文完整清单）：
- `skills-registry.ts`：`ctx.skills` 注册表、宿主 + scope 双层合并、`SkillProviderObservation`、`SkillProviderControl` 与 `skills/change` 失效事件；
- `FileSystemSkillProvider`：6 档 rank 扫描顺序、根目录探测、安全名称校验与项目作用域加载；
- `skill` 工具：面向模型的按需加载入口，只向系统提示词暴露极简元数据目录、不泄露正文。

在生产级多机与桌面场景中，还会进一步叠加 Chokidar 分段监听 watcher、跨远程宿主目录语义与 `SkillProviderObservation.complete` 的代次重试状态机，这些协议与多端扩展会在第 11 阶段统一收口。

---

## 7. 动手实验与思考题

运行 `pnpm stage6:ex1`，核对三件事：
1. 项目级 `git-commit`（rank `100`）覆盖了内置同名技能（rank `600`）；
2. `deploy-checklist` 因为 `modelInvocable: false` 没有出现在 `<available-skills>` 模型目录中；
3. 调用 `skill({ name: "git-commit" })` 后，才第一次拿到 `<skill name="git-commit" source="project-dsh">` 包裹的完整正文。

**思考题：**
1. 如果子作用域 `root/agent-reviewer` 注册了一个 `rank = 600` 的 `bundled` 技能 `git-commit`，而父层 `root` 有一个 `rank = 100` 的 `project-dsh` 技能 `git-commit`，最终哪个胜出？为什么？
2. 为什么提供方返回 `complete: false` 时，注册表宁可下次重新扫描也不把这次结果放进缓存？如果放进缓存会引发什么连锁问题？
3. 为什么 `skill` 工具的 `isConcurrencySafe` 可以安全地标为 `true`？当模型同批调用 `skill({ name: "git-commit" })` 和 `skill({ name: "code-review" })` 时调度器怎么执行？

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

## 8. 进阶拓展实验室

1. **拓展 A（热监听与分层失效）**：用 `fs.watch` 或 `chokidar` 监听 `.dsh/skills/` 目录变更，把变更挂到注册级 `SkillProviderControl.invalidate()` 上，验证注销旧提供方后不会误刷新新缓存；
2. **拓展 B（资源目录挂载）**：给目录包技能新增 `resourceBase` 字段（对齐官方 `dsh-skill-badge`），让技能正文可以引用同目录下的只读参考脚本或 JSON 模板；
3. **拓展 C（用户斜杠命令联动）**：把 `userInvocable: true` 的技能自动映射为阶段 6 CLI 里的 `/skill:<name>` 快捷命令，打通人机双入口。
