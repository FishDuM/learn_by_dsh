/**
 * 示例 0-4：零 SDK 还原原生 Function Calling 两轮 HTTP 往返报文
 *
 * 运行：pnpm stage0:ex4
 *
 * 关键真相：
 * 大模型从来不会亲自运行你的代码！它只是输出一段结构化 JSON 请求“请你帮我执行某某函数”，
 * 真正反序列化参数、执行本地函数、并把结果连同完全匹配的 `tool_call_id` 回填给模型的，
 * 永远是你的宿主程序（Host / Agent）。本脚本逐帧打印这两轮 HTTP 报文。
 */

import type { ChatMessage } from '../capstone/types.ts'

/**
 * 本地真实工具函数：模型根本看不到这段实现代码，只看得到下面发给它的 JSON Schema 名片。
 *
 * @param args 经宿主反序列化后的调用参数
 * @returns 结构化天气数据对象
 */
function getWeather(args: { city: string; unit?: string }) {
  return { city: args.city, temperature: 19, unit: args.unit ?? 'celsius', condition: '多云转晴' }
}

// 1. 定义发送给大模型的工具说明书（JSON Schema）：
//    - `description` 告诉模型“什么时候该调用、什么时候别调用”；
//    - `enum` 与 `required` 用于约束合法参数空间，提高调用准确率。
const toolSchemas = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询指定城市的实时天气',
      parameters: {
        type: 'object',
        properties: {
          city: { type: 'string', description: '城市名称，例如 北京、上海' },
          unit: { type: 'string', enum: ['celsius', 'fahrenheit'], description: '温度单位' },
        },
        required: ['city'],
      },
    },
  },
]

// 2. Round 1 请求：同时发送用户问题与可用工具的 JSON Schema
const round1Messages: ChatMessage[] = [{ role: 'user', content: '帮我查一下杭州今天的天气，穿什么合适？' }]
console.log('=== Round 1 请求体（发给 LLM）===')
console.log(JSON.stringify({ model: 'deepseek-chat', messages: round1Messages, tools: toolSchemas }, null, 2))

// 3. 模拟 Round 1 模型响应：此时 `finish_reason` 为 `"tool_calls"`，
//    `content` 通常为 `null`，而 `arguments` 是原始 JSON 字符串而非对象（以兼容流式分块传输）
const simulatedModelToolCallMessage: ChatMessage = {
  role: 'assistant',
  content: null,
  tool_calls: [
    {
      id: 'call_wx_001',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"杭州","unit":"celsius"}' },
    },
  ],
}
console.log('\n=== Round 1 模型响应（finish_reason: "tool_calls"）===')
console.log(JSON.stringify(simulatedModelToolCallMessage, null, 2))

// 4. 宿主程序接管执行：解析 JSON 字符串参数并真正运行本地 `getWeather` 函数
const tc = simulatedModelToolCallMessage.tool_calls![0]!
const parsedArgs = JSON.parse(tc.function.arguments) as { city: string; unit?: string }
const toolOutput = getWeather(parsedArgs)

// 5. Round 2 请求：必须保留完整的 Round 1 上下文、`assistant.tool_calls`，
//    以及紧随其后的 `role: "tool"` 回填消息——且 `tool_call_id` 必须与 `tc.id` 精确配对，否则 API 报 HTTP 400！
const round2Messages: ChatMessage[] = [
  ...round1Messages,
  simulatedModelToolCallMessage,
  {
    role: 'tool',
    tool_call_id: tc.id,
    content: JSON.stringify(toolOutput),
  },
]
console.log('\n=== Round 2 请求体（注意 tool_call_id 强配对！）===')
console.log(JSON.stringify({ model: 'deepseek-chat', messages: round2Messages, tools: toolSchemas }, null, 2))

// 6. 模拟 Round 2 模型基于工具真实返回值生成的最终自然语言回复
console.log('\n=== Round 2 模型最终自然语言回答 ===')
console.log('杭州今天多云转晴，气温 19℃，体感舒适，建议穿长袖衬衫或薄外套。')
