/**
 * LLM 训练实验室 CLI 入口
 * 用法：npx tsx stages/llm-training-lab/capstone/cli.ts --lab attention|pretrain|posttrain|grpo|all
 */

import {
  runAllLabs,
  runAttentionLab,
  runGrpoLab,
  runPosttrainLab,
  runPretrainLab,
} from './demo.ts'

function parseLabArg(argv: readonly string[]): string {
  const flagIndex = argv.indexOf('--lab')
  if (flagIndex >= 0 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1]!.toLowerCase()
  }
  const eqArg = argv.find((arg) => arg.startsWith('--lab='))
  if (eqArg) {
    return eqArg.slice('--lab='.length).toLowerCase()
  }
  return 'all'
}

const lab = parseLabArg(process.argv.slice(2))

switch (lab) {
  case 'attention':
    runAttentionLab()
    break
  case 'pretrain':
    runPretrainLab()
    break
  case 'posttrain':
    runPosttrainLab()
    break
  case 'grpo':
    runGrpoLab()
    break
  case 'all':
    runAllLabs()
    break
  default:
    console.error(`未知实验名称: "${lab}"。可选值: attention | pretrain | posttrain | grpo | all`)
    process.exitCode = 1
}
