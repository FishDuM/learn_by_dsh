/**
 * 阶段 7 完整独立项目：Mini Agent Team 交互式管理控制台
 *
 * 运行方式：pnpm stage7:cli
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 交互式 CLI 入口函数：在临时沙箱目录中初始化含 Bug 的 `calc.ts`，
 * 启动 Mini Agent Team 控制台并循环接收斜杠命令或普通对话消息。
 */
async function main(): Promise<void> {
  // 1. 创建隔离的临时沙箱并写入待修复样本文件（multiply 错误返回了 a + b）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-team-cli-'))
  fs.writeFileSync(path.join(sandbox, 'calc.ts'), 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')

  // 2. 初始化 readline 交互句柄与 MiniAgentTeam 应用（存在 DEEPSEEK_API_KEY 时自动切真模型）
  const rl = readline.createInterface({ input, output })
  const app = createMiniAgentTeam({
    workspaceRoot: sandbox,
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  })
  // 创建根代理并绑定团队共享 DAG 任务板的默认会话
  const lead = await app.createLead('cli-lead')

  // 打印当前使用的模型提供方与支持的交互斜杠命令
  console.log('======================================================')
  console.log(`🤝 Mini Agent Team (${app.provider}/${app.model})`)
  console.log('命令: /run-team  /tasks  /goal <目标>  /compact  /quit')
  console.log('======================================================\n')

  try {
    // 3. 主交互循环：分发内建管理命令或直接把用户输入交给 Lead 代理执行
    while (true) {
      const line = (await rl.question('\x1b[32mteam > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 一键运行“调研员 → 编码员 → 审查员”三人 DAG 协作工作流
      if (line === '/run-team') {
        const res = await app.runTeamWorkflow(lead.agent.session, lead)
        console.log('调研员:', res.research)
        console.log('编码员:', res.patch)
        console.log('审查员:', res.review)
        continue
      }
      // 打印当前共享 DAG 任务板的纯函数派生投影（含 ready 与 writeScopeWarnings）
      if (line === '/tasks') {
        console.log(JSON.stringify(app.team.projection(lead.agent.session), null, 2))
        continue
      }
      // 在当前 Lead 会话创建长期 Goal（默认 maxGoalRounds=2 防止演示无限续跑）
      if (line.startsWith('/goal ')) {
        const obj = line.slice(6).trim()
        const g = app.goals.create(lead.agent.session, { objective: obj, maxGoalRounds: 2 })
        console.log('已创建 Goal:', g)
        continue
      }
      // 手动触发一次两段式工具配对安全压缩
      if (line === '/compact') {
        const cmp = await app.compaction.compactNow(lead.agent.session)
        console.log('压缩结果:', cmp ?? '当前无需压缩')
        continue
      }

      // 普通文本消息：投递给 Lead 并等待当前 Turn 及其潜在 Goal 续跑完全空闲
      lead.agent.followup(line)
      await lead.agent.whenIdle()
      const msg = lead.agent.session.deriveMessages().at(-1)
      console.log((msg?.content.find((b) => b.type === 'text') as { text?: string })?.text ?? '')
    }
  } finally {
    // 4. 退出前务必关闭输入流、销毁所有代理作用域并清理临时沙箱目录
    rl.close()
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

// 仅作为脚本直接执行时才启动交互循环，避免被其他模块 import 时产生副作用
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
