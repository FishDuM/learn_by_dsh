# 4.1 声明式 Tool Schema DSL、严格参数校验与白名单投影

> **本讲目标**：弄清为什么不能把一个裸 JavaScript 函数直接暴露给大模型。读完本讲，你将掌握 `defineTool` 声明式契约、`projectToolSchema()` 显式白名单防泄漏原则、`validateToolArgs()` 如何把模型传错的参数转化为结构化 `INVALID_ARGS` 错误回传自愈，以及 `projectContent` 与 `finalizeContent` 两段式内容钩子的职责边界。
>
> **配套实验**：`pnpm stage4:ex1`

> **前情衔接与新生直觉**：在阶段 3 里，你的程序已经能稳稳地和大模型流式对话、在网络抖动时自动重试了——但它还只是个“只能动口、不能动手”的顾问。阶段 4 要给它接上真正能读写文件、跑命令的“双手”。不过，一旦程序能碰你的磁盘，第一步就得学会看住门：模型吐出来的参数可能拼错、路径可能偷偷指到项目外面。如果对相对路径、符号链接和文件权限还有点陌生，可以先翻一眼 [新生起步 1：终端、文件系统与操作系统进程](/guide/freshman-camp/01-terminal-files-and-processes)，再往下看就会特别顺畅。

---

## 1. 一次线上崩溃：裸 `JSON.parse(args)` 为什么挡不住模型输出

某次值班时，一个刚接入天气查询工具的 Agent 在生产环境突然进程退出。翻日志发现，大模型在长对话的第 18 轮吐出了一段看似正常的调用：

```json
{ "city": "上海", "unit": "kelvin" }
```

工具函数假设 `unit` 一定是 `'celsius' | 'fahrenheit'`，没有做运行时校验；更早一天，另一个工具因为模型返回了半截未闭合的 JSON 字符串，直接在 `JSON.parse(call.arguments)` 处抛出未捕获的 `SyntaxError`，整轮会话当场中断。

`tool_calls[i].function.arguments` 本质上只是模型**逐 Token 预测出来的文本**，不是经过类型检查的 RPC 载荷。哪怕是目前能力很强的模型，在长上下文、多工具或嵌套对象场景下，仍会稳定复现 5 类错误：

1. **漏传必填字段**：Schema 标明 `city` 必填，模型只传了 `{ "unit": "celsius" }`；
2. **类型错位**：要求 `integer` 却传了 `1.5` 或字符串 `"3"`；
3. **枚举越界**：要求 `enum: ['celsius', 'fahrenheit']` 却自创了 `"kelvin"`；
4. **JSON 语法损坏**：引号未闭合或末尾多出逗号，直接 `JSON.parse()` 抛 `SyntaxError`；
5. **内部字段泄漏**：如果粗暴把整份 `ToolDefinition` 对象序列化后发给模型，宿主私有的 `timeoutMs`、`isConcurrencySafe`、`execute`、甚至未来新增的安全配置都会进入请求体。

处理工具边界的基本原则很简单：**把大模型当成不可信的外部 API 调用方**。发出去的每一份 Schema 都经由白名单投影，收回来的每一份参数都经过运行时校验。

---

## 2. 拆解 `ToolDefinition` 与 `projectToolSchema()` 白名单投影

打开 `stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts`，可以看到工具定义同时承载了两类字段：

```ts
/**
 * 完整的工具定义契约：同时承载“面向模型的元数据”与“仅宿主可见的执行与调度配置”。
 */
export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  /** 面向模型：工具唯一名称 */
  readonly name: string
  /** 面向模型：何时调用此工具的语义描述 */
  readonly description: string
  /** 面向模型：参数结构约束（会被投影为 JSON Schema） */
  readonly parameters: ParameterSchemaSpec
  /** 仅宿主可见：是否允许与同批次的其他并发安全工具并行执行（默认 false，保守串行） */
  readonly isConcurrencySafe?: boolean
  /** 仅宿主可见：协作式超时时间（毫秒） */
  readonly timeoutMs?: number
  /** 仅宿主可见：真正的执行函数体 */
  execute(args: TArgs, exec: ToolRunContext): Promise<unknown>
  /** 仅宿主可见：把结构化返回值渲染为给模型看的内容块 */
  renderResult?(value: unknown): ContentBlock[]
}
```

### 用显式白名单投影替代黑名单剔除

写过配置序列化的人都知道，黑名单最容易在半年后出事——只要有同事给 `ToolDefinition` 加了一个 `costLimit`、`sandboxProfile` 或内部标签字段，又忘了同步更新解构黑名单，这个字段就会静默泄漏到模型请求里。

```ts
// 危险的黑名单做法：未来新增任何私有字段都会直接泄漏给模型
const { execute, timeoutMs, ...rest } = def

// 安全的白名单投影（对应 deepseek-harness 的 projectToolSchema()）：
export function projectToolSchema(def: ToolDefinition): ToolSchema {
  const properties: Record<string, Record<string, unknown>> = {}
  const required: string[] = []

  // 1. 逐个参数仅复制面向模型的白名单属性（type / description / enum）
  for (const [key, spec] of Object.entries(def.parameters)) {
    properties[key] = {
      type: spec.type,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.enum ? { enum: [...spec.enum] } : {}),
    }
    // 2. 单独汇总 required: true 的字段名列表
    if (spec.required) {
      required.push(key)
    }
  }

  // 3. 返回结果只包含 name / description / parameters，隔离宿主私有字段
  return {
    name: def.name,
    description: def.description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  }
}
```

白名单投影的代价是每次给模型协议新增字段（例如 `examples` 或 `default`）时都要显式修改 `projectToolSchema()`，换来的确定性是：**无论宿主侧在 `ToolDefinition` 上挂多少内部元数据，发给模型的永远只有 `name`、`description` 和 `parameters` 三个字段**。

---

## 3. 运行时参数校验与结构化自愈反馈

`validateToolArgs(def, rawArgs)` 逐项检查每一类非法输入：
- 不是普通对象（例如传了 `null` 或数组 `[]`）→ 返回 `"工具参数必须是一个 JSON 对象"`；
- 缺少 `required: true` 字段 → `"缺少必填参数 \"city\""`；
- 区分 `number` 与 `integer` → 校验 `Number.isInteger(val)`，拒绝 `1.5`；
- 校验 `enum` 白名单 → `"参数 \"unit\" 的值 \"kelvin\" 不在允许列表 [celsius, fahrenheit] 中"`。

### 参数校验失败不能 `throw` 中断整个 Agent

在 `ToolRegistry.executeSingle()` 里，无论遇到 `INVALID_JSON_ARGS`、`INVALID_ARGS` 还是 `TOOL_NOT_FOUND`，我们都不让异常冒出循环，而是包装成一条标准的 **`tool/result` 错误消息（`isError: true`）** 回传给模型：

```text
[错误 INVALID_ARGS] 参数 "unit" 的值 "kelvin" 不在允许列表 [celsius, fahrenheit] 中
```

这样做有一个很实际的工程权衡：它把“参数错误”变成了模型可以消费的观测信号。下一轮模型看到具体的字段名和合法枚举值，通常会直接修正参数重新发起 `get_weather({ city: "上海", unit: "celsius" })`。但反过来也要注意，错误文案不能把宿主堆栈、绝对路径或内部密钥带进去，否则等于给模型和潜在的提示词注入开了信息泄漏口。

---

## 4. 写面向模型的工具说明书的 4 条经验

1. **写清“什么时候用”比写“代码怎么实现”更有用**：模型选错工具，多数时候是因为 `description` 没有划清与其他相似工具的边界；
2. **默认 `isConcurrencySafe: false`**：不确定某个工具是否无副作用时，宁可保守串行，也不要为了省几十毫秒引入竞态；
3. **参数尽量扁平**：3 个含义明确的顶层参数，比 4 层嵌套对象更容易被模型一次传对；
4. **给 `timeoutMs` 设合理上限**：防止一个卡住的外部请求拖死整轮批次调度。

---

## 5. 双向 Schema 与两段式内容钩子：`projectContent` 与 `finalizeContent`

在完整的工具执行管线设计中，定义与输出契约还会进一步细化为四层约束：

- **输入与输出双向 Schema**：不仅校验输入参数，还要求工具声明 `output.schema`；返回值不符合契约时会抛出 `ToolOutputError`。
- **编译期推导**：使用 TypeScript 高级类型 `InferArgs<P>` 与 `InferValue<S>`（最多推导 16 层容器深度，避免耗尽编译器实例化栈），做到写一份 Schema 同时获得编译期类型提示与运行时校验。
- **严禁泄漏的宿主字段清单**：`output`、`execute`、`projectContent`、`finalizeContent`、`timeoutMs`、`guidance`、`isConcurrencySafe`、`presentCall`、`presentResult` 都只存在于宿主侧。
- **两段式内容钩子 `projectContent` 与 `finalizeContent`**：
  - `projectContent` 位于 `tools/execute`（或拒绝分支）之后、`tools/post-execute` **之前**，负责把工具执行产生的结构化结果或拒绝原因安装成准备好的文本和图片内容；
  - 经过 `tools/post-execute` 后，流水线会对候选结果做**无损 JSON 快照（normalization）**，如果快照失败会直接转成 `isError`；
  - `finalizeContent` 则位于规范化**之后**、`tools/result` **之前**，并且是随快照固定的可见定义上的回调。它必须强制执行**同步且仅限内容（content-only）的不变式**——它不能做异步 I/O，不能把失败改回成功，也不能篡改结果元信息，只允许做最后一道内容层面的确定性规整（比如兜底清理非法内容块或统一空文本表示）。

把这两步拆开的好处很清晰：`tools/post-execute` 插件可以自由改写、截断或溢写结果，但最后依然有一道不可绕过的同步闸门兜底模型真正看到的内容形状。

---

## 6. 动手实验与思考题

运行本讲实验脚本，观察白名单投影的输出和参数校验的错误信息：

```bash
pnpm stage4:ex1
```

**思考题：**
1. 在 Agent 场景下，参数校验采用 `additionalProperties: true`（允许额外未知字段）和 `additionalProperties: false`（严格拒绝未知字段）各有什么利弊？如果某工具处于快速演进期，你会选哪种？
2. 为什么我们在调用 `validateToolArgs()` 之前必须先做 `JSON.parse(call.arguments || '{}')` 并捕获 `SyntaxError`？如果上游把 `arguments` 传成空字符串 `""`，回退为 `{}` 会不会掩盖某些缺陷？
3. 假设模型把不存在的工具名 `"readFile"`（驼峰）当成了 `"read_file"`（下划线）发起调用，返回什么样的错误信息既有助于它下轮自我纠正，又不会把当前作用域禁止它看到的隐藏工具名泄漏出去？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-04-tool-pipeline/examples/01-define-tool-and-validation.ts` 实验脚本，可以直接运行并对照修改。

<!-- BEGIN FULL-SOURCE:stage4-ex1 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 4-1：defineTool 参数 Schema 与白名单投影

完整文件：`stages/stage-04-tool-pipeline/examples/01-define-tool-and-validation.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage4-ex1 -->

---

## 8. 2026 前沿拓展实验室

1. **Tool Search / 按需延迟加载（Deferred Tool Loading）**：当你的 Agent 接了 200 个 MCP 工具时，光把 200 份 Tool Schema 塞进 System 前缀就要吃掉 **30,000+ Token**！2026 年的 `deepseek-harness` 与主流框架引入了 **`deferLoading`**：初始只暴露一个轻量搜索工具，模型按需动态发现并加载当前任务需要的工具定义，极大节省 Token 并显著提升工具选择准确率！
2. **动手挑战**：为 `validateToolArgs()` 增加 `min` / `max` 数值范围校验与 `additionalProperties: false` 未知字段检测，并给 `tool-pipeline.test.ts` 补一条测试用例。
3. **下一讲预告**：**[4.2 六步受守卫执行流水线：Waterfall 策略、交互审批与单调安全守卫](/stages/stage-04/02-six-stage-guarded-pipeline)**！
