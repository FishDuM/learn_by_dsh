/**
 * 零内核改动全栈插件 1：代码审查插件（`code-review-plugin`）。
 *
 * 同时演练 6 个扩展点：
 * 1. 工具：`record_review_finding`（注册到 `ToolPipeline`）
 * 2. 静态系统提示词规范（注入 `SystemPromptService`）
 * 3. 自定义会话投影：`code-review-summary`（注册到 `SessionProjectionRegistry`）
 * 4. UI 插槽面板：`review-findings-panel`（注册到 `SlotRegistry`）
 * 5. Typert 线协议声明：`review.listFindings`（注册到 `TypertRegistry`，卸载时保留为 `unloaded`）
 * 6. GitHub PR Webhook 处理器：`pull_request`（注册到 `WebhookRuntime`）
 */

import type { Context, PluginDefinition } from '../../../core/src/index.ts'
import type { SessionProjectionRegistry } from '../../../session/src/index.ts'
import { defineTool, type SystemPromptService, type ToolPipeline } from '../../../tools/src/index.ts'
import type {
  SlotRegistry,
  TypertRegistry,
  WebhookRuntime,
} from '../../../protocols/src/index.ts'

export type ReviewSeverity = 'info' | 'warning' | 'critical'

export interface ReviewFinding {
  readonly id: string
  readonly file: string
  readonly line: number
  readonly severity: ReviewSeverity
  readonly message: string
  readonly prNumber?: number
  readonly source: 'tool' | 'webhook'
}

export interface CodeReviewSummaryState {
  readonly totalEventsSeen: number
  readonly findingCount: number
  readonly bySeverity: {
    readonly info: number
    readonly warning: number
    readonly critical: number
  }
}

export interface ReviewFindingsPanelModel {
  readonly title: string
  readonly isActive: () => boolean
  readonly getFindings: () => readonly ReviewFinding[]
}

export const CODE_REVIEW_MODULE_ID = 'code-review-plugin'
export const CODE_REVIEW_TOOL_NAME = 'record_review_finding'
export const CODE_REVIEW_PROJECTION_NAME = 'code-review-summary'
export const CODE_REVIEW_SLOT_NAME = 'review-findings-panel'
export const CODE_REVIEW_TYPERT_ID = 'review.listFindings'

const INITIAL_SUMMARY: CodeReviewSummaryState = {
  totalEventsSeen: 0,
  findingCount: 0,
  bySeverity: {
    info: 0,
    warning: 0,
    critical: 0,
  },
}

/**
 * 构造代码审查插件定义。
 */
export function createCodeReviewPlugin(): PluginDefinition {
  return {
    name: CODE_REVIEW_MODULE_ID,
    inject: ['pipeline', 'systemPrompt', 'projections', 'slots', 'typert', 'webhooks'],
    apply(ctx: Context) {
      const pipeline = ctx.get<ToolPipeline>('pipeline')!
      const systemPrompt = ctx.get<SystemPromptService>('systemPrompt')!
      const projections = ctx.get<SessionProjectionRegistry>('projections')!
      const slots = ctx.get<SlotRegistry>('slots')!
      const typert = ctx.get<TypertRegistry>('typert')!
      const webhooks = ctx.get<WebhookRuntime>('webhooks')!

      let active = true
      let seq = 0
      const findings: ReviewFinding[] = []

      const recordFinding = (input: {
        file: string
        line: number
        severity: ReviewSeverity
        message: string
        prNumber?: number
        source: 'tool' | 'webhook'
      }): ReviewFinding => {
        seq += 1
        const entry: ReviewFinding = {
          id: `finding-${seq}`,
          file: input.file,
          line: input.line,
          severity: input.severity,
          message: input.message,
          ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
          source: input.source,
        }
        findings.push(entry)
        return entry
      }

      // 扩展点 1：注册工具 record_review_finding
      pipeline.register(
        defineTool<{
          file: string
          line: number
          severity: string
          message: string
        }, ReviewFinding | { skipped: true; reason: string }>({
          name: CODE_REVIEW_TOOL_NAME,
          description: '记录一条结构化代码审查意见',
          effect: 'meta',
          concurrencySafe: true,
          schema: {
            required: ['file', 'line', 'severity', 'message'],
            properties: {
              file: { type: 'string', required: true, minLength: 1 },
              line: { type: 'number', required: true, integer: true, min: 1 },
              severity: { type: 'string', required: true, enum: ['info', 'warning', 'critical'] },
              message: { type: 'string', required: true, minLength: 1 },
            },
          },
          execute: (args) => {
            if (!active) {
              return { skipped: true, reason: 'code-review-plugin 已卸载' }
            }
            return recordFinding({
              file: args.file,
              line: args.line,
              severity: args.severity as ReviewSeverity,
              message: args.message,
              source: 'tool',
            })
          },
        }),
      )

      // 扩展点 2：添加静态系统提示词审查规范（保持 KV-Cache 静态前缀稳定）
      systemPrompt.addStaticSection(
        [
          '## 代码审查规范（Code Review Rubric）',
          '- 关注正确性、边界条件、并发安全与资源释放；',
          `- 发现问题时调用 \`${CODE_REVIEW_TOOL_NAME}\` 记录 file、line、severity 与改进建议。`,
        ].join('\n'),
      )

      // 扩展点 3：注册自定义投影 code-review-summary
      projections.register<CodeReviewSummaryState>({
        name: CODE_REVIEW_PROJECTION_NAME,
        initialState: INITIAL_SUMMARY,
        fold: (state, event) => {
          if (!active) return state
          if (event.kind === 'tool_result' && event.name === CODE_REVIEW_TOOL_NAME && !event.isError) {
            let severity: ReviewSeverity = 'info'
            try {
              const parsed = JSON.parse(event.content) as Partial<ReviewFinding>
              if (
                parsed.severity === 'info' ||
                parsed.severity === 'warning' ||
                parsed.severity === 'critical'
              ) {
                severity = parsed.severity
              }
            } catch {
              severity = 'info'
            }
            return {
              totalEventsSeen: state.totalEventsSeen + 1,
              findingCount: state.findingCount + 1,
              bySeverity: {
                ...state.bySeverity,
                [severity]: state.bySeverity[severity] + 1,
              },
            }
          }
          return {
            ...state,
            totalEventsSeen: state.totalEventsSeen + 1,
          }
        },
      })

      // 扩展点 4：注册 SlotRegistry 面板 review-findings-panel
      slots.defineSlot(CODE_REVIEW_SLOT_NAME, 'multiple')
      const panelModel: ReviewFindingsPanelModel = {
        title: '代码审查发现面板',
        isActive: () => active,
        getFindings: () => findings.map((f) => ({ ...f })),
      }
      slots.register<ReviewFindingsPanelModel>(CODE_REVIEW_SLOT_NAME, {
        id: `${CODE_REVIEW_MODULE_ID}:panel`,
        value: panelModel,
      })

      // 扩展点 5：注册 TypertRegistry 声明 review.listFindings
      typert.register({
        typeId: CODE_REVIEW_TYPERT_ID,
        moduleId: CODE_REVIEW_MODULE_ID,
        version: 1,
        fields: ['id', 'file', 'line', 'severity', 'message', 'prNumber', 'source'],
      })

      // 扩展点 6：注册 GitHub PR Webhook 处理器
      webhooks.on('pull_request', ({ payload }) => {
        if (!active) {
          return { handled: false, reason: 'plugin_unloaded' }
        }
        const data = (typeof payload === 'object' && payload !== null ? payload : {}) as {
          action?: string
          number?: number
          pull_request?: { title?: string }
        }
        const prNumber = typeof data.number === 'number' ? data.number : undefined
        const title = data.pull_request?.title ?? 'Untitled PR'
        const finding = recordFinding({
          file: `PR#${prNumber ?? 0}`,
          line: 1,
          severity: 'info',
          message: `收到 PR ${data.action ?? 'event'}: ${title}`,
          prNumber,
          source: 'webhook',
        })
        return { handled: true, finding }
      })

      // 卸载清理：保持零内核改动，停用处理器并将 Typert 声明标记为 unloaded（保留审计语义）
      ctx.scope.onDispose(() => {
        active = false
        typert.unloadModule(CODE_REVIEW_MODULE_ID)
      })
    },
  }
}
