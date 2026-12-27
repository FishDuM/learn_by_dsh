/**
 * 示例 4-1：defineTool 参数 Schema DSL、自动校验与白名单投影
 *
 * 运行：pnpm stage4:ex1
 * 预期观察：
 * 1. projectToolSchema() 输出中只包含 name/description/parameters，宿主字段被彻底剥离；
 * 2. 合法参数通过 validateToolArgs() 并原样返回；
 * 3. 缺必填字段与 enum 越界均返回结构化 { ok: false, error }，而非抛出未捕获异常。
 */

import { defineTool, projectToolSchema, validateToolArgs } from '../capstone/tool-pipeline.ts'

// 1. 使用 defineTool 声明一个同时包含面向模型元信息与宿主内部配置（isConcurrencySafe/timeoutMs）的工具
const weatherTool = defineTool<{ city: string; unit?: string }>({
  name: 'get_weather',
  description: '查询指定城市的实时天气',
  parameters: {
    city: { type: 'string', description: '城市名称，例如 北京', required: true },
    unit: { type: 'string', description: '温度单位', enum: ['celsius', 'fahrenheit'] },
  },
  // 以下两个字段仅用于宿主调度与超时保护，绝不应出现在发往模型的请求体中
  isConcurrencySafe: true,
  timeoutMs: 3000,
  async execute(args) {
    return { city: args.city, temp: 22, unit: args.unit ?? 'celsius', condition: '晴' }
  },
})

// 2. 实验一：验证白名单投影结果，确认宿主内部字段均被安全隔离
console.log('=== 1. 投影给大模型的 ToolSchema（注意 timeoutMs/isConcurrencySafe/execute 均被安全剥离）===')
console.log(JSON.stringify(projectToolSchema(weatherTool), null, 2))

// 3. 实验二：验证符合 Schema 的参数顺利通过运行时校验
console.log('\n=== 2. 合法参数校验 ===')
console.log(validateToolArgs(weatherTool, { city: '上海', unit: 'celsius' }))

// 4. 实验三：验证两类典型模型犯错场景（漏传必填字段 / 发明枚举外取值）被精准转化成错误消息
console.log('\n=== 3. 非法参数校验（缺少必填字段 / 枚举越界）===')
console.log(validateToolArgs(weatherTool, { unit: 'celsius' }))
console.log(validateToolArgs(weatherTool, { city: '上海', unit: 'kelvin' }))
