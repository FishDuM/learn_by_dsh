# 第 3 篇：Vite 热更新机制与流式聊天 UI 实战

前两篇里，我们把 React 自身的思维方式打通了：声明式 UI、组件树与单向数据流、`useEffect` 处理外部副作用、受控表单接管输入、`useReducer` 收拢状态转换。

但真要把它做成浏览器里能用的 AI 聊天界面，还差最后两块拼图：第一块是**工程工具链**——我们写的 `.tsx` 和 TypeScript 代码，Vite 到底是怎么在几毫秒内送到浏览器跑起来，又怎么在上线前打包的？第二块是**真实的流式网络交互**——当大模型后端通过 HTTP 流（SSE / 分块传输）一个 token 一个 token 往外吐字时，前端怎么一边稳定解码中文字符、一边丝滑追加气泡、一边还能让用户随时点下「停止生成」？

这一篇我们把这两块拼图严丝合缝地拼起来。

---

## 1. Vite 为什么快：开发态原生 ESM + HMR，生产态才打包

在早年的前端工程里，启动一个本地开发服务器往往要等十几秒甚至更久。原因在于老派打包工具（如经典配置的 Webpack）的思路是：**不管你现在只打开了首页，它都要先把整个项目的所有文件、所有依赖全部翻译、合并、打包成一个巨大的 bundle，然后才允许你开始预览。** 项目越大，改动一行代码后重新打包的等待时间就越长。

Vite 把「开发」和「上线」这两件事彻底分开了，用各自最合适的手段去处理：

![Vite 开发态原生 ESM 与 HMR 流水线](/images/f03-vite-hmr-pipeline.svg)

### 开发阶段（`vite dev`）：按需编译 + 原生 ESM

现代浏览器早就原生支持 `<script type="module">`（ES Modules）。Vite 开发服务器利用了这一点：启动的时候，它**根本不打包你的业务源码**。

- 对于几乎不会变的第三方依赖（比如 `react`、`react-dom`），Vite 只在首次启动时用 esbuild 极速做一次**依赖预构建（Pre-bundling）**，顺便把 CommonJS 包转成 ESM、把散落几百个小文件的依赖合并起来，减少浏览器的请求风暴。
- 对于你自己写的 `.tsx` 和 `.ts` 业务文件，浏览器请求哪一个，Vite 服务器才现场转译哪一个，然后直接以原生 ESM 的形式返回给浏览器。你改了 `MessageBubble.tsx` 里的一个颜色值，Vite 不需要重编整个项目，它只通过 WebSocket 推送一条**热模块替换（HMR，Hot Module Replacement）**消息，让浏览器只把 `MessageBubble` 这一个模块换掉。页面连刷新都不用，你正在编辑的草稿、滚动位置、甚至已经聊到一半的消息列表全都原封不动保留着。

### 生产阶段（`vite build`）：打包、摇树优化与压缩

那既然浏览器原生支持 ESM，为什么上线前还要跑一次 `vite build` 呢？

原因很现实：在真实公网上，几百上千个零散的 ES 模块会产生大量网络往返（RTT），而且浏览器本身也不能直接执行未转译的 TypeScript 和 JSX。生产构建时，Vite 会用 Rollup 把依赖图合并成数量合理的静态产物，同时完成三件事：

1. **Tree-shaking（摇树优化）**：把你引入但根本没用到过的死代码安全剔除掉，缩小下载体积。
2. **代码分割与按需加载**：把不常变化的框架代码、不同页面的代码拆成独立的 chunk，充分利用浏览器缓存。
3. **压缩与指纹哈希**：压缩变量名和空白，并在文件名里加上内容哈希（比如 `index-a3f91c2b.js`），确保你发新版时用户不会吃到过期缓存。

记住这个对比就足够在排查问题时少走很多弯路：**开发态报错看的是单个模块和源码行号；生产态产物是经过合并压缩的静态文件，一旦出现「本地好好的、打包上线就不行」，多半要检查环境变量前缀（`VITE_`）、静态资源路径，或者动态 `import` 是否在打包时被静态分析覆盖到。**

---

## 2. 流式聊天 UI 的完整数据流：不只是 `fetch().then(r => r.json())`

普通 REST 接口很好写：`await fetch('/api/user')`，等服务器把整段 JSON 一次性发完，再 `await res.json()` 就拿到了。但大模型聊天接口不能这么干——如果模型要写 600 字，整段等它算完再显示，用户要对着白屏干瞪 10 秒钟。

所以聊天接口通常采用**流式响应（Streaming / Server-Sent Events）**。连接建立后，HTTP 响应体并不会立刻结束，而是像拧开水龙头一样，源源不断地往浏览器推字节块（`Uint8Array`）。

![React 流式聊天 UI 与 SSE 数据流](/images/f03-react-sse-chat-flow.svg)

在浏览器端消费这条流，有三个非常容易踩坑、但处理好之后就会格外稳健的工程细节：

### 细节一：UTF-8 中文字符会被网络分片腰斩

一个汉字在 UTF-8 编码下通常占 3 个字节。TCP 分包和 HTTP 分块传输**完全不关心字符边界**，很可能上一包刚好把某个汉字的前 2 个字节送过来了，剩下 1 个字节在下一包才到。

如果你粗暴地每收到一个 `Uint8Array` 就调用 `new TextDecoder().decode(chunk)`（不带选项），这个被腰斩的汉字就会被解成一个刺眼的乱码替换符 `U+FFFD`。

正确的写法是在流开始前只创建一个解码器，并在循环里传 `{ stream: true }`：

```ts
const decoder = new TextDecoder('utf-8')
const textChunk = decoder.decode(value, { stream: true })
```

加上 `{ stream: true }` 之后，解码器会把末尾没凑齐完整汉字的那 1～2 个字节暂存在内部缓冲区里，等下一包字节到了再拼起来输出。最后在流彻底结束（`done === true`）时，再调用一次不带参数的 `decoder.decode()` 把残留字节冲刷干净。

### 细节二：SSE 是按「行」组织的协议，数据包不等于消息行

标准的 SSE 响应体大致长这样：

```text
data: {"delta":"你"}

data: {"delta":"好"}

data: [DONE]
```

和 UTF-8 字节同理，一次 `reader.read()` 返回的字符串可能只包含半行 `data: {"del`，也可能一次包含三行。所以必须维护一个 `buffer` 字符串：每次把新解码的文本拼到 `buffer` 末尾，按 `\n` 切分，**把最后那一段可能还没遇到换行符的残片留回 `buffer` 里**，只处理前面已经完整结束的行。

### 细节三：用户点击「停止」要用 `AbortController`

大模型回复跑偏或者太长时，用户肯定希望点一下「停止」按钮就立刻掐断。这靠的是浏览器和 Node 都原生支持的 **`AbortController`**：

1. 发起请求前，新建 `const controller = new AbortController()`，并把它存进 `useRef`（注意：用 `useRef` 而不是 `useState`，因为替换 controller 实例本身不需要触发页面重新渲染）。
2. 把 `controller.signal` 传给 `fetch(url, { method: 'POST', signal: controller.signal, ... })`。
3. 当用户点击「停止」按钮（或者组件卸载触发 `useEffect` 清理函数）时，调用 `controller.abort()`。底层的 HTTP 连接会被浏览器真正取消，模型网关也能收到断开信号停止继续算 token，省下真金白银。
4. 在 `catch (err)` 里一定要区分「用户主动取消」和「真正的网络故障」：当 `err instanceof DOMException && err.name === 'AbortError'` 时，应该派发 `{ type: 'abort' }` 正常收尾，而不是弹出一句吓人的红字报错。

---

## 3. 用可测试的状态机驱动流式聊天：`chatReducer` 的完整设计

结合上一篇的 `useReducer` 思路，我们可以参照 `my-dsh/packages/ui-labs/src/react-chat-state.ts` 的设计，把聊天 UI 的全部状态转换抽成一个纯粹、零依赖、方便测试的状态机模块。先明确它有哪些状态和动作：

- `idle`：空闲状态，输入框可编辑、发送按钮可用。
- `streaming`：正在流式接收回复，发送按钮切换为「停止」，`activeAssistantId` 指向当前正在生长的那条助手气泡。
- `aborted`：用户主动点停止后的状态，已生成的半截回复**必须保留**在屏幕上，并且界面恢复到可以继续提问的状态。
- `error`：真正的网络或服务异常，保留已有消息并显示 `errorMessage`。

下面是完整的 `react-chat-state.ts` 状态机实现（零省略，可以直接在 React 组件和 Node 测试脚本里共用）：

```ts
export type ChatRole = 'user' | 'assistant'

export interface ChatMessage {
  id: string
  role: ChatRole
  content: string
  status?: 'streaming' | 'done' | 'aborted' | 'error'
}

export type ChatPhase = 'idle' | 'streaming' | 'error'

export interface ChatState {
  messages: ChatMessage[]
  phase: ChatPhase
  activeAssistantId: string | null
  errorMessage: string | null
}

export type ChatAction =
  | { type: 'START_SEND'; userId: string; assistantId: string; prompt: string }
  | { type: 'STREAM_DELTA'; delta: string }
  | { type: 'STREAM_DONE' }
  | { type: 'STREAM_ABORT' }
  | { type: 'STREAM_ERROR'; message: string }
  | { type: 'RESET_CHAT' }

export const initialChatState: ChatState = {
  messages: [],
  phase: 'idle',
  activeAssistantId: null,
  errorMessage: null,
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'START_SEND': {
      const userMessage: ChatMessage = {
        id: action.userId,
        role: 'user',
        content: action.prompt,
        status: 'done',
      }
      const assistantMessage: ChatMessage = {
        id: action.assistantId,
        role: 'assistant',
        content: '',
        status: 'streaming',
      }
      return {
        messages: [...state.messages, userMessage, assistantMessage],
        phase: 'streaming',
        activeAssistantId: action.assistantId,
        errorMessage: null,
      }
    }

    case 'STREAM_DELTA': {
      if (state.phase !== 'streaming' || !state.activeAssistantId) {
        return state
      }
      return {
        ...state,
        messages: state.messages.map((msg) =>
          msg.id === state.activeAssistantId
            ? { ...msg, content: msg.content + action.delta }
            : msg,
        ),
      }
    }

    case 'STREAM_DONE': {
      if (!state.activeAssistantId) {
        return { ...state, phase: 'idle' }
      }
      return {
        ...state,
        phase: 'idle',
        activeAssistantId: null,
        messages: state.messages.map((msg) =>
          msg.id === state.activeAssistantId ? { ...msg, status: 'done' } : msg,
        ),
      }
    }

    case 'STREAM_ABORT': {
      if (!state.activeAssistantId) {
        return { ...state, phase: 'idle' }
      }
      return {
        ...state,
        phase: 'idle',
        activeAssistantId: null,
        messages: state.messages.map((msg) =>
          msg.id === state.activeAssistantId ? { ...msg, status: 'aborted' } : msg,
        ),
      }
    }

    case 'STREAM_ERROR': {
      return {
        ...state,
        phase: 'error',
        errorMessage: action.message,
        activeAssistantId: null,
        messages: state.messages.map((msg) =>
          msg.id === state.activeAssistantId ? { ...msg, status: 'error' } : msg,
        ),
      }
    }

    case 'RESET_CHAT':
      return initialChatState
  }
}
```

这里有一个很值得留意的防御细节：在 `STREAM_DELTA` 分支里，我们加了 `if (state.phase !== 'streaming' || !state.activeAssistantId) return state`。为什么要多写这一行？因为在真实网络环境里，即使你已经调用了 `controller.abort()`，队列里偶尔仍可能滑进来最后一个已经解码的微任务分片。有了这道守卫，已经被停止的气泡绝不会在停下之后又莫名其妙多吐出两个字。

---

## 4. 把 `fetch`、`TextDecoder`、`AbortController` 和 `chatReducer` 接起来

现在我们来写完整的流式聊天组件 `StreamingChatPanel`。仔细看它是怎么把 `useReducer`、`useRef`、`useEffect`（卸载时自动取消未完成请求）和流式解码环环相扣组装起来的：

```tsx
import { type FormEvent, useEffect, useReducer, useRef, useState } from 'react'
import { chatReducer, initialChatState } from './react-chat-state'

interface StreamingChatPanelProps {
  endpoint?: string
}

function parseSseDelta(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]' || payload === '') return null
  try {
    const parsed = JSON.parse(payload) as { delta?: unknown }
    return typeof parsed.delta === 'string' ? parsed.delta : null
  } catch {
    return null
  }
}

export function StreamingChatPanel({ endpoint = '/api/chat/stream' }: StreamingChatPanelProps) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState)
  const [draft, setDraft] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  const isStreaming = state.phase === 'streaming'

  // 每次消息列表变化时，平滑滚动到最底部
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [state.messages])

  // 组件卸载时兜底取消尚未结束的流式请求
  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  function handleStop() {
    abortRef.current?.abort()
    abortRef.current = null
  }

  async function handleSend(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const prompt = draft.trim()
    if (!prompt || isStreaming) return

    const controller = new AbortController()
    abortRef.current = controller

    dispatch({
      type: 'START_SEND',
      userId: `u-${Date.now()}`,
      assistantId: `a-${Date.now()}`,
      prompt,
    })
    setDraft('')

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal: controller.signal,
      })

      if (!response.ok || !response.body) {
        throw new Error(`服务返回异常状态: ${response.status}`)
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          const delta = parseSseDelta(line)
          if (delta !== null) {
            dispatch({ type: 'STREAM_DELTA', delta })
          }
        }
      }

      // 冲刷解码器内部可能残留的最后一个字符与缓冲区末尾行
      buffer += decoder.decode()
      if (buffer.trim().length > 0) {
        const tailDelta = parseSseDelta(buffer)
        if (tailDelta !== null) {
          dispatch({ type: 'STREAM_DELTA', delta: tailDelta })
        }
      }

      dispatch({ type: 'STREAM_DONE' })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        dispatch({ type: 'STREAM_ABORT' })
        return
      }
      const message = err instanceof Error ? err.message : '未知网络错误'
      dispatch({ type: 'STREAM_ERROR', message })
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
    }
  }

  return (
    <main style={{ maxWidth: 680, margin: '24px auto', fontFamily: 'sans-serif' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1>流式聊天实验室</h1>
        <button
          type="button"
          disabled={isStreaming}
          onClick={() => dispatch({ type: 'RESET_CHAT' })}
        >
          清空对话
        </button>
      </header>

      <section style={{ minHeight: 280, padding: '12px 0' }}>
        {state.messages.map((msg) => (
          <article
            key={msg.id}
            style={{
              padding: '10px 14px',
              borderRadius: 10,
              marginBottom: 8,
              background: msg.role === 'user' ? '#e0f2fe' : '#f1f5f9',
            }}
          >
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>
              {msg.role === 'user' ? '你' : '助手'}
              {msg.status === 'streaming' ? ' · 生成中…' : ''}
              {msg.status === 'aborted' ? ' · 已停止' : ''}
              {msg.status === 'error' ? ' · 出错' : ''}
            </div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{msg.content || (msg.status === 'streaming' ? '思考中…' : '')}</div>
          </article>
        ))}
        <div ref={bottomRef} />
      </section>

      {state.errorMessage ? (
        <p style={{ color: '#dc2626', fontSize: 14 }}>请求失败：{state.errorMessage}</p>
      ) : null}

      <form onSubmit={handleSend} style={{ display: 'flex', gap: 8 }}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="输入问题，按回车发送..."
          style={{ flex: 1, padding: '8px 12px' }}
        />
        {isStreaming ? (
          <button type="button" onClick={handleStop}>
            停止
          </button>
        ) : (
          <button type="submit" disabled={!draft.trim()}>
            发送
          </button>
        )}
      </form>
    </main>
  )
}
```

把这段代码从头到尾过一遍，你会看到 `finally` 块里有一句很细心的判断：`if (abortRef.current === controller) { abortRef.current = null }`。这是为了防止旧请求异步收尾时，不小心把用户紧接着发起的新请求的 `AbortController` 引用给清空了。写异步流式 UI 时，这类「只清理自己那一份」的边界守卫特别重要。

---

## 动手练习

1. **用 Vite 体验一次 HMR 与 `vite build` 的差异**：在你的本地 React + Vite 练习项目里启动 `npm run dev`，打开浏览器 DevTools 的 Network 面板（筛选 `JS`），感受源码是以一个个独立模块按需加载的；修改任意组件的文案保存，观察页面没有整页刷新但文案已变。再执行 `npm run build`，对比 `dist/assets/` 下生成的带哈希合并文件。
2. **模拟 UTF-8 汉字被腰斩**：在 Node 里把 `'你好世界'` 用 `new TextEncoder().encode('你好世界')` 编码成 `Uint8Array`，故意在第 2 个字节和第 4 个字节处把它切成三段。分别用不带参数的 `decoder.decode(part)` 和带 `{ stream: true }` 的解码器拼装，亲眼对比乱码与正常中文的差异。
3. **验证 `chatReducer` 的防御守卫**：用 Node 写一个断言脚本，先后执行 `START_SEND` -> `STREAM_DELTA('你')` -> `STREAM_ABORT` -> `STREAM_DELTA('好')`。确认在 `STREAM_ABORT` 之后晚到的那个 `'好'` 不会污染已经被停止的气泡内容。
4. **加上「重试上一问」功能**：当 `state.phase === 'error'` 时，在错误提示旁边放一个「重试」按钮。点击后取最后一条 `role === 'user'` 的消息内容重新走一次流式发送流程，同时思考：是应该复用原来的 `handleSend` 还是把流式请求抽成一个独立的函数 `startStream(prompt)`？
