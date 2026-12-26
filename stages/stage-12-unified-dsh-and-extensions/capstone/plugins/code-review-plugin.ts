/**
 * 阶段 12 大作业：零内核修改全栈第三方插件（code-review-plugin.ts）
 *
 * 本插件演示如何在完全不修改 Stage 1–11 任何核心源码的前提下，
 * 同时通过 **6 个官方扩展点** 把完整的“代码审查工作流”无缝接入 `my-dsh`：
 *
 * 1. Stage 4 `ToolRegistry`: 注册 `record_review_finding` 结构化审查记录工具；
 * 2. Stage 5 `SystemPromptService`: 注入静态代码审查评分准则段落（rubric，order: 250）；
 * 3. Stage 9 `SessionProjectionRegistry`: 注册自定义 `code-review-summary` 投影；
 * 4. Stage 11 `SlotRegistry`: 向 `studio.panels` 插槽贡献 `review-findings-panel` 面板；
 * 5. Stage 11 `TypertRegistry`: 声明并实现 `review.listFindings` lookup；
 * 6. Stage 11 `WebhookRuntime` + `SlashCommandRegistry`: 注册 `/review` 斜杠命令与 GitHub PR Webhook 规则。
 */

import type { MiniContext, PluginDefinition } from '../../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from '../../../stage-05-agent-loop/capstone/system-prompt.ts'
import type { SessionProjectionRegistry } from '../../../stage-09-boot-storage-and-wire/capstone/session-projections.ts'
import type { WebhookRuntime } from '../../../stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts'
import type { SlotRegistry } from '../../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'
import type { TypertRegistry } from '../../../stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts'
import type { SlashCommandRegistry } from '../unified-runtime.ts'

/** 单条代码审查发现记录 */
export interface ReviewFinding {
  readonly id: string
  readonly file: string
  readonly line: number
  readonly severity: 'info' | 'warning' | 'critical'
  readonly summary: string
  readonly source: 'tool' | 'webhook' | 'slash-command'
  readonly timestamp: number
}

/** 投影 `code-review-summary` 折叠后的统计视图 */
export interface CodeReviewSummaryState {
  readonly totalEventsScanned: number
  readonly reviewMentions: number
  readonly totalFindings: number
  readonly lastSeverity: ReviewFinding['severity'] | 'none'
}

export interface CodeReviewPluginOptions {
  /** 插件名称（默认 `'code-review-plugin'`） */
  readonly name?: string
  /** 是否在 `/review` 或 Webhook 触发时自动写入一条示例审查项（默认 `true`） */
  readonly autoRecordOnTrigger?: boolean
}

const PLUGIN_DEFAULT_NAME = 'code-review-plugin'

/**
 * 创建全栈零内核修改的第三方代码审查插件。
 */
export function createCodeReviewPlugin(options: CodeReviewPluginOptions = {}): PluginDefinition {
  const pluginName = options.name ?? PLUGIN_DEFAULT_NAME
  const autoRecord = options.autoRecordOnTrigger ?? true

  return {
    name: pluginName,
    inject: [
      'tools',
      'systemPrompt',
      'sessionProjections',
      'slots',
      'typertRegistry',
      'webhookRuntime',
      'slashCommands',
    ],
    apply(ctx: MiniContext) {
      const tools = ctx.getService<ToolRegistry>('tools')
      const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
      const projections = ctx.getService<SessionProjectionRegistry>('sessionProjections')
      const slots = ctx.getService<SlotRegistry>('slots')
      const typertRegistry = ctx.getService<TypertRegistry>('typertRegistry')
      const webhooks = ctx.getService<WebhookRuntime>('webhookRuntime')
      const slashCommands = ctx.getService<SlashCommandRegistry>('slashCommands')

      const findings: ReviewFinding[] = []
      let findingSeq = 0

      const pushFinding = (input: Omit<ReviewFinding, 'id' | 'timestamp'>): ReviewFinding => {
        const entry: ReviewFinding = {
          id: `rf_${++findingSeq}`,
          file: input.file,
          line: input.line,
          severity: input.severity,
          summary: input.summary,
          source: input.source,
          timestamp: Date.now(),
        }
        findings.push(entry)
        return entry
      }

      // ── 扩展点 1：Stage 4 ToolRegistry 注册 `record_review_finding` 工具 ──
      const disposeTool = tools.register(
        defineTool<{
          file: string
          line: number
          severity: 'info' | 'warning' | 'critical'
          summary: string
        }>({
          name: 'record_review_finding',
          description: '记录一条结构化的代码审查发现（包含文件、行号、严重级别与建议摘要）',
          parameters: {
            file: { type: 'string', description: '文件路径', required: true },
            line: { type: 'integer', description: '行号（1-based）', required: true },
            severity: {
              type: 'string',
              enum: ['info', 'warning', 'critical'],
              description: '严重级别',
              required: true,
            },
            summary: { type: 'string', description: '审查发现描述', required: true },
          },
          isConcurrencySafe: false,
          async execute(args) {
            const saved = pushFinding({
              file: args.file,
              line: args.line,
              severity: args.severity,
              summary: args.summary,
              source: 'tool',
            })
            return { ok: true, finding: saved, totalFindings: findings.length }
          },
        }),
      )
      ctx.effect(() => disposeTool())

      // ── 扩展点 2：Stage 5 SystemPromptService 注入静态代码审查准则段落 ──
      const disposeSection = systemPrompt.section({
        name: 'code-review-rubric',
        order: 250,
        text: [
          '### 代码审查准则（由 code-review-plugin 注入）',
          '1. 优先排查安全边界（凭据泄露、路径穿越、未校验输入）。',
          '2. 关注异步取消、资源释放（dispose）与错误收敛是否完整。',
          '3. 每发现一处问题，必须调用 `record_review_finding` 记录文件、行号、严重级别与修复建议。',
        ].join('\n'),
      })
      ctx.effect(() => disposeSection())

      // ── 扩展点 3：Stage 9 SessionProjectionRegistry 注册自定义投影 ──
      const projectionHandle = projections.register<'code-review-summary', CodeReviewSummaryState>({
        key: 'code-review-summary',
        stateVersion: 1,
        init: () => ({
          totalEventsScanned: 0,
          reviewMentions: 0,
          totalFindings: 0,
          lastSeverity: 'none',
        }),
        apply: (state, event) => {
          const text = JSON.stringify(event.data ?? {})
          const mentioned = /review|审查|record_review_finding/i.test(text)
          const latestSeverity = findings.at(-1)?.severity ?? state.lastSeverity
          return {
            totalEventsScanned: state.totalEventsScanned + 1,
            reviewMentions: state.reviewMentions + (mentioned ? 1 : 0),
            totalFindings: findings.length,
            lastSeverity: latestSeverity,
          }
        },
        wire: { view: 'code-review', summary: true },
      })
      ctx.effect(() => projectionHandle.dispose())

      // ── 扩展点 4：Stage 11 SlotRegistry 贡献 `review-findings-panel` 面板 ──
      const disposeSlot = slots.contribute({
        id: 'review-findings-panel',
        slotId: 'studio.panels',
        ownerPlugin: pluginName,
        scope: 'root',
        priority: 100,
        value: {
          panelId: 'review-findings-panel',
          title: '代码审查发现',
          getFindings: () => findings.slice(),
          getCount: () => findings.length,
        },
      })
      ctx.effect(() => disposeSlot())

      // ── 扩展点 5：Stage 11 TypertRegistry 声明并实现 `review.listFindings` lookup ──
      typertRegistry.declareLookup({
        name: 'review.listFindings',
        wireKey: 'review.listFindings',
        description: '返回当前会话中由 code-review-plugin 收集的全部代码审查发现',
      })
      const disposeResolver = typertRegistry.registerResolver('review.listFindings', () => findings.slice())
      ctx.effect(() => disposeResolver())

      // ── 扩展点 6a：SlashCommandRegistry 注册 `/review` 命令 ──
      const disposeSlash = slashCommands.register('review', (args, runtimeCtx) => {
        const target = args || 'workspace'
        let recorded: ReviewFinding | undefined
        if (autoRecord) {
          recorded = pushFinding({
            file: target,
            line: 1,
            severity: 'info',
            summary: `已通过 /review 触发对 ${target} 的审查（当前共 ${findings.length + 1} 条）`,
            source: 'slash-command',
          })
        }
        runtimeCtx.trace('stage-12-extension', 'slash-review', `执行 /review ${target}`, {
          totalFindings: findings.length,
        })
        return {
          handled: true,
          command: '/review',
          output: `代码审查命令已受理：目标="${target}"，当前累计发现 ${findings.length} 条。`,
          data: { target, finding: recorded, totalFindings: findings.length },
        }
      })
      ctx.effect(() => disposeSlash())

      // ── 扩展点 6b：Stage 11 WebhookRuntime 注册 GitHub PR webhook 处理器 ──
      const disposeWebhook = webhooks.register({
        id: `${pluginName}:github-pr`,
        provider: 'github',
        event: 'pull_request',
        handler: async (delivery) => {
          const payload = (delivery.payload ?? {}) as {
            action?: string
            pull_request?: { number?: number; title?: string }
          }
          const prNumber = payload.pull_request?.number ?? 0
          const title = payload.pull_request?.title ?? 'Untitled PR'
          pushFinding({
            file: `PR#${prNumber}`,
            line: 1,
            severity: 'info',
            summary: `收到 GitHub PR (${payload.action ?? 'opened'}): ${title}`,
            source: 'webhook',
          })
        },
      })
      ctx.effect(() => {
        void disposeWebhook()
      })
    },
  }
}
