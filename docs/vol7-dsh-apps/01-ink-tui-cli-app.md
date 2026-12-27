# 01 终端应用层：Ink + React TUI 与统一 `dsh` 启动器

前六章把微内核、会话存储、LLM 网关、受保护工具、OS 沙箱与开放协议全部沉淀到了 `my-dsh/packages/*` 之中。但对于工程师来说，真正每天打交道的界面并不是抽象的 `Context` 或 `ToolPipeline`，而是敲下回车后出现在终端里的交互式会话。终端应用的工程难度常常被低估：很多人以为只要不断 `console.log` 流式字符就足够了，直到真正要同时渲染思考过程折叠块、工具执行进度条、带行号的代码 diff 预览、多行输入框和底部审批栏时，才发现原生标准输出根本无法在不闪烁、不错位的情况下维护一个持续变化的二维界面。

`my-dsh/apps/cli/` 选择用 **Ink + React** 构建终端用户界面（`ChatTuiApp.tsx`），并在其外层封装统一的 `dsh` 启动器（`cli.ts`），把 `--profile`、`--patch`、`--dump-config` 和 `--tui` 收敛进一条清晰、可审计、可脚本化的启动流水线。本章拆解这套终端应用层的布局约束、审批交互、diff 预览与多环境配置组合机制。

---

## 为什么是 Ink + React，而不是手工拼装 ANSI 转义串

直接操作终端光标（比如 `\x1b[2A\x1b[2K`）写一个加载动画并不难，但当界面同时出现四类异步更新来源时，手工拼装 ANSI 字符串就会迅速失控：第一，LLM 网关以毫秒级频率推送流式 token；第二，后台工具进程不断向 stderr 输出编译进度；第三，终端窗口随时可能被用户拖拽缩放，触发 `SIGWINCH` 并改变列宽 `cols`；第四，用户正在底部输入框里敲字、移动光标或按方向键切换审批选项。

Ink 的核心价值在于把 React 的声明式协调（Reconciliation）与 Yoga Flexbox 布局引擎接到终端字符网格上。开发者只需要描述“当前状态对应的组件树”，Ink 会在每次状态更新时重新计算每个 `<Box>` 的精确宽高与折行位置，再通过行级差异对比（line-level diffing）只重绘真正变化的行。

在 `my-dsh/apps/cli/src/ChatTuiApp.tsx` 中，整个屏幕被划分为四个职责清晰的纵向区域，并遵循严格的单向数据流：

1. **顶栏状态条（Status Header）**：展示当前激活的 profile 名称、模型标识符、会话 ID、沙箱模式、上下文水位百分比以及累计 token 用量。它高度固定为 1 到 2 行，绝不随对话内容滚动。
2. **消息时间线（Message Timeline）**：渲染历史消息、流式生成的助手回复、折叠或展开的推理轨迹（reasoning trace），以及结构化的工具调用卡片。已经定稿的历史消息可以通过 Ink 的 `<Static>` 区域一次性落盘到终端回滚缓冲区（scrollback），只有正在流式更新的当前回合才留在动态重绘区里。这一优化能把长对话下的 CPU 占用和闪烁概率同时压低一个数量级。
3. **条件式审批栏与 diff 预览面板（Approval Bar & Diff Preview）**：当 `ToolPipeline` 触发需要人工确认的写操作或高危命令时，底部输入框上方会平稳升起一块高对比度审批栏，内嵌受影响文件的统一 diff（unified diff）预览，并把键盘焦点临时接管为单键确认模式。
4. **底部输入区（Composer）**：承担多行输入、斜杠命令补全（如 `/plan`、`/compact`、`/model`、`/quit`）、中断当前流式生成（`Esc` 或单次 `Ctrl+C`）以及在空输入时两次 `Ctrl+C` 优雅退出。

![Ink + React TUI 纵向四区布局与静态/动态双层渲染管线](/images/v7-ink-tui-layout.svg)

这里有一个终端工程中极易踩中的坑：**Unicode 宽度与 ANSI 控制序列干扰**。在终端网格里，一个中文字符或部分 emoji 占据 2 列宽度，而普通的 `String.prototype.length` 只返回 UTF-16 代码单元个数；如果直接按 `.length` 截断标题或对齐 diff 表格，整行边框都会向右错位。因此 `ChatTuiApp.tsx` 在任何需要定宽截断或左右分栏的地方，都不会裸用 `.slice()`，而是配合宽度计算函数和 `stripAnsi()` 工具，先剥离颜色转义序列再按显示列宽裁切。

另一个常被忽视的细节是**流式渲染节流（frame throttling）**。当本地模型或高速推理端点每秒吐出 150 个 token 时，如果每个 chunk 都立刻触发 React `setState`，Yoga 布局会在终端上以超过 60 FPS 的频率反复计算整块 Markdown 文本。实践中只需要一个 33ms 到 50ms 的缓冲窗口（相当于 20 到 30 FPS），把同一窗口内到达的多个 delta 合并为一次提交，人眼几乎察觉不到延迟，却能彻底消除快速输出时的终端撕裂感。

---

## 审批栏（Approval Bar）与统一 Diff 预览的交互设计

终端 Agent 与普通聊天 CLI 最大的区别在于：**它拥有修改本地文件和执行 shell 命令的能力**。因此审批栏不是装饰性的弹窗，而是整个“人机共治”安全模型在终端里的最后一道物理闸门。

当后端的 `ToolPipeline` 在权限判定阶段得出 `ask` 结论时，它不会立刻执行工具，而是通过异步事件向外抛出一个带有 `approvalId`、`toolName`、`riskLevel`、`summary` 以及可选 `diff` 字段的待决请求，并挂起一个 `Promise<ApprovalDecision>`。`ChatTuiApp.tsx` 订阅该事件后，将其推入局部待审批队列（FIFO），每次只聚焦展示队首的一项请求，同时在右上角标注“待审批 1/N”，避免多个并发工具调用同时抢占屏幕。

```ts
export type ApprovalDecision =
  | { readonly action: 'allow-once' }
  | { readonly action: 'allow-session' }
  | { readonly action: 'deny'; readonly reason?: string }

export interface DiffHunkLine {
  readonly kind: 'context' | 'add' | 'remove' | 'meta'
  readonly oldLineNo: number | null
  readonly newLineNo: number | null
  readonly content: string
}

export interface PendingApproval {
  readonly approvalId: string
  readonly toolName: string
  readonly summary: string
  readonly riskLevel: 'low' | 'medium' | 'high'
  readonly targetPath?: string
  readonly diffLines?: readonly DiffHunkLine[]
}

export function formatApprovalChoice(key: string): ApprovalDecision | null {
  const normalized = key.trim().toLowerCase()
  if (normalized === 'y') return { action: 'allow-once' }
  if (normalized === 'a') return { action: 'allow-session' }
  if (normalized === 'n') return { action: 'deny', reason: 'Rejected by user in TUI' }
  return null
}

export function clampDiffWindow(
  lines: readonly DiffHunkLine[],
  scrollOffset: number,
  viewportHeight: number,
): readonly DiffHunkLine[] {
  const safeHeight = Math.max(1, viewportHeight)
  const maxOffset = Math.max(0, lines.length - safeHeight)
  const safeOffset = Math.min(Math.max(0, scrollOffset), maxOffset)
  return lines.slice(safeOffset, safeOffset + safeHeight)
}
```

在键盘交互上，审批栏坚持三条克制的工程原则：

- **默认保守、避免误触回车**：很多新手喜欢把 `Enter` 绑定为“直接允许”，但用户在高速输入或刚敲完上一条指令时极易连按回车，导致误批准危险操作。`ChatTuiApp.tsx` 明确要求按下 `y`（本次允许）、`a`（本会话同类允许）或 `n`（拒绝），按下 `Esc` 等价于拒绝并立刻把控制权还给模型。
- **高风险操作禁用会话级放行**：当 `riskLevel === 'high'`（例如删除目录、修改系统配置或执行未白名单化的网络写入）时，界面隐藏或禁用 `a` 选项，只允许逐次人工确认。前端 UI 的限制与后端 `ToolPipeline` 的单调权限守卫保持一致：即使终端里有人伪造键盘事件发送 `allow-session`，内核仍会拒绝将高危命令加入会话级免审表。
- **有界 diff 窗口与上下滚动**：一次文件编辑如果涉及 400 行改动，直接全部吐到终端里会把顶部状态栏和审批提示全部顶出可视区。通过 `clampDiffWindow` 把 diff 预览限制在固定视口高度（例如 12 行），并用 `↑`/`↓` 或 `j`/`k` 滚动查看，既保留完整审计能力，又保证“当前操作是什么、按哪几个键决策”始终钉在眼前。

同时，diff 颜色也考虑了终端兼容性与无障碍可读性：新增行除了绿色背景或文字外，始终保留 `+` 前缀；删除行保留 `-` 前缀；双行号槽位采用右对齐等宽格式化。即便运行在 `NO_COLOR=1` 或纯黑白 SSH 终端中，工程师依然能准确区分每一行修改。

---

## 统一 `dsh` 启动器：`--profile`、`--patch`、`--dump-config` 与 `--tui`

一个成熟的 Agent 工具链不会只服务于一种使用方式。开发者写代码时想要交互式 TUI；在 CI 流水线里想要无头（headless）单次执行并输出结构化 JSON；调试配置覆盖冲突时想要直接打印合并后的最终配置；接入编辑器（如 Zed）时又需要切换到 ACP NDJSON 标准输入输出模式。

`my-dsh/apps/cli/src/cli.ts` 用统一的命令行入口把这些模式收拢起来，避免仓库里散落十几个互不兼容的启动脚本。整个参数解析与分层配置管线遵循严格的确定性顺序：

![统一 dsh 启动器的四层配置合并与模式分发管线](/images/v7-cli-launcher-profiles.svg)

1. **基础层（Base Defaults）**：`@my-dsh/core` 提供的内核默认参数（默认超时、重试次数、会话日志目录、最小安全沙箱开关）。
2. **Profile 层（`--profile <name>`）**：加载预定义的场景组合，例如 `dev`（开启文件读写、终端与 TUI）、`ci`（非交互式、只读或受限写、结构化退出码）、`acp`（挂载 ACP NDJSON 协议栈并保持 stdout 绝对纯净）或 `web`（启动本地 HTTP/WebSocket 宿主服务并托管 `apps/web` 构建产物）。
3. **项目与用户覆盖层**：读取工作区 `.dsh/config.yaml` 或用户目录配置文件，用于声明团队共享的默认模型、MCP 服务器清单与自定义插件路径。
4. **临时补丁层（`--patch <file-or-inline>`）**：允许在单次启动时叠加一份轻量 YAML/JSON 补丁，或反复传入多个 `--patch` 参数按从左到右的顺序覆盖。典型场景是临时切换到本地 PyTorch 模型端点做回归测试，而完全不必改动仓库里已提交的 profile 文件。

```ts
export interface CliOptions {
  readonly profile: string
  readonly patches: readonly string[]
  readonly dumpConfig: boolean
  readonly tui: boolean
  readonly prompt?: string
  readonly cwd: string
  readonly help: boolean
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let profile = 'dev'
  const patches: string[] = []
  let dumpConfig = false
  let tui = false
  let prompt: string | undefined
  let cwd = process.cwd()
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      help = true
    } else if (token === '--profile' && argv[i + 1]) {
      profile = argv[i + 1]
      i += 1
    } else if (token === '--patch' && argv[i + 1]) {
      patches.push(argv[i + 1])
      i += 1
    } else if (token === '--dump-config') {
      dumpConfig = true
    } else if (token === '--tui') {
      tui = true
    } else if (token === '--cwd' && argv[i + 1]) {
      cwd = argv[i + 1]
      i += 1
    } else if (token === '--prompt' && argv[i + 1]) {
      prompt = argv[i + 1]
      i += 1
    } else if (token.startsWith('--')) {
      throw new Error(`Unknown CLI flag: ${token}`)
    } else if (!prompt) {
      prompt = token
    } else {
      throw new Error(`Unexpected positional argument: ${token}`)
    }
  }

  return { profile, patches, dumpConfig, tui, prompt, cwd, help }
}
```

在这组参数中，工程价值最容易被低估的是 `--dump-config`。随着配置来源变成“默认 + profile + 项目 + 补丁”四层叠加，排查“为什么某个插件没加载”或“当前到底用了哪条端点 URL”往往非常耗时。`--dump-config` 会**只执行配置解析与合并，不启动任何 LLM 连接、子进程或插件副作用**，然后把带来源追踪（source provenance）的最终 YAML/JSON 打印到 stdout 并以退出码 `0` 结束。更关键的是，它会自动脱敏所有包含 `key`、`token`、`secret` 的字段，确保工程师可以放心地把输出贴进 issue 或 CI 日志。

---

## 标准流纯净性、非 TTY 退化与信号优雅关闭

终端应用还有一个在本地手动测试时很难暴露、但在管道或编辑器集成里致命的问题：**stdout 污染与信号残留**。

在 `--profile acp` 或 `--dump-config` 模式下，stdout 是机器可读的协议通道。只要任何一个底层依赖在初始化时随手写了一行 `console.log('[plugin] loaded')`，整条 NDJSON 流或 YAML 输出就会立刻损坏。因此 `cli.ts` 在启动最早期就建立了一条约定：所有人类可读的诊断日志、警告和启动横幅一律写入 `stderr`，`stdout` 只留给当前模式声明的正式输出载荷。

同时，`--tui` 模式在进入 Ink 渲染前必须检查 `Boolean(process.stdin.isTTY && process.stdout.isTTY)`。如果用户把命令放进了管道（例如 `echo "总结 README" | pnpm dsh --tui`）或没有分配伪终端的 CI 环境，强行初始化 raw mode 和键盘监听会抛出 `setRawMode is not a function` 或挂起进程。此时启动器应当给出明确提示并平稳退化到纯文本流式输出模式（或拒绝在无 TTY 情况下进入交互式审批），并把标准错误与退出码清晰地交还给调用方。

最后是信号处理与资源回收。终端用户按一次 `Ctrl+C` 时，如果当前正在执行流式生成或子进程工具，合理行为是触发 `AbortController` 取消当前回合，让界面回到可输入状态；只有在空闲状态（或短时间内连续两次 `Ctrl+C`）或收到 `SIGTERM` 时，才执行完整关闭序列：

1. 停止接收新的用户输入；
2. 终止所有仍在运行的工具进程组，避免留下孤儿编译进程；
3. 调用 `SessionHandle.close()` 刷写尚未落盘的 JSONL 事件并释放文件租约锁；
4. 调用 Ink 实例的 `unmount()`，恢复终端光标可见性与正常输入模式（cooked mode），防止用户的 Shell 出现回显消失的尴尬状态。

---

## 小结

从 `my-dsh/apps/cli/` 可以看出，一个真正可靠的终端 Agent 前端并不是把网络响应打印到黑框里，而是一套同时处理状态协调、键盘焦点抢占、列宽安全截断、多层配置溯源与进程组退出的小型桌面系统。Ink + React 让复杂的流式布局与 diff 审批保持声明式和可测试；统一的 `dsh` 启动器则让同一套内核可以无损切换于交互式 TUI、CI 无头模式、配置审计与 ACP 编辑器桥接之间。

---

## 动手练习

1. **检查 `ChatTuiApp` 的审批按键防误触逻辑**：写一个小型单元测试，验证 `formatApprovalChoice('\n')` 与 `formatApprovalChoice(' ')` 均返回 `null`，只有 `y`、`a`、`n` 才会产出决策对象；并为 `riskLevel: 'high'` 补一条拒绝 `allow-session` 的断言。
2. **验证 `clampDiffWindow` 的边界行为**：构造一段包含 300 行的模拟 diff 数组，分别传入 `scrollOffset = -10`、`0`、`295`、`999` 和 `viewportHeight = 12`，确认返回切片长度与起止行号始终不会越界。
3. **演练配置叠加与 `--dump-config`**：写一份最小补丁文件（只覆盖 `llm.model` 与 `sandbox.mode`），在心中或本地脚本中追踪它如何经过 Base -> Profile -> Workspace -> Patch 四层合并，并检查最终输出是否同时保留了每项配置的来源字段以及 API key 脱敏掩码。
4. **思考非 TTY 退化策略**：如果某位同事在 GitHub Actions 中调用 `dsh --profile dev --prompt "检查 tsconfig"` 且没有分配 TTY，但该任务中途触发了写文件审批（`ask`），你认为最安全的默认行为应该是自动允许、交互等待还是立即失败退出？写出你的判断理由与对应退出码设计。
