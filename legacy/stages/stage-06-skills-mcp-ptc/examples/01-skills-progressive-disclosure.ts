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
