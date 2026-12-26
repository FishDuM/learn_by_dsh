/**
 * 示例 0-3：KV Cache / Prefix Caching 经济学对比实验
 *
 * 运行：pnpm stage0:ex3
 *
 * 实验目的：
 * 对比两种看起来几乎一样的写法在 6 轮 Agent 对话中的真实缓存命中率与账单差异：
 * - 方案 A（反模式）：把每秒变化的当前时间写进 System Prompt 开头 -> 每轮第 0 块哈希改变，命中率 0.0%；
 * - 方案 B（正确姿势）：静态 System 固定在最前，动态时间附加到末尾用户消息 -> 从第 2 轮起命中率飙升，费用大幅下降。
 */

import { analyzePrefixCache, getPricing } from '../capstone/cost-analyzer.ts'
import type { ChatMessage } from '../capstone/types.ts'

// 使用 deepseek-chat 参考计价（Cache Miss $0.27/M vs Cache Hit $0.07/M，相差近 4 倍）
const pricing = getPricing('deepseek-chat')
// 重复 24 次模拟真实生产环境中动辄上千 Token 的静态规则/工具规范前缀
const longSystemRules =
  '你是严谨的代码工程助手。遵循最小改动原则，先阅读上下文再给出修改方案，所有命令必须确保安全且可回滚。'.repeat(24)

// 模拟一段 6 步连续的代码审查 Agent 工作流
const turns = [
  '第一步：帮我分析项目目录结构',
  '第二步：定位 SSE 解析器的核心函数',
  '第三步：检查中文 UTF-8 跨包处理是否安全',
  '第四步：给 analyzePrefixCache 补充块对齐说明',
  '第五步：汇总本轮审查发现的风险点',
  '第六步：输出最终改进清单',
]

/**
 * 跑完一轮 6 步对话并打印逐轮输入 Token、64-token 块对齐命中数、命中率与累计节省金额。
 *
 * @param label 实验场景标题
 * @param dynamicInSystemHeader 为 `true` 时模拟把动态时间塞进 System Prompt 开头的反模式
 */
function runScenario(label: string, dynamicInSystemHeader: boolean): void {
  // prev 保存上一轮发出的消息快照，用于跨轮 LCP 前缀对比
  let prev: ChatMessage[] = []
  let totalIn = 0
  let totalHit = 0
  let totalCost = 0
  let totalSaved = 0

  console.log(`\n=== ${label} ===`)
  console.log('轮次 | 输入Token | 命中Token | 命中率 | 本轮输入费 | 累计节省')
  console.log('-----|-----------|-----------|--------|------------|----------')

  const history: ChatMessage[] = []
  for (let i = 0; i < turns.length; i++) {
    // 1. 构造本轮动态时间戳：根据开关决定它落在前缀起点（毁缓存）还是消息末尾（保缓存）
    const fakeTime = `2026-12-26 21:00:0${i}`
    const systemText = dynamicInSystemHeader ? `[时间: ${fakeTime}] ${longSystemRules}` : longSystemRules
    const userText = dynamicInSystemHeader ? turns[i]! : `${turns[i]!}\n<runtime-time>${fakeTime}</runtime-time>`

    if (history.length === 0) {
      history.push({ role: 'system', content: systemText })
    } else if (dynamicInSystemHeader) {
      // 反模式：每轮都在开头改时间，导致第 0 个 64-token block 哈希变化，整段历史缓存雪崩！
      history[0] = { role: 'system', content: systemText }
    }
    history.push({ role: 'user', content: userText })

    // 2. 分析本轮相对上一轮的缓存命中情况，并浅拷贝当前请求作为下一轮基准
    const res = analyzePrefixCache(prev, history, pricing)
    prev = history.map((m) => ({ ...m }))

    // 3. 模拟模型回复并追加到历史（下一轮将连同这段回复一起被纳入前缀）
    history.push({ role: 'assistant', content: `已完成：${turns[i]}。相关分析结论已记录。`.repeat(3) })

    // 4. 累加全周期统计并打印当前轮次表格行
    totalIn += res.totalInputTokens
    totalHit += res.cachedTokens
    totalCost += res.inputCostWithCache
    totalSaved += res.savedUsd

    console.log(
      `  ${i + 1}  | ${String(res.totalInputTokens).padStart(9)} | ${String(res.cachedTokens).padStart(9)} | ${(res.cacheHitRate * 100).toFixed(1).padStart(5)}% | \$${res.inputCostWithCache.toFixed(6)} | \$${totalSaved.toFixed(6)}`,
    )
  }

  console.log(`合计: 输入=${totalIn} | 命中=${totalHit} (${((totalHit / totalIn) * 100).toFixed(1)}%) | 总费用=\$${totalCost.toFixed(6)} | 省下=\$${totalSaved.toFixed(6)}`)
}

// 执行两组对照实验：预期方案 A 总命中率 0.0%，方案 B 显著节省输入费用
runScenario('❌ 方案 A（反模式：把动态时间写进 System Prompt 开头）', true)
runScenario('✅ 方案 B（正确姿势：静态 System 放最前，动态时间放末尾）', false)
