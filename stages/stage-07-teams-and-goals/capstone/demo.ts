/**
 * 阶段 7 完整独立项目演示：
 * 1. Goal 事件溯源 + agent/turn-stopping 自主续跑（触及上限自动转 blocked）
 * 2. 共享 DAG 任务板 writeScopes 重叠提示
 * 3. 三人研发小队（只读调研 -> 编码修复 -> 只读审查）完成真实沙箱 Bug 修复！
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createMiniAgentTeam } from './team-app.ts'

/**
 * 一键串联演示阶段 7 三大核心能力的主函数：
 * Goal 续跑刹车、提示性 `writeScopes` 重叠告警、以及三人 DAG 研发小队真实修复文件。
 */
async function main(): Promise<void> {
  // 1. 准备隔离临时沙箱，写入故意写错运算符的 calc.ts（a + b 应为 a * b）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-team-demo-'))
  const calcPath = path.join(sandbox, 'calc.ts')
  fs.writeFileSync(calcPath, 'export function multiply(a: number, b: number) { return a + b; }\n', 'utf8')

  const app = createMiniAgentTeam({ workspaceRoot: sandbox })
  try {
    const lead = await app.createLead('demo-lead')

    // 2. 实验 A：验证 Goal 自主续跑在 maxGoalRounds=2 时被刹车并优雅转为 blocked
    console.log('=== 1. Goal 自主续跑（maxGoalRounds = 2） ===')
    app.goals.create(lead.agent.session, { objective: '持续验证并汇报 calc.ts 状态', maxGoalRounds: 2 })
    lead.agent.followup('开始执行目标检查')
    await lead.agent.whenIdle()
    // 预期：roundsStarted 为 2、phase 为 'blocked'、blockedReason.code 为 'max-rounds-reached'
    console.log('最终 Goal 状态:', app.goals.current(lead.agent.session))

    // 3. 实验 B：验证提示性 writeScopes 的目录前缀重叠告警（不会阻止创建，仅输出警告）
    console.log('\n=== 2. 写入范围重叠提示（advisory writeScopes） ===')
    const p1 = app.team.createTask(lead.agent.session, { subject: '重构 core 模块 A', writeScopes: ['src/core'] })
    const p2 = app.team.createTask(lead.agent.session, { subject: '优化 core 子文件 B', writeScopes: ['src/core/parser.ts'] })
    // 预期：p2.writeScopeWarnings 高亮提示与 p1 存在前缀重叠 ['src/core/parser.ts']
    console.log('p2 重叠告警:', p2.writeScopeWarnings)
    // 以 deleted 墓碑清除演示任务，避免影响后续正式工作流的任务板输出
    app.team.deleteTask(lead.agent.session, p1.id, p1.revision)
    app.team.deleteTask(lead.agent.session, p2.id, p2.revision)

    // 4. 实验 C：启动三人 DAG 研发小队，按依赖顺序完成真实沙箱文件修复与独立审查
    console.log('\n=== 3. 启动三人 DAG 研发小队修复 calc.ts ===')
    console.log('修复前:', fs.readFileSync(calcPath, 'utf8').trim())
    const wf = await app.runTeamWorkflow(lead.agent.session, lead)
    console.log('调研员 (只读):', wf.research)
    console.log('编码员 (读写):', wf.patch)
    console.log('审查员 (只读):', wf.review)
    // 预期：calc.ts 已改为 return a * b，且三条任务均为 completed
    console.log('修复后:', fs.readFileSync(calcPath, 'utf8').trim())
    console.log('任务板最终状态:', wf.tasks.map((t) => `${t.id}:${t.status}(${t.ownerName})`))
  } finally {
    // 5. 无论演示是否成功，都释放代理上下文并删除临时目录
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
