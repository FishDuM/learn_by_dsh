/**
 * 示例 4-3：并行安全池 vs 独占屏障（Parallel Pool & Exclusive Barrier）
 *
 * 运行：pnpm stage4:ex3
 * 假设模型一口气发出了 4 个工具调用：
 * 1. read_slow (并发安全, 耗时 60ms)
 * 2. read_fast (并发安全, 耗时 10ms)
 * 3. write_file (独占屏障！必须等前面两个都跑完才能开始！)
 * 4. read_after (并发安全, 必须等 write_file 写完才读！)
 *
 * 观察输出：read_slow 和 read_fast 并行跑（总耗时 ~60ms 而非 70ms），
 * 但提交顺序依然严格保持 c1 -> c2 -> c3 -> c4！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../capstone/tool-pipeline.ts'

async function main() {
  // 1. 初始化工具注册表与共享时间线数组，用于记录真实的开始/结束事件交错顺序
  const ctx = new MiniContext('stage4-parallel-demo')
  ctx.plugin(createToolRegistryPlugin())
  const tools = ctx.getService<ToolRegistry>('tools')
  const timeline: string[] = []

  // 2. 注册并发安全的只读工具：连续出现时会被归入同一并行组
  tools.register(
    defineTool<{ tag: string; delayMs: number }>({
      name: 'read_doc',
      description: '并发安全的只读工具',
      parameters: {
        tag: { type: 'string', required: true },
        delayMs: { type: 'number', required: true },
      },
      isConcurrencySafe: true,
      async execute(args) {
        timeline.push(`start:${args.tag}`)
        await new Promise((r) => setTimeout(r, args.delayMs))
        timeline.push(`end:${args.tag}`)
        return `读取完成:${args.tag}`
      },
    }),
  )

  // 3. 注册独占屏障写工具：isConcurrencySafe 显式为 false，不会与前后任何工具重叠执行
  tools.register(
    defineTool<{ tag: string }>({
      name: 'write_doc',
      description: '独占屏障写工具',
      parameters: { tag: { type: 'string', required: true } },
      isConcurrencySafe: false,
      async execute(args) {
        timeline.push(`start:${args.tag}`)
        await new Promise((r) => setTimeout(r, 20))
        timeline.push(`end:${args.tag}`)
        return `写入完成:${args.tag}`
      },
    }),
  )

  // 4. 提交混合批次 [读A(60ms), 读B(10ms), 写(20ms), 读C(10ms)]：
  //    调度器应切分为 3 段：[A, B] 并行组 -> [WRITE] 独占屏障 -> [C] 只读组
  const res = await tools.executeBatch({
    calls: [
      { type: 'tool-call', id: 'c1', name: 'read_doc', arguments: '{"tag":"A(60ms)","delayMs":60}' },
      { type: 'tool-call', id: 'c2', name: 'read_doc', arguments: '{"tag":"B(10ms)","delayMs":10}' },
      { type: 'tool-call', id: 'c3', name: 'write_doc', arguments: '{"tag":"WRITE"}' },
      { type: 'tool-call', id: 'c4', name: 'read_doc', arguments: '{"tag":"C(10ms)","delayMs":10}' },
    ],
  })

  // 5. 对比打印真实执行时间线与对外提交顺序：
  //    end:B(10ms) 早于 end:A(60ms) 证明并行生效；start:WRITE 晚于 end:A(60ms) 证明屏障生效；
  //    而最终结果列表仍严格保持 c1 -> c2 -> c3 -> c4 的模型原序
  console.log('实际执行时间线（注意 A/B 重叠执行，WRITE 形成屏障）:')
  console.log(' ', timeline.join(' -> '))
  console.log('\n提交给模型的结果顺序（严格保持模型原序）:')
  for (const r of res.results) {
    console.log(`  ${r.callId}: ${(r.content[0] as { text: string }).text}`)
  }
  ctx.dispose()
}

main()
