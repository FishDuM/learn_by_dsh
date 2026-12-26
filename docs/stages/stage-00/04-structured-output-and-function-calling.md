# 0.4 从聊天到行动：JSON Schema、Structured Outputs 与 Function Calling

> **本讲目标**：彻底告别过时的“在 Prompt 里求模型输出 JSON 再用正则硬抠”的脆弱写法！这一讲我们将从协议底层拆解 **原生 Function Calling** 的两轮 HTTP 往返、`tool_calls` 流式碎片拼接、`tool_call_id` 强配对铁律，以及 2026 前沿的 **Structured Outputs（约束解码）** 与 **PTC（程序化工具调用）**。
>
> **配套实验**：`pnpm stage0:ex4`（源码位于 `stages/stage-00-llm-foundations/examples/04-raw-function-calling.ts`）

---

## 1. 先打破第二个最大误解：大模型从来不会亲自运行你的代码！

刚接触 Agent 的新手常常以为：“我把 `getWeather` 注册给大模型，模型就会在云端把天气查好告诉我。”

**完全不是！**

大模型本质上只是一个在远程 GPU 集群上运行的函数——它**既摸不到你的本地硬盘，也连不上你的内网数据库，更无法执行一行 JavaScript**。所谓的“工具调用（Tool Calling / Function Calling）”，其实是宿主程序（Host）和模型之间玩的一场**结构化接力协议**：

![阶段 0：原生 Function Calling 两轮 HTTP 往返与 tool_call_id 强配对](/images/stage0-function-calling.svg)

整场接力一共分 **5 步、2 次 HTTP 请求**：
1. **Round 1 请求**：宿主把用户问题 + 可用工具的 **JSON Schema 说明书**（注意：只发说明书，绝不发函数实现代码！）一起发给模型；
2. **Round 1 响应**：模型决定需要借用外部工具，于是**停止生成普通聊天文本**，输出一条带 `finish_reason: "tool_calls"` 的特殊消息，里面写明“请帮我调用 `get_weather`，参数是 `'{"city":"杭州","unit":"celsius"}'`”；
3. **本地执行**：**你的宿主程序**反序列化参数、做校验、做权限审批、然后真正运行本地的 `getWeather(...)` 函数；
4. **Round 2 请求**：宿主把 Round 1 的完整对话、模型刚才的 `assistant.tool_calls` 消息、以及一条全新的 **`role: "tool"`**（带精确匹配的 `tool_call_id`！）一起再次发给模型；
5. **Round 2 响应**：模型看到工具返回的真实数据后，组织出最终自然语言答案回复给用户。

---

## 2. 为什么 2026 年绝不能再写“正则抠 JSON”？

2023 年早期的老式 Agent 教程（如早期 ReAct Prompt 模板）常常这样教：

```text
// ❌ 过时的脆弱写法（老式 Prompt Hacking）
请在需要调用工具时严格输出如下格式：
Action: get_weather
Action Input: {"city": "杭州"}
```

然后用正则表达式 `text.match(/Action:\s*(.+)/)` 去抠。这种老套路在生产环境有 4 个致命硬伤：
1. 模型偶尔会在前面多加一句“好的，我来帮你查一下：”，或者后面多加一对 Markdown 反引号 ```` ```json ````，正则直接解析崩溃；
2. 一旦参数里嵌套了多行代码字符串或未转义的双引号，`JSON.parse` 当场爆炸；
3. 无法天然支持**并行调用多个工具**（一次请求同时查北京、上海、杭州天气）；
4. 无法享受模型服务端针对 **Function Calling 专用微调 + 语法约束解码（Constrained Decoding）** 带来的高可靠性。

**在 2026 年，请无条件优先使用原生 Function Calling + JSON Schema。**

---

## 3. 逐字段拆解原生 HTTP 工具报文

运行 `pnpm stage0:ex4`，你会看到完整且干净的两轮 JSON 报文。我们挑出最容易出错的 4 个字段重点解剖：

### 3.1 工具定义 Schema（你给模型看的名片）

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

**写好 Tool Schema 的 3 条实战黄金法则（Prompt Engineering 的新主战场）：**
1. **`description` 就是给模型看的 API 文档**：不仅要写“它做什么”，更要写清楚**“什么时候用、什么时候不要用”**；
2. **尽可能用 `enum`、`integer`、`required` 缩小合法空间**：如果只有 4 个合法运算符，用 `enum: ['add', 'sub', 'mul', 'div']` 远比写一段“请传 add/sub/mul/div 之一”可靠得多；
3. **工具名与参数名要自解释、无歧义**：`read_file({ path, startLine, maxLines })` 永远比 `rf({ p, s, l })` 准确度高出一个量级。

### 3.2 模型响应的 `arguments` 为什么是**字符串**而不是对象？

看看 Round 1 响应：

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

很多初学者第一次看到这里会疑惑：“为什么 `arguments` 是一个转义的 JSON 字符串，而不是直接给一个对象？”

答案还是 **SSE 流式传输**！在流式模式下，模型是**一个 Token 一个 Token** 生成参数的：
- Chunk 1: `{"index": 0, "id": "call_wx_001", "function": {"name": "get_weather", "arguments": "{\"ci"}}`
- Chunk 2: `{"index": 0, "function": {"arguments": "ty\":\"杭"}}`
- Chunk 3: `{"index": 0, "function": {"arguments": "州\"}"}}`

在流结束之前，`arguments` 根本不是一个合法的 JSON 对象，没法用对象结构增量传输，只能作为字符串碎片逐段拼接！**并且即使在非流式或最终落盘日志中（例如 `deepseek-harness` 的 `tool/call` 事件），依然会原样保存这个原始 JSON 字符串**——这样万一模型真的吐出坏 JSON，你的审计日志也能 100% 无损还原“案发现场”。

### 3.3 铁律：`tool_call_id` 强配对不变式

请把这条铁律刻在脑海里（它会在阶段 4 取消恢复、阶段 5 循环和阶段 7 安全压缩里反复救你的命！）：

> **如果某条 `assistant` 消息发出了 3 个 `tool_calls`（`id` 为 `c1`, `c2`, `c3`），那么在紧随其后的消息序列中，必须恰好存在 3 条 `role: "tool"` 的响应消息，其 `tool_call_id` 分别等于 `c1`, `c2`, `c3`！**

只要缺了 1 个（例如用户中途按了 Ctrl+C、或者写文件工具崩了忘了回传错误、或者上下文压缩不小心把 `assistant` 和 `tool` 拆开了），下一次发给大模型的请求就会立刻被服务端拒绝，报 **HTTP 400 Bad Request**！

这就是为什么在 `deepseek-harness` 中：
- 取消未派发的工具调用也要合成一条 `ABORTED_BEFORE_DISPATCH` 错误结果写回日志；
- 步骤失败关闭前要为遗留调用补齐 `TOOL_OUTCOME_UNKNOWN` 或 `TOOL_NOT_STARTED`；
- 上下文压缩必须先运行 `toolPairingBalancedBefore(session, seq)` 确认不会拆散配对！

---

## 4. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/subsystems/tools.zh.md`，你会发现 `dsh` 在原生 Function Calling 之上多做了非常漂亮的一层工程防护：
- `defineTool` 统一了参数 Schema、运行时校验、返回值 Schema 和 UI 展示投影；
- **`projectToolSchema()`** 通过严格白名单只提取 `name`、`description`、`parameters` 发给模型，绝不让宿主的 `timeoutMs`、`execute` 回调等内部属性泄漏到协议报文中！
- 工具调用记录为 `tool/call`（纯日志事件，保存原始字符串参数），工具返回记录为 `tool/result`（Surface 消息事件，进入模型派生历史）。

---

## 5. 动手实验与思考题

运行本讲实验脚本：

```bash
pnpm stage0:ex4
```

**思考题：**
1. 如果在 Round 2 请求中，你把 `tool_call_id: "call_wx_001"` 改成了 `"call_wrong"`，真实 DeepSeek / OpenAI API 会返回什么？
2. 当模型一次性返回 3 个并行 `tool_calls`（分别查北京、上海、杭州），但其中查询“上海”的接口超时报错了，宿主应该直接抛异常中断整个 Agent，还是把超时错误包装成 `"error: timeout"` 作为 `role: "tool"` 塞回给模型？为什么？
3. 在流式接收 `tool_calls` 时，如何区分哪些碎片属于第 1 个工具调用、哪些属于第 2 个工具调用？（提示：关注 `tc.index`！）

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

## 6. 2026 前沿拓展实验室

1. **Constrained Decoding（语法约束解码 / Structured Outputs）**：现代推理引擎在 Decode 每一步会用有限状态机（FSM / CFG）扫描当前已生成的 JSON 字符串，直接把所有“会导致语法不合法”的 Token 概率强行掩码为 $-\infty$（0% 概率）——从数学上保证输出 100% 符合你指定的 JSON Schema！
2. **前瞻预览：PTC（Programmatic Tool Calling，程序化工具调用）**：在传统 Function Calling 中，如果你想让 Agent 读取 20 个文件再统计总行数，模型需要来回 **20 轮 HTTP 请求**，极其缓慢且浪费 Token！在 2026 年的 `deepseek-harness`（见 `docs/subsystems/ptc-runtime.zh.md`）中，引入了 **PTC 模式**：模型直接写一小段沙箱 TypeScript 代码（`for (const f of files) { const c = await fs.read(f); ... }`），在本地安全沙箱里一次循环调完 20 个工具，只把最终聚合数字返给模型！——**10 轮变 1 轮，我们会在阶段 6 深度拆解！**
3. **下一讲实战**：阶段 0 的压轴大作业 **[0.5 从零手敲『dsh-chat-cli：DeepSeek 流式终端助手 + KV-Cache 成本分析器』](/stages/stage-00/05-capstone-dsh-chat-cli)**！
