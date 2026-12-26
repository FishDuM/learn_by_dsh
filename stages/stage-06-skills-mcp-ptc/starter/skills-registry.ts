/**
 * 阶段 6 动手练习（TDD Starter）：Agent Skills 渐进式披露注册表（ctx.skills）
 *
 * 目标：实现零依赖 frontmatter 解析器、内存/文件系统 SkillProvider，以及带 Scope 层与
 * rank 优先级裁决的 `SkillRegistry`。
 *
 * 运行本阶段练习测试：
 *   pnpm test:starter -- stages/stage-06-skills-mcp-ptc/starter/starter.test.ts
 *
 * 完成后对照参考答案：
 *   stages/stage-06-skills-mcp-ptc/capstone/skills-registry.ts
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

/** 技能来源标识 */
export type SkillSource =
  | 'project-dsh'
  | 'project-agents'
  | 'custom'
  | 'user-dsh'
  | 'user-agents'
  | 'bundled'
  | 'runtime'
  | (string & {})

/** 严格 kebab-case 技能名称正则 */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 技能调用可见性策略 */
export interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

/** 技能轻量摘要（不含正文 body） */
export interface SkillSummary {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly source: SkillSource
  readonly rank: number
  readonly invocation: SkillInvocationPolicy
  readonly path?: string
}

/** 发现阶段候选技能记录 */
export interface SkillCandidate extends SkillSummary {
  readonly providerName: string
}

/** 完整技能定义（按需加载 `body`） */
export interface SkillDefinition extends SkillCandidate {
  readonly body: string
}

/** 发现与加载上下文参数 */
export interface SkillLookupOptions {
  readonly scopeId?: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}

/** 技能提供方统一契约 */
export interface SkillProvider {
  readonly name: string
  list(options: SkillLookupOptions): Promise<readonly SkillCandidate[]>
  get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>
}

/** Frontmatter 解析结果 */
export interface FrontmatterParseResult {
  readonly meta: Record<string, string | boolean>
  readonly body: string
}

/** 本地文件系统扫描根配置 */
export interface LocalSkillRoot {
  readonly dir: string
  readonly source: SkillSource
  readonly rank: number
}

export interface SkillsPluginOptions {
  readonly injectCatalogToPrompt?: boolean
}

/**
 * TODO: 零依赖解析 `SKILL.md` 顶部的简化 YAML frontmatter。
 * 步骤指引：
 * 1. 将 CRLF (`\r\n`) 统一替换为 LF (`\n`)；
 * 2. 若不以 `---\n` 开头，或找不到闭合 `\n---`，整篇视为纯正文返回 `{ meta: {}, body }`；
 * 3. 逐行解析扁平 `key: value` 对，忽略空行与 `#` 注释行；
 * 4. 剥离成对单/双引号，将 `'true'` / `'false'` 转换为真正的 `boolean`！
 */
export function parseSkillFrontmatter(_raw: string): FrontmatterParseResult {
  throw new Error('TODO: 请按阶段 6 教程完成实现')
}

/**
 * 本地文件系统 Skill Provider：扫描 `<name>/SKILL.md` 与 `<name>.md`。
 *
 * TODO 步骤指引：
 * 1. `list()`：遍历 `roots`，跳过不存在的目录与 `.` 开头隐藏项；仅解析 frontmatter 生成轻量候选，不缓存正文；
 * 2. `get(candidate)`：按需读取 `candidate.path` 并返回含 `body` 的 `SkillDefinition`。
 */
export class FileSystemSkillProvider implements SkillProvider {
  readonly name: string

  constructor(name: string, roots: readonly LocalSkillRoot[]) {
    this.name = name
    void roots
  }

  async list(): Promise<readonly SkillCandidate[]> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async get(_candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }
}

/**
 * 内存级 Skill Provider（适合随包内置技能与单元测试）。
 *
 * TODO 步骤指引：
 * 1. `add(input)`：校验 `SKILL_NAME_RE`，默认 `source: 'bundled'`、`rank: 600`、`invocation` 双开；
 * 2. `list()`：仅返回轻量摘要；
 * 3. `get(candidate)`：按 `candidate.name` 查找并拼接 `body`。
 */
export class InMemorySkillProvider implements SkillProvider {
  readonly name: string

  constructor(name: string) {
    this.name = name
  }

  add(_input: {
    name: string
    description: string
    body: string
    source?: SkillSource
    rank?: number
    whenToUse?: string
    invocation?: Partial<SkillInvocationPolicy>
  }): void {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async list(): Promise<readonly SkillCandidate[]> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async get(_candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }
}

/**
 * Skills 注册表（挂载为 `ctx.skills`）。
 *
 * TODO 步骤指引：
 * 1. `registerProvider(provider, scopeCtx?)`：同作用域防重名，绑定 `owner.effect()` 自动注销并调用 `invalidate()`；
 * 2. `resolveCatalog(options)`：
 *    - 跨层：按 `root -> ... -> scopeId` 逐层合并，最近子作用域无条件覆盖父层；
 *    - 同层：按 `(rank, provider.order, localOrder)` 字典序择优（rank 越小越优先）；
 * 3. `list(options)`：返回按名称字母序排列的 `SkillSummary[]`；
 * 4. `load(name, options)`：找到胜出候选后回源调用其所属 Provider 的 `get()`；
 * 5. `renderModelCatalog(scopeId)`：过滤 `modelInvocable: false`，渲染 `<available-skills>` XML，绝不泄露正文与磁盘路径；
 * 6. `warmup(scopeId)`：生成目录文本并广播 `skills/catalog-ready` 供同步 `system-prompt/assemble` 使用。
 */
export class SkillRegistry {
  constructor(ctx: MiniContext) {
    void ctx
  }

  registerProvider(_provider: SkillProvider, _scopeCtx?: MiniContext): Disposer {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  invalidate(): void {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async list(_options: SkillLookupOptions = {}): Promise<SkillSummary[]> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async load(_name: string, _options: SkillLookupOptions = {}): Promise<SkillDefinition | undefined> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async renderModelCatalog(_scopeId = 'root'): Promise<string> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }

  async warmup(_scopeId = 'root'): Promise<string> {
    throw new Error('TODO: 请按阶段 6 教程完成实现')
  }
}

/**
 * TODO: 返回名为 `'skills-registry'` 的插件定义：
 * 1. 注册 `ctx.skills` 服务；
 * 2. 维护同步 `cachedByScope` 快照并挂接 `system-prompt/assemble` 钩子；
 * 3. 若宿主存在 `tools` 服务，自动注册并发安全的 `skill({ name })` 按需加载工具。
 */
export function createSkillsPlugin(_options: SkillsPluginOptions = {}): PluginDefinition {
  throw new Error('TODO: 请按阶段 6 教程完成实现')
}

/**
 * TODO: 返回与 dsh 官方优先级一致的本地扫描根清单：
 * project-dsh(100) / project-agents(200) / user-dsh(400) / user-agents(500)。
 */
export function defaultSkillRoots(_projectRoot: string, _userHome?: string): LocalSkillRoot[] {
  throw new Error('TODO: 请按阶段 6 教程完成实现')
}
