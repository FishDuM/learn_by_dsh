/**
 * 示例 03：零内核修改全栈扩展点巡礼（6 大扩展点逐一验证）
 */

import { createCodeReviewPlugin } from '../capstone/plugins/code-review-plugin.ts'
import { createUnifiedDsh } from '../capstone/unified-runtime.ts'

async function main(): Promise<void> {
  const dsh = await createUnifiedDsh({
    profile: 'web',
    sessionId: 'example-03-extensions',
  })

  try {
    const disposeReview = dsh.useExtension(createCodeReviewPlugin())

    // 触发工具、系统提示词、投影
    const res = await dsh.runPrompt('请 review 本次改动并记录发现')
    console.log('1. 工具/提示词回复:', res.reply)
    console.log('2. 自定义投影 code-review-summary:', res.projections.values['code-review-summary'])

    // 触发 Slot 与 Typert lookup
    console.log('3. Slot studio.panels:', dsh.slots.resolve('studio.panels', 'root').length, '个面板')
    console.log('4. Typert lookup 存在:', dsh.typertRegistry.hasDeclaration('review.listFindings'))

    // 触发斜杠命令与 Webhook
    console.log('5. /review 命令:', (await dsh.executeSlashCommand('/review src/main.ts')).output)
    dsh.webhooks.dispatch({
      id: 'ex3-wh',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: {},
      payload: { action: 'opened', pull_request: { number: 7, title: 'docs: add stage 12' } },
    })
    await new Promise((r) => setTimeout(r, 25))
    console.log('6. Webhook 后累计发现条数:', (dsh.typertRegistry.resolveLookup('review.listFindings') as unknown[]).length)

    // 卸载插件并验证资源全部回收
    disposeReview()
    console.log('卸载后 /review 存在:', dsh.slashCommands.has('review'))
  } finally {
    await dsh.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
