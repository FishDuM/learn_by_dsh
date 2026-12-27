# 第 2 篇：Hooks 生命周期、受控表单与 `useReducer`

上一篇我们把界面简化成了一个很干净的公式：`UI = f(state)`。只要数据在内存里，React 就能稳稳地把画面算出来。

但真实的聊天应用不可能只待在内存里。用户发一条消息，我们要向后端发 `fetch` 请求；消息变长了，我们要把聊天列表自动滚动到最底部；用户切换标签页或者关掉对话框，我们要把没跑完的定时器或监听事件清理掉。这些事情都有一个共同的名字：**副作用（Side Effect）**。

这一篇我们就聚焦 React 日常开发里最容易写乱的三件事：`useEffect` 到底什么时候跑、为什么会出现「过期闭包」和死循环；表单为什么推荐用「受控组件」接管；以及当多个状态必须联动变化时，怎么用 `useReducer` 把散落各处的逻辑收拢成一张清晰的「状态转换表」。

---

## 1. 什么是「副作用」，`useEffect` 又该在什么时候出场

在函数式编程的语境里，一个纯函数只做一件事：根据输入参数算出返回值。React 的组件函数也应当尽量保持纯粹——给它一样的 `props` 和 `state`，它就返回一样的 JSX 蓝图，渲染途中不该顺手去改全局变量、发起网络请求或者操作真实 DOM。

所谓**副作用**，就是那些**超出「计算 JSX 蓝图」范围、需要和 React 之外的系统打交道**的动作。常见的例子包括：

- 订阅浏览器事件（如监听 `window` 的 `resize`、键盘快捷键 `keydown`）。
- 启动定时器（`setInterval` / `setTimeout`）。
- 修改不属于 React 管的外部状态（如 `document.title`、`localStorage`、手动调用 `el.scrollIntoView()`）。
- 发起网络请求或建立 SSE / WebSocket 连接。

`useEffect` 的作用，是把这些副作用从渲染计算里**摘出去**，明确告诉 React：**「先别急着在算蓝图的时候做这件事，等这次画面已经提交到浏览器真实 DOM 之后，再帮我执行。」**

![React Hooks 生命周期与 useEffect 执行时机](/images/f03-react-hooks-lifecycle.svg)

看下面这个最小例子：当用户切换标题或收到新消息时，顺便把浏览器标签页的标题更新一下：

```tsx
import { useEffect } from 'react'

export function DocumentTitleSync({ unreadCount }: { unreadCount: number }) {
  useEffect(() => {
    document.title = unreadCount > 0 ? `(${unreadCount}) 聊天室` : '聊天室'
  }, [unreadCount])

  return null
}
```

这里最关键的是第二个参数 `[unreadCount]`，也就是**依赖数组（Dependency Array）**。它决定了这段副作用什么时候需要重新跑，共有三种写法：

- **不传依赖数组**：`useEffect(() => { ... })`，每次组件渲染提交后都会执行。极少用到，通常意味着你可能漏写了依赖。
- **传空数组 `[]`**：只在组件第一次挂载到页面时执行一次，卸载时执行清理函数。适合做「只注册一次」的全局事件监听。
- **传具体依赖 `[a, b]`**：挂载时执行一次，之后每当 `Object.is(prevA, nextA)` 或 `Object.is(prevB, nextB)` 为 `false`（即任意一个依赖变了），先执行上一次的清理函数，再用新值执行新的副作用。

这里要顺带破除一个常见误区：**并不是所有「因为某件事发生而要执行的代码」都该塞进 `useEffect`。** 如果用户点击了「发送」按钮，你要发一个请求并清空输入框，这个动作是由**用户交互事件**直接触发的，直接写在 `handleSend` 事件函数里就好了，千万不要先 `setShouldSend(true)` 再靠 `useEffect` 去监听 `shouldSend` 变化。把本来属于事件回调的逻辑强行绕道 `useEffect`，只会多出一次无谓的渲染，还极易带来竞态 bug。

---

## 2. 依赖数组的两个经典坑：死循环、过期闭包与清理函数

几乎每个写过一段 React 的工程师，都在 `useEffect` 里栽过下面这两个跟头。把它们的因果看透，能帮你省下无数个小时的排查时间。

### 坑一：在副作用里无条件改自己依赖的状态

假设你想在 `messages` 变化时自动记录日志，或者不小心把一个每次渲染都会重新创建的新对象放进了依赖数组：

```tsx
// 反例：每次渲染都产生新的 filters 对象引用，触发无限循环
function SearchResults({ keyword }: { keyword: string }) {
  const [results, setResults] = useState<string[]>([])
  const filters = { keyword, limit: 20 }

  useEffect(() => {
    setResults([`搜索结果: ${filters.keyword}`])
  }, [filters]) // 危险：每次 setResults 触发重绘，filters 都是全新对象！

  return <div>{results.join(', ')}</div>
}
```

我们来走一遍它为什么会死循环：渲染第 1 次，生成对象引用 `filters#1` -> 执行 `useEffect` -> 调用 `setResults` 触发渲染第 2 次 -> 生成新对象引用 `filters#2` -> React 用 `Object.is(filters#1, filters#2)` 一比，发现不相等 -> 再次执行 `useEffect` -> 无限循环直到浏览器卡死报错。

解法也很朴素：**尽量只把原始类型（如 `keyword`、`limit`）放进依赖数组**，而不是每次渲染都重新组装的新对象。

### 坑二：过期闭包（Stale Closure）与忘记清理

再看一个定时器的例子。很多人想写一个每秒自增 1 的计时器，顺手就写成下面这样：

```tsx
// 反例：依赖数组为空，闭包里永远「冻住」了第 1 次渲染时的 count = 0
function BrokenTimer() {
  const [count, setCount] = useState(0)

  useEffect(() => {
    const id = setInterval(() => {
      setCount(count + 1) // 永远在算 0 + 1！
    }, 1000)
    return () => clearInterval(id)
  }, [])

  return <p>已运行 {count} 秒</p>
}
```

你运行它，会看到页面从 `0` 跳到 `1`，然后就再也不动了。原因在于 JavaScript 的**闭包**：`useEffect` 的依赖数组是 `[]`，它只在第 1 次渲染时创建了定时器回调。那个回调函数紧紧抓住了第 1 次渲染作用域里的 `count`，而当时的 `count` 永远是 `0`。就算组件后来重绘了十次，那个定时器手里捏着的依然是过期快照 `0`。

解决办法有两种，都很干净：一种是改用函数式更新 `setCount((prev) => prev + 1)`，这样回调根本不需要捕获 `count` 变量；另一种是如果业务逻辑确实依赖最新外部值，就把依赖老老实实写进依赖数组，同时一定要返回**清理函数（Cleanup Function）**。

清理函数的重要性同样不能小看。如果你在 `useEffect` 里注册了 `setInterval`、监听了 `window.addEventListener('resize', ...)` 或者发起了可取消的 `fetch`，**必须在 `useEffect` 里 `return () => { ... }` 把它撤掉**。否则在组件卸载、或者依赖变化重新执行副作用时，旧的定时器和旧的监听器还会继续在后台幽灵般地运行，轻则内存泄漏、重复触发，重则出现「已经切到了会话 B，会话 A 延迟返回的请求却把画面覆盖回去了」。

顺便提一句，React 18 的开发模式（`<StrictMode>`）会故意把组件的「挂载 -> 执行副作用 -> 执行清理 -> 再次挂载 -> 再执行副作用」跑两遍。很多初学者会以为这是 React 出了 bug，其实它是在帮你提前做压力测试：**如果你的清理函数写对了，副作用跑两遍和跑一遍结果应当完全一致。**

---

## 3. 受控表单：`value` + `onChange` 的单一真相来源

在原生 HTML 里，`<input>`、`<textarea>` 和 `<select>` 这些表单元素天生自带内部状态：用户敲键盘，浏览器自己把字画进输入框里。

而在 React 里，我们通常希望 React 的状态是**唯一真相来源**，不要让 DOM 和 JS 各自维护一份输入框内容。这就引出了**受控组件（Controlled Component）**的写法：把输入框的 `value` 死死绑在 `state` 上，同时通过 `onChange` 接住每一次按键，再反过来更新 `state`。

![React 受控表单数据闭环](/images/f03-react-form-controlled.svg)

乍一看，这好像是在绕圈圈：用户打了个 `'a'`，触发 `onChange`，我们调用 `setDraft('a')`，React 重新渲染，再把 `value="a"` 塞回 `<input>`。为什么要费这一道手？因为一旦你拿到了这个控制权，很多以前很麻烦的需求都会变得非常顺手：

- **实时校验与字数限制**：比如在输入框下方实时显示 `已输入 42 / 500 字`，超长时禁用发送按钮。
- **输入拦截与格式化**：比如某些字段不允许输入空格或非法字符，在 `onChange` 里过滤完再 `setState` 就行。
- **程序化联动**：点「清空」、点「快捷提问卡片」、或者按「发送」后自动把输入框归零，都只需要一句 `setDraft('')`，不必再去翻找真实 DOM 节点。
- **组合键提交**：聊天框里最经典的交互是「按 `Enter` 发送，按 `Shift + Enter` 换行」，另外别忘了**中文输入法（IME）选字的时候也会按 `Enter`**！

最后一个细节在中文产品里特别容易被忽略。在用拼音输入法打字时，用户按下回车往往只是想把拼音候选词上屏，而不是把半截话发出去。判断 `e.nativeEvent.isComposing` 就能完美避开这个误触：

```tsx
import { type FormEvent, type KeyboardEvent, useState } from 'react'

interface PromptFormProps {
  disabled: boolean
  onSubmitText: (text: string) => void
}

export function PromptForm({ disabled, onSubmitText }: PromptFormProps) {
  const [text, setText] = useState('')
  const maxLength = 500
  const trimmed = text.trim()
  const canSubmit = !disabled && trimmed.length > 0 && text.length <= maxLength

  function submitCurrent() {
    if (!canSubmit) return
    onSubmitText(trimmed)
    setText('')
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    submitCurrent()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submitCurrent()
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="输入问题，Enter 发送，Shift+Enter 换行"
        rows={3}
      />
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 12, color: text.length > maxLength ? '#dc2626' : '#64748b' }}>
          {text.length} / {maxLength}
        </span>
        <button type="submit" disabled={!canSubmit}>
          发送
        </button>
      </div>
    </form>
  )
}
```

这里也注意到一个好习惯：`trimmed` 和 `canSubmit` 都没有用 `useState` 单独存起来。**能从现有 `props` 或 `state` 直接算出来的派生值，永远不要再复制一份进 `state`。** 状态越少，可能出现「不同步」的角落就越少。

---

## 4. 用 `useReducer` 管理多字段联动的状态转换

当一个组件里只有一两个独立状态时，`useState` 用起来非常轻巧。可一旦来到聊天界面这种多字段高度联动的场景，零散的 `useState` 很快就会变得棘手。

看看一次完整的 AI 流式对话涉及哪些状态字段：

- `messages`：当前的全部消息列表
- `status`：当前处于 `'idle'`（空闲）、`'streaming'`（流式生成中）还是 `'error'`（出错）
- `errorMessage`：如果出错了，错误信息是什么
- `activeAssistantId`：正在往哪一条助手气泡里追加文字

如果把这四个字段拆成四个 `useState`，那你在「开始发送」「收到一个 token」「用户点击停止」「请求报错」「清空会话」这五六个地方，都要记得把它们成套更新。只要有一次忘了在「开始发送」时把 `errorMessage` 清成 `null`，或者忘了在「停止」时把 `activeAssistantId` 设回 `null`，界面状态就会陷入说不清道不明的中间态。

`useReducer` 就是专门用来治这个问题的。它的想法非常朴素：**不要让各个按钮和网络回调直接伸手改字段，而是让它们只「汇报发生了什么事（Action）」；所有关于「发生这件事后，状态应该怎么整体变到下一个状态」的规则，全部集中写进一个纯函数 `reducer(state, action)` 里。**

```tsx
import { useReducer } from 'react'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

export interface ChatState {
  messages: ChatMessage[]
  status: 'idle' | 'streaming' | 'error'
  errorMessage: string | null
  activeAssistantId: string | null
}

export type ChatAction =
  | { type: 'send'; userId: string; assistantId: string; text: string }
  | { type: 'append_chunk'; chunk: string }
  | { type: 'finish' }
  | { type: 'abort' }
  | { type: 'fail'; message: string }
  | { type: 'clear' }

export const initialChatState: ChatState = {
  messages: [],
  status: 'idle',
  errorMessage: null,
  activeAssistantId: null,
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'send':
      return {
        messages: [
          ...state.messages,
          { id: action.userId, role: 'user', content: action.text },
          { id: action.assistantId, role: 'assistant', content: '' },
        ],
        status: 'streaming',
        errorMessage: null,
        activeAssistantId: action.assistantId,
      }
    case 'append_chunk': {
      if (!state.activeAssistantId) return state
      return {
        ...state,
        messages: state.messages.map((msg) =>
          msg.id === state.activeAssistantId
            ? { ...msg, content: msg.content + action.chunk }
            : msg,
        ),
      }
    }
    case 'finish':
      return {
        ...state,
        status: 'idle',
        activeAssistantId: null,
      }
    case 'abort':
      return {
        ...state,
        status: 'idle',
        activeAssistantId: null,
      }
    case 'fail':
      return {
        ...state,
        status: 'error',
        errorMessage: action.message,
        activeAssistantId: null,
      }
    case 'clear':
      return initialChatState
  }
}

export function ReducerDemo() {
  const [state, dispatch] = useReducer(chatReducer, initialChatState)

  return (
    <div>
      <p>状态：{state.status}，消息数：{state.messages.length}</p>
      <button
        type="button"
        onClick={() =>
          dispatch({
            type: 'send',
            userId: `u-${Date.now()}`,
            assistantId: `a-${Date.now()}`,
            text: '你好',
          })
        }
      >
        模拟发送
      </button>
      <button type="button" onClick={() => dispatch({ type: 'clear' })}>
        清空
      </button>
    </div>
  )
}
```

用 `useReducer` 最大的收益，其实还不只是组件变干净了，而是**业务逻辑变得可以直接在 Node 里做单元测试**。`chatReducer` 只是一个接收旧对象和 action、返回新对象的纯函数，它不依赖浏览器、不依赖 React、不依赖 DOM。你可以直接喂给它一串 action，断言每一步的状态转换都分毫不差。

下一篇把 `fetch` 流式接口接进来的时候，我们会继续沿着这套可测试的 reducer 模式往前走。

---

## 5. Hooks 的两条铁律：为什么不能写在 `if` 或循环里

学到这里，你可能已经注意到 React 几乎所有 Hooks 的名字都以 `use` 开头（`useState`、`useEffect`、`useReducer`）。在使用它们时，React 有两条硬性规则：

1. **只在 React 函数组件或自定义 Hook 的顶层调用 Hooks**，绝不能把它们放进 `if` 分支、`for` 循环或者嵌套的普通回调里。
2. **只在 React 函数里调用 Hooks**，不要在普通的工具函数或类组件里调用。

很多初学者以为这只是官方的风格洁癖，其实背后是非常实在的实现原因：**React 内部是靠「调用顺序」来对齐每一个 Hook 的储物柜编号的。**

在一次渲染里，React 并不知道你在代码里给变量起了什么名字（JS 运行时不会把 `const [draft, setDraft]` 里的 `draft` 字符串传给 `useState`）。React 看到的只是：

- 第 1 次调用了 `useState` -> 对应链表第 0 格
- 第 2 次调用了 `useState` -> 对应链表第 1 格
- 第 3 次调用了 `useEffect` -> 对应链表第 2 格

假如你在第 1 次和第 2 次之间夹了一个 `if (showDraft) { const [draft, setDraft] = useState('') }`，一旦某次渲染时 `showDraft` 从 `true` 变成了 `false`，后面的 `useEffect` 就会突然往前挪一格，错读成原本属于 `draft` 的那一格数据。整个组件的状态表瞬间全部错位。所以，「每次渲染时 Hooks 的调用顺序必须完全一致」不是礼节，而是 React 能正确工作的前提条件。

---

## 动手练习

1. **亲眼验证一次过期闭包**：把本文第 2 节的 `BrokenTimer` 放进组件运行，先观察它停在 `1`，然后分别用两种方式修复它：函数式更新 `setCount((prev) => prev + 1)`，以及把 `count` 放进依赖数组（观察清理函数是否每次都在重新绑定定时器）。
2. **给 `PromptForm` 加上「停止」态与草稿保存**：用 `useEffect` 把用户正在输入的草稿同步到 `localStorage`，组件重新挂载时把草稿读回来作为初始值。别忘了考虑 `localStorage` 里可能没有值的情况。
3. **给 `chatReducer` 加一个 `retry` action**：当 `status === 'error'` 时，允许用户触发 `dispatch({ type: 'retry' })`。思考一下：在这个 action 里，应该清掉 `errorMessage` 吗？`activeAssistantId` 应该怎么重置？
4. **写一段纯 Node 测试验证 reducer**：把 `chatReducer` 单独抽到一个 `.ts` 文件里，写一个依次执行 `send` -> `append_chunk` -> `append_chunk` -> `finish` 的测试脚本，用 `node:assert` 断言最终气泡里的文字拼合结果、以及 `status` 回到了 `'idle'`。
