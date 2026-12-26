# 0.4 从聊天到行动：JSON Schema、Structured Outputs 与 Function Calling

> **本讲目标**：放弃“在 Prompt 里求模型输出 JSON 再用正则抠”的脆弱写法，直接从 HTTP 协议拆解原生 Function Calling 的两轮往返、流式 `tool_calls` 碎片拼接、`tool_call_id` 强配对不变式，以及常见配对故障如何把下一次请求打成 HTTP 400。
>
> **配套实验**：`pnpm stage0:ex4`（源码位于 `stages/stage-00-llm-foundations/examples/04-raw-function-calling.ts`）

---

## 1. 先理清一个基本事实：模型不会执行你的代码

不少人第一次把 `getWeather` 注册给大模型时，下意识会以为模型在云端把天气查好再回复。实际上，大模型只是远程 GPU 上的一台文本预测机——它摸不到你的磁盘，连不上你的内网库，也跑不了一行 JavaScript。

所谓的 Function Calling（Tool Calling），是宿主程序（Host）和模型之间的一次**两轮 HTTP 接力**：

![阶段 0：原生 Function Calling 两轮 HTTP 往返与 tool_call_id 强配对](/images/stage0-function-calling.svg)

1. **Round 1 请求**：宿主把用户问题和可用工具的 JSON Schema（只发说明书，绝不发函数实现）发给模型；
2. **Round 1 响应**：模型决定需要借用外部工具，停止输出普通正文，返回 `finish_reason: "tool_calls"`，指明函数名和参数 JSON 字符串；
3. **本地执行**：宿主反序列化参数、做校验和权限检查，真正执行本地函数；
4. **Round 2 请求**：宿主把 Round 1 的历史、刚才的 `assistant.tool_calls` 消息，以及带有**精确匹配 `tool_call_id`** 的 `role: "tool"` 结果消息一起重发给模型；
5. **Round 2 响应**：模型读取工具返回值，组织自然语言回答。

---

## 2. 为什么不再用正则硬抠 JSON？

早期 ReAct 教程常见这种 Prompt 模板：

```text
// 过时的脆弱写法
Action: get_weather
Action Input: {"city": "杭州"}
```

然后靠正则 `text.match(/Action:\s*(.+)/)` 提取字段。在线上环境里，这套做法有几个很难根治的问题：

- 模型多吐一句客套话或包一层 Markdown 代码块，解析器就会失配；
- 参数里只要夹带未转义的双引号或多行代码，`JSON.parse` 直接报错；
- 难以干净地表达并行工具调用（同时查北京、上海、杭州）；
- 无法利用服务端针对原生工具调用做的专用训练和约束解码。

现在写生产 Agent，应该默认走原生 Function Calling + JSON Schema。

---

## 3. 逐字段看懂原生工具报文

### 3.1 Tool Schema 是给模型看的接口文档

```json
{
  "type": "function",
  "function": {
    "name": "get_weather",
    "description": "查询指定城市的实时天气。当用户询问某地气温、晴雨或穿衣建议时使用。",
    "parameters": {
      "type": "object",
      "properties": {
        "city": { "type": "string", "description": "城市名称，例如 北京、上海" },
        "unit": { "type": "string", "enum": ["celsius", "fahrenheit"], "description": "温度单位" }
      },
      "required": ["city"]
    }
  }
}
```

写 Schema 时有三个很实用的习惯：`description` 里同时交代“什么时候用、什么时候不用”；取值有限的字段尽量用 `enum`、`integer` 和 `required` 收窄合法空间；工具名和参数名保持自解释（`read_file({ path, startLine, maxLines })` 远胜 `rf({ p, s, l })`）。

### 3.2 为什么 `arguments` 是字符串而不是对象？

看看 Round 1 模型返回的结构：

```json
{
  "role": "assistant",
  "content": null,
  "tool_calls": [
    {
      "id": "call_wx_001",
      "type": "function",
      "function": {
        "name": "get_weather",
        "arguments": "{\"city\":\"杭州\",\"unit\":\"celsius\"}"
      }
    }
  ]
}
```

答案还是流式传输。SSE 里模型是一个 Token 一个 Token 往外吐参数的：

- Chunk 1：`{"index": 0, "id": "call_wx_001", "function": {"name": "get_weather", "arguments": "{\"ci"}}`
- Chunk 2：`{"index": 0, "function": {"arguments": "ty\":\"杭"}}`
- Chunk 3：`{"index": 0, "function": {"arguments": "州\"}"}}`

流还没结束时，参数根本不是一个合法 JSON 对象，只能按 `index` 分桶做字符串拼接。而且哪怕落到审计日志里（例如 `deepseek-harness` 的 `tool/call` 事件），也应该原样保留这个原始字符串——万一模型吐出坏 JSON，排查时能 100% 还原现场。

---

## 4. `tool_call_id` 强配对不变式与 4 种典型故障追踪

记住这条在后续章节会反复救命的不变式：

> **若某条 `assistant` 消息发出了 `N` 个 `tool_calls`（ID 为 `c1 ... cN`），紧随其后的 `role: "tool"` 消息必须恰好覆盖全部 `N` 个 ID，不多不少、无重复、无失配。**

下面用 4 个真实 Trace 看看一旦打破这条规则会发生什么：

| 故障场景 | 发往 API 的受损消息序列 | 服务端行为 | 正确修复姿势 |
| :--- | :--- | :--- | :--- |
| **用户中途按 Ctrl+C** | `[user, assistant(tool_calls:[c1, c2]), tool(c1)]`（缺 `c2`） | HTTP 400：未找到 `c2` 对应的 tool 响应 | 取消时为未派发的 `c2` 合成一条错误结果写回日志 |
| **ID 拼错或被重写** | `[user, assistant(tool_calls:[call_wx_001]), tool(call_wrong)]` | HTTP 400：孤立的 `tool_call_id` | 严禁手动重命名 ID；从原始 `tool/call` 事件读取并透传 |
| **并行调用里 1 个超时** | 查 3 个城市，上海超时后宿主直接 `throw` 没写回错误 | 下次继续会话时同样缺 1 条响应 | 捕获单工具错误，包装为 `{ error: "timeout" }` 以 `role: "tool"` 正常回填 |
| **上下文压缩拆散配对** | 截断线恰好落在 `assistant(tool_calls:[c1])` 和 `tool(c1)` 之间 | 保留了孤儿 `tool(c1)`，下一轮 HTTP 400 | 压缩前先检查配对是否闭合，只在成对边界外下刀 |

在后续阶段（工具流水线与上下文压缩）中，这几条防护都会做成内建机制：未派发的调用被取消时合成 `ABORTED_BEFORE_DISPATCH`；步骤异常关闭前补齐 `TOOL_OUTCOME_UNKNOWN` 或 `TOOL_NOT_STARTED`；压缩器必须先确认 `toolPairingBalancedBefore(session, seq)` 为真；而 `projectToolSchema()` 用白名单只把 `name`、`description`、`parameters` 投影给模型，避免宿主的 `timeoutMs`、`execute` 等内部字段泄漏到报文中。

---

## 5. 动手实验与思考题

运行本讲实验脚本，观察完整的两轮 HTTP JSON 报文：

```bash
pnpm stage0:ex4
```

**思考题：**
1. 如果在 Round 2 里把 `tool_call_id: "call_wx_001"` 改成 `"call_wrong"`，真实 DeepSeek / OpenAI 兼容端点会返回什么状态码和报错信息？
2. 并行 3 个工具调用里有 1 个超时，为什么更推荐把超时信息作为 `role: "tool"` 返回给模型，而不是直接抛异常终止整个 Agent？
3. 在流式接收多个并行 `tool_calls` 时，解析器靠哪个字段把碎片归到正确的工具调用槽位里？（提示：看 `tc.index`。）

---

<!-- BEGIN FULL-SOURCE:stage0-ex4 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 0-4：原生 Function Calling 两轮 HTTP 往返报文演示

完整文件：`stages/stage-00-llm-foundations/examples/04-raw-function-calling.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage0-ex4 -->

---

## 6. 前沿拓展与延伸阅读

1. **Constrained Decoding（语法约束解码 / Structured Outputs）**：现代推理引擎在 Decode 每一步会用有限状态机（FSM / CFG）跟踪已生成的 JSON 前缀，把所有会导致语法不合法的 Token 概率掩码为 $-\infty$（0%），从解码层面保证输出符合指定的 JSON Schema。
2. **前瞻预览：PTC（Programmatic Tool Calling，程序化工具调用）**：在传统 Function Calling 里，让 Agent 读取 20 个文件再统计总行数，模型要来回走 20 轮 HTTP 请求。`deepseek-harness`（见 `docs/subsystems/ptc-runtime.zh.md`）引入了 PTC 模式：模型直接生成一小段 TypeScript 代码，在本地沙箱里循环调完 20 个工具，只把最终聚合结果返给模型。阶段 6 会专门拆解它的安全边界和实现。
3. **下一讲实战**：阶段 0 大作业 [0.5 从零手敲 `dsh-chat-cli`](/stages/stage-00/05-capstone-dsh-chat-cli)。
