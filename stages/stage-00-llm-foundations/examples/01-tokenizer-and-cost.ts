/**
 * 示例 0-1：Token 分词密度、上下文窗口占用与费用估算
 *
 * 运行：pnpm stage0:ex1
 *
 * 实验目的：
 * 1. 观察英文散文、中文说明、TypeScript 代码、格式化 JSON 的“字符/Token”比率差异，
 *    破除“直接用 text.length / 4 估算预算”的新手误区；
 * 2. 直观建立“上下文窗口（128K）是有限且按轮全量重传的昂贵工作台 RAM”的直觉。
 */

import { computeOutputCost, estimateTokens, getPricing, renderContextBar } from '../capstone/cost-analyzer.ts'

// 1. 构造 4 类典型 Agent 输入文本，用于横向比较 BPE 分词器的切分密度
const samples = [
  // 高频英文词汇合并效率最高，通常接近 4 字符/token
  { label: '英文散文', text: 'Large language models predict one token at a time using autoregressive decoding.' },
  // 常见汉字平均约 0.65 token/字，因此“字符/token”明显低于英文
  { label: '中文说明', text: '大语言模型通过自回归解码机制，每次基于完整上下文预测下一个 Token。' },
  // 代码中含有大量括号、冒号、分号与等号，密集符号会拉高 Token 消耗
  {
    label: 'TypeScript 代码',
    text: `export function add(a: number, b: number): number { return a + b; }`,
  },
  // 格式化 JSON 叠加缩进、引号、逗号与花括号，实际 Token 往往远超肉眼直觉
  {
    label: '工具返回的 JSON',
    text: JSON.stringify({ status: 'ok', items: [{ id: 1, name: 'README.md' }, { id: 2, name: 'package.json' }] }, null, 2),
  },
]

// 2. 实验一：打印每类样本的字符数、估算 Token 与密度指标（值越小代表单位字符越贵）
console.log('=== 1. 不同文本类型的 Token 估算对比 ===\n')
for (const s of samples) {
  const tokens = estimateTokens(s.text)
  const charsPerToken = (s.text.length / tokens).toFixed(2)
  console.log(`  [${s.label}] 字符数=${s.text.length} | 估算 Token=${tokens} | 平均 ${charsPerToken} 字符/token`)
}

// 3. 实验二：模拟 Agent 不断读文件使上下文膨胀到 1.5K -> 16K -> 64K -> 112K，
//    输出同时包含 128K 窗口占用条与“无前缀缓存”时的单轮成本（假设每轮输出 1,200 tokens）
console.log('\n=== 2. 128K 上下文窗口占用可视化（模拟 Agent 不断读文件）===')
const pricing = getPricing('deepseek-chat')
for (const used of [1_500, 16_000, 64_000, 112_000]) {
  // 无缓存时每一轮都要为全部历史输入按 Cache Miss 单价买单
  const inputCost = (used / 1_000_000) * pricing.inputMissPerMillion
  // 输出单价显著高于输入（Decode 阶段受显存带宽瓶颈限制）
  const outputCost = computeOutputCost(1_200, pricing)
  console.log(
    `  ${String(used).padStart(7)} tokens ${renderContextBar(used, pricing.contextWindow)} | 单轮无缓存≈\$${(inputCost + outputCost).toFixed(5)}`,
  )
}
