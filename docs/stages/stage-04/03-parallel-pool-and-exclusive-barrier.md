# 4.3 并行安全池、独占屏障与严格模型顺序提交

> **本讲目标**：弄清 `ToolRegistry.executeBatch()` 如何在**多工具并发提速**、**写操作无竞态**和**确定性模型顺序回放**之间取得平衡。读完本讲，你将拆解有界并发池 `runWithConcurrencyLimit`、独占屏障（Exclusive Barrier）、取消时未派发调用合成 `ABORTED_BEFORE_DISPATCH`、`additionalContexts` 的批次末尾 FIFO 追加规则，以及作用域权限过滤 `ToolRestriction` 的层级叠加方式。
>
> **配套实验**：`pnpm stage4:ex3`

---

## 1. 一次读改交错的偶发 bug：串行太慢，无脑并发又会出错

在一次代码重构任务里，模型同一轮发出了 4 个工具调用：

```text
[ws_read("a.ts"), ws_read("b.ts"), ws_edit("a.ts"), ws_read("a.ts")]
```

团队最开始为了提速，直接用 `Promise.all(calls.map(execute))` 跑整批调用。结果偶尔出现第 4 个 `ws_read("a.ts")` 抢在第 3 个 `ws_edit("a.ts")` **之前**完成，模型看到改之前的旧代码，以为编辑失败又重复改了一遍。更麻烦的是，当模型某轮吐出几十个只读查询时，无界并发还会瞬间打满本地文件描述符或触发外部 API 限流。

反过来，如果全部退回 `for (const call of calls) await execute(call)` 串行，假设 5 个只读查询各耗时 400ms，用户就得干等整整 2,000ms。

`deepseek-harness` 的折中方案是：**有界并发安全池 + 独占屏障 + 严格按模型原序提交**。

![阶段 4：6 步受守卫工具流水线与并发屏障调度](/images/stage4-tool-pipeline.svg)

---

## 2. 逐行拆解 `executeBatch()` 调度算法

打开 `stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts` 中的 `executeBatch()`：

### 2.1 动态分组：连续并行池 vs 单条独占屏障

```ts
let i = 0
while (i < req.calls.length) {
  // 1. 取消配对原则：中途收到 abort 信号时，必须为剩余未派发调用补齐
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
    // 2. 独占屏障：单独执行并立即提交，绝不与前后任何工具重叠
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

这里有 3 个容易忽略但直接决定正确性的工程细节：

1. **为什么 `isConcurrencySafe === undefined` 或未知工具要归入独占屏障？**
   默认保守（fail-safe）：只要没显式确认工具是只读无副作用的，就按独占处理。代价是某些原本可并行的旧工具跑得慢一点，换来的是不会因为漏标一个写工具而引入难以复现的竞态。
2. **为什么中途取消还要给未派发调用补写 `ABORTED_BEFORE_DISPATCH`？**
   大多数模型 API 强校验 `tool_call_id` 配对。如果模型发了 `[c1, c2, c3]`，执行完 `c1` 后用户按了 `Ctrl+C`，漏掉 `c2`、`c3` 的结果会导致下一轮请求直接 HTTP 400。补齐合成的 `tool/call` + `tool/result(ABORTED_BEFORE_DISPATCH)` 能让会话历史始终自洽。
3. **为什么 `additionalContexts` 必须按 FIFO 在整批结束后追加？**
   同样是协议约束：`assistant(tool_calls)` 后面必须紧挨着所有配对的 `tool/result` 消息，中间不能插入 `user/message`。因此在整套 `dsh` 实现里，每条工具结果附带的 `additionalContexts` 都先暂存到队列，等整批 `tool/result` 全部结算并落盘后，再按 FIFO 顺序统一作为 `user/message` 追加。而在 PTC（Programmatic Tool Calling）模式下，子调用甚至会**直接省略 `additionalContexts`**，确保调用与结果保持紧邻。

---

## 3. 14 行有界并发池：`runWithConcurrencyLimit`

不需要引入 `p-limit` 等外部依赖，用标准 `async/await` 就能写出滚动领取的有界并发池：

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

假设 `items` 有 10 个任务、`limit = 4`，这里会启动 4 个 Worker。任何一个 Worker 跑完当前任务就立刻取走 `nextIdx++` 的下一项（避免分批 `chunk` 造成的长尾等待），最终写回 `results[current]`。即使第 2 个任务比第 1 个先完成 50ms，返回值数组依然严格保持 `[r0, r1, r2, ...]`。

---

## 4. 作用域权限过滤 `ToolRestriction` 的层级叠加

再看 `resolveVisibleTools(scopeId)` 的规则：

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

  // 2. 再叠加本作用域自己注册的工具（本作用域自己的注册不受本层限制影响）
  const own = this.scopedTools.get(currentScope)
  if (own) {
    for (const [name, def] of own.entries()) {
      visible.set(name, def)
    }
  }
}
```

**为什么要规定“限制只作用于继承来的工具，不影响本作用域自身注册的工具”？**
设想你派发了一个零权限的受限子代理（`allow: []`），不准它动主代理的 `ws_edit`、`run_shell` 等任何工具，但它完成任务后仍需要调用一个在**自身作用域注册的** `report_result` 回报结果。先过滤继承、再叠加自身，恰好兼顾了最小权限隔离与子代理的基本通信能力。

---

## 5. 反面踩坑对比：别在并行 Worker 里直接 `commitOutcome()`

```ts
// 竞态陷阱：谁先跑完谁就先 append('tool/result')
// 结果 A(60ms) 和 B(10ms) 并行时，Session 里写入的是 [B, A]；
// 下次重放或按序校验的调用方会看到非确定性的顺序漂移。

// 正确做法（见 tool-pipeline.ts）：
// 并行执行体只负责算出 outcome 返回原槽位；
// 等这一段并行组完成后，由外层主循环按模型原序依次 commitOutcome() 落盘。
```

---

## 6. 并发调度进阶：动态安全判定与滚动提交

在本阶段的 `executeBatch()` 骨架基础上，生产级并发调度器还会再推进三步：
- 默认并发上限设为 `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`（可通过 `agent-loop` 的 `maxParallelToolCalls` 动态配置，`1` 表示全串行）；
- 滚动提交更精细：队首一旦完成就可以立即进入 `post-execute` 和记录 `tool/result`，不必等同组最慢的队尾；
- 把 `isConcurrencySafe(args)` 设计成**能读取参数的函数**——例如同一个 `run_query({ mode: 'read' })` 可以并行，而 `run_query({ mode: 'write' })` 走独占屏障；
- 批次全部 `tool/result` 结算完成后，再统一按 FIFO 冲刷 `additionalContexts`。

---

## 7. 动手实验与思考题

运行本讲实验脚本，观察 `A(60ms)` 与 `B(10ms)` 重叠执行、`WRITE` 形成屏障、而最终结果仍按 `c1 -> c2 -> c3 -> c4` 提交：

```bash
pnpm stage4:ex3
```

**思考题：**
1. 如果一个并行组 `[read_1, read_2, read_3]` 里，`read_1` 抛出了 `EXECUTION_ERROR`，`read_2` 和 `read_3` 的结果应该保留还是丢弃？哪种策略更利于减少模型重复调用？
2. 当 `root` 作用域注册了 `ws_read` 和 `ws_list`，子作用域 `root/sub` 上依次挂载了 `{ allow: ['ws_read', 'ws_list'] }` 和 `{ deny: ['ws_list'] }`，最终子作用域可见哪些工具？如果两条规则顺序反过来呢？
3. 在 `runWithConcurrencyLimit` 里，为什么 `const current = nextIdx++` 在单线程 JavaScript 事件循环中不会出现两个 Worker 领到同一个下标？如果改写成 `nextIdx = await getNext()` 会发生什么？

---

## 8. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-04-tool-pipeline/examples/03-parallel-vs-exclusive-batch.ts` 实验脚本，可以直接运行对照。

## 9. 2026 前沿拓展实验室

1. **资源级读写锁（Path-Scoped RW Lock）**：全局独占屏障虽然安全，但模型同时调用 `ws_edit("a.ts")` 和 `ws_edit("b.ts")` 时其实彼此互不影响。引入按规范化路径分片的读写锁，可以在不牺牲一致性的前提下继续并发互不相交的文件编辑。
2. **动手挑战**：把 `ToolDefinition.isConcurrencySafe` 扩展为 `boolean | ((args: TArgs) => boolean)`，根据参数动态判定是否走并发池。
3. **下一讲预告**：**[4.4 上下文减负与边界归因：Spill 大输出溢写、Read-Before-Edit 与 Landlock 事故复盘](/stages/stage-04/04-spill-storage-and-fs-guards)**。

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
