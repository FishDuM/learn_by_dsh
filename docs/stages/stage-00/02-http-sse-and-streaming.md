# 0.2 揭开 API 的黑盒：原生 HTTP、SSE 字节流与优雅取消

> **本讲目标**：拒绝一上来就 `npm install openai` 把所有通信细节藏在黑盒里。这一讲我们将直接剖析 LLM API 的真实 HTTP 请求/响应报文，亲手实现一个严格遵循 WHATWG 规范、抗 TCP 任意拆包、抗 UTF-8 中文跨包截断、支持心跳保活过滤与 `AbortSignal` 优雅取消的 **零依赖 SSE 解析器**。
>
> **配套实验**：`pnpm stage0:ex2`（源码位于 `stages/stage-00-llm-foundations/examples/02-raw-sse-parser.ts`）

---

## 1. 为什么在写 Agent 之前，必须亲手拆一次 SSE？

绝大多数入门教程第一行就是调用某个官方 SDK 的封装方法，你只需要写 `for await (const chunk of client.chat.completions.create(...))`。这看起来很省事，但很快你就会在真实项目里遭遇 4 个让你抓耳挠腮的幽灵 Bug：

1. **偶现中文乱码 ``**：明明服务端返回的是合法 UTF-8 JSON，为什么每跑几十次就偶尔有一两个汉字变成问号菱形？
2. **间歇性 `SyntaxError: Unexpected end of JSON input`**：直接把网络收到的 chunk `.split('\n')` 后 `JSON.parse()`，本地 Wi-Fi 好用，一上生产代理立刻崩溃！
3. **思考流与正文流交叉错乱**：推理模型同时吐出 `reasoning_content` 和 `content`，界面渲染把它们混成一团。
4. **用户点“停止生成”后连接还在后台疯狂烧钱**：前端 UI 停了，但 HTTP 连接的 `ReadableStream` 锁没释放，底层还在继续拉流并扣费！

把这层窗户纸捅破后你会发现：**所谓 LLM 流式 API，底层不过就是一条普通的 HTTP POST 请求 + 标准的 Server-Sent Events（SSE）纯文本流。**

---

## 2. 一眼看穿真实 HTTP 报文

### 2.1 你发出去的请求（HTTP Request）

```http
POST /v1/chat/completions HTTP/1.1
Host: api.deepseek.com
Content-Type: application/json
Authorization: Bearer sk-你的API密钥

{
  "model": "deepseek-reasoner",
  "stream": true,
  "stream_options": { "include_usage": true },
  "messages": [
    { "role": "system", "content": "你是一名专业导师。" },
    { "role": "user", "content": "解释一下 SSE" }
  ]
}
```

> [!TIP]
> **非常容易漏掉的细节**：`stream_options: { include_usage: true }`！
> 在 OpenAI 兼容协议中，开启 `stream: true` 后**默认不会在流末尾返回 Token 统计 (`usage`)**。不传这个选项，你的监控面板就会永远收不到精确的 `prompt_tokens`、`completion_tokens` 和 `prompt_cache_hit_tokens`！

### 2.2 服务端流回来的响应（HTTP Response）

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache
Connection: keep-alive

: keep-alive

data: {"id":"chatcmpl-1","choices":[{"delta":{"reasoning_content":"先"}}]}

data: {"id":"chatcmpl-1","choices":[{"delta":{"reasoning_content":"思考"}}]}

data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"SSE 是"}}]}

data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":28,"completion_tokens":16,"prompt_cache_hit_tokens":0}}

data: [DONE]

```

看清楚 SSE 协议的核心规则（只有 5 条，极其优雅）：
1. 每一条字段占一行，格式为 `field: value`（如果冒号后紧跟一个空格，规范要求剥离这一个空格）；
2. **空行（`\n\n`）是一条完整事件（Event）的边界**，不是单个 `\n`！
3. 允许同一条事件里出现多行 `data:`，解析器必须用 `\n` 把它们拼起来；
4. 以冒号 `:` 开头的行是**注释行**（服务端常用 `: keep-alive` 在长思考期间防止反向代理超时断连），必须静默忽略；
5. 当模型生成完毕时，OpenAI 兼容协议会额外发送一条特殊终止帧 `data: [DONE]`。

---

## 3. 新手必踩的 4 大流式陷阱（反面教材 vs 正解）

### 陷阱 1：把 TCP 网络包当成“完整的一行 JSON”

TCP 是**面向字节流**的协议，它**完全不知道**什么是换行符、什么是 JSON、什么是 SSE。即使服务端一次性 `write()` 了 100 字节，你的 `reader.read()` 也完全可能分 3 次收到：`37 字节`、`41 字节`、`22 字节`，甚至两帧粘在同一个包里！

```ts
// ❌ 致命错误写法：假设每个 TCP chunk 都恰好是完整 UTF-8 字符且恰好是完整 JSON 行
for await (const raw of response.body) {
  // 隐患 1：未启用流式解码，中文 3 字节被拆包时会永久变成  乱码
  const lines = Buffer.from(raw).toString('utf8').split('\n')
  for (const line of lines) {
    if (line.startsWith('data: ')) {
      // 隐患 2：遇到半包截断必炸 SyntaxError；且未处理多行 data、心跳注释与 [DONE]
      const json = JSON.parse(line.slice(6)) // 半包时必炸 SyntaxError！
    }
  }
}
```

### 陷阱 2：UTF-8 多字节汉字被劈成两半导致 `` 乱码！

在 UTF-8 编码里：
- 英文字符 `a` 占 **1 个字节**；
- 绝大多数常用中文汉字（例如 `你`、`好`）占 **3 个字节**（例如 `你` = `E4 BD A0`）；
- Emoji（例如 `🚀`）占 **4 个字节**！

如果 TCP 恰好在 `E4 BD` 和 `A0` 中间切了一刀：
- 用 `new TextDecoder().decode(chunk)`（默认 `stream: false`）解码，第一包末尾的 `E4 BD` 会立刻被当成损坏字节替换成 ``，第二包开头的 `A0` 又被替换成 ``——**数据永久损坏！**
- 用 **`decoder.decode(chunk, { stream: true })`** 时，`TextDecoder` 内部会暂存末尾那 2 个没凑齐的字节 `E4 BD`，等下一包 `A0` 到来时完美拼回 `你`！

### 陷阱 3：忽略行尾差异（`\r\n` vs `\n`）

SSE 规范同时允许 `LF`（`\n`）、`CRLF`（`\r\n`）甚至老式 `CR`（`\r`）作为换行符。很多企业网关或代理会自动把响应转成 `\r\n`。如果你只找 `'\n\n'`，所有事件都会永远卡在缓冲区里不吐出来！

**正确做法**：每次追加解码文本后，立即归一化 `buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')`，再用空行 `line === ''` 切分事件。

> [!NOTE]
> 极端边界思考：如果上一包末尾刚好是 `\r`，下一包开头刚好是 `\n` 呢？如果对极严苛的网关环境做加固，可以只在确认下一个字符不是 `\n` 时处理末尾 `\r`。在教学实现中归一化后紧接着逐行 `indexOf('\n')` 已经能稳定覆盖 99.9% 场景。

### 陷阱 4：忘记在 `finally` 中释放 `ReadableStream` 锁与取消连接

如果用户点击取消、或者外层 `for await` 循环提前 `break` / `return`，流解析器必须立刻通知底层停止读取并释放锁，避免 Socket 句柄泄漏。

---

## 4. 逐行剖析工业级 `parseSseStream` 实现

打开 `stages/stage-00-llm-foundations/capstone/sse-client.ts`，看看我们亲手写出的完整解析器：

```ts
/**
 * 严格遵循 WHATWG SSE 规范的异步流解析器：
 * 将原始二进制字节流逐帧还原为完整的 `data` 载荷字符串。
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  // 获取流独占读取器，必须在 finally 中归还锁并取消底层流
  const reader = stream.getReader()
  // 核心防线 1：开启 stream: true 状态机，安全暂存跨包未凑齐的 UTF-8 字节
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  // 同一条事件允许包含多行 `data:`，先收集到数组再于空行处用 `\n` 拼接
  let dataLines: string[] = []

  const flushEvent = (): string | null => {
    if (dataLines.length === 0) return null
    const payload = dataLines.join('\n')
    dataLines = []
    return payload
  }

  try {
    while (true) {
      // 每轮读取前检查外部取消信号，确保用户点击停止后立即退出
      if (signal?.aborted) return
      const { value, done } = await reader.read()
      if (done) break

      // 流式解码并拼接到文本缓冲区
      buffer += decoder.decode(value, { stream: true })
      // 核心防线 2：统一将 CRLF / CR 归一化为 LF，防止代理改写行尾后空行判定失效
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

      // 逐行消费已凑齐换行符的完整行；末尾半行留在 buffer 等待下一个 TCP 包
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')

        // 空行标志着一条完整 SSE Event 的结束
        if (line === '') {
          const payload = flushEvent()
          if (payload !== null) {
            // 遇到 `[DONE]` 哨兵立即结束，不再 emit 后续可能残留的脏数据
            if (payload.trim() === '[DONE]') return
            yield payload
          }
          continue
        }

        // 冒号开头为保活注释行（例如 `: keep-alive`），静默跳过
        if (line.startsWith(':')) continue

        if (line.startsWith('data:')) {
          // 规范规定：冒号后若紧跟一个空格则剥离该空格
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
      }
    }

    // 核心防线 3：流正常结束时，无参数调用 decode() 刷出末尾残留字节并兜底抢救无空行结尾的帧
    buffer += decoder.decode()
    if (buffer.trim().startsWith('data:')) {
      const rest = buffer.trim()
      const content = rest.startsWith('data: ') ? rest.slice(6) : rest.slice(5)
      dataLines.push(content)
    }
    const tail = flushEvent()
    if (tail !== null && tail.trim() !== '[DONE]') {
      yield tail
    }
  } finally {
    // 核心防线 4：无论正常完成、break、抛错还是 Abort，都确保释放 reader 与底层连接
    try {
      await reader.cancel()
    } catch {
      // 忽略重复 cancel
    }
    reader.releaseLock()
  }
}
```

### 为什么使用 `AsyncGenerator`（`async function*`）？

因为它具有极佳的**背压（Backpressure）与可组合性**：
- 只有当上层消费方执行 `for await (const payload of parseSseStream(...))` 要下一条时，解析器才会继续调 `reader.read()`；
- 上层随时可以 `break` 或触发 `AbortController.abort()`，JavaScript 引擎会自动跳进 `finally` 块做完清理；
- 它和 `deepseek-harness` 的 `LlmRuntime.stream(): AsyncIterable<StreamChunk>` 属于**完全同一种现代 TypeScript 异步流抽象**！

---

## 5. `AbortSignal` 优雅取消：不只是前端“停下动画”

在终端或 Web 产品里，当用户按下取消键时，需要同时取消两件事：
1. **正在进行的 HTTP `fetch` 请求**（把 `signal` 直接传给 `fetch(url, { signal })`）；
2. **本地模拟等待或异步重试的 `setTimeout`**（不要留一个孤儿定时器在 5 秒后才醒来报错！）。

看看 `stages/stage-00-llm-foundations/capstone/sse-client.ts` 中 `sleepWithAbort` 的标准写法：

```ts
/**
 * 支持 AbortSignal 即时唤醒并彻底清理事件监听器的延时函数。
 */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  // 非正时长或已处于取消状态时直接短路返回，避免注册无谓的定时器
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // 定时器正常到期后必须移除 abort 监听，防止长循环中闭包泄漏
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      // 若外部先取消，立刻销毁定时器避免残留孤儿回调
      clearTimeout(timer)
      resolve()
    }
    // once: true 作为双保险，确保回调最多执行一次
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
```

留意那句 `signal?.removeEventListener('abort', onAbort)`：**如果不移除监听器**，在一个跑了 1000 次 `sleep` 的长运行 Agent 循环里，同一个 `AbortSignal` 上会堆积 1000 个闭包监听，导致隐蔽的内存泄漏！

---

## 6. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/packages/llm/llm/README.zh.md` 与 `docs/subsystems/llm-streaming.zh.md`：
- `dsh` 在更上层对不同厂商（DeepSeek / OpenAI 兼容 / Anthropic 等）的 SSE 协议做了统一收口，对外只暴露封闭可辨识联合 `StreamChunk`；
- 当 `fetch` 在 `AbortSignal` 取消时往 `reason` 对象上挂 `stack` 属性导致无法序列化时，`dsh` 甚至专门拷贝一份纯净的 `AgentCancelCause` 再写入 Session 日志（见 `packages/core/agent-loop/README.zh.md#失败与取消`）——**这些细节都源于对原生 `fetch` + `AbortSignal` 底层行为的透彻掌握！**

---

## 7. 动手实验与思考题

运行本讲实验脚本，亲眼见证把中文 SSE 报文每 3 个字节砍一刀后的无损还原奇迹：

```bash
pnpm stage0:ex2
```

**思考题：**
1. 把 `stages/stage-00-llm-foundations/capstone/sse-client.ts` 中的 `decoder.decode(value, { stream: true })` 临时去掉 `{ stream: true }` 再跑一次 `pnpm stage0:ex2`，看看控制台会变成什么样子？（验证后记得改回来！）
2. 如果服务端在流进行到一半时突然返回一段不含末尾 `\n\n` 的最后一条 `data: ...` 就关闭了连接，我们的 `parseSseStream` 靠哪几行代码救回了这条消息？
3. 在 `DeepSeekHttpClient` 中，为什么我们在 `try/catch` 捕获 `fetch` 异常后不直接向上 `throw`，而是 `yield { type: 'error', ... }`？

---

<!-- BEGIN FULL-SOURCE:stage0-ex2 -->

### 完整可运行源码（从零复现本讲实验）

#### 示例 0-2：抗 3 字节中文跨包劈裂的 SSE 解析实验

完整文件：`stages/stage-00-llm-foundations/examples/02-raw-sse-parser.ts`

```ts
/**
 * 示例 0-2：零依赖手写 SSE 解析器（刻意制造中文跨包劈裂、粘包与心跳注释！）
 *
 * 运行：pnpm stage0:ex2
 *
 * 实验目的：
 * 为什么不能直接写 `chunk.toString().split('\n')`？
 * 本实验将一段含中文的 CRLF SSE 报文强制切成每 3 字节一片，亲眼验证
 * `TextDecoder({ stream: true })` + 空行边界缓冲 + 注释/终止符过滤如何 100% 无损还原事件。
 */

import { parseSseStream } from '../capstone/sse-client.ts'

/**
 * 构造极端碎片化的二进制 SSE 流并验证 `parseSseStream` 的还原结果。
 */
async function main() {
  const encoder = new TextEncoder()
  // 1. 构造一段模拟真实网关的 SSE 报文：
  //    - `: keep-alive` 保活注释行（解析器应静默忽略）；
  //    - Windows 风格 `\r\n` 行尾（代理/网关常见归一化差异）；
  //    - 包含 reasoning_content 与 content 两条中文 JSON 增量帧；
  //    - 末尾 `[DONE]` 终止哨兵。
  const rawSse = [
    ': keep-alive',
    '',
    'data: {"choices":[{"delta":{"reasoning_content":"先思考中文"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"你好，世界！"}}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\r\n')

  // 将完整文本编码为 UTF-8 字节数组（每个常用汉字占 3 字节）
  const fullBytes = encoder.encode(rawSse)

  // 2. 刻意每 3 个字节切一刀！由于前面混杂了 ASCII 字符，这会把绝大多数 3 字节中文汉字和 JSON 行劈成两半
  const fragmentedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < fullBytes.length; i += 3) {
        controller.enqueue(fullBytes.slice(i, i + 3))
      }
      controller.close()
    },
  })

  console.log(`原始 SSE 总字节数: ${fullBytes.length}（已刻意切成 ${Math.ceil(fullBytes.length / 3)} 个 3 字节碎片）\n`)

  // 3. 逐条消费还原后的载荷；预期控制台仅输出 2 条完整且无乱码的 JSON 字符串（注释与 [DONE] 被过滤）
  let count = 0
  for await (const payload of parseSseStream(fragmentedStream)) {
    count += 1
    console.log(`  ✅ 成功完整还原事件 #${count}: ${payload}`)
  }

  console.log('\n🎉 即使每个汉字被 TCP 拆包劈成两半，配合 TextDecoder({ stream: true }) 也能 100% 无损还原！')
}

main()
```

#### 配套核心模块：sse-client.ts（零依赖 SSE 解析 + DeepSeek HTTP + 离线模拟器）

完整文件：`stages/stage-00-llm-foundations/capstone/sse-client.ts`

```ts
/**
 * 阶段 0 大作业：零依赖 SSE 字节流解析器 + DeepSeek HTTP 客户端 + 高保真离线模拟器
 *
 * 重点掌握三个工业级流式工程细节：
 * 1. TCP 不保证按“行”或按“UTF-8 字符”切包——必须使用 `TextDecoder({ stream: true })` 跨包拼装多字节中文；
 * 2. SSE 允许 `\r\n` / `\n` 混用、`: comment` 心跳注释行、多行 `data:` 拼接，以空行 `\n\n` 作为事件边界；
 * 3. `AbortSignal` 触发取消时必须在 finally 中安全释放 reader 锁，避免连接泄漏。
 */

import { analyzePrefixCache, estimateMessagesTokens, estimateTokens, getPricing } from './cost-analyzer.ts'
import type { ChatRequest, ChatStreamClient, ChatStreamEvent } from './types.ts'

/**
 * 严格遵循 WHATWG SSE 规范的异步流解析器。
 *
 * 将原始字节流 `ReadableStream<Uint8Array>` 逐帧转换为完整的 `data` 载荷字符串，
 * 自动忽略 `: keep-alive` 心跳注释行并在遇到 `data: [DONE]` 终止哨兵时立即停止。
 * 使用 `async function*` 异步生成器以天然支持上层 `for await` 背压消费与随时 `break`。
 *
 * @param stream HTTP 响应体等提供的原始二进制字节流
 * @param signal 可选取消信号，中断读取并触发 `finally` 释放连接
 * @yields 每条完整 SSE 事件合并后的 `data` 文本载荷（多行 `data:` 以 `\n` 连接）
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  // 1. 获取流的独占读取器（注意：必须在 finally 中 cancel + releaseLock 归还所有权）
  const reader = stream.getReader()
  // 关键！启用 stream: true 状态机后会暂存末尾未凑齐的 UTF-8 字节
  // （例如 3 字节中文汉字“你” E4 BD A0 若被 TCP 拆成 [E4, BD] 与 [A0]，不会提前变成乱码替换符）
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  // 同一条 SSE 事件允许出现多个 `data:` 行，先暂存并在遇到空行时用 `\n` 拼接
  let dataLines: string[] = []

  // 将已累积的 data 行弹出为一条完整事件载荷；若无内容则返回 null
  const flushEvent = (): string | null => {
    if (dataLines.length === 0) return null
    const payload = dataLines.join('\n')
    dataLines = []
    return payload
  }

  try {
    // 2. 循环读取底层字节分块，直到流自然结束或外部取消
    while (true) {
      if (signal?.aborted) return
      const { value, done } = await reader.read()
      if (done) break

      // 3. 以流模式解码新字节并追加到行缓冲区（避免半个多字节字符被提前替换）
      buffer += decoder.decode(value, { stream: true })
      // 统一将 CRLF(\r\n) 和孤立 CR(\r) 归一化为 LF(\n)，防止网关转换换行符导致空行判定失效
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

      // 4. 逐行消费缓冲区中已凑齐换行符的完整行；末尾未换行的半行留在 buffer 等待下一包
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')

        // 4a. 空行标志着一条完整 SSE Event 的边界（而非单个换行符）
        if (line === '') {
          const payload = flushEvent()
          if (payload !== null) {
            // OpenAI 兼容流式协议以 `[DONE]` 表示全部生成结束，之后若仍有残留帧也不再发出
            if (payload.trim() === '[DONE]') return
            yield payload
          }
          continue
        }

        // 4b. 冒号开头是 SSE 注释行（服务端在长推理期间常用 `: keep-alive` 保活防止代理超时断连）
        if (line.startsWith(':')) continue

        // 4c. 收集 `data:` 字段载荷；规范规定冒号后若紧跟单个空格必须剥离该空格
        if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
        // event: / id: / retry: 字段在 LLM Chat API 中通常无需处理，保持容错跳过
      }
    }

    // 5. 流正常关闭时，无参数调用 decode() 刷出解码器内部可能残留的末尾字节
    buffer += decoder.decode()
    // 若服务端关闭连接前最后一条 `data:` 缺少末尾空行 `\n\n`，在此处兜底抢救发出
    if (buffer.trim().startsWith('data:')) {
      const rest = buffer.trim()
      const content = rest.startsWith('data: ') ? rest.slice(6) : rest.slice(5)
      dataLines.push(content)
    }
    const tail = flushEvent()
    if (tail !== null && tail.trim() !== '[DONE]') {
      yield tail
    }
  } finally {
    // 6. 无论正常结束、上层提前 break、抛错还是 Abort，都确保通知底层取消并释放 reader 锁，防句柄泄漏
    try {
      await reader.cancel()
    } catch {
      // 忽略流已结束或已取消时的重复 cancel 错误
    }
    reader.releaseLock()
  }
}

/**
 * `DeepSeekHttpClient` 的初始化选项。
 */
export interface DeepSeekClientOptions {
  /** API 访问密钥（通过 `Authorization: Bearer ...` 请求头发送） */
  readonly apiKey: string
  /** 可选自定义网关根路径，默认直连 DeepSeek 官方 v1 端点，兼容 Ollama/代理服务 */
  readonly baseUrl?: string
}

/**
 * 零依赖原生 `fetch` 实现的 DeepSeek / OpenAI 兼容流式客户端。
 */
export class DeepSeekHttpClient implements ChatStreamClient {
  /** 固定提供方标识，供会话快照与 CLI 横幅区分真实 API 与离线模拟器 */
  readonly provider = 'deepseek' as const
  private readonly apiKey: string
  private readonly baseUrl: string

  /**
   * 构造 HTTP 客户端实例，并移除 `baseUrl` 末尾多余斜杠以免拼出 `//chat/completions`。
   *
   * @param options 密钥与可选端点地址
   */
  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
  }

  /**
   * 发起流式 Chat Completions POST 请求，并将服务端 SSE 帧翻译为统一的 `ChatStreamEvent`。
   *
   * @param request 模型、规范消息列表、可选采样参数与取消信号
   * @yields 统一的 reasoning / text / usage / done / error 流式事件
   */
  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    // 1. 组装请求体：显式开启 stream_options.include_usage，否则流末尾默认不返回 Token 用量与缓存命中数
    const body = {
      model: request.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      // 仅透传协议允许的字段，避免本地 reasoning / createdAt 等展示属性泄漏到 HTTP 报文
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      })),
    }

    // 2. 发起 HTTP 请求；将网络异常或 Abort 转为 `error` 事件而非直接抛出，保持上层流式消费流程统一
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      })
    } catch (err) {
      if (request.signal?.aborted) {
        yield { type: 'error', message: '请求已由用户取消' }
        return
      }
      yield {
        type: 'error',
        message: `网络请求失败: ${err instanceof Error ? err.message : String(err)}`,
      }
      return
    }

    // 3. 处理非 2xx HTTP 错误或空响应体，截取前 300 字符防止错误 HTML 刷爆终端
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => response.statusText)
      yield {
        type: 'error',
        status: response.status,
        message: `HTTP ${response.status}: ${text.slice(0, 300)}`,
      }
      return
    }

    // 4. 逐帧解析 SSE 载荷并映射为内部统一事件
    let finishReason = 'stop'
    for await (const payload of parseSseStream(response.body, request.signal)) {
      let parsed: any
      try {
        parsed = JSON.parse(payload)
      } catch {
        // 个别网关可能夹杂非 JSON 状态帧，容错跳过以免中断整条回复
        continue
      }

      // 服务端通常在最后一个 choices 为空的帧中返回整轮 usage 统计
      if (parsed.usage) {
        yield {
          type: 'usage',
          usage: {
            inputTokens: parsed.usage.prompt_tokens ?? 0,
            outputTokens: parsed.usage.completion_tokens ?? 0,
            cachedInputTokens: parsed.usage.prompt_cache_hit_tokens,
          },
        }
      }

      const choice = parsed.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason

      const delta = choice.delta
      if (!delta) continue

      // 分别推送推理思考流与可见正文流，确保 UI 层可独立折叠渲染
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        yield { type: 'reasoning', text: delta.reasoning_content }
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text', text: delta.content }
      }
    }

    // 5. 流顺利消费完毕，发出携带最终结束原因的 done 帧
    yield { type: 'done', finishReason }
  }
}

/**
 * `OfflineSimulatorClient` 的延迟模拟配置。
 */
export interface OfflineSimulatorOptions {
  /** 模拟每个流式文本分块的生成延迟（毫秒），单元测试中可设为 0 以加速执行 */
  readonly chunkDelayMs?: number
  /** 模拟未命中缓存时的 Prefill 基础延迟（毫秒），用于直观体现命中率对 TTFT 的影响 */
  readonly prefillDelayMs?: number
}

/**
 * 高保真离线流式模拟器：
 * - 不需要任何 API Key 即可跑通全部交互命令与测试；
 * - 会真实记录上一轮请求消息，模拟 KV-Cache 命中率对首字延迟（TTFT）与 `cachedInputTokens` 的影响；
 * - 会模拟推理模型（deepseek-reasoner）先吐 reasoning 思考过程再吐正文！
 */
export class OfflineSimulatorClient implements ChatStreamClient {
  /** 固定提供方标识 */
  readonly provider = 'offline-simulator' as const
  private readonly chunkDelayMs: number
  private readonly prefillDelayMs: number
  /** 模拟推理集群内存中保留的上一轮前缀消息，用于计算跨轮 KV 命中率 */
  private lastMessages: ChatRequest['messages'] = []

  constructor(options: OfflineSimulatorOptions = {}) {
    this.chunkDelayMs = options.chunkDelayMs ?? 12
    this.prefillDelayMs = options.prefillDelayMs ?? 45
  }

  /**
   * 模拟一次完整的流式推理过程（Prefill 延迟 -> reasoning 分块 -> text 分块 -> usage -> done）。
   *
   * @param request 会话请求参数
   * @yields 与真实 DeepSeek 客户端完全同构的 `ChatStreamEvent` 序列
   */
  async *streamChat(request: ChatRequest): AsyncIterable<ChatStreamEvent> {
    // 1. 复盘本轮相对上一轮的 Prefix Cache 命中情况，并浅拷贝消息防止外部后续修改影响记录
    const pricing = getPricing(request.model)
    const cache = analyzePrefixCache(this.lastMessages, request.messages, pricing)
    this.lastMessages = request.messages.map((m) => ({ ...m }))

    // 2. 模拟真实 TTFT：保留 25% 固定网络/调度开销，其余 75% 随未命中 Token 比例线性缩放
    const uncachedRatio = cache.totalInputTokens > 0 ? cache.uncachedInputTokens / cache.totalInputTokens : 1
    const simulatedPrefill = Math.round(this.prefillDelayMs * (0.25 + 0.75 * uncachedRatio))
    if (simulatedPrefill > 0) {
      await sleepWithAbort(simulatedPrefill, request.signal)
      if (request.signal?.aborted) return
    }

    // 3. 提取最新用户提问与当前轮数，决定是否生成推理模型的思考过程
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    const userTurns = request.messages.filter((m) => m.role === 'user').length
    const isReasoner = request.model.includes('reasoner')

    const { reasoning, answer } = buildSimulatedReply(lastUser, userTurns, cache.cacheHitRate, cache.systemPromptChanged, isReasoner)

    // 4. 若为推理模型，先按 6 字符步长流式吐出思考过程；每次等待前后均检查取消信号
    if (reasoning) {
      for (const piece of sliceText(reasoning, 6)) {
        if (request.signal?.aborted) return
        if (this.chunkDelayMs > 0) await sleepWithAbort(this.chunkDelayMs, request.signal)
        if (request.signal?.aborted) return
        yield { type: 'reasoning', text: piece }
      }
    }

    // 5. 再按相同步长流式吐出可见回答正文
    for (const piece of sliceText(answer, 6)) {
      if (request.signal?.aborted) return
      if (this.chunkDelayMs > 0) await sleepWithAbort(this.chunkDelayMs, request.signal)
      if (request.signal?.aborted) return
      yield { type: 'text', text: piece }
    }

    // 6. 补发估算的 usage 统计（含模拟的真实服务端缓存命中数）与 done 帧
    const inputTokens = estimateMessagesTokens(request.messages)
    const outputTokens = estimateTokens(reasoning) + estimateTokens(answer)

    yield {
      type: 'usage',
      usage: {
        inputTokens,
        outputTokens,
        cachedInputTokens: cache.cachedTokens,
      },
    }
    yield { type: 'done', finishReason: 'stop' }
  }
}

/**
 * 根据用户关键词与当前缓存状态构造教学向的模拟回复内容。
 */
function buildSimulatedReply(
  userText: string,
  turnCount: number,
  cacheHitRate: number,
  systemChanged: boolean,
  isReasoner: boolean,
): { reasoning: string; answer: string } {
  const hitPercent = (cacheHitRate * 100).toFixed(1)
  // 根据三种典型场景生成对应的缓存诊断说明（击穿 / 冷启动 / 命中）
  const cacheNote = systemChanged
    ? '⚠️ 检测到 System Prompt 被修改，前缀缓存发生击穿（命中率归零），所有历史 Token 都必须重新执行 Prefill。'
    : turnCount === 1
      ? '这是第 1 轮对话，服务端尚未建立前缀缓存，所以本次为冷启动 Prefill。'
      : `本次为第 ${turnCount} 轮对话，前面的稳定前缀已命中 KV Cache（命中率约 ${hitPercent}%），首字延迟和输入费用显著下降。`

  const reasoning = isReasoner
    ? `分析用户输入：“${userText.slice(0, 40)}”。当前处于第 ${turnCount} 轮对话，${systemChanged ? '系统提示词刚发生变更，需要提示缓存击穿风险' : '前缀结构稳定，可以重点阐述核心机制'}。我将用清晰易懂的中文分点回答。`
    : ''

  if (userText.includes('缓存') || userText.includes('KV') || userText.includes('cache')) {
    return {
      reasoning,
      answer: [
        `KV Cache（键值缓存）与 Prefix Caching（前缀缓存）是 2026 年 AI Agent 省钱提速的第一铁律。`,
        `1. Prefill 阶段负责并行吞入全部输入并生成 K/V 矩阵；Decode 阶段每次只预测 1 个新 Token。`,
        `2. 只要两次请求“从第 0 个 Token 开始连续完全一致”，服务端就可以直接复用已有 K/V，无需重算！`,
        `3. ${cacheNote}`,
      ].join('\n'),
    }
  }

  if (userText.includes('SSE') || userText.includes('流式') || userText.includes('stream')) {
    return {
      reasoning,
      answer: [
        `SSE（Server-Sent Events）是 LLM API 最常用的单向流式传输协议：`,
        `- 服务端保持一条 HTTP 长连接，不断推送 \`data: {...}\\n\\n\` 文本帧；`,
        `- 客户端必须使用 \`TextDecoder('utf-8')\` 配合 \`{ stream: true }\`，避免中文 3 字节被 TCP 拆包劈成乱码；`,
        `- ${cacheNote}`,
      ].join('\n'),
    }
  }

  return {
    reasoning,
    answer: [
      `收到你的第 ${turnCount} 轮提问：“${userText}”。`,
      `（离线模拟器模式已启用：当前无需 API Key 即可完整体验流式输出、思考折叠、成本统计与 Markdown 导出；配置 \`DEEPSEEK_API_KEY\` 后可直连真实 DeepSeek。）`,
      `📊 缓存状态：${cacheNote}`,
    ].join('\n'),
  }
}

/**
 * 按固定步长切分字符串以模拟服务端逐 Token 推送的效果。
 */
function sliceText(text: string, step: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += step) {
    out.push(text.slice(i, i + step))
  }
  return out
}

/**
 * 支持 `AbortSignal` 即时唤醒并彻底清理事件监听器的异步延时函数。
 *
 * 工程要点：
 * - 若定时器先到期，必须调用 `removeEventListener` 摘掉 `onAbort`，防止长循环中同一个 `AbortSignal` 堆积闭包导致内存泄漏；
 * - 若 `abort` 先触发，立即 `clearTimeout` 避免产生悬空定时器。
 */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
```

<!-- END FULL-SOURCE:stage0-ex2 -->

---

## 8. 2026 前沿拓展实验室

1. **SSE vs WebSocket vs HTTP/2 Streaming 在 Agent 中的取舍**：
   - **LLM 推理接口**：几乎 100% 仍以 **HTTP POST + SSE** 为绝对主流（无状态、CDN/负载均衡友好、断线重试简单、天然单向推送）。
   - **实时语音 / 双向全双工 Live API**：使用 **WebSocket 或 WebRTC**（需要毫秒级打断和双向音频帧）。
   - **Web UI 前后端推流**：`deepseek-harness` 同样使用轻量清晰的 Session-Follow 流机制把服务端事件实时同步到浏览器。
2. **动手挑战**：给 `parseSseStream` 增加一个 `event:` 字段解析能力（例如当服务端同时发 `event: ping` 和 `event: message` 时，输出 `{ event: string, data: string }`），并补一条单元测试。
3. **下一讲预告**：**[0.3 KV Cache、Prefix Caching 与成本经济学](/stages/stage-00/03-kv-cache-and-context-economics)**——这可能是你在 2026 年做 AI Agent 最能直接省下 80% 账单的一课！
