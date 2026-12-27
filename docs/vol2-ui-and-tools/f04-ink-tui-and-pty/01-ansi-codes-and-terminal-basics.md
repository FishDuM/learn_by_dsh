# 01. 终端仿真器、字符网格与 ANSI 转义序列

在写命令行工具或者终端界面的 Agent 时，很多人会下意识把终端理解成一块“只管往里 `console.log` 字符串的记事本”。平时打印几行普通日志，这个心智模型勉强够用；但只要你开始做高亮输出、原地刷新的进度条、交互式审批框，或者把子进程的输出接进自己的前端面板，这个模型马上就会失灵。

原因很简单：终端屏幕本质上不是一段纯文本，而是一块**按行列排布的字符网格，外加一个解释字节流指令的状态机**。这一章我们不急着上框架，先在白板上把终端仿真器的底层数据结构和 ANSI 转义序列的字节格式彻底理清，然后亲手写出可测试的 `stripAnsi` 和 `parseAnsiSegments`。

![ANSI CSI 转义序列字节级拆解图](/images/f04-ansi-escape-anatomy.svg)

## 终端到底是什么：一块会听指令的字符网格

我们在 macOS 的 Terminal / iTerm2、Linux 的 GNOME Terminal 或 VS Code 集成终端里敲命令时，实际面对的是一个**终端仿真器（Terminal Emulator）**。它和 Shell（如 `zsh`、`bash`）是两个完全独立的程序：Shell 负责解析命令、启动子进程；终端仿真器负责把子进程吐出来的字节流画在窗口上，并把你的键盘按键翻译成字节送回去。

早期计算机连着一台实体电传打字机或 CRT 显示器（比如著名的 VT100）。主机通过串口一根线往显示器发字节：普通可见字符就印在纸上或屏幕上，遇到约定的特殊控制字节就换行、响铃、移动打印头。今天的终端仿真器，本质上就是在内存里用软件模拟了那台 VT100 显示器。

如果把终端仿真器的屏幕放大来看，它就是一张固定尺寸的二维表格，尺寸记作 `cols × rows`（列数乘以行数，比如常见的 `80 × 24` 或 `120 × 36`）。这张表格里的每一个格子（cell）至少保存四样东西：

- **显示字符**：比如 `A`、`中` 或者空格。注意，像汉字这样的全角字符会占两个连续格子，后面的那个格子通常被标记为宽字符延续位。
- **前景色与背景色**：默认色、16 色索引、256 色索引，或者 RGB 真彩色。
- **文本样式位**：粗体（bold）、暗淡（dim）、斜体（italic）、下划线（underline）、反显（inverse）、删除线（strikethrough）等布尔标记。
- **可选的元数据**：例如 OSC 8 超链接地址。

除了这张二维表格，终端内部还维护着一份“当前状态”：

- **光标位置（cursor）**：记录当前坐标 `(row, col)`，通常从 `0` 开始或从 `1` 开始（注意 ANSI 指令里坐标是 1-based，即左上角是第 1 行第 1 列）。下一个普通字符写进哪里，完全取决于光标现在停在哪里。
- **当前画笔样式（current SGR attributes）**：比如“接下来要画的字都是绿色加粗”。程序不需要给每个字母单独带颜色标签，只需要在开头改一次画笔，写完一段字后再把画笔重置回默认状态。
- **滚动区域与回滚缓冲区（scrollback buffer）**：当光标已经在最后一行又收到换行符时，网格最顶上那一行会被挤出去，塞进回滚缓冲区，这样你用鼠标滚轮往回翻还能看到之前的编译输出。

理解了这三样东西，终端的行为就不再神秘了。所谓“在原地刷新进度条”，不过是发了一个 `\r`（回车）把光标拉回当前行第 1 列，再把新文字覆盖写上去；所谓“彩色日志”，不过是在文字前后夹了几段改变画笔状态的字节。

![终端字符网格、光标与备用屏幕缓冲示意图](/images/f04-terminal-grid-cursor.svg)

## 备用屏幕缓冲与滚动历史：为什么退出 vim 画面会还原

用过 `vim`、`less` 或 `htop` 的人都会注意到一个细节：打开 `vim` 时，原本终端里的历史命令一下子不见了，整个窗口变成编辑器的全屏画布；等你敲下 `:q` 退出，之前的命令和输出又原封不动地回来了，仿佛刚才的全屏界面从来没有污染过历史记录。

这背后依赖的是终端维护的**两套屏幕缓冲区**：

- **主屏幕缓冲区（Primary / Normal Screen Buffer）**：你平时敲 `ls`、`git status`、`pnpm test` 时用的就是它。内容滚出屏幕顶部后，会进入滚动历史（scrollback），方便事后翻看和复制。
- **备用屏幕缓冲区（Alternate Screen Buffer）**：一块和当前窗口等大的独立画布，通常没有滚动历史。全屏 TUI 程序启动时，向终端输出私有模式指令 `\x1b[?1049h` 切换到备用屏幕并保存光标位置；退出时输出 `\x1b[?1049l` 切回主屏幕并恢复光标位置。

这两个指令在工程上有一个很现实的隐患：如果程序正在使用备用屏幕，并且顺手用 `\x1b[?25l` 隐藏了光标，结果中途遇到未捕获异常直接崩溃退出了，没有机会把 `\x1b[?25h` 和 `\x1b[?1049l` 发出去，用户的终端就会停留在“光标消失、画面错乱、键盘回显异常”的半死状态。

所以在编写会修改终端模式的程序时，老练的做法是把“恢复终端状态”放进 `finally` 块，并同时监听 `SIGINT`、`SIGTERM` 和进程退出事件。即使实在遇到 `kill -9` 救不回来，用户自己在终端里敲 `reset` 也能让终端仿真器把状态机全部归零。

## ANSI CSI 转义序列的字节级解剖

既然屏幕指令和普通文字走的是同一条 `stdout` 字节流，终端怎么区分“我想在屏幕上印出字母 m”和“我想让文字变成绿色”？答案是约定一个普通文本里极少出现的开头字节，叫作 **ESC（Escape）**，它的 ASCII 码是十进制 `27`、十六进制 `0x1b`、八进制 `0o33`。在 JavaScript/TypeScript 字符串里通常写成 `\x1b`，在 Shell 的 `printf` 里也常用 `\033` 或 `\e`。

最常见的一类控制序列叫 **CSI（Control Sequence Introducer，控制序列引导符）**，它固定由两个字节开头：`ESC` 紧跟左方括号 `[`，即 `\x1b[`。后面依次是参数区、可选的中间字节，最后以一个落在 `0x40`–`0x7E`（`@` 到 `~`）范围内的**终结字节（Final Byte）**收尾。

我们拿一条最经典的成功提示 `\x1b[32;1mOK\x1b[0m` 放到白板上，按字节逐个拆开看：

| 字节 / 片段 | 十六进制 | 角色 | 终端状态机执行的动作 |
| :--- | :--- | :--- | :--- |
| `\x1b` | `1B` | ESC 引导符 | 告诉状态机“别印文字了，接下来是控制指令” |
| `[` | `5B` | CSI 起始符 | 进入 CSI 参数解析状态 |
| `32` | `33 32` | 第 1 个参数 | 准备设置前景标准色为绿色 |
| `;` | `3B` | 参数分隔符 | 结束当前参数，准备读取下一个参数 |
| `1` | `31` | 第 2 个参数 | 准备打开粗体（bold）属性 |
| `m` | `6D` | 终结字节（SGR） | 立即把参数 `32` 和 `1` 应用到当前画笔样式 |
| `O` `K` | `4F 4B` | 普通可见字符 | 用“绿色 + 粗体”把 `OK` 写进当前光标格子 |
| `\x1b[0m` | `1B 5B 30 6D` | 完整 SGR 重置序列 | 把画笔的所有颜色和样式属性恢复默认 |

注意两点很容易被初学者忽略的细节：

1. **分号隔开的多个参数可以合并在一条指令里，顺序通常不敏感**。`\x1b[32;1m` 和 `\x1b[1;32m` 对终端来说效果一样，都是绿色加粗。
2. **参数为空时有默认值**。对于以 `m` 结尾的 **SGR（Select Graphic Rendition，选择图形再现）** 指令，`\x1b[m` 等价于 `\x1b[0m`，也就是全部重置。你在解析真实 CLI 工具的输出时，一定会碰到这种省略了 `0` 的写法。

除了改变颜色的 `m`，日常还会高频遇到下面几类 CSI 序列：

- **光标移动**：`\x1b[2A` 上移 2 行、`\x1b[3B` 下移 3 行、`\x1b[4C` 右移 4 列、`\x1b[1D` 左移 1 列、`\x1b[5;10H` 直接跳到第 5 行第 10 列。
- **擦除内容**：`\x1b[2J` 清空整个屏幕、`\x1b[0J` 清空光标到屏底、`\x1b[2K` 清空光标所在整行、`\x1b[0K` 清空光标到行尾。
- **私有模式开关**（参数前带 `?`）：`\x1b[?25l` 隐藏光标、`\x1b[?25h` 显示光标、`\x1b[?1049h` 进入备用屏幕、`\x1b[?1049l` 退出备用屏幕。
- **扩展颜色（SGR 子参数）**：
  - 256 色前景：`\x1b[38;5;208m`（`38` 表示设置前景，`5` 表示 256 色表，`208` 是橙色索引；背景色把 `38` 换成 `48`）。
  - 24 位真彩色前景：`\x1b[38;2;255;128;0m`（`2` 表示 RGB 三元组，后面紧跟 `R;G;B` 三个 `0–255` 的整数；背景色同样是 `48;2;r;g;b`）。

记住一个小技巧：SGR 里 `30–37` 是标准前景色、`40–47` 是标准背景色、`90–97` 是高亮前景色、`100–107` 是高亮背景色；`39` 是只重置前景色，`49` 是只重置背景色，`22` 是只关闭粗体和暗淡。理解了这些编号规律，以后看任何日志里的转义串都不用死背。

## 为什么计算终端显示宽度总出错

在开发 TUI 表格、边框对齐或者日志截断功能时，一个非常隐蔽的 bug 来源是直接用 JavaScript 的 `str.length` 去算一行文字占多少列。

举两个最典型的例子：

1. **ANSI 转义序列不占任何屏幕列**：`"\x1b[32;1mOK\x1b[0m".length` 的结果是 `13`，但在终端屏幕上它只占 `2` 列。如果你拿 `13` 去和边框宽度做减法补空格，整张表格的右边框就会瞬间歪到天边。
2. **字符的 UTF-16 代码单元长度不等于终端显示列宽**：一个中文字符在终端里通常占 `2` 列（宽字符），但在 `str.length` 里是 `1`；部分组合重音符号（combining mark）在终端里占 `0` 列；某些 Emoji 的代理对在 `str.length` 里是 `2` 或更多，实际列宽还要取决于终端的实现。

所以，凡是要在终端里做对齐、换行、截断，第一步一定是把控制序列剥离干净，再结合字符宽窄规则去估算列宽。剥离 ANSI 序列本身，也刚好是测试断言、日志文件落盘、大模型上下文清洗（把工具返回的带颜色报错洗成纯文本再喂给模型）里的刚需。

## 实现 `stripAnsi` 与 `parseAnsiSegments`

下面我们设计两个小而清晰的函数，放在 `my-dsh/packages/ui-labs/src/tui-and-pty.ts` 这一类终端工具模块里：

- `stripAnsi(input: string): string`：剔除常见的 CSI 序列与简单的 OSC 序列（如终端窗口标题或 OSC 8 超链接，结尾通常是 `\x07` BEL 或 `\x1b\\` ST），返回纯净的可见文本。
- `parseAnsiSegments(input: string): AnsiSegment[]`：把带 SGR 样式的字节流切分成“纯文本 + 当前样式快照”的片段数组，方便上层渲染器（例如 Web 端日志查看器、测试断言器）不用自己再写状态机就能还原颜色和粗体。

这里有一个容易写错的工程细节：解析 `38;5;n` 或 `38;2;r;g;b` 时，循环下标 `i` 必须跳过后面的 `2` 个或 `4` 个子参数！如果忘了跳过，后面的数字 `5`（闪烁）或 `2`（暗淡）会被当成独立的 SGR 样式属性误触发，导致整段橙色文字突然开始闪烁或者变暗。

来看一段完整的、可直接运行的 TypeScript 实现：

```ts
export interface AnsiStyle {
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  fg: string | null
  bg: string | null
}

export interface AnsiSegment {
  text: string
  style: AnsiStyle
}

// 匹配常见 CSI 序列（含私有模式 ?）与 OSC 序列（以 BEL \x07 或 ST \x1b\\ 结束）
const ANSI_STRIP_REGEX =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g

// 专门提取 CSI 序列，用于分段解析 SGR 样式
const CSI_REGEX = /\x1b\[([0-?]*[ -/]*)([@-~])/g

const STANDARD_FG: Record<number, string> = {
  30: 'black',
  31: 'red',
  32: 'green',
  33: 'yellow',
  34: 'blue',
  35: 'magenta',
  36: 'cyan',
  37: 'white',
  90: 'brightBlack',
  91: 'brightRed',
  92: 'brightGreen',
  93: 'brightYellow',
  94: 'brightBlue',
  95: 'brightMagenta',
  96: 'brightCyan',
  97: 'brightWhite',
}

const STANDARD_BG: Record<number, string> = {
  40: 'black',
  41: 'red',
  42: 'green',
  43: 'yellow',
  44: 'blue',
  45: 'magenta',
  46: 'cyan',
  47: 'white',
  100: 'brightBlack',
  101: 'brightRed',
  102: 'brightGreen',
  103: 'brightYellow',
  104: 'brightBlue',
  105: 'brightMagenta',
  106: 'brightCyan',
  107: 'brightWhite',
}

function createEmptyStyle(): AnsiStyle {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    fg: null,
    bg: null,
  }
}

function cloneStyle(style: AnsiStyle): AnsiStyle {
  return {
    bold: style.bold,
    dim: style.dim,
    italic: style.italic,
    underline: style.underline,
    fg: style.fg,
    bg: style.bg,
  }
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_STRIP_REGEX, '')
}

function applySgrParams(style: AnsiStyle, rawParams: string): AnsiStyle {
  const next = cloneStyle(style)
  // 空参数 \x1b[m 等价于 \x1b[0m
  const parts = rawParams === '' ? [0] : rawParams.split(';').map((p) => (p === '' ? 0 : Number(p)))

  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i]
    if (Number.isNaN(code)) continue

    if (code === 0) {
      next.bold = false
      next.dim = false
      next.italic = false
      next.underline = false
      next.fg = null
      next.bg = null
    } else if (code === 1) {
      next.bold = true
    } else if (code === 2) {
      next.dim = true
    } else if (code === 3) {
      next.italic = true
    } else if (code === 4) {
      next.underline = true
    } else if (code === 22) {
      next.bold = false
      next.dim = false
    } else if (code === 23) {
      next.italic = false
    } else if (code === 24) {
      next.underline = false
    } else if (code === 39) {
      next.fg = null
    } else if (code === 49) {
      next.bg = null
    } else if (code in STANDARD_FG) {
      next.fg = STANDARD_FG[code]
    } else if (code in STANDARD_BG) {
      next.bg = STANDARD_BG[code]
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? 'fg' : 'bg'
      const mode = parts[i + 1]
      if (mode === 5 && i + 2 < parts.length) {
        next[target] = `ansi256(${parts[i + 2]})`
        i += 2
      } else if (mode === 2 && i + 4 < parts.length) {
        const r = parts[i + 2]
        const g = parts[i + 3]
        const b = parts[i + 4]
        next[target] = `rgb(${r},${g},${b})`
        i += 4
      }
    }
  }

  return next
}

export function parseAnsiSegments(input: string): AnsiSegment[] {
  const segments: AnsiSegment[] = []
  let style = createEmptyStyle()
  let lastIndex = 0
  CSI_REGEX.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = CSI_REGEX.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: input.slice(lastIndex, match.index),
        style: cloneStyle(style),
      })
    }

    const params = match[1]
    const finalByte = match[2]
    if (finalByte === 'm') {
      style = applySgrParams(style, params)
    }

    lastIndex = CSI_REGEX.lastIndex
  }

  if (lastIndex < input.length) {
    segments.push({
      text: input.slice(lastIndex),
      style: cloneStyle(style),
    })
  }

  return segments
}
```

写完核心函数后，我们可以配一组极简的 Vitest 单元测试来锁死关键边界情况（普通无颜色文本、组合参数 `\x1b[32;1m`、省略 `0` 的重置 `\x1b[m`、以及容易踩坑的 `38;2;r;g;b` 真彩色跳过下标逻辑）：

```ts
import { describe, expect, it } from 'vitest'
import { parseAnsiSegments, stripAnsi } from './tui-and-pty'

describe('ANSI helpers', () => {
  it('strips SGR, cursor movement, and OSC sequences', () => {
    const raw = '\x1b[32;1mOK\x1b[0m \x1b[2K\x1b]0;build\x07done'
    expect(stripAnsi(raw)).toBe('OK done')
  })

  it('parses compound SGR styles and bare reset', () => {
    const segments = parseAnsiSegments('\x1b[32;1mOK\x1b[m plain')
    expect(segments).toEqual([
      {
        text: 'OK',
        style: { bold: true, dim: false, italic: false, underline: false, fg: 'green', bg: null },
      },
      {
        text: ' plain',
        style: { bold: false, dim: false, italic: false, underline: false, fg: null, bg: null },
      },
    ])
  })

  it('handles 24-bit RGB without misreading channel values as styles', () => {
    const segments = parseAnsiSegments('\x1b[38;2;255;1;4mHi\x1b[0m')
    expect(segments[0]).toEqual({
      text: 'Hi',
      style: { bold: false, dim: false, italic: false, underline: false, fg: 'rgb(255,1,4)', bg: null },
    })
  })
})
```

留意最后一个测试：特意选了 `r=255, g=1, b=4`。如果 `applySgrParams` 忘了执行 `i += 4`，循环下一步就会把 `2`、`1`、`4` 当成 `dim`、`bold` 和 `underline` 打开。用这种专门针对边界的用例跑一遍，比肉眼盯十遍正则要踏实得多。

## 常见坑与排查习惯

真实项目里，和 ANSI 相关的故障通常集中在三件事上：

- **流式分片把转义序列从中间截断**：从子进程或网络读 `chunk` 时，`\x1b[32;1m` 完全可能前半段 `\x1b[32;` 落在上一包，后半段 `1m` 落在下一包。直接对每个 `chunk` 单独调 `stripAnsi` 会漏掉半截序列，屏幕上就冒出刺眼的 `1m`。工程上的标准做法是在流式解析器里维护一个极小的尾缓冲，如果当前 `chunk` 末尾出现了尚未见到终结字节的 `\x1b[`，就先扣下等下一包拼在一起再解析。
- **忘记在输出结尾重置样式**：只要程序往终端写了 `\x1b[31m` 报错却忘了补 `\x1b[0m`，接下来用户自己在 Shell 里敲的所有命令都会一直维持红色。
- **忽略 `NO_COLOR` 和非交互管道**：当用户把你的命令输出重定向到文件（如 `my-cli > out.txt`）或设置了环境变量 `NO_COLOR=1` 时，最好主动关闭 ANSI 颜色输出，不要把满屏的 `\x1b[32m` 塞进用户的日志归档文件里。

## 动手练习

1. **用肉眼看真实字节**：在终端执行 `printf '\x1b[32;1mOK\x1b[0m\n' | od -tx1 -tc`，对照本章表格逐个确认 `1b`、`5b`、`33 32`、`3b`、`31`、`6d`、`4f 4b` 的位置，再把 `32` 改成 `38;2;100;180;255` 观察输出差异。
2. **补全部分重置场景**：给 `parseAnsiSegments` 增加一个测试用例，输入 `\x1b[1;31merr\x1b[39m neutral\x1b[0m`，验证只重置前景色 `39` 时 `bold` 是否依然保持为 `true`。
3. **思考流式切包问题**：写一个小函数 `splitTrailingIncompleteAnsi(chunk: string): { ready: string; carry: string }`，尝试识别末尾未闭合的 `\x1b[` 片段，确保把 `"\x1b[32;1mOK\x1b[0m"` 从任意索引切成两段再依次喂入时，`stripAnsi` 的最终结果依然是 `"OK"`。
