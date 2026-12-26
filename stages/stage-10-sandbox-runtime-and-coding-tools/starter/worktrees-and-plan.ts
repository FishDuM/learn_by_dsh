/**
 * 阶段 10 练习骨架 4：Git Worktree 池与 Plan 模式控制器（`TODO` 实现区）
 */

export type PlanModeValue = 'off' | 'plan'
export type PlanModeTransitionStatus = 'committed' | 'queued' | 'cancelled' | 'noop'

export class WorktreeService {
  constructor(_repoRoot: string) {}

  create(_name: string): { name: string; path: string; branch: string } {
    // TODO: 在 <repo>/.agents/worktrees/<name> 创建真实 git worktree 并写入 .gitignore (*\n)
    throw new Error('TODO: implement WorktreeService.create')
  }
}

export class PlanModeController {
  get(_sessionId: string): PlanModeValue {
    // TODO: 返回当前已生效模式
    throw new Error('TODO: implement PlanModeController.get')
  }

  set(_sessionId: string, _mode: PlanModeValue): PlanModeTransitionStatus {
    // TODO: 支持 committed / queued / cancelled / noop
    throw new Error('TODO: implement PlanModeController.set')
  }
}
