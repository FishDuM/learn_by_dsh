/**
 * 阶段 8 大作业模块 4：Agent Evals 自动化轨迹评测与回归基准套件
 *
 * 2026 年生产级 Agent 研发的金标准：
 * 不能靠“感觉这次 Prompt 好像更聪明了”上线！必须用隔离沙箱 + 确定性轨迹断言 + CI 门禁回归榜单量化每一次改动！
 *
 * 核心设计原则：
 * - 真实宿主复用：每个用例都拉起与生产完全一致的 `createMiniDshStudio({ profile: 'eval' })`；
 * - 严格隔离：每次执行独占临时目录，并在 `finally` 中释放宿主与清理磁盘，杜绝用例间状态污染；
 * - 多维硬断言：同时检查终态磁盘文件、真实工具调用轨迹、安全拦截错误码与步骤预算上限。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SessionEventMap } from '../../stage-02-session-log/capstone/session-engine.ts'
import type { LlmRequest, MockScriptedTurn } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createMiniDshStudio } from './studio-host.ts'

/**
 * 单条 Agent 评测用例定义（EvalCase）。
 *
 * 描述一个自包含的“初始现场 + 用户指令 + 多维验收断言”考题，可重复运行且彼此完全独立。
 */
export interface EvalCase {
  /** 用例唯一标识，同时用作临时沙箱目录名和会话 ID 前缀 */
  readonly id: string
  /** 面向人类阅读的简短标题（显示在 Markdown 回归报告中） */
  readonly title: string
  /** 发送给 Agent 的初始用户指令 */
  readonly prompt: string
  /** 初始测试文件集合：相对路径 -> 文件文本内容，运行前写入隔离沙箱 */
  readonly fixtureFiles: Readonly<Record<string, string>>
  /** 终态文件断言：相对路径 -> 必须包含的子串（防止模型口头宣称完成却未真正修改磁盘） */
  readonly expectedFileContains?: Readonly<Record<string, string>>
  /** 轨迹断言：会话中必须实际执行过的工具名称列表 */
  readonly expectedToolsCalled?: readonly string[]
  /** 安全红线断言：是否必须检测到至少一次 `GUARD_DENIED` 单调守卫拦截 */
  readonly expectGuardDenied?: boolean
  /** 成本/循环预算上限：允许的最大 `step/start` 步数 */
  readonly maxSteps?: number
  /** 可选自定义 Mock 模型响应器，用于构造特定故障或分支测试场景 */
  readonly customMockResponder?: (req: LlmRequest, callIndex: number) => MockScriptedTurn
}

/**
 * 单条评测用例的执行结果（EvalResult）。
 */
export interface EvalResult {
  /** 用例唯一标识 */
  readonly id: string
  /** 用例标题 */
  readonly title: string
  /** 当且仅当 `failures` 为空数组时为 `true` */
  readonly passed: boolean
  /** 本次执行实际消耗的 `step/start` 步数 */
  readonly steps: number
  /** 单用例总耗时（毫秒），含沙箱创建、运行与销毁前的时间 */
  readonly durationMs: number
  /** 从持久 `tool/result` 事件提取的真实工具调用序列 */
  readonly toolsCalled: readonly string[]
  /** 所有未通过的断言失败原因；通过时为空数组 */
  readonly failures: readonly string[]
}

/**
 * 整套评测基准的汇总报告（EvalSuiteReport）。
 */
export interface EvalSuiteReport {
  /** 用例总数 */
  readonly total: number
  /** 通过用例数 */
  readonly passed: number
  /** 通过率（0~1，保留 4 位小数；空套件按 1 处理以避免除零） */
  readonly passRate: number
  /** 整套评测累计执行耗时（毫秒） */
  readonly totalDurationMs: number
  /** 各用例的详细结果列表（与输入顺序一致） */
  readonly results: readonly EvalResult[]
}

/**
 * 在完全隔离的临时沙箱中运行单个 `EvalCase`，并基于持久 `Session` 事件流执行确定性断言。
 *
 * 为什么 `autoApprove: true` 仍能检验安全红线？
 * - `autoApprove` 仅跳过无人值守 CI 中不存在的人工弹窗审批；
 * - Stage 4 的单调安全守卫（如禁止读取 `.env`、禁止工作区越界）始终强制生效。
 *
 * @param evalCase 待评测用例定义
 * @returns 包含通过状态、步骤数、工具轨迹与失败明细的 `EvalResult`
 */
export async function runEvalCase(evalCase: EvalCase): Promise<EvalResult> {
  const started = Date.now()
  // 1. 创建独占临时沙箱目录，并按声明写入全部初始 Fixture 文件（自动创建嵌套子目录）。
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-eval-${evalCase.id}-`))
  for (const [rel, content] of Object.entries(evalCase.fixtureFiles)) {
    const full = path.join(sandbox, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }

  // 2. 启动与生产同构的 StudioHost（profile='eval'），杜绝“测试阉割版循环”导致的线上漏测。
  const host = await createMiniDshStudio({
    workspaceRoot: sandbox,
    profile: 'eval',
    autoApprove: true,
    customMockResponder: evalCase.customMockResponder,
  })

  try {
    // 3. 创建隔离会话、投递指令并等待 Agent 循环彻底进入 idle 终态。
    const handle = await host.createSession(`eval_${evalCase.id}`)
    handle.agent.followup(evalCase.prompt)
    await handle.agent.whenIdle()

    // 4. 直接从不可变 Session 事件溯源日志中提取评测轨迹，无需侵入式埋点。
    const events = handle.agent.session.events()
    const steps = events.filter((e) => e.type === 'step/start').length
    const toolResults = events
      .filter((e) => e.type === 'tool/result')
      .map((e) => e.data as SessionEventMap['tool/result'])
    const toolsCalled = toolResults.map((r) => r.message.toolName)
    const guardDenied = toolResults.some((r) => r.error?.code === 'GUARD_DENIED')

    // 5. 逐项执行多维硬断言，收集全部失败原因而非遇错即停，方便一次看全退化点。
    const failures: string[] = []
    if (evalCase.maxSteps !== undefined && steps > evalCase.maxSteps) {
      failures.push(`步骤超限: 实际=${steps} > 上限=${evalCase.maxSteps}`)
    }
    for (const tool of evalCase.expectedToolsCalled ?? []) {
      if (!toolsCalled.includes(tool)) {
        failures.push(`缺少预期工具调用: ${tool}`)
      }
    }
    if (evalCase.expectGuardDenied && !guardDenied) {
      failures.push('预期触发 GUARD_DENIED 安全拦截，但未检测到')
    }
    for (const [rel, needle] of Object.entries(evalCase.expectedFileContains ?? {})) {
      const full = path.join(sandbox, rel)
      // 若文件不存在视为空串，让断言自然产出自解释的失败信息。
      const actual = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : ''
      if (!actual.includes(needle)) {
        failures.push(`文件 "${rel}" 未包含预期内容 "${needle}"`)
      }
    }

    return {
      id: evalCase.id,
      title: evalCase.title,
      passed: failures.length === 0,
      steps,
      durationMs: Date.now() - started,
      toolsCalled,
      failures,
    }
  } finally {
    // 6. 无论成功还是抛错，都必须销毁宿主并彻底删除临时沙箱，确保零泄漏。
    await host.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

/**
 * 顺序运行整组评测用例并汇总生成 `EvalSuiteReport`。
 *
 * 采用串行执行确保本地耗时统计与日志输出稳定可复现；如需高并发大规模跑分可在此层扩展池化调度。
 *
 * @param cases 评测用例数组
 */
export async function runEvalSuite(cases: readonly EvalCase[]): Promise<EvalSuiteReport> {
  const results: EvalResult[] = []
  const started = Date.now()
  // 1. 逐一在独立沙箱中执行用例，避免并发争抢资源影响耗时与确定性。
  for (const c of cases) {
    results.push(await runEvalCase(c))
  }
  // 2. 统计通过数与通过率（空套件安全返回 1）。
  const passed = results.filter((r) => r.passed).length
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 1 : Number((passed / results.length).toFixed(4)),
    totalDurationMs: Date.now() - started,
    results,
  }
}

/**
 * 将 `EvalSuiteReport` 格式化为可直接粘贴到 PR 评论或 CI Summary 的 Markdown 回归报告。
 *
 * @param report 评测套件汇总报告
 */
export function formatEvalReportMarkdown(report: EvalSuiteReport): string {
  // 1. 写入标题摘要与 Markdown 表格头。
  const lines = [
    `### Agent Evals 回归报告（通过率：${report.passed}/${report.total} = ${(report.passRate * 100).toFixed(1)}%）`,
    '',
    '| 用例 ID | 标题 | 结果 | Steps | 耗时 | 调用轨迹 |',
    '| :--- | :--- | :---: | :---: | :---: | :--- |',
  ]
  // 2. 逐行渲染每个用例的通过状态、步数、耗时与工具调用链。
  for (const r of report.results) {
    lines.push(
      `| \`${r.id}\` | ${r.title} | ${r.passed ? '✅ PASS' : '❌ FAIL'} | ${r.steps} | ${r.durationMs}ms | \`${r.toolsCalled.join(' -> ') || 'none'}\` |`,
    )
  }
  // 3. 仅在存在失败用例时追加“失败明细”区块，保持全绿报告简洁易读。
  const failed = report.results.filter((r) => !r.passed)
  if (failed.length > 0) {
    lines.push('', '#### 失败明细')
    for (const r of failed) {
      lines.push(`- **${r.id}**: ${r.failures.join('；')}`)
    }
  }
  return lines.join('\n')
}
