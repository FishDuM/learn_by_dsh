/**
 * 示例 04：快速编写并热挂载你自己的自定义插件（仅需 ~25 行代码）
 */

import type { PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SlashCommandRegistry } from '../capstone/unified-runtime.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

function createWordCountPlugin(): PluginDefinition {
  return {
    name: 'word-count-plugin',
    inject: ['tools', 'slashCommands'],
    apply(ctx) {
      const tools = ctx.getService<ToolRegistry>('tools')
      const slashCommands = ctx.getService<SlashCommandRegistry>('slashCommands')

      tools.register(
        defineTool<{ text: string }>({
          name: 'count_words',
          description: '统计一段文本的字符数与单词数',
          parameters: {
            text: { type: 'string', required: true },
          },
          isConcurrencySafe: true,
          async execute(args) {
            const words = args.text.trim().split(/\s+/).filter(Boolean).length
            return { chars: args.text.length, words }
          },
        }),
      )

      const disposeCmd = slashCommands.register('wc', (args) => {
        const words = args.trim().split(/\s+/).filter(Boolean).length
        return `字符数: ${args.length} | 单词数: ${words}`
      })
      ctx.effect(() => disposeCmd())
    },
  }
}

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({ profile: 'cli', sessionId: 'example-04-custom-plugin' })
  try {
    dsh.useExtension(createWordCountPlugin())
    const cmdRes = await dsh.executeSlashCommand('/wc hello unified deepseek harness')
    console.log(cmdRes.output)
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
