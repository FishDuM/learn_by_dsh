# 4.3 并行安全池、独占屏障与严格模型顺序提交

> **本讲目标**：彻底掌握 `ToolRegistry.executeBatch()` 如何同时兼得 **“多工具并发提速”**、**“写操作零竞态安全”** 与 **“确定性模型顺序回放”**！读完本讲，你将亲手拆解有界并发池算法（`runWithConcurrencyLimit`）、独占屏障（Exclusive Barrier）、取消时未派发调用合成 `ABORTED_BEFORE_DISPATCH`，以及作用域权限过滤 `ToolRestriction` 的层级叠加公式。
>
> **配套实验**：`pnpm stage4:ex3`

---

## 1. 为什么简单的 `for` 串行太慢，而无脑 `Promise.all` 又会酿成大祸？

当现代大模型决定“同时检查项目里的 5 个配置文件”时，它会在**同一轮**回复里一口气吐出 5 个 `tool_calls`：
- **如果用简单 `for (const call of calls) await execute(call)` 串行执行**：假设每个读文件/网络查询耗时 400ms，5 个调用要等整整 **2,000ms**！
- **如果直接无脑 `await Promise.all(calls.map(execute))` 全部并发**：假设这批调用长这样：
  `[ws_read("a.ts"), ws_read("b.ts"), ws_edit("a.ts"), ws_read("a.ts")]`
  那么第 4 个 `ws_read("a.ts")` 很可能抢在第 3 个 `ws_edit("a.ts")` **之前**跑完，读到的还是修改前的旧代码！甚至如果同时有 50 个工具并发，还会瞬间打爆文件描述符上限或远程 API 限流！

**`deepseek-harness` 的批次调度器给出了教科书级的答案：有界并发安全池 + 独占屏障 + 严格模型顺序提交！**

![阶段 4：6 步受守卫工具流水线与并发屏障调度](/images/stage4-tool-pipeline.svg)

---

## 2. 逐行拆解 `executeBatch()` 调度算法

打开 `stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts` 中的 `executeBatch()`：

### 2.1 动态分组：连续并行池 vs 单条独占屏障

```ts
let i = 0
while (i < req.calls.length) {
  // 1. 取消配对铁律：中途收到 abort 信号时，必须为剩余未派发调用补齐
  //    成对的 tool/call + ABORTED_BEFORE_DISPATCH 合成结果，防止下轮请求 HTTP 400
  if (req.signal?.aborted) {
    for (let j = i; j < req.calls.length; j++) {
      const skipped = req.calls[j]!
      req.session?.append('tool/call', {
        turn,
        step,
        callId: skipped.id,
        name: skipped.name,
        arguments: skipped.arguments,
      })
      const out = this.makeErrorOutcome(
        skipped.id,
        skipped.name,
        'ABORTED_BEFORE_DISPATCH',
        '轮次已取消，工具未派发执行',
      )
      this.commitOutcome(out, req.session, turn, step)
      outcomes.push(out)
    }
    break
  }

  const first = req.calls[i]!
  const firstDef = visible.get(first.name)
  // 保守默认：未知工具或未显式声明 isConcurrencySafe === true 的工具均视为独占屏障
  const isParallel = Boolean(firstDef?.isConcurrencySafe)

  if (!isParallel) {
    // 2. 独占屏障：单独执行并立即提交，绝不与前后任何工具重叠！
    const out = await this.executeSingle(first, visible, scopeId, req.session, turn, step, req.signal)
    this.commitOutcome(out, req.session, turn, step)
    outcomes.push(out)
    allAdditionalContexts.push(...out.additionalContexts)
    i += 1
    continue
  }

  // 3. 收集一段连续的并发安全工具调用，遇首个独占工具或批次末尾立即停止
  const group: ToolCallBlock[] = []
  while (i < req.calls.length) {
    const candidate = req.calls[i]!
    const def = visible.get(candidate.name)
    if (!def?.isConcurrencySafe) break
    group.push(candidate)
    i += 1
  }

  // 4. 有界并发池执行，返回数组严格保持 group 原顺序
  const groupOutcomes = await runWithConcurrencyLimit(group, maxParallel, (call) =>
    this.executeSingle(call, visible, scopeId, req.session, turn, step, req.signal),
  )

  // 5. 由外层主循环统一按模型原序提交结果与附加提示，避免并行完成顺序漂移
  for (const out of groupOutcomes) {
    this.commitOutcome(out, req.session, turn, step)
    outcomes.push(out)
    allAdditionalContexts.push(...out.additionalContexts)
  }
}
```

请重点欣赏这里面隐藏的 **3 个硬核工程细节**：

1. **为什么遇到 `isConcurrencySafe === undefined` 或未知工具时，要归类为独占屏障？**
   - 遵循 **保守默认原则（Fail-Safe）**：不确定一个工具是否会修改共享状态，就默认它不安全、独占串行执行！
2. **为什么中途取消还要补写 `ABORTED_BEFORE_DISPATCH`？**
   - 还记得阶段 0 讲过的 **`tool_call_id` 强配对铁律** 吗？假如模型一口气发了 `[c1, c2, c3]`，跑到 `c1` 时用户按下了 `Ctrl+C`。如果不给 `c2`、`c3` 补上合成的 `tool/call` + `tool/result(ABORTED_BEFORE_DISPATCH)`，下一轮对话发送给大模型时就会直接 HTTP 400 崩溃！
3. **为什么 `additionalContexts` 要等整批 `tool/result` 都提交完再统一返回追加？**
   - 因为绝大多数大模型 API 要求 `assistant(tool_calls)` 之后必须**紧挨着**所有配对的 `role: "tool"` 消息，**中间绝不能插进一条 `role: "user"` 的额外提示**！所以必须先提交完本批所有 `tool/result`，再把 `additionalContexts` 作为 `user/message` 追加到整批末尾！

---

## 3. 14 行极简又强悍的有界并发池：`runWithConcurrencyLimit`

无需引入 `p-limit` 等外部依赖，用标准 `async/await` 就能写出工业级有界并发池：

```ts
/**
 * 有界滚动并发池：最多并发 limit 个协程，且返回结果严格按 items 原始下标排列。
 */
async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  // 1. 预分配等长数组，保证异步任务完成后可精确写回原槽位
  const results = new Array<R>(items.length)
  let nextIdx = 0
  // 2. 启动 min(limit, items.length) 个工作协程，完成后立即滚动领取下一项
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      // 单线程事件循环下，同步取下标并自增不存在竞态冲突
      const current = nextIdx++
      results[current] = await worker(items[current]!, current)
    }
  })
  // 3. 等待所有工作协程结算后统一返回有序结果
  await Promise.all(runners)
  return results
}
```

看看它的工作方式：
- 假设 `items` 有 10 个任务，`limit = 4`，它会启动 **4 个并发工作协程（Workers）**；
- 任意一个 Worker 做完手头的任务，立刻原子领取 `nextIdx++` 的下一个任务（滚动池，没有木桶短板！）；
- 每个结果严格写回 **`results[current]`** 原下标槽位——**因此即使第 2 个任务比第 1 个任务先完成 50ms，返回的 `results` 数组依然严格保持 `[r0, r1, r2, ...]` 模型原始顺序！**

---

## 4. 作用域权限过滤 `ToolRestriction` 的层级叠加数学

再看 `resolveVisibleTools(scopeId)` 的优雅规则：

```ts
for (const currentScope of chain) {
  // 1. 先用本作用域的限制规则过滤从祖先继承来的工具（多条规则依次叠加，逐步收窄）
  const rules = this.restrictions.get(currentScope) ?? []
  for (const rule of rules) {
    // 1.1 若声明 allow 白名单，仅保留名单内的继承工具
    if (rule.allow) {
      const allowSet = new Set(rule.allow)
      for (const name of [...visible.keys()]) {
        if (!allowSet.has(name)) visible.delete(name)
      }
    }
    // 1.2 若声明 deny 黑名单，移除被禁用的继承工具
    if (rule.deny) {
      for (const name of rule.deny) {
        visible.delete(name)
      }
    }
  }

  // 2. 再叠加本作用域自己注册的工具（本作用域自己的注册不受本层限制影响！）
  const own = this.scopedTools.get(currentScope)
  if (own) {
    for (const [name, def] of own.entries()) {
      visible.set(name, def)
    }
  }
}
```

**为什么要特意规定“限制只作用于继承来的工具，不限制本作用域自己注册的工具”？**
设想这样一个极其真实的场景（来自 `deepseek-harness`！）：
你派发了一个**零工具权限的受限子代理**（`allow: []`），不准它动主代理的 `ws_edit`、`run_shell` 等任何工具；但这个子代理完成任务后需要调用一个它**自身作用域注册的** `report_result` 回报工具！如果限制连自己的注册也杀掉，子代理就成了哑巴！**先过滤继承、再叠加自身**，完美兼顾了“最小权限隔离”与“子代理自身职责能力”！

---

## 5. 反面踩坑对比：为什么不能在并行 Worker 里直接 `commitOutcome()`？

```ts
// ❌ 竞态陷阱：谁先跑完谁就先 append('tool/result')
// 结果 A(60ms) 和 B(10ms) 并行时，Session 里写入的是 [B, A]；
// 下次重放或某些严格按序检查的提供方可能出现非确定性顺序漂移！

// ✅ 正确做法（见 tool-pipeline.ts）：
// 并行执行体只负责算出 outcome 返回原槽位；
// 等这一段并行组完成后，由外层主循环按模型原序依次 commitOutcome() 落盘！
```

---

## 6. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/core/tools/src/batch.ts`：
- 官方默认并发上限为 `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`（可通过 `dsh-agent-loop` 的 volatile 配置项 `maxParallelToolCalls` 实时热改，`1` 表示全串行！）；
- 官方更进一步：对于同一个并行组，每个工具一旦**轮到**它是队首已完成结果时就能立刻按顺序执行 `post-execute` 并写入 `tool/result`，无需无谓等待更慢的队尾（有界滚动池）；
- 而且官方把 `isConcurrencySafe(args)` 设计成**可以读取参数的函数**——例如同一个工具 `run_query({ mode: 'read' })` 可并行，而 `run_query({ mode: 'write' })` 必须独占屏障！

---

## 7. 动手实验与思考题

运行本讲实验脚本，亲眼看 `A(60ms)` 与 `B(10ms)` 重叠执行、`WRITE` 形成屏障、而结果依然严格按 `c1 -> c2 -> c3 -> c4` 提交：

```bash
pnpm stage4:ex3
```

**思考题：**
1. 如果一个并行组 `[read_1, read_2, read_3]` 里，`read_1` 抛出了 `EXECUTION_ERROR`，`read_2` 和 `read_3` 的结果应该保留还是丢弃？
2. 当一个工具在 `root` 作用域被注册为 `ws_read`，在子作用域 `root/sub` 上连续挂载了两条限制规则 `{ allow: ['ws_read', 'ws_list'] }` 和 `{ deny: ['ws_list'] }`，最终子作用域可见哪些工具？
3. 在 `runWithConcurrencyLimit` 中，为什么 `const current = nextIdx++` 在单线程 JavaScript 事件循环里是天然线程安全的（不会出现两个 Worker 领到同一个下标）？

---

## 8. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-04-tool-pipeline/examples/03-parallel-vs-exclusive-batch.ts` 实验脚本，零省略可直接跟着敲运行。

## 9. 2026 前沿拓展实验室

1. **资源级读写锁（Path-Scoped RW Lock）**：比“全局独占屏障”更进一步——如果模型同时调用 `ws_edit("a.ts")` 和 `ws_edit("b.ts")`，它们修改的是两个**互不相交**的文件，完全可以并发执行；只有同时触碰同一个文件 `a.ts` 时才串行等待！
2. **动手挑战**：把 `ToolDefinition.isConcurrencySafe` 扩展为支持 `boolean | ((args: TArgs) => boolean)`，体验根据参数动态分类并发安全！
3. **下一讲预告**：**[4.4 2026 上下文减负利器：Spill 大输出溢写与 Read-Before-Edit 先读后改防线](/stages/stage-04/04-spill-storage-and-fs-guards)**！

---

<!-- BEGIN FULL-SOURCE:stage4-ex3 -->

### 完整可运行源码（并发安全池与独占屏障时间线）

#### 示例 4-3：并行安全池 vs 独占屏障调度

完整文件：`stages/stage-04-tool-pipeline/examples/03-parallel-vs-exclusive-batch.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage4-ex3 -->
