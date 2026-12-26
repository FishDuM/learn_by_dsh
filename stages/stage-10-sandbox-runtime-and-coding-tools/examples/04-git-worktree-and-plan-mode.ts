/**
 * 示例 04：真实 `git worktree` 池管理与 `PlanModeController` 审批流
 * 运行方式：`pnpm stage10:ex4`
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  PlanModeController,
  WorktreeService,
  parsePlanCommand,
  projectSessionWorktree,
} from '../capstone/worktrees-and-plan.ts'

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ex4-git-'))
try {
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const app = true\n', 'utf8')
  execFileSync('git', ['add', 'app.ts'], { cwd: repo, stdio: 'ignore' })
  execFileSync(
    'git',
    ['-c', 'user.name=DSH', '-c', 'user.email=dsh@example.com', 'commit', '-m', 'init'],
    { cwd: repo, stdio: 'ignore' },
  )

  const worktrees = new WorktreeService(repo)
  const wt = worktrees.create('feat-plan')
  worktrees.enter('session-demo', wt.name)
  console.log('1. worktree created:', wt)
  console.log('2. projection:', projectSessionWorktree('session-demo', worktrees.getEvents()))

  worktrees.exit('session-demo')
  worktrees.remove(wt.name, { force: true })

  const plan = new PlanModeController()
  console.log('3. parse /plan:', parsePlanCommand('/plan 先设计缓存结构'))
  plan.setInStep('session-demo', true)
  console.log('4. queued transition:', plan.set('session-demo', 'plan'))
  console.log('5. flushed at pre-step:', plan.onPreStep('session-demo'))
  console.log('6. policy section:', plan.buildPolicySection('session-demo'))
  console.log(
    '7. revise outcome:',
    plan.exitPlanMode('session-demo', '# 缓存设计\n\n- 使用 LRU', {
      action: 'revise',
      feedback: '请补充过期策略',
    }),
  )
  console.log(
    '8. approve outcome:',
    plan.exitPlanMode('session-demo', '# 缓存设计\n\n- LRU + TTL 60s', { action: 'approve' }),
  )
} finally {
  fs.rmSync(repo, { recursive: true, force: true })
}
