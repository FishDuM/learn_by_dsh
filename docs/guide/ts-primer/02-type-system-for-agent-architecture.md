# TS 前置 2：读懂 Agent 架构必备的类型系统

写普通的增删改查业务（CRUD）可能用不到太多高级类型，但读 `deepseek-harness` 或本仓库的插件内核、事件总线和流式协议时，有 6 个 TS 特性会反复出现：可辨识联合、泛型、`keyof` 索引类型、内置工具类型、`as const` 以及声明合并。只要把它们一次看透，后面看任何一章都不会再卡壳。

![可辨识联合与模块声明合并示意图](/images/ts-discriminated-union-and-augmentation.svg)

---

## 1. 可辨识联合（Discriminated Union）：不用一堆 `if (x.a && !x.b)`

大模型一次流式返回可能吐出正文、思考链、工具调用，或者报错。如果用一个大而全的对象去装所有可能字段，代码很快就会沦为「这个字段到底有没有值」的猜测游戏。

TS 的做法是给每种情况配一个固定的字符串标签字段（常见叫 `type` 或 `kind`），再用 `|` 拼起来：

```ts
type StreamChunk =
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'tool-call-delta'; readonly index: number; readonly argsJson: string }

function handle(chunk: StreamChunk): string {
  // 一旦判断 chunk.type === 'text-delta'，TS 就确信这里一定有 chunk.text
  if (chunk.type === 'text-delta') {
    return chunk.text
  }
  if (chunk.type === 'reasoning-delta') {
    return `[思考] ${chunk.text}`
  }
  // 走到这里，TS 已经排除了前两种，只剩 tool-call-delta
  return `[参数片段] ${chunk.argsJson}`
}
```

它的真正威力在于**改代码的时候**：半年后你给 `StreamChunk` 新加了一个 `image-delta` 分支，凡是漏处理这个新分支的 `switch`，`pnpm typecheck` 会立刻把行号指给你。

在本仓库中，阶段 3 的 `StreamChunk`、阶段 4 的 `PreExecuteDecision`、阶段 5 的 `PreStepDecision`、阶段 8 的 `FollowFrame` 和 `ConversationNode` 全部用的都是这一招。

---

## 2. 泛型 `<T>`：把「类型」也当成参数传进去

刚接触尖括号 `<T>` 时容易觉得吓人，其实它就是个**类型占位符**。

```ts
// 不写泛型：返回 unknown，每次拿回来都得自己猜类型
function firstRaw(items: unknown[]): unknown {
  return items[0]
}

// 写上泛型 <T>：你传进来什么数组，我就给你返回什么元素（可能是 undefined）
function first<T>(items: T[]): T | undefined {
  return items[0]
}

const name = first(['alice', 'bob'])  // TS 自动推出 name 是 string | undefined
const port = first([3000, 4310])      // TS 自动推出 port 是 number | undefined
```

有时候占位符不能乱填，需要加一点限制，这就是 `<T extends ...>`（约束）：

```ts
// T 必须是一个「键为字符串、值任意」的对象
interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string
  execute(args: TArgs): Promise<unknown>
}
```

上面最后的 `= Record<string, unknown>` 是**默认泛型参数**：如果调用方没写尖括号，就默认按普通 JSON 对象处理。

---

## 3. `keyof` 与索引访问 `Map[T]`：让事件名和载荷永远严丝合缝

在阶段 2 的 `Session` 日志里，`'turn/start'` 对应的事件体是 `{ turn: number }`，而 `'tool/call'` 对应的事件体是 `{ callId, name, arguments }`。怎样保证调用 `session.append('turn/start', ...)` 时，**不能错传成 `tool/call` 的字段**？

答案就是这两行组合拳：

```ts
interface SessionEventMap {
  'turn/start': { turn: number }
  'tool/call': { callId: string; name: string; arguments: string }
}

// keyof SessionEventMap 会自动得到联合类型：'turn/start' | 'tool/call'
type SessionEventType = keyof SessionEventMap

// SessionEventMap[T] 表示「取这个事件名对应的载荷类型」
function append<T extends SessionEventType>(type: T, data: SessionEventMap[T]): void {
  console.log(type, data)
}

append('turn/start', { turn: 1 })                // ✓ 合法
// append('turn/start', { callId: 'c1' })        // ✗ 报错！字段不匹配
```

只要看懂 `T extends keyof SomeMap` 和 `SomeMap[T]`，你就能无障碍读懂 `deepseek-harness` 里几乎所有的事件系统、投影系统和配置注册表。

---

## 4. 最常用的 5 个内置工具类型

不需要背全套，认识这 5 个就够用了：

| 写法 | 人话翻译 | 仓库里的典型用途 |
| :--- | :--- | :--- |
| `Record<string, unknown>` | 一个普通键值对象，键是字符串 | 工具参数、环境变量字典 |
| `Partial<Options>` | 把对象所有字段都变成可选 | 覆盖默认配置（只传想改的字段） |
| `Readonly<Env>` | 把对象第一层字段全变只读 | 传给 `MonotonicGuard` 的工具信封 |
| `Pick<Task, 'id' \| 'status'>` | 只挑出其中几个字段组成新类型 | 列表摘要接口 |
| `Omit<Options, 'summarizer'>` | 剔除某几个字段后剩下的类型 | 合并默认选项与可选回调 |

---

## 5. `as const`：别让 TS 把字面量放宽成 `string`

写测试或配置时你经常会遇到一个奇怪报错：明明写了 `return 'allow-session'`，TS 却说「`string` 不能赋值给 `'allow-once' | 'allow-session' | 'deny'`」。

这是因为在普通对象或数组里，TS 默认会把 `'allow-session'` 放宽推断成宽泛的 `string`。只要在后面补上 `as const`，TS 就会把它死死锁成字面量类型 `'allow-session'`：

```ts
const choice = 'allow-session' as const          // 类型是 'allow-session'，不是 string
const roles = ['researcher', 'coder'] as const   // 只读元组，元素类型是精确字面量
```

---

## 6. 声明合并（`declare module`）：插件不改核心代码也能加类型

这是 `deepseek-harness` 和本仓库阶段 7 的标志性技巧。假设阶段 2 已经写好了 `session-engine.ts` 里的 `interface SessionEventMap`，现在阶段 7 想新增一个 `'goal/change'` 事件，又不想回头去改阶段 2 的文件，就可以在 `goal-engine.ts` 顶部写：

```ts
declare module '../../stage-02-session-log/capstone/session-engine.ts' {
  interface SessionEventMap {
    'goal/change': GoalChangeMeta
  }
}
```

TS 编译器看到两处同名的 `interface SessionEventMap`，会自动把它们的字段合并到一起。这样 `session.append('goal/change', meta)` 就立刻有了严格类型检查，而阶段 2 源码一个字都没动。

> 请再次记住：声明合并**只发生在类型世界**。运行的时候，它不会自动注册任何监听器，也不会替你创建任何对象，真实的逻辑还是得由插件代码在 `apply(ctx)` 里自己挂载。

下一篇：[TS 前置 3：异步、流式生成器与 Node 常用模块](/guide/ts-primer/03-async-streams-and-node-runtime)
