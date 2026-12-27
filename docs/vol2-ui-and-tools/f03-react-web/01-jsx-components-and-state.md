# 第 1 篇：JSX、组件拆分与不可变状态——React 到底在替你省什么心

前几篇里，我们一直在终端和命令行里打交道。输入一段文本，进程跑起来，标准输出吐出一行行文字。但真要把智能体交给用户使用，大多数人期待的还是一个打开浏览器就能聊天的界面：左边是历史会话列表，中间是不断往下滚的消息气泡，底部是一个能输入问题、能发送、还能随时点「停止」的输入框。

如果只用浏览器原生的 HTML、CSS 和 JavaScript 来做这样一个页面，一开始似乎不难。写几个 `<div>`，用 `document.getElementById` 把按钮找出来，绑上 `addEventListener`，收到新消息就 `document.createElement('p')` 塞进去。可只要页面稍微复杂一点——比如消息要支持编辑、重试、切换会话、显示「正在生成」的微光状态、还要在流式输出时实时更新最后一条气泡——代码很快就会变得难以维护。

这一篇不急着堆砌 API，我们先站在白板前把 React 最核心的思路理清楚：**界面为什么不适合一步步「命令式」修改？JSX 到底是什么？为什么改普通变量不会让屏幕刷新？以及 React 的组件树、单向数据流和 Virtual DOM 各自解决什么问题。**

---

## 1. 为什么手写 DOM 操作会迅速失控

在没有前端框架的年代，我们写界面通常采用「命令式」的方式：发生了一个事件，你就要亲自指挥浏览器去修改每一个受影响的节点。

举个聊天页里的常见场景。用户点下「发送」按钮后，页面上至少有五处地方要同时变化：

1. 输入框里的文字要清空，光标最好还留在里面。
2. 消息列表末尾要追加一条「用户消息」气泡，并滚动到底部。
3. 发送按钮要变成禁用状态，或者切换成「停止生成」按钮。
4. 列表里要多出一个「模型正在思考…」的占位提示。
5. 如果这是这个会话的第一条消息，左侧边栏的会话标题也要从「新对话」改成用户刚才问的那句话。

如果用原生 DOM 写，你的事件处理函数里很快就会塞满类似这样的代码：

```ts
// 命令式写法：每一次状态变化，你都要亲手同步所有相关的 DOM 节点
function handleSend(text: string) {
  const input = document.getElementById('chat-input') as HTMLInputElement
  const list = document.getElementById('message-list') as HTMLDivElement
  const sendBtn = document.getElementById('send-btn') as HTMLButtonElement
  const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement
  const statusBar = document.getElementById('status-bar') as HTMLSpanElement

  input.value = ''
  sendBtn.disabled = true
  sendBtn.hidden = true
  stopBtn.hidden = false
  statusBar.textContent = '正在生成…'

  const bubble = document.createElement('div')
  bubble.className = 'bubble user'
  bubble.textContent = text
  list.appendChild(bubble)
}
```

这段代码刚写完的时候看起来挺直白，问题出在**状态转移的数量会随着功能指数级增长**。过两天产品加了「生成出错时显示重试按钮」，再过两天又加了「用户点击切换另一个会话时，要把上一个会话的错误提示清掉、把停止按钮收起来、把新会话的历史气泡全部重画」。很快，你会发现自己写了一堆 `if (isLoading && !hasError && activeId === prevId)`，只要漏掉任意一处 `hidden = true`，界面上就会出现一个幽灵按钮或者残留的错误红字。

这些 bug 的共同根源，是你把**「界面应该长什么样」**分散写进了几十个事件回调的修改动作里。画面本身没有一个单一的真相来源（Single Source of Truth），而是散落在浏览器 DOM 树的各个属性上。

React 换了一种完全不同的思路，叫做**声明式 UI**。你不再指挥浏览器「把哪个按钮隐藏、把哪个文字改成什么」，而是把整个界面写成**当前状态的一个纯函数**：

```text
UI = f(state)
```

只要你把「现在有哪些消息」「输入框里是什么字」「是不是正在生成」这些数据描述清楚，剩下「需要新增哪个节点、删掉哪个节点、更新哪个文本」的脏活，全交给 React 去计算和同步。当你切换会话时，你只需要把 `activeSessionId` 和 `messages` 换掉，页面上所有依赖它们的角落会自动跟着变成正确的新状态，不会再有漏改的幽灵按钮。

---

## 2. JSX 的本质：它不是 HTML，而是函数调用的语法糖

第一次打开 React 代码文件，很多人都会被函数 `return` 里面直接写的尖括号吓一跳：JavaScript 里怎么突然混进了 HTML？

```tsx
export function MessageBubble(props: { role: 'user' | 'assistant'; text: string }) {
  const isUser = props.role === 'user'
  return (
    <div className={isUser ? 'bubble bubble-user' : 'bubble bubble-assistant'}>
      <span className="bubble-role">{isUser ? '你' : '助手'}</span>
      <p className="bubble-text">{props.text}</p>
    </div>
  )
}
```

其实，浏览器从来不认识 JSX。我们在工程里写下的 `.tsx` 文件，在交给浏览器运行之前，都会先经过编译器（比如 Vite 内置的 esbuild / SWC）或 TypeScript 的转译。转译之后，上面那段看起来像 HTML 的代码，会被原封不动地翻译成普通的 JavaScript 函数调用。

在现代 React 17 及以后的自动 JSX 运行时里，它大致长这样：

```js
import { jsx as _jsx, jsxs as _jsxs } from 'react/jsx-runtime'

export function MessageBubble(props) {
  const isUser = props.role === 'user'
  return _jsxs('div', {
    className: isUser ? 'bubble bubble-user' : 'bubble bubble-assistant',
    children: [
      _jsx('span', {
        className: 'bubble-role',
        children: isUser ? '你' : '助手',
      }),
      _jsx('p', {
        className: 'bubble-text',
        children: props.text,
      }),
    ],
  })
}
```

而 `_jsx(...)` 返回的东西也一点都不神秘，它只是一个非常轻量的普通 JavaScript 对象，通常叫作 **React 元素（React Element）**。它大概记录了三件事：标签类型（比如 `'div'`）、属性对象（比如 `className`、`children`），以及用来区分身份的 `key`。它本身**不是**浏览器里沉重的真实 DOM 节点，只是你在内存里画的一张「施工蓝图」。

想通了「JSX 就是函数调用」这个事实，很多初学者常犯的困惑一下子就迎刃而解了：

- **为什么写 `className` 而不是 `class`？** 因为在 JavaScript 对象里，`class` 是关键字，而 DOM 节点对应的 JS 属性本来就叫 `className`。
- **为什么最外层只能返回一个元素，或者要包一层 `<>...</>`（Fragment）？** 因为一个 JavaScript 函数一次只能 `return` 一个值，你不能直接 `return a, b` 期望返回两个独立的对象。
- **为什么花括号 `{...}` 里能写表达式，却不能直接写 `if` 或 `for` 语句？** 因为花括号里放的其实是函数调用的参数位。函数参数位置只能接受有值的表达式（例如三元运算 `cond ? a : b`、数组 `.map(...)`），而不能塞进 `if (...) { ... }` 这样的控制流语句。
- **为什么组件名必须大写字母开头？** 编译器靠首字母大小写来区分「原生 HTML 标签」和「你自己写的函数组件」。`<div />` 会被编译成字符串 `'div'`，而 `<MessageBubble />` 会被编译成函数引用 `MessageBubble`。

---

## 3. 像搭积木一样拆分聊天界面：组件树与 `props`

如果把整个聊天网页的所有 JSX 都塞进一个 `App` 函数里，几百行之后它一样会变得很难读。React 的第二个核心想法是**组件化**：把页面按职责拆成一棵树，每个组件只负责把自己那一小块界面描述清楚。

![React 组件树与单向数据流](/images/f03-react-component-tree.svg)

拿一个典型的 AI 聊天页面来画这棵树，通常会分成四层：

- 顶层的 `App` 持有全局会话状态，比如当前消息列表 `messages`、是否正在生成 `isStreaming`。
- 中间层分成负责展示的 `MessageList` 和负责输入的 `Composer`。
- 叶子层则是最细粒度的 `MessageBubble`，它甚至不知道「网络请求」和「输入框」的存在，只管把传给它的 `role` 和 `content` 渲染成一个气泡。

在 React 里，父组件向子组件传递数据靠的是 **`props`**。你可以把 `props` 直接理解成普通函数的参数：

```tsx
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface MessageBubbleProps {
  message: ChatMessage
}

export function MessageBubble({ message }: MessageBubbleProps) {
  const label = message.role === 'user' ? '用户' : '助手'
  return (
    <article className={`bubble bubble-${message.role}`}>
      <strong>{label}</strong>
      <p>{message.content}</p>
    </article>
  )
}

interface MessageListProps {
  messages: ChatMessage[]
  isStreaming: boolean
}

export function MessageList({ messages, isStreaming }: MessageListProps) {
  return (
    <section className="message-list">
      {messages.map((msg) => (
        <MessageBubble key={msg.id} message={msg} />
      ))}
      {isStreaming ? <p className="streaming-hint">正在接收回复…</p> : null}
    </section>
  )
}
```

这里有两条非常重要的规矩，写 React 的时候几乎每天都要用到。

第一条叫**单向数据流（One-Way Data Flow）**。数据总是从树根往叶子流：父组件把 `messages` 传给 `MessageList`，`MessageList` 再把单条 `message` 传给 `MessageBubble`。子组件拿到 `props` 以后只能读，**绝对不能直接改写 `props`**。那如果子组件（比如底部的 `Composer` 输入框）想通知父组件「用户点了发送」呢？做法很简单：父组件把一个**回调函数**（比如 `onSend`）也当成 `prop` 传下去，子组件在按钮点击时调用这个回调函数，把新数据「报上去」。

第二条是渲染列表时必须给每一项一个**稳定且唯一的 `key`**。像上面的 `key={msg.id}`，它就像是每个气泡的身份证号。如果列表顺序发生变化、或者前面插入了一条系统提示、或者某一条消息被删除，React 靠 `key` 来认出「原来这个气泡只是往后挪了一位，不是删掉重建了一个全新的气泡」。很多人图省事会写 `key={index}`，在纯静态只读列表里看不出问题，可一旦列表支持删除、重排或流式插值，用数组下标当 `key` 就会导致输入焦点跑偏、动画错位甚至把旧消息的内容张冠李戴。

---

## 4. 为什么改普通变量不会触发重新渲染

初学 React 的人几乎百分之百会踩过同一个坑：在组件函数里写一个 `let count = 0`，按钮点击时执行 `count += 1`，控制台里打印出来明明已经变成 `1`、`2`、`3` 了，可屏幕上的数字死活停在 `0` 不动。

```tsx
// 反例：普通局部变量无法触发界面更新
export function BrokenCounter() {
  let count = 0

  function handleClick() {
    count += 1
    console.log('现在的 count 是:', count) // 控制台会变，但屏幕不会变
  }

  return <button onClick={handleClick}>点了 {count} 次</button>
}
```

停下来想一秒钟，就会明白这其实非常符合 JavaScript 的运行规律：

1. React 根本**没有**派人在内存里盯梢你声明的普通变量 `let count`。你把 `count` 从 `0` 改成 `1`，React 对这件事一无所知，当然不会再去调用 `BrokenCounter()` 生成新的 JSX 蓝图。
2. 更糟的是，就算别的理由触发了这个组件的重新渲染，React 会**重新调用一次** `BrokenCounter()` 函数。函数体一重新执行，`let count = 0` 又会被初始化回 `0`，你刚才攒下的所有修改瞬间清零。

要让一个值既能**跨渲染保留下来**，又能在修改时**明确通知 React 重新画一次界面**，就必须使用 React 提供的 `useState`。

```tsx
import { useState } from 'react'

export function WorkingCounter() {
  const [count, setCount] = useState(0)

  function handleClick() {
    setCount((prev) => prev + 1)
  }

  return <button onClick={handleClick}>点了 {count} 次</button>
}
```

你可以把 `useState(0)` 想象成跟 React 前台租了一个带编号的储物柜。第一次渲染时，柜子里放了初始值 `0`，`useState` 返回一个二元组：柜子里当前的值 `count`，以及一把专门用来换东西的钥匙 `setCount`。以后每当你调用 `setCount(新值)`，React 做两件事：先更新储物柜里的数据，然后排期重新调用你的组件函数，让 `UI = f(state)` 算出新的画面。

这里还要特别留意一个高频细节：为什么推荐写 `setCount((prev) => prev + 1)`（函数式更新），而不是直接写 `setCount(count + 1)`？因为**单次渲染里拿到的 `count` 是一个快照（Snapshot）**。如果在同一个事件回调里连续调用两次 `setCount(count + 1)`，两次读到的 `count` 都是当前渲染那一帧的旧值（比如都是 `0`），最终只会加 `1`；而传入更新函数 `(prev) => prev + 1`，React 会把它们排成队列，第二次能拿到第一次算出来的 `1`，最终稳稳变成 `2`。

---

## 5. 不可变数据（Immutability）：为什么不能直接 `messages.push(...)`

理解了 `useState` 之后，紧接着就会遇到第二个经典坑：状态是数组或者对象时，直接原地修改它，界面还是不更新。

```tsx
// 反例：原地修改数组，引用地址没有变
function handleAddMessageBad() {
  messages.push({ id: 'm3', role: 'user', content: '你好' })
  setMessages(messages) // React 认为「前后是同一个对象」，直接跳过重绘！
}
```

为什么 React 会忽略这次更新？因为 React 在决定「需不需要重新渲染」时，不会把一个可能有几千条消息的大数组逐个字段翻出来深比较——那太慢了。它用的是**引用相等性检查（底层是 `Object.is(prevState, nextState)`）**。你调用 `messages.push(...)` 时，只是往原来的数组箱子里塞了一张新纸条，箱子本身在内存里的地址一点没变。`Object.is(oldRef, oldRef)` 返回 `true`，React 就放心地以为「什么都没变，省得重画了」。

正确的做法是遵循**不可变更新（Immutability）**：每次要改对象或数组时，不要动旧的，而是创建一个包含改动的新拷贝，把新引用交给 `setMessages`。

```tsx
// 正例：生成新数组和新对象，旧引用保持原样
function handleAddMessage(text: string) {
  const nextMessage: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'user',
    content: text,
  }
  setMessages((prev) => [...prev, nextMessage])
}

// 更新数组里的某一条（例如流式输出时给最后一条助手消息追加文字）
function handleAppendChunk(targetId: string, chunk: string) {
  setMessages((prev) =>
    prev.map((msg) =>
      msg.id === targetId ? { ...msg, content: msg.content + chunk } : msg,
    ),
  )
}
```

这套「只换新壳、不动旧值」的习惯除了让 React 的 `Object.is` 检查又快又准，还有两个额外的好处：一是**历史状态不会被悄悄篡改**，排查 bug 时更容易对比更新前后的差异；二是未受影响的其他消息对象（`msg.id !== targetId`）仍然保留着原来的引用地址，方便 React 后续做性能优化。

---

## 6. 渲染周期与 Virtual DOM diff 的直觉

很多初学者听说「每次状态一变，整个组件函数都会重新执行一遍」，心里都会打鼓：那要是页面上有几百条聊天消息，每来一个 token 都要调用 `setMessages`，岂不是要把整个 DOM 树推倒重建？浏览器不会卡死吗？

这里就轮到 React 的渲染周期和 **Virtual DOM（虚拟 DOM）Diff** 出场了。

![React 状态更新与渲染周期](/images/f03-react-state-render-cycle.svg)

在浏览器里，真正耗时的是**操作真实 DOM 节点以及触发浏览器重新排版（Layout）和绘制（Paint）**；相比之下，在 JavaScript 内存里执行一次普通函数、生成几百个轻量 JS 对象，速度是微秒级别的，几乎没有负担。

React 把一次更新拆成了三个清晰的阶段：

1. **触发（Trigger）**：你调用了 `setState`（或父组件重新渲染了），React 标记这个组件需要更新，把这次变更放进调度队列里。
2. **渲染与 Diff（Render / Reconciliation）**：React 重新调用你的组件函数，得到一棵新的虚拟节点树（New Blueprint）。然后把它和上一次渲染留下的旧虚拟树（Old Blueprint）做一次同层比对。因为对比规则做了务实的假设（同类型节点原地对比属性，不同类型直接整棵替换，同层列表靠 `key` 对齐），React 能在极短时间里算出一个最小的改动清单——比如「第 1 条到第 19 条气泡一点没变，只有第 20 条气泡里的文本节点从 `'你好'` 变成了 `'你好，很高兴'`」。
3. **提交（Commit）**：React 把刚才算出来的那**一小撮最小变更**一次性应用到浏览器的真实 DOM 上。前 19 条气泡的真实 DOM 节点纹丝不动，连用户正在选中的文字高亮都不会被打断。

记住这个直觉就够用了：**在 React 里，「重新渲染（Re-render）」的意思只是「重新调用函数算一遍蓝图」，并不等于「把真实网页推倒重画」。**

---

## 7. 把这些积木拼成第一个最小可运行的聊天组件

下面这段代码把刚才讲的所有概念——声明式 UI、JSX、组件拆分、`props`、`key`、`useState` 和不可变更新——组装成了一个完整的最小聊天组件，没有任何省略，你可以直接放进任意 React + TypeScript 项目里跑起来。

```tsx
import { useState } from 'react'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface MessageBubbleProps {
  message: ChatMessage
}

function MessageBubble({ message }: MessageBubbleProps) {
  const isUser = message.role === 'user'
  return (
    <article
      style={{
        padding: '10px 14px',
        borderRadius: 10,
        marginBottom: 8,
        background: isUser ? '#e0f2fe' : '#f1f5f9',
      }}
    >
      <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>
        {isUser ? '你' : '助手'}
      </div>
      <div>{message.content}</div>
    </article>
  )
}

interface MessageListProps {
  messages: ChatMessage[]
}

function MessageList({ messages }: MessageListProps) {
  if (messages.length === 0) {
    return <p style={{ color: '#64748b' }}>还没有消息，试着发送第一句话吧。</p>
  }

  return (
    <section>
      {messages.map((msg) => (
        <MessageBubble key={msg.id} message={msg} />
      ))}
    </section>
  )
}

export function MinimalChatApp() {
  const [messages, setMessages] = useState<ChatMessage[]>([
    { id: 'welcome', role: 'assistant', content: '你好，我是本地聊天界面示例。' },
  ])
  const [draft, setDraft] = useState('')

  function handleSend() {
    const trimmed = draft.trim()
    if (!trimmed) return

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: trimmed,
    }
    const echoMsg: ChatMessage = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      content: `收到：${trimmed}`,
    }

    setMessages((prev) => [...prev, userMsg, echoMsg])
    setDraft('')
  }

  return (
    <main style={{ maxWidth: 640, margin: '24px auto', fontFamily: 'sans-serif' }}>
      <h1>最小聊天室</h1>
      <MessageList messages={messages} />
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="输入一句话..."
          style={{ flex: 1, padding: '8px 12px' }}
        />
        <button type="button" onClick={handleSend}>
          发送
        </button>
      </div>
    </main>
  )
}
```

读完这段代码你会发现，整个页面没有任何一处 `document.getElementById`，没有任何一处手动 `appendChild`。当用户点击发送时，我们只做了两件纯粹的数据操作：往 `messages` 末尾产生一个包含两条新消息的新数组，然后把 `draft` 设回空字符串。屏幕怎么变，全由 `UI = f(state)` 负责。

---

## 动手练习

这一篇的练习不依赖任何后端服务，帮你在动手里真正建立「不可变数据 + 单向数据流」的肌肉记忆。

1. **体验一次「引用不变不更新」的坑**：把 `MinimalChatApp` 里的 `handleSend` 临时改成 `messages.push(userMsg); setMessages(messages)`，在浏览器里点击发送，观察控制台日志和屏幕是否一致，再用 `[...prev, userMsg]` 改回来对比差异。
2. **新增一条清空按钮**：在「发送」按钮旁边加一个 `<button type="button">清空会话</button>`，点击后把 `messages` 重置为空数组 `[]`。注意看 `MessageList` 里的空状态提示是不是会自动出现，不需要你写任何额外的 DOM 显示/隐藏逻辑。
3. **拆出一个 `Composer` 子组件**：把底部包含 `<input>` 和发送按钮的 `<div>` 拆成独立组件 `Composer`，通过 `props` 接收 `value`、`onChange`、`onSend`。想一想：为什么要把 `draft` 状态放在父组件里还是子组件里？如果以后要加「点击历史问题自动填入输入框」的功能，哪一种放法改动更小？
4. **给消息加时间戳**：在 `ChatMessage` 接口里增加 `createdAt: string` 字段，在 `MessageBubble` 中展示出来。观察 TypeScript 编译器是如何顺着组件树把所有漏传 `createdAt` 的地方一次全部标出来的。

下一篇，我们会接着解决两个真实项目里躲不开的问题：当组件需要和**外部世界**打交道（发请求、设定时器、监听窗口大小、自动滚到底部）时，`useEffect` 怎么用才不踩死循环和过期闭包；以及当状态字段越来越多时，为什么 `useReducer` 会比十几个零散的 `useState` 稳得多。
