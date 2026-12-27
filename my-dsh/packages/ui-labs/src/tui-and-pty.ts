/**
 * Ink TUI 渲染基础与 PTY 会话桥接（F04）。
 *
 * 包含三部分：
 * 1. ANSI 转义序列剥离与 CSI SGR 样式分段解析；
 * 2. 轻量终端字符网格（跟踪光标与 resize 裁剪/扩展）；
 * 3. 无原生编译依赖的终端会话桥接（默认 pipe 回退模式 + SIGWINCH 尺寸变更契约）。
 */

// 匹配 CSI（\x1b[...）、OSC（\x1b]...\x07 或 \x1b]...\x1b\）以及常见双字节转义序列。
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

// eslint-disable-next-line no-control-regex
const CSI_SGR_RE = /\x1b\[([0-9;]*)m/g

const STANDARD_FG_COLORS: Readonly<Record<number, string>> = {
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

export interface AnsiSegment {
  readonly text: string
  readonly bold: boolean
  readonly fg: string | null
}

/**
 * 移除文本中的 ANSI 控制序列，仅保留可见字符内容。
 */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '')
}

/**
 * 将包含 CSI SGR 序列（例如 `\x1b[32;1mOK\x1b[0m`）的字符串解析为带样式文本片段。
 * 非 SGR 的 ANSI 控制序列会被静默过滤，避免破坏文本测量。
 */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  const segments: AnsiSegment[] = []
  let bold = false
  let fg: string | null = null
  let lastIndex = 0

  const pushText = (rawChunk: string): void => {
    const cleaned = stripAnsi(rawChunk)
    if (cleaned.length === 0) {
      return
    }
    const prev = segments[segments.length - 1]
    if (prev && prev.bold === bold && prev.fg === fg) {
      segments[segments.length - 1] = {
        text: prev.text + cleaned,
        bold,
        fg,
      }
      return
    }
    segments.push({ text: cleaned, bold, fg })
  }

  CSI_SGR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CSI_SGR_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      pushText(input.slice(lastIndex, match.index))
    }

    const rawParams = match[1] ?? ''
    const codes = rawParams === '' ? [0] : rawParams.split(';').map((part) => Number(part || '0'))

    for (const code of codes) {
      if (code === 0) {
        bold = false
        fg = null
      } else if (code === 1) {
        bold = true
      } else if (code === 22) {
        bold = false
      } else if (code === 39) {
        fg = null
      } else {
        const mappedColor = STANDARD_FG_COLORS[code]
        if (mappedColor !== undefined) {
          fg = mappedColor
        }
      }
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < input.length) {
    pushText(input.slice(lastIndex))
  }

  return segments
}

export interface TerminalSize {
  readonly cols: number
  readonly rows: number
}

export interface CursorPosition {
  readonly col: number
  readonly row: number
}

export interface TerminalGrid {
  readonly cols: number
  readonly rows: number
  getCursor(): CursorPosition
  moveCursor(col: number, row: number): void
  write(text: string): void
  getLine(row: number): string
  resize(newCols: number, newRows: number): void
  toString(): string
}

function assertPositiveDimension(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} 必须为正整数，当前值为 ${value}`)
  }
}

function makeBlankRow(cols: number): string[] {
  return Array.from({ length: cols }, () => ' ')
}

/**
 * 创建内存态终端字符网格。
 *
 * 用于模拟终端光标推进、换行、滚动与 resize 时的内容保留行为，
 * 无需真实 PTY 设备即可验证布局逻辑。
 */
export function createTerminalGrid(initialCols: number, initialRows: number): TerminalGrid {
  assertPositiveDimension('cols', initialCols)
  assertPositiveDimension('rows', initialRows)

  let cols = initialCols
  let rows = initialRows
  let cursorCol = 0
  let cursorRow = 0
  let buffer: string[][] = Array.from({ length: rows }, () => makeBlankRow(cols))

  const clampCursor = (): void => {
    cursorCol = Math.max(0, Math.min(cols - 1, cursorCol))
    cursorRow = Math.max(0, Math.min(rows - 1, cursorRow))
  }

  const scrollUp = (): void => {
    buffer.shift()
    buffer.push(makeBlankRow(cols))
    cursorRow = rows - 1
  }

  const advanceLine = (): void => {
    cursorCol = 0
    if (cursorRow + 1 < rows) {
      cursorRow += 1
    } else {
      scrollUp()
    }
  }

  return {
    get cols() {
      return cols
    },
    get rows() {
      return rows
    },
    getCursor(): CursorPosition {
      return { col: cursorCol, row: cursorRow }
    },
    moveCursor(col: number, row: number): void {
      cursorCol = col
      cursorRow = row
      clampCursor()
    },
    write(text: string): void {
      const plain = stripAnsi(text)
      for (const ch of plain) {
        if (ch === '\r') {
          cursorCol = 0
          continue
        }
        if (ch === '\n') {
          advanceLine()
          continue
        }
        const rowCells = buffer[cursorRow]
        if (rowCells !== undefined) {
          rowCells[cursorCol] = ch
        }
        if (cursorCol + 1 < cols) {
          cursorCol += 1
        } else {
          advanceLine()
        }
      }
    },
    getLine(row: number): string {
      const rowCells = buffer[row]
      if (rowCells === undefined) {
        return ''
      }
      return rowCells.join('').replace(/\s+$/u, '')
    },
    resize(newCols: number, newRows: number): void {
      assertPositiveDimension('newCols', newCols)
      assertPositiveDimension('newRows', newRows)

      const nextBuffer: string[][] = Array.from({ length: newRows }, (_, r) => {
        const nextRow = makeBlankRow(newCols)
        const oldRow = buffer[r]
        if (oldRow !== undefined) {
          const copyCount = Math.min(cols, newCols)
          for (let c = 0; c < copyCount; c += 1) {
            nextRow[c] = oldRow[c] ?? ' '
          }
        }
        return nextRow
      })

      buffer = nextBuffer
      cols = newCols
      rows = newRows
      clampCursor()
    },
    toString(): string {
      return buffer.map((rowCells) => rowCells.join('').replace(/\s+$/u, '')).join('\n')
    },
  }
}

export interface ResizeEvent {
  readonly cols: number
  readonly rows: number
  readonly signal: 'SIGWINCH'
}

export interface TerminalSessionBridgeOptions {
  readonly cols?: number
  readonly rows?: number
  readonly mode?: 'pipe'
}

/**
 * 终端会话桥接层。
 *
 * 默认运行在零原生依赖的 pipe 回退模式：在无法加载 `node-pty` 的 CI 或受限环境中
 * 仍能提供一致的 write / data / resize（SIGWINCH 契约）接口。
 */
export class TerminalSessionBridge {
  readonly mode: 'pipe'
  private cols: number
  private rows: number
  private disposed = false
  private readonly dataListeners = new Set<(chunk: string) => void>()
  private readonly resizeListeners = new Set<(event: ResizeEvent) => void>()

  constructor(options: TerminalSessionBridgeOptions = {}) {
    const cols = options.cols ?? 80
    const rows = options.rows ?? 24
    assertPositiveDimension('cols', cols)
    assertPositiveDimension('rows', rows)
    this.cols = cols
    this.rows = rows
    this.mode = options.mode ?? 'pipe'
  }

  getSize(): TerminalSize {
    return { cols: this.cols, rows: this.rows }
  }

  isDisposed(): boolean {
    return this.disposed
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener)
    return () => {
      this.dataListeners.delete(listener)
    }
  }

  onResize(listener: (event: ResizeEvent) => void): () => void {
    this.resizeListeners.add(listener)
    return () => {
      this.resizeListeners.delete(listener)
    }
  }

  write(chunk: string): void {
    if (this.disposed) {
      throw new Error('终端会话已关闭，无法继续写入')
    }
    for (const listener of this.dataListeners) {
      listener(chunk)
    }
  }

  resize(cols: number, rows: number): ResizeEvent {
    if (this.disposed) {
      throw new Error('终端会话已关闭，无法调整窗口尺寸')
    }
    assertPositiveDimension('cols', cols)
    assertPositiveDimension('rows', rows)
    this.cols = cols
    this.rows = rows
    const event: ResizeEvent = { cols, rows, signal: 'SIGWINCH' }
    for (const listener of this.resizeListeners) {
      listener(event)
    }
    return event
  }

  dispose(): void {
    this.disposed = true
    this.dataListeners.clear()
    this.resizeListeners.clear()
  }
}
