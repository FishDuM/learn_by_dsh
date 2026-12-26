# 4.1 声明式 Tool Schema DSL、严格参数校验与白名单投影

> **本讲目标**：彻底理解为什么不能把一个裸 JavaScript 函数直接塞给大模型。读完本讲，你将掌握 `defineTool` 声明式契约、`projectToolSchema()` 显式白名单防泄漏原则，以及 `validateToolArgs()` 如何把“模型乱传参数”优雅转化成结构化 `INVALID_ARGS` 错误回传自愈，而不是让整个 Agent 当场崩溃！
>
> **配套实验**：`pnpm stage4:ex1`

---

## 1. 为什么直接执行模型吐出的 `JSON.parse(args)` 极其危险？

在阶段 0 我们看到，大模型返回的 `tool_calls[i].function.arguments` 只是一段**它自己预测出来的原始 JSON 字符串**。即使是最顶尖的 2026 模型，在长上下文、多工具或复杂嵌套参数下也难免犯这 5 类错误：
1. **漏传必填字段**：Schema 要求 `city` 必填，模型却只传了 `{ "unit": "celsius" }`；
2. **类型错位**：要求 `integer` 却传了 `1.5` 或字符串 `"3"`；
3. **枚举越界**：要求 `enum: ['celsius', 'fahrenheit']` 却自创了 `"kelvin"`；
4. **JSON 语法损坏**：半截引号未闭合或多余逗号，直接 `JSON.parse()` 抛 `SyntaxError`；
5. **内部字段泄漏**：如果粗暴把整份 `ToolDefinition` 对象 `JSON.stringify` 发给模型，连宿主的 `timeoutMs`、`isConcurrencySafe`、`execute` 回调等敏感元信息都会被塞进请求体！

**工程铁律：永远把大模型当作“不可信的外部 API 调用方”！** 每一份发出去的 Schema 必须经由白名单投影，每一份收回来的参数必须经过严格运行时校验！

---

## 2. 拆解 `ToolDefinition` 与 `projectToolSchema()` 白名单投影

打开 `stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts`，看清工具的两张面孔：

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
  /** 仅宿主可见：是否允许与同批次的其他并发安全工具并行执行（默认 false，保守串行！） */
  readonly isConcurrencySafe?: boolean
  /** 仅宿主可见：协作式超时时间（毫秒） */
  readonly timeoutMs?: number
  /** 仅宿主可见：真正的执行函数体 */
  execute(args: TArgs, exec: ToolRunContext): Promise<unknown>
  /** 仅宿主可见：把结构化返回值渲染为给模型看的内容块 */
  renderResult?(value: unknown): ContentBlock[]
}
```

### 绝不使用“黑名单剔除”，而要使用“显式白名单投影”！

```ts
// ❌ 危险的黑名单做法：未来只要有人给 ToolDefinition 加一个 secretKey 或 costLimit 字段，就会直接泄漏给模型！
const { execute, timeoutMs, ...rest } = def

// ✅ 安全的白名单投影（见 deepseek-harness 的 projectToolSchema()）：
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

  // 3. 返回结果只包含 name / description / parameters，彻底隔离宿主私有字段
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

这个白名单设计保证了：无论将来宿主在 `ToolDefinition` 上扩展多少内部调度元数据、UI 渲染函数、安全标签或沙箱配置，**面向模型的 `ToolSchema` 永远只有极其纯净的 `name`、`description`、`parameters` 三个字段！**

---

## 3. 运行时参数校验与“自愈错误反馈”艺术

看看 `validateToolArgs(def, rawArgs)` 如何把每一类非法输入精准拦下来：
- 不是普通对象（例如传了 `null` 或数组 `[]`）→ 返回清晰错误 `"工具参数必须是一个 JSON 对象"`；
- 缺少 `required: true` 字段 → `"缺少必填参数 \"city\""`；
- 区分 `number` 与 `integer` → 校验 `Number.isInteger(val)`，拒绝 `1.5`！
- 校验 `enum` 白名单 → `"参数 \"unit\" 的值 \"kelvin\" 不在允许列表 [celsius, fahrenheit] 中"`！

### 关键认知：参数校验失败绝不能 `throw` 搞崩整个 Agent！

在 `ToolRegistry.executeSingle()` 里，无论遇到 `INVALID_JSON_ARGS`、`INVALID_ARGS` 还是 `TOOL_NOT_FOUND`，我们都把它包装成一条标准的 **`tool/result` 错误消息（`isError: true`）** 发回给大模型：

```text
[错误 INVALID_ARGS] 参数 "unit" 的值 "kelvin" 不在允许列表 [celsius, fahrenheit] 中
```

**神奇的事情发生了**：大模型在下一轮（Step 2）看到这条极其清晰的错误提示后，会立刻自己道歉并纠正参数重新发起 `get_weather({ city: "上海", unit: "celsius" })`——**一次优雅的自愈，用户甚至毫无感知！**

---

## 4. 写好面向大模型的工具说明书的 4 条黄金法则

1. **描述“何时使用”比“代码怎么实现”更重要**：模型选错工具 80% 是因为 `description` 太含糊；
2. **默认 `isConcurrencySafe: false`（保守安全）**：只有确认工具是纯只读、无共享可变状态副作用时，才显式声明 `true`；
3. **参数扁平胜过深层嵌套**：3 个清晰顶层参数远比 4 层嵌套对象更容易一次传对；
4. **给 `timeoutMs` 设合理上限**：防止某个网络或搜索工具永远卡死整轮 Agent。

---

## 5. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/subsystems/tools.zh.md` 与 `packages/core/tools/src/schema.ts`：
- 官方不仅对**输入参数**做严格 Schema 校验，甚至对工具自己的**规范输出**也要求强制声明 `output.schema`（返回值不合规抛出 `ToolOutputError`）；
- 官方用 TypeScript 高级类型 `InferArgs<P>` 与 `InferValue<S>`（最多精确推导 16 层容器深度，防止耗尽 TS 编译器实例化栈！）实现了“写一份 Schema 同时获得编译期类型推导与运行时校验”！
- 明确列出禁止泄漏到模型协议的宿主字段：`output` / `execute` / `projectContent` / `finalizeContent` / `timeoutMs` / `guidance` / `isConcurrencySafe` / `presentCall` / `presentResult`。

---

## 6. 动手实验与思考题

运行本讲实验脚本，亲眼查看白名单剥离效果与参数校验输出：

```bash
pnpm stage4:ex1
```

**思考题：**
1. 如果某个工具的参数允许传任意额外字段（`additionalProperties: true`） vs 严格拒绝未知字段（`additionalProperties: false`），在 Agent 场景下各有什么利弊？
2. 为什么我们在 `validateToolArgs()` 之前必须先检查 `JSON.parse(call.arguments || '{}')` 并捕获 `SyntaxError`？
3. 假设模型把一个不存在的工具名 `"readFile"`（驼峰）当成了 `"read_file"`（下划线）发起调用，应该返回什么错误信息最有助于它下轮自我纠正？

---

## 7. 源码附录说明

下方自动同步块嵌入了完整的 `stages/stage-04-tool-pipeline/examples/01-define-tool-and-validation.ts` 实验脚本，零省略可直接跟着敲运行。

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
