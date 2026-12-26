/**
 * 阶段 12 练习骨架：零内核修改全栈第三方插件（starter/custom-plugin.ts）
 *
 * 目标：在不修改任何内核源码的前提下，同时接入 6 个官方扩展点：
 * 1. ToolRegistry (`record_review_finding`)
 * 2. SystemPromptService (rubric section)
 * 3. SessionProjectionRegistry (`code-review-summary`)
 * 4. SlotRegistry (`review-findings-panel`)
 * 5. TypertRegistry (`review.listFindings`)
 * 6. SlashCommandRegistry (`/review`) + WebhookRuntime (`pull_request`)
 */

import type { PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

export function createStarterCodeReviewPlugin(): PluginDefinition {
  return {
    name: 'starter-code-review-plugin',
    apply() {
      throw new Error('TODO: 请按本阶段教程完成实现')
    },
  }
}
