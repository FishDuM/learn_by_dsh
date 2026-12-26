# 0.2 揭开 API 的黑盒：原生 HTTP、SSE 字节流与优雅取消

> **本讲目标**：不急着安装第三方 SDK，直接拆开 LLM API 的 HTTP 报文，亲手写出遵循 WHATWG 规范、抗 TCP 任意拆包、抗 3 字节中文跨包截断、支持心跳过滤与 `AbortSignal` 取消的零依赖 SSE 解析器。同时看懂 `dsh` 怎么把私有标头和扩展字段安全挂到同一条 HTTP 请求上。
>
> **配套实验**：`pnpm stage0:ex2`（源码位于 `stages/stage-00-llm-foundations/examples/02-raw-sse-parser.ts`）

---

## 1. 为什么不直接 `npm install openai`？

用 SDK 确实五分钟就能跑通 Hello World，但一旦进入真实 Agent 场景，下面四个问题迟早会找上门：

1. **偶现中文乱码 U+FFFD**：服务端返回的明明是合法 UTF-8 JSON，为什么跑几十次总有一两个汉字变成问号菱形？
2. **间歇性 `SyntaxError: Unexpected end of JSON input`**：本地 Wi-Fi 好好的，一经过企业代理或 CDN 就断在半截 JSON 上。
3. **思考流和正文流串在一起**：推理模型交替吐出 `reasoning_content` 和 `content`，渲染时混成一团。
4. **用户点了“停止”，后台连接还在扣费**：界面停了，但 `ReadableStream` 的读取器没取消、锁没释放，服务端还在继续往外吐。

把 SDK 这层包装掀开后你会发现，LLM 流式接口底层就是一条普通的 HTTP POST 请求，加上标准的 **Server-Sent Events（SSE）** 纯文本流。

---

## 2. 一眼看穿真实 HTTP 报文

### 2.1 请求报文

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
> 很多人会漏掉 `stream_options: { include_usage: true }`。在 OpenAI 兼容协议里，开启 `stream: true` 后默认不会在流末尾返回 `usage`。不带这个字段，你的监控面板就拿不到精确的 `prompt_tokens`、`completion_tokens` 和 `prompt_cache_hit_tokens`。

### 2.2 响应报文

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

SSE 规范落到 LLM API 上，只需要记住五条规则：

1. 每行格式为 `field: value`；若冒号后紧跟一个空格，解析器剥离这一个空格；
2. **空行（`\n\n`）才是事件边界**，单个 `\n` 不是；
3. 同一条事件允许出现多行 `data:`，需要用 `\n` 拼接；
4. 以冒号 `:` 开头的行是注释（服务端常用 `: keep-alive` 在长思考期间保活，防止反代超时断连），应静默跳过；
5. OpenAI 兼容协议用 `data: [DONE]` 标记整段流结束。

---

## 3. 一次真实的 SSE 拆包现场：逐步追踪边界分裂

TCP 是**面向字节流**的协议，它只保证字节有序到达，完全不管哪里是换行符、哪里是 JSON 结束、哪里是一个汉字的边界。我们把最容易踩雷的 3 种切法摊开来一步步走一遍。

### 场景 A：3 字节中文汉字被劈成两半

汉字 "你" 的 UTF-8 编码是 3 个字节：`E4 BD A0`。假设服务端发出了下面这帧：

```text
data: {"delta":{"content":"你"}}\n\n
```

而 TCP 恰巧把字节流劈在了第 28 和第 29 字节之间：

| TCP 包 | 十六进制字节末尾/开头 | 错误解码 `decode(chunk)` | 正确解码 `decode(chunk, { stream: true })` |
| :--- | :--- | :--- | :--- |
| Chunk #1 | `... 22 E4 BD` | `... "` + U+FFFD（立刻把半个汉字替换成损坏符） | `... "`（内部缓存未凑齐的 `[E4, BD]`） |
| Chunk #2 | `A0 22 7D 7D 0A 0A` | U+FFFD + `"}}\n\n`（孤立续字节再次损坏） | `你"}}\n\n`（拼齐 `[E4, BD, A0]` 后还原 "你"） |

一旦用了默认 `stream: false`，`E4 BD` 和 `A0` 会分别在两次调用中被不可逆地替换成 U+FFFD，哪怕后面把两个字符串拼在一起也救不回来。而 `TextDecoder` 在 `{ stream: true }` 模式下维护了内部状态机，会把悬空的尾字节留到下一包再还原。

### 场景 B：CRLF 行尾跨包 + 半行 JSON 粘包

企业网关经常把 `\n` 改写成 `\r\n`。更棘手的是，两帧可能粘在同一个 TCP 包里，而第二帧只到了半截：

- Chunk #1 到达：`data: {"delta":{"content":"a"}}\r\n\r\ndata: {"delta":{"con`
- 归一化后逐行扫描：
  - 第 1 行 `data: {"delta":{"content":"a"}}` → 压入 `dataLines`
  - 第 2 行 `""`（空行） → 触发 `flushEvent()`，吐出完整 JSON 字符串
  - 剩余 `data: {"delta":{"con` 没有换行符 → **留在 `buffer` 里**，绝不送去 `JSON.parse()`
- Chunk #2 到达：`tent":"b"}}\r\n\r\n`
- 与 `buffer` 拼接后成为完整行，遇到空行再吐出第二条 JSON。

### 场景 C：连接关闭前少了最后一个空行

极少数代理或断流场景下，服务端发出最后一条 `data: {...}` 后直接关闭 TCP 连接，没补结尾的 `\n\n`。如果解析器只在空行时才 emit，最后这帧就被吞掉了。因此流读到 `done: true` 时，必须无参数调用一次 `decoder.decode()` 刷出解码器内部可能残留的字节，并检查 `buffer` 里是不是还躺着一条未刷出的 `data:` 行。

---

## 4. 逐行看懂 `parseSseStream` 与 `AbortSignal`

打开 `stages/stage-00-llm-foundations/capstone/sse-client.ts`，这几道防线一一对应上面的场景：

```ts
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines: string[] = []

  const flushEvent = (): string | null => {
    if (dataLines.length === 0) return null
    const payload = dataLines.join('\n')
    dataLines = []
    return payload
  }

  try {
    while (true) {
      if (signal?.aborted) return
      const { value, done } = await reader.read()
      if (done) break

      // 防线 1：流式解码，暂存跨包未凑齐的 UTF-8 字节
      buffer += decoder.decode(value, { stream: true })
      // 防线 2：归一化 CRLF / CR 为 LF
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')

        if (line === '') {
          const payload = flushEvent()
          if (payload !== null) {
            if (payload.trim() === '[DONE]') return
            yield payload
          }
          continue
        }

        if (line.startsWith(':')) continue
        if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
      }
    }

    // 防线 3：无参数 decode() 刷出尾字节，并兜底抢救缺少空行结尾的最后一帧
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
    // 防线 4：正常结束、break、抛错或取消时，都释放 reader 锁并取消底层流
    try {
      await reader.cancel()
    } catch {
      // 忽略重复 cancel
    }
    reader.releaseLock()
  }
}
```

选用 `AsyncGenerator`（`async function*`）是为了天然配合背压与提前中断：上层 `for await` 每要一帧才拉一次 `reader.read()`；一旦 `break` 或触发 `abort()`，JS 运行时会自动执行 `finally` 完成清理。

### 取消延时不能只写 `setTimeout`

本地模拟延迟或做指数退避重试时，如果只 `await new Promise(r => setTimeout(r, ms))`，用户点停止后进程还得白等好几秒。`sse-client.ts` 里的 `sleepWithAbort` 处理了另一个隐蔽问题——**监听器泄漏**：

```ts
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // 定时器正常到期后必须移除监听，否则长循环会在同一个 AbortSignal 上堆积大量闭包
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

---

## 5. 真实工程里怎么携带 Harness 元数据？—— `dsh` 的 HTTP 扩展设计

在 `dsh` 的协议设计里，对 Harness 专用字段定了一条很克制的规矩：**所有专用 HTTP 标头和 JSON 扩展字段，全部放在 `messages`、系统提示词和工具 schema 之外**，既不增加模型输入 Token，也不影响 KV Cache 前缀。这套线协议扩展与两阶段水位提交（2PC）将在阶段 9.4 亲手实现。

常用 HTTP 标头：

| 标头 | 出现条件 | 用途 |
| :--- | :--- | :--- |
| `user-agent` | 每个提供方 HTTP 请求 | 应用身份（默认 `deepseek-harness`）加 `dsh-profile/<profile>` |
| `x-deepseek-harness-user-id` | 每个已授权的模型请求 | Harness home 的稳定匿名 UUID（鉴权失败时不发） |
| `x-deepseek-harness-session-id` | 携带会话 id 的模型请求 | 当前请求的精确 `sessionId` |
| `x-deepseek-harness-compact` | `purpose` 为 `compaction` | 字面字符串 `1`，方便网关区分压缩流量 |
| `x-deepseek-harness-session-type` | 发起会话 `origin: subagent` | 字面字符串 `subagent` |
| `x-deepseek-harness-subagent-parent-session-id` | subagent 记录了直接创建者 id | 关联直接父会话 id |

请求正文顶层扩展（与 `messages` 同级，使用 `dsh_` 前缀）：

- `dsh_plugin_packages`：上报当前存活的 Loader-backed 插件包 `(name, version?)` 清单，按名称和版本排序去重；
- `dsh_session_log`：向符合条件的端点（默认仅 `deepseek.com` 及其子域名，可通过 `DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS` 追加精确主机名）上传会话日志的一段连续事件后缀，单次大小受 `maxBytes`（默认 8 MiB）限制。

适配器在收到 **HTTP 2xx 之后、开始读取 SSE 响应体之前** 就运行已准备的 `accept()` 事务。对 `dsh_session_log` 而言，这会追加一条 `session-log-deepseek/delivery-accepted` 事件记录水位 `throughSeq`。传输失败或非 2xx 时水位不推进，后续请求会重发同一段后缀——宁可产生重复，也绝不制造序号缺口。

![阶段 0：推理两阶段时间轴、KV Cache 前缀复用与 DSH 协议外置](/images/stage0-prefill-decode-timeline.svg)

---

## 6. 动手实验与思考题

运行实验脚本，看一段含中文的 CRLF SSE 报文被每 3 字节切一刀后如何无损还原：

```bash
pnpm stage0:ex2
```

**思考题：**
1. 把 `sse-client.ts` 中 `decoder.decode(value, { stream: true })` 的 `{ stream: true }` 临时去掉再跑 `pnpm stage0:ex2`，观察具体哪几个汉字变坏了。（验证后记得改回。）
2. 如果流正常结束时最后一条 `data:` 后面没有 `\n\n`，`parseSseStream` 是靠哪几行代码救回它的？
3. 在 `DeepSeekHttpClient` 中，捕获 `fetch` 异常后为什么选择 `yield { type: 'error', ... }` 而不是直接 `throw`？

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

## 7. 前沿拓展与延伸阅读

1. **SSE vs WebSocket vs HTTP/2 Streaming**：
   - LLM 推理接口仍以 **HTTP POST + SSE** 为主流（无状态、CDN/负载均衡友好、断线重试简单、天然单向推送）；
   - 实时语音 / 双向全双工 Live API 使用 WebSocket 或 WebRTC；
   - Web UI 前后端同步，`deepseek-harness` 同样采用轻量的 Session-Follow 流机制。
2. **动手挑战**：给 `parseSseStream` 增加 `event:` 字段解析（例如区分 `event: ping` 和 `event: message`），返回 `{ event: string, data: string }` 并补一条单元测试。
3. **下一讲**：[0.3 KV Cache、Prefix Caching 与上下文经济学](/stages/stage-00/03-kv-cache-and-context-economics)。
