/**
 * 示例 7-4：Agent Teams 共享无环 DAG 任务板与 writeScopes 重叠提示
 *
 * 运行：pnpm stage7:ex4
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { AgentTeamService } from '../capstone/agent-team.ts'

/**
 * 实验主流程：演示共享 DAG 任务板的三项核心机制：
 * 1. 前置依赖未完成时 `ready === false` 且提示性 `writeScopes` 重叠告警；
 * 2. DFS 环检测拦截 `t1 -> t2 -> t1` 循环依赖死锁；
 * 3. `t1` 完成后，投影中的 `t2.ready` 自动翻转为 `true` 解锁认领。
 */
async function main(): Promise<void> {
  // 1. 初始化纯内存 AgentTeamService 与演示会话
  const ctx = new MiniContext('root')
  const team = new AgentTeamService(ctx)
  const session = new Session('team-dag-ex4')

  // 2. 创建存在依赖（t2 依赖 t1）且目录前缀重叠（src/api 包含 src/api/routes.ts）的两个任务
  const t1 = team.createTask(session, { subject: '调研 API 契约', writeScopes: ['src/api'] })
  const t2 = team.createTask(session, { subject: '重构 API 路由', blockedBy: [t1.id], writeScopes: ['src/api/routes.ts'] })

  // 预期：t1.ready=true，t2.ready=false，且双方 writeScopeWarnings 互报重叠告警
  console.log('1. 初始投影（t2 ready=false 且触发前缀重叠提示）:')
  console.log(JSON.stringify(team.projection(session), null, 2))

  // 3. 尝试添加反向依赖 t1 blockedBy t2，验证 DFS 检测到环路并抛出 DAG_CYCLE_DETECTED
  try {
    team.addDependency(session, t1.id, t1.revision, t2.id)
  } catch (err) {
    console.log('\n2. 成功拦截循环依赖:', err instanceof Error ? err.message : String(err))
  }

  // 4. 认领并完成前置任务 t1（使用最新 revision 满足 CAS 校验）
  const c1 = team.claimTask(session, t1.id, t1.revision, { id: 'r', name: 'lead/researcher' })
  team.completeTask(session, t1.id, c1.revision)

  // 5. 重新计算纯函数投影：t2.ready 自动变为 true，且 t1 已完成故不再产生重叠告警
  console.log('\n3. t1 完成后 t2 自动解锁 ready=true:')
  console.log(team.projection(session).tasks.find((t) => t.id === t2.id))
  ctx.dispose()
}

main()
