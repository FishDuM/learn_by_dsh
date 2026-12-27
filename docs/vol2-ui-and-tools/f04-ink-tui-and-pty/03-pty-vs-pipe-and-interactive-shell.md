# 03. 伪终端（PTY）与普通管道：为什么交互式命令会失真

在开发终端 Agent 或 Web 终端面板时，几乎所有人都会踩同一个坑：用 Node.js 的 `child_process.spawn(cmd, args, { stdio: 'pipe' })` 跑一条普通命令挺正常，但只要一跑带颜色的构建工具、进度条、交互式 CLI、`vim`、`top` 或者需要输密码的 `ssh` / `sudo`，输出立刻变得不对劲——颜色全没了，进度条定格不动，Python 脚本的日志憋到最后才一次性吐出来，`vim` 更是直接报错退出或把画面输出成一团乱码。

很多人的第一反应是“是不是我忘了加某个参数”或者“是不是正则没解析好”。其实都不是。问题的根源在操作系统内核层：**普通管道（Pipe）和终端（TTY）在内核眼里是两种完全不同的设备**。这一章我们就从现象出发，把 `isatty()`、缓冲策略、内核伪终端（PTY）的 `master ↔ slave` 结构、以及窗口尺寸变化时的 `SIGWINCH` 信号讲透，并给出一个带 pipe 回退的 `TerminalSessionBridge` 实现。

![普通管道 Pipe 与内核伪终端 PTY 架构对比](/images/f04-pipe-vs-pty-kernel.svg)

## 一个经常让人困惑的现象：同样的命令，在管道里变了样

你可以先在心里对比一下，同一条命令“直接在终端里跑”和“挂在 `spawn(..., { stdio: 'pipe' })` 下面跑”的区别：

- **颜色突然消失**：比如 `ls --color=auto`、`git status`、`grep --color=auto`，直接敲在终端里有红有绿，通过管道接出来就只剩光秃秃的黑白文字。
- **实时日志变成了“憋大招”**：一个每隔 1 秒 `print("step", i)` 的 Python 脚本，在终端里会一秒跳出一行；但接进管道后，父进程前 4 秒什么都收不到，等第 5 秒脚本快结束了，才一口气收到全部 5 行。
- **进度条不再原地刷新**：下载工具和打包工具通常在发现自己是终端时才画动态进度条（用 `\r` 覆盖当前行），检测到管道后要么直接隐藏进度条，要么疯狂刷出几百行重复的日志。
- **全屏工具和密码提示直接罢工**：`vim`、`less`、`top`、`htop` 启动后需要读取单个按键、控制备用屏幕、查询屏幕行列数；`sudo` 和 `ssh` 需要临时关闭键盘回显防止密码明文出现在屏幕上。这些能力在普通管道上全部不存在。

这些工具并不是在故意刁难 `spawn`，恰恰相反，它们都在忠实地遵守 Unix 世界里一条运行了几十年的约定：**先问内核“我的输入输出连着的是不是一个真正的终端”，再决定怎么说话。**

## 根因拆解：`isatty()`、缓冲策略与终端行规程

子进程启动后，到底是谁告诉它“你在管道里”？核心在于三个机制：

### 1. `isatty(fd)` 检查

标准库和绝大多数命令行程序都会对文件描述符 `0`（stdin）、`1`（stdout）、`2`（stderr）调用一次 `isatty(fd)` 系统调用（在 Node.js 里对应 `process.stdout.isTTY`）。

如果连着的是普通管道，`isatty(1)` 返回 `false`。程序立刻做出推断：“我的输出多半会被重定向进文件，或者交给 `grep` / `jq` 处理，那我就不应该往里塞 ANSI 颜色码和 `\r` 进度条动画，免得污染下游。”

### 2. C 标准库（libc）的缓冲模式切换

第二个让人头疼的现象——日志“憋大招”——来自 libc 对 `stdout` 的默认缓冲策略：

- **连着终端（TTY）时**：`stdout` 采用**行缓冲（line-buffered）**。每遇到一个换行符 `\n`，缓冲区就会立刻刷新吐出，所以你能实时看到每一行输出。
- **连着普通管道或文件时**：`stdout` 自动切换成**块缓冲（fully/block-buffered）**，常见大小是 `4KB` 或 `8KB`。只有当缓冲区被填满、程序主动调用 `fflush(stdout)`、或者进程正常退出时，数据才会真正写进管道。
- **顺带一提**：`stderr` 默认通常是**无缓冲（unbuffered）**，所以报错信息往往能比普通日志先一步出现在管道里，这也是为什么管道里经常出现日志顺序和打印顺序对不上的错觉。

### 3. 终端行规程（Line Discipline）

普通管道本质上只是内核里一块老老实实的环形字节缓冲：左边写进什么字节，右边就原封不动读出什么字节。但真正的终端设备中间夹着一层叫**行规程（Line Discipline）**的内核模块，它替程序默默干了很多脏活：

- **控制回显（echo）**：平时你敲键盘，是你按的字符被内核顺手回显到屏幕上；当 `ssh` 要输密码时，它通过 `termios` 关掉 `ECHO` 标志位，屏幕就不再显示你敲的字。
- **转换换行符**：程序通常只输出 `\n`（LF），终端设备在输出端把它翻译成 `\r\n`（CRLF，回到行首再下移一行），否则下一行字就会像阶梯一样斜着往右下角飘。
- **信号翻译**：在规范模式下，当你敲下 `Ctrl+C`（字节 `0x03`），内核行规程会拦下它，转而向前台进程组发送 `SIGINT` 信号，而不是傻乎乎地把这个字符塞给程序的 `stdin`。
- **维护窗口尺寸**：内核里挂着一个 `struct winsize`，记录着当前终端有多少行、多少列。

普通的 `pipe()` 一无 `termios`，二无行规程，三无 `winsize`，所以 `vim`、`sudo`、彩色 CLI 和交互式 Shell 碰上它都会原形毕露。

## 内核伪终端 PTY：`master` 与 `slave` 的配对机制

既然很多程序只认真正的终端，那操作系统就提供了一个“以假乱真”的内核设施，叫作 **PTY（Pseudo-Terminal，伪终端）**。

它的结构就像一根从中间切开、两端角色不同的虚拟水管，由内核成对创建：

- **主端（master，Linux 上通常通过打开 `/dev/ptmx` 获得）**：握在宿主程序手里——也就是你的终端仿真器（如 iTerm2）、SSH 服务端 `sshd`，或者正在开发中的 Agent 宿主机。
- **从端（slave，Linux 上对应 `/dev/pts/N` 这样的设备文件）**：被挂成子进程的 `stdin`、`stdout` 和 `stderr`。

从端和主端之间，内核放进了一套货真价实的**终端行规程**。

这样一来，神奇但完全合乎逻辑的事情就发生了：

- 子进程往 `stdout`（也就是 slave）里查询 `isatty(1)`，内核如实回答 `true`！因为它确实连着一个终端设备（只是另一端不是实体键盘显示器，而是你的 Node.js 进程）。
- 子进程输出的颜色码、备用屏幕切换指令、密码隐藏请求、行缓冲策略全部按真实终端的规矩工作。
- 子进程吐出的数据经过内核行规程处理后，出现在 master 端，你的宿主程序监听 `master.onData(...)` 就能拿到完整的原始字节流（需要展示时喂给终端渲染器或 xterm.js，需要存进上下文时用第 1 章的 `stripAnsi` 洗干净）。
- 用户在宿主界面里敲下的键、发出的 `Ctrl+C` 或粘贴的内容，通过 `master.write(...)` 写进去，内核行规程照样做回显和信号转换，再送给子进程的 `stdin`。

简单总结一句：**普通管道是纯数据通道，PTY 是带内核终端语义的仿真通道。** 如果你的目标只是“跑完一个脚本、收集 stdout 里的 JSON”，普通管道更简单、更轻量、也更容易做 stdout/stderr 分离；如果你的目标是“驱动一个交互式 Shell、运行需要 TTY 的 CLI 或在 UI 里内嵌终端”，就必须上 PTY。

## 在 Node.js 里接入 PTY：`node-pty` 与 pipe 回退桥接

在 Node.js 生态里，创建真实 PTY 最成熟的库是 `node-pty`。不过在实际工程里有一个很常见的部署现实：`node-pty` 包含 C++ 原生扩展（native addon），它依赖操作系统级的 `forkpty`/`openpty` 以及编译工具链或预编译二进制。在某些精简 Docker 镜像、特定 CI 容器、或者用户本机没装好构建工具的环境里，直接顶层 `import * as pty from 'node-pty'` 可能会直接抛错导致整个程序起不来。

稳妥的工程做法是写一层薄薄的抽象桥接，比如 `TerminalSessionBridge`：

- 优先尝试按需加载 `node-pty`，启动真正的 PTY 会话（`mode: 'pty'`）。
- 如果当前环境没有安装 `node-pty` 或原生模块加载失败，优雅回退到 `child_process.spawn`（`mode: 'pipe'`），并明确通过 `mode` 字段暴露当前运行模式，让上层 UI 知道自己是否支持交互式缩放和原生 TTY 特性。
- 对外暴露完全一致的接口：`write(data)`、`resize(cols, rows)`、`kill(signal)`、`onData(listener)`、`onExit(listener)`，同时保证 `resize` 在 `pipe` 模式下是安全的空操作（no-op），不会抛异常。

注意一个小细节：PTY 的特点是 `stdout` 和 `stderr` 合流在同一个终端流里（和真实终端屏幕上一样）；而在 `pipe` 回退模式下，我们把子进程的 `stdout` 和 `stderr` 都转发给 `onData`，好让上层终端视图的行为尽量一致。

下面是一段完整的、可直接参考实现的 TypeScript 代码：

```ts
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export type TerminalMode = 'pty' | 'pipe'

export interface TerminalSpawnOptions {
  command: string
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  cols?: number
  rows?: number
  preferPty?: boolean
}

export interface TerminalExitEvent {
  exitCode: number | null
  signal?: string | number
}

interface NodePtyProcess {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(callback: (data: string) => void): { dispose(): void }
  onExit(callback: (e: { exitCode: number; signal?: number }) => void): { dispose(): void }
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string
      cols: number
      rows: number
      cwd: string
      env: Record<string, string>
    },
  ): NodePtyProcess
}

export interface TerminalSession {
  readonly mode: TerminalMode
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: NodeJS.Signals): void
  onData(listener: (chunk: string) => void): () => void
  onExit(listener: (event: TerminalExitEvent) => void): () => void
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function normalizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const source = env ?? process.env
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      result[key] = value
    }
  }
  return result
}

async function tryLoadNodePty(): Promise<NodePtyModule | null> {
  try {
    const mod = await import('node-pty' as string)
    return (mod.default ?? mod) as NodePtyModule
  } catch {
    return null
  }
}

export async function createTerminalSession(
  options: TerminalSpawnOptions,
): Promise<TerminalSession> {
  const args = options.args ?? []
  const cwd = options.cwd ?? process.cwd()
  const cols = clampDimension(options.cols, process.stdout.columns || 80)
  const rows = clampDimension(options.rows, process.stdout.rows || 24)
  const env = normalizeEnv(options.env)

  if (options.preferPty !== false) {
    const nodePty = await tryLoadNodePty()
    if (nodePty) {
      const ptyProc = nodePty.spawn(options.command, args, {
        name: env.TERM || 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
      })

      return {
        mode: 'pty',
        write: (data) => ptyProc.write(data),
        resize: (nextCols, nextRows) => {
          ptyProc.resize(clampDimension(nextCols, 80), clampDimension(nextRows, 24))
        },
        kill: (signal) => ptyProc.kill(signal),
        onData: (listener) => {
          const disposable = ptyProc.onData(listener)
          return () => disposable.dispose()
        },
        onExit: (listener) => {
          const disposable = ptyProc.onExit((event) => {
            listener({ exitCode: event.exitCode, signal: event.signal })
          })
          return () => disposable.dispose()
        },
      }
    }
  }

  // 回退路径：无 node-pty 时使用标准子进程管道
  const child: ChildProcessWithoutNullStreams = spawn(options.command, args, {
    cwd,
    env,
    stdio: 'pipe',
  })

  return {
    mode: 'pipe',
    write: (data) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(data)
      }
    },
    resize: () => {
      // 普通管道没有内核 winsize，安全忽略
    },
    kill: (signal) => {
      if (!child.killed) {
        child.kill(signal)
      }
    },
    onData: (listener) => {
      const handleChunk = (chunk: Buffer) => listener(chunk.toString('utf8'))
      child.stdout.on('data', handleChunk)
      child.stderr.on('data', handleChunk)
      return () => {
        child.stdout.off('data', handleChunk)
        child.stderr.off('data', handleChunk)
      }
    },
    onExit: (listener) => {
      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        listener({ exitCode: code, signal: signal ?? undefined })
      }
      child.on('exit', handleExit)
      return () => {
        child.off('exit', handleExit)
      }
    },
  }
}
```

这里有两个很值得留意的细节：

- **`clampDimension` 把行列数兜底到至少为 `1`**：在窗口最小化或浏览器侧栏收起时，前端发过来的 `cols` 或 `rows` 有可能是 `0` 或负数，直接传给 `node-pty` 可能会触发底层 `ioctl` 报错。
- **每个 `onData` / `onExit` 都返回取消订阅函数**：终端会话生命周期里如果挂载了多个消费者（比如 UI 渲染 + 日志落盘），用完及时解绑可以避免事件监听器泄漏。

![窗口尺寸变化触发 pty.resize 与 SIGWINCH 信号传递](/images/f04-pty-resize-sigwinch.svg)

## 窗口大小同步：`pty.resize` 与 `SIGWINCH`

很多人第一次接好 `node-pty` 后，能看到彩色 Shell 提示符、能敲命令、也能打开 `vim`，觉得大功告成了。但只要一拖动终端窗口边框把宽度拉宽或拖窄，画面马上就乱套：长命令换行折到一半又折回行首覆写，`vim` 的状态栏悬停在屏幕正中间。

原因非常简单：**你改变了外层窗口的尺寸，却没有通知内核里的 PTY 更新 `winsize`。**

正确的同步链路是这样走的：

1. 外层窗口（或者前端 xterm.js 容器）尺寸变化时，触发 Node.js 侧的 `process.stdout.on('resize', ...)` 或前端 WebSocket 消息，带来新的 `cols` 和 `rows`。
2. 宿主进程调用 `session.resize(cols, rows)`，底层 `node-pty` 执行一次 `ioctl(masterFd, TIOCSWINSZ, &winsize)` 系统调用，把新的行列数写进内核维护的 PTY 状态里。
3. 内核发现尺寸真的变了，会自动向该 PTY 的**前台进程组**发送一个 **`SIGWINCH`（Signal Window Change）** 信号。
4. 正在运行的 `vim`、`htop`、`zsh` 或基于 Ink 的 TUI 收到 `SIGWINCH` 后，重新查询自己的终端尺寸，并立刻重绘一帧严丝合缝的新画面。

顺手再补一个实战里的小习惯：用户拖动窗口边框时，一秒钟之内可能连续触发几十次 `resize` 事件。如果每次都立刻同步发给远端后端并让 PTY 重绘，画面会显得有点卡顿。给 `resize` 监听加一个 `50–100ms` 的轻量防抖（debounce），只把最后稳定下来的那一对 `(cols, rows)` 推给 `session.resize`，体验会干净很多。另外，在子进程退出时别忘了把 `process.stdout.off('resize', handler)` 移除掉。

## 动手练习

1. **亲眼验证 `isatty()` 与缓冲策略**：写一个 5 行的 Python 测试脚本（每 0.5 秒 `print(f"tick {i}")` 并打印 `sys.stdout.isatty()`），先直接在终端里运行观察实时输出，再用 Node.js 的 `spawn('python3', ['test.py'], { stdio: 'pipe' })` 跑一遍并记录每一段 `data` 事件到达的时间戳，对比加了 `flush=True` 或 `-u` 参数前后的差异。
2. **补写桥接层的单元测试**：针对上面的 `createTerminalSession` 设计两个 Vitest 用例：一个是传入 `preferPty: false` 验证返回值 `mode === 'pipe'` 且调用 `resize(0, -5)` 不会抛异常；另一个是发送多行输出，验证 `onData` 能按顺序收到内容并在 `onExit` 里拿到 `exitCode === 0`。
3. **追踪 `Ctrl+C` 的去向**：用几句话在笔记里画清两条路径——当用户按下 `Ctrl+C`（字节 `0x03`）时，在普通管道模式、PTY 规范模式（cooked mode）以及 Ink 的 raw mode 下，这个 `0x03` 分别由谁拦截、最终变成了什么？
