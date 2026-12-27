# 02. 用 Ink 编写声明式终端界面：布局、键盘与流式渲染

上一章我们拆解了终端仿真器里的字符网格和 ANSI 转义序列。既然已经知道怎么发 `\x1b[2J` 清屏、怎么发 `\x1b[H` 移动光标、怎么发 `\x1b[32;1m` 上色，一个很自然的问题是：为什么不直接拼字符串去画终端界面，还要引入 **Ink** 和 **React**？

这一章我们就顺着真实开发时的痛点往下走，看看手写转义序列会在哪一步开始失控，再拆解 Ink 是怎么借用 Yoga Flexbox 布局引擎把组件树变成干净的终端帧，最后亲手写出带键盘交互的流式状态栏与统一 Diff 预览组件。

![Ink 通过 Yoga Flexbox 将 React 组件树布局为终端行](/images/f04-ink-flexbox-tree.svg)

## 为什么手写 `\x1b[2J` 清屏最终会失控

很多交互式 CLI 的第一版都是手写的：放一个 `setInterval`，每隔 100 毫秒先输出 `\x1b[2J\x1b[H` 清屏，再把当前进度、耗时、日志字符串重新 `console.log` 一遍。当界面只有三行字的时候，它看起来挺利索；但只要需求稍微长一点，下面四个问题就会同时冒出来：

- **肉眼可见的闪烁**：先清空整屏再重新打印，中间有一小段时间窗口终端上什么都没有。帧率一高或者 SSH 延迟稍微大一点，画面就会不停闪动。
- **滚动历史被毁掉**：`\x1b[2J` 频繁擦除屏幕，会让用户在回滚缓冲区里翻看刚才的工具输出变得非常痛苦；甚至你选中了一行报错准备复制，下一帧重绘就把选区冲掉了。
- **换行与尺寸计算极其脆弱**：你算好了某个面板有 5 行，只要某条报错文字超过终端宽度自动折行成了 2 行，或者用户随手把窗口拖窄了 10 列，实际占用的行数就从 5 行变成了 7 行。你原本按“上移 5 行擦除”写的控制序列就会少擦 2 行，屏幕上立刻留下一串残影。
- **状态与渲染逻辑绞成一团**：哪一行是历史日志、哪一行是旋转指示器、哪一行是等待用户确认的 `y/n` 提示、哪一行要响应上下方向键高亮，全靠开发者在脑子里维护全局行号偏移量。每次新增一个字段，都要重新检查所有 `cursorTo` 的坐标。

问题的根源不是转义序列不好用，而是**业务开发者不应该手工维护“上一帧画了几行、这一帧光标要上移几行”的命令式算术**。我们需要把 UI 描述和终端擦写这两件事分开：业务代码只描述“当前状态下界面长什么样”，底层渲染器负责算布局、算行高、只擦除真正变化的那一块区域。

## Ink 的工作方式：React 组件树加上 Yoga Flexbox

**Ink** 的核心思路非常直接：它给 React 换了一个渲染目标。在浏览器里，React 把组件树提交给 `react-dom`，由浏览器去更新 DOM 节点；在终端里，React 把组件树提交给 Ink，Ink 背后接的不是浏览器排版引擎，而是 Meta 开源的轻量级 Flexbox 布局引擎 **Yoga**。

一帧界面从组件状态变化到真正出现在终端上，大致经过四步：

1. **状态变更触发 React 协调（Reconciliation）**：你调用 `setStatus('running')` 或 `setSelectedIndex(1)`，React 重新运行组件函数，对比新旧虚拟节点树，把差异提交给 Ink 的自定义 host 树。
2. **Yoga 计算每个节点的矩形盒模型**：Ink 把树里的每个 `<Box>` 和 `<Text>` 映射到 Yoga 节点，喂给 Yoga 当前终端的可用宽度 `process.stdout.columns`，Yoga 计算出每个盒子精确的 `x`、`y`、`width`、`height`（单位不是像素，而是终端的列数和行数）。
3. **绘制到虚拟字符画布**：Ink 按照算出来的坐标，依次把边框字符（如 `─`、`│`、`┌`、`┘`）、背景填充以及带 ANSI 样式的文本写进一个内存中的二维行数组里，同时处理自动折行和截断。
4. **增量擦除与覆写**：Ink 记住上一帧实际输出了多少行（`previousLineCount`）。这一帧画完后，如果新输出和上一帧完全一样就直接跳过；如果不同，就先发出精确的 ANSI 向上移动和按行擦除指令，再把新帧内容写出去，同时把光标稳妥地归位。

在 Ink 里，最常打交道的基础原语只有三个，全部用反引号标出来区分：

- `<Box>`：相当于终端里的 Flex 容器，支持 `flexDirection`（`row` 或 `column`）、`padding`、`margin`、`gap`、`borderStyle`、`borderColor`、`width`、`flexGrow`、`justifyContent` 等常用布局属性。
- `<Text>`：负责输出文字和样式，支持 `color`、`backgroundColor`、`bold`、`dimColor`、`italic`、`underline`、`strikethrough` 和 `wrap`（例如 `truncate-end` 或 `wrap`）。注意在 Ink 里，纯字符串必须包在 `<Text>` 里面，不能直接裸放在 `<Box>` 下。
- `<Static>`：这是专门为命令行长输出设计的优化组件。下面我们单独说它为什么重要。

## 为什么要用 `<Static>` 分离历史日志与动态底栏

AI 编程 Agent 运行一次任务，往往会在终端里连续吐出几十条工具调用记录、文件读取摘要和测试输出。如果把这些已经定型的历史记录也和底部的“运行中状态栏 + 待审批卡片”混在一起每 100 毫秒重绘一次，会带来两个问题：一是随着日志越积越多，每次全量重绘和 Yoga 排版的开销越来越大；二是历史日志高度超过终端窗口后，动态擦写区会反复抖动，终端滚动条也会变得很难用。

Ink 的 `<Static>` 就是用来切开这两层的：

- **放进 `<Static>` 的条目**：只会被渲染一次，直接永久写入终端上方的正常输出流里（进入回滚缓冲区），以后状态怎么变化、底栏怎么闪烁，都不会再去动它。
- **放在 `<Static>` 外面的区域**：才是真正活跃的动态 UI，高度通常控制在当前窗口内，由 Ink 每次原地刷新。

这种“上方静态沉淀、下方动态刷新”的结构，既保留了原生命令行“结果可翻看、可复制、可管道”的优点，又获得了现代交互界面的即时反馈。

![Ink useInput 键盘事件与审批状态机流程](/images/f04-ink-keyboard-state.svg)

## 处理键盘输入：raw mode 与 `useInput`

平时在 Node.js 里读用户输入，终端默认工作在**规范模式（canonical / cooked mode）**：你敲 `h`、`e`、`l`、`l`、`o`，终端先把这些字缓存在内核里并帮你显示在屏幕上，直到你按下回车，程序才能一次性收到 `"hello\n"`。

这种模式做聊天提问没问题，但做交互式菜单和单键审批（按 `y` 同意、按 `n` 拒绝、按上下方向键切换文件）就完全不行了——总不能让用户每按一下方向键再敲一次回车。

所以 Ink 在挂载 `useInput` 时，会自动把 `process.stdin` 切到 **原始模式（raw mode，即 `setRawMode(true)`）**。进入 raw mode 后，每一次按键都会立刻作为原始字节流发给 Node.js：

- 普通字母如 `y` 会收到 `input === 'y'`。
- 上下方向键发出的其实是你在上一章学过的 ANSI 序列（如 `\x1b[A`、`\x1b[B`），Ink 已经帮你解析好了，回调里的 `key.upArrow` 或 `key.downArrow` 会直接变成 `true`。
- 回车是 `key.return`，Esc 是 `key.escape`，退格是 `key.backspace` / `key.delete`。
- `Ctrl+C` 不再由内核直接发送 `SIGINT` 强杀进程，而是作为字节 `0x03` 送进回调（此时 `key.ctrl === true` 且 `input === 'c'`）。

这里有一个容易踩坑的地方：如果你把 Ink 的 `exitOnCtrlC` 设成了 `false` 以便自己在退出前做清理，那你必须在 `useInput` 里显式处理 `if (key.ctrl && input === 'c')`；否则用户按下 `Ctrl+C` 界面毫无反应，只能切到另一个终端里 `kill`。反过来，如果你在非交互环境（比如 CI 里重定向了 `stdin`）运行带 `useInput` 的程序，`stdin.isTTY` 为 `false`，`setRawMode` 不受支持，写代码和写测试时要留意这一点。

一个好的交互审批组件，应该像一个小状态机：状态明确限定为 `pending`、`approved`、`rejected`，只在这几个合法迁移里响应按键；已经做出决定后，再次误按 `y` 或 `n` 不应该反复翻转状态。

## 实战：流式状态栏与统一 Diff 预览组件

下面我们写一个完整的、可直接运行的 Ink + React 组件示例。它模拟了 Agent 准备修改文件时的典型终端界面：

- 上方用 `<Static>` 打印已经完成的步骤日志（永久留在滚动历史里）。
- 中间用带圆角边框的 `<Box>` 展示统一 Diff 预览，给 `@@` 行用青色、`+` 新增行用绿色、`-` 删除行用红色，并支持上下方向键移动高亮行。
- 底部是一条紧凑的流式状态栏，实时显示当前阶段、流式输出 Token 计数，以及等待确认时的 `y` / `n` 审批提示。

把这段代码保存为 `demo-ink-approval.tsx`（配合仓库已安装的 `ink`、`react`、`tsx` 即可通过 `npx tsx demo-ink-approval.tsx` 运行）：

```tsx
import React, { useEffect, useState } from 'react'
import { Box, Static, Text, render, useApp, useInput } from 'ink'

type ApprovalState = 'pending' | 'approved' | 'rejected'

interface CompletedLog {
  id: string
  label: string
}

const SAMPLE_DIFF_LINES = [
  '@@ -10,5 +10,6 @@ export function formatGreeting(name: string) {',
  '   const trimmed = name.trim()',
  '-  return `Hello, ${trimmed}`',
  '+  const target = trimmed || "world"',
  '+  return `Hello, ${target}!`',
  ' }',
]

function classifyDiffLine(line: string): 'meta' | 'add' | 'del' | 'context' {
  if (line.startsWith('@@')) return 'meta'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

export function AgentApprovalView() {
  const { exit } = useApp()
  const [logs] = useState<CompletedLog[]>([
    { id: '1', label: '[ok] 读取 src/greeting.ts (16 lines)' },
    { id: '2', label: '[ok] 生成补丁草案（1 处变更，+2 / -1）' },
  ])
  const [tokens, setTokens] = useState(42)
  const [cursor, setCursor] = useState(2)
  const [approval, setApproval] = useState<ApprovalState>('pending')

  // 模拟流式状态栏里的 token 计数推进
  useEffect(() => {
    if (approval !== 'pending') return
    const timer = setInterval(() => {
      setTokens((prev) => prev + 3)
    }, 500)
    return () => clearInterval(timer)
  }, [approval])

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      exit()
      return
    }

    if (key.upArrow) {
      setCursor((prev) => Math.max(0, prev - 1))
      return
    }

    if (key.downArrow) {
      setCursor((prev) => Math.min(SAMPLE_DIFF_LINES.length - 1, prev + 1))
      return
    }

    if (approval !== 'pending') {
      if (key.return || input === 'q') {
        exit()
      }
      return
    }

    if (input === 'y' || input === 'Y') {
      setApproval('approved')
    } else if (input === 'n' || input === 'N' || key.escape) {
      setApproval('rejected')
    }
  })

  const statusText =
    approval === 'pending'
      ? '等待审批'
      : approval === 'approved'
        ? '已批准写入'
        : '已拒绝修改'

  const statusColor =
    approval === 'pending'
      ? 'yellow'
      : approval === 'approved'
        ? 'green'
        : 'red'

  return (
    <Box flexDirection="column">
      <Static items={logs}>
        {(item) => (
          <Text key={item.id} dimColor>
            {item.label}
          </Text>
        )}
      </Static>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        marginTop={1}
      >
        <Text bold>src/greeting.ts</Text>
        {SAMPLE_DIFF_LINES.map((line, index) => {
          const kind = classifyDiffLine(line)
          const isSelected = index === cursor
          const color =
            kind === 'meta'
              ? 'cyan'
              : kind === 'add'
                ? 'green'
                : kind === 'del'
                  ? 'red'
                  : undefined

          return (
            <Box key={index} flexDirection="row">
              <Text color={isSelected ? 'cyan' : undefined}>
                {isSelected ? '> ' : '  '}
              </Text>
              <Text color={color} inverse={isSelected} wrap="truncate-end">
                {line}
              </Text>
            </Box>
          )
        })}
      </Box>

      <Box
        flexDirection="row"
        justifyContent="space-between"
        marginTop={1}
        paddingX={1}
      >
        <Box flexDirection="row" gap={2}>
          <Text color={statusColor} bold>
            [{statusText}]
          </Text>
          <Text dimColor>{`tokens: ${tokens}`}</Text>
        </Box>
        <Text dimColor>
          {approval === 'pending'
            ? '↑/↓ 移动行 · y 批准 · n/Esc 拒绝 · Ctrl+C 退出'
            : '按 Enter 或 q 退出'}
        </Text>
      </Box>
    </Box>
  )
}

render(<AgentApprovalView />)
```

写完这段代码，有三个工程细节值得顺手点出来：

1. **`useInput` 里的 `exit()` 一定要保留退出路径**：一旦你开始监听键盘事件，就顺手确认用户有没有一条直观的退出按键（例如 `Ctrl+C`、`Esc` 或 `q`）。
2. **用 `wrap="truncate-end"` 保护单行 Diff**：当终端窗口被拖得很窄时，如果让 Diff 行随意折行，整个预览框的高度会突然翻倍；截断保留行头能让布局稳定得多。
3. **如何为 Ink 组件写自动化测试**：不要指望在 CI 里让人去敲键盘。常见做法是把纯渲染部分和状态迁移函数（比如 `(state, input, key) => nextState`）拆成纯函数用 Vitest 直接测；或者给 `render()` 传入内存里的自定义 `stdout`/`stdin` 流，捕获渲染帧后用上一章的 `stripAnsi` 洗掉颜色，再断言文字内容和状态变更是否符合预期。

## 动手练习

1. **增加 `j` / `k` 快捷导航**：在 `useInput` 中补充对 `j`（等价下箭头）和 `k`（等价上箭头）的支持，并确保光标不会越界出 `SAMPLE_DIFF_LINES` 的索引范围。
2. **把状态迁移抽成纯函数**：新建一个 `reduceApprovalInput(state, input, key)` 函数，将按键判断逻辑从 React 组件里抽离出来，用 Vitest 分别验证 `pending -> approved`、`pending -> rejected` 以及决定之后再按 `y` 不会篡改结果。
3. **添加折叠切换**：新增一个 `collapsed` 布尔状态和 `Tab` 键（`key.tab`）切换逻辑，折叠时只显示 `@@` 摘要行和变更行数统计（`+2 / -1`），展开时显示全部 Diff 行。
