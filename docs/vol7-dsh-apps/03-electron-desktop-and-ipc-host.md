# 03 桌面应用层：Electron 安全沙箱、Preload 白名单与 `desktop-host` IPC

把 Web Studio 装进浏览器已经足够好用，但在日常工程环境里，桌面客户端依然有三个无法取代的优势：原生窗口管理与系统托盘、零手动启停的本地服务宿主托管，以及与系统级钥匙串和文件对话窗的集成。然而 Electron 也以安全陷阱密集著称——只要在创建 `BrowserWindow` 时少写一个布尔值，或者图省事直接把 `ipcRenderer` 暴露给渲染进程，网页里任意一段来自第三方 Markdown 插件或外部链接的 XSS 脚本，都会瞬间升级为可读写全盘文件的远程代码执行（RCE）。

`my-dsh/apps/desktop/` 把桌面端拆分为职责严格分离的三层：**加固后的主进程（Main Process）**、**最小权限的 Preload 桥接层（`contextBridge` 白名单）**，以及**独立子进程托管的 `desktop-host` Node 服务**。本章逐层拆解这三道边界的设计与生命周期状态机。

---

## 三进程架构与安全基线：`sandbox`、`contextIsolation` 与 `nodeIntegration`

在桌面端，渲染进程（Renderer）加载的本质上是 Chromium 中的 React Web Studio。既然它要渲染大模型生成的文本、代码片段、工具输出以及第三方插件提供的 UI 插槽，安全模型就必须遵循一条铁律：**永远把渲染进程视为不可信环境**。

![Electron 桌面端三进程安全架构与最小权限边界](/images/v7-electron-desktop-arch.svg)

因此，主进程在创建每一个 `BrowserWindow` 时，都会硬编码以下安全配置，并通过启动期测试确保它们不会被后续重构意外关闭：

```ts
export interface HardenedWebPreferences {
  readonly sandbox: true
  readonly contextIsolation: true
  readonly nodeIntegration: false
  readonly webSecurity: true
  readonly allowRunningInsecureContent: false
  readonly preload: string
}

export function createHardenedWebPreferences(preloadPath: string): HardenedWebPreferences {
  return Object.freeze({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    preload: preloadPath,
  })
}
```

这三个核心开关共同构成纵深防御：

1. **`nodeIntegration: false`**：渲染进程内不存在 `require`、`process`、`fs` 或 `child_process`。即使页面内执行了恶意脚本，它也无法直接调用 Node.js 原生 API。
2. **`contextIsolation: true`**：Preload 脚本与页面自身的 JavaScript 运行在彼此隔离的 V8 上下文里。页面脚本无法篡改 `Object.prototype` 或劫持 Preload 内部持有的 `ipcRenderer` 引用，只能访问通过 `contextBridge.exposeInMainWorld` 显式冻结并暴露出来的少数方法。
3. **`sandbox: true`**：启用 Chromium 操作系统级渲染进程沙箱，连 Preload 脚本本身也只能使用极少数受限模块，进一步压缩攻击面。

除了 `webPreferences` 之外，主进程还必须在两个容易漏掉的地方收紧权限：第一是**导航与新窗口拦截**——监听 `will-navigate` 和 `setWindowOpenHandler`，阻止渲染进程跳转到非规范环回 origin 的外部网址（外部链接一律交给系统默认浏览器 `shell.openExternal` 打开，且必须校验协议为 `http:` 或 `https:`，严禁放行 `file://` 或 `javascript:`）；第二是**内容安全策略（CSP）**——在宿主响应头中限制 `script-src` 仅允许同源构建产物，从源头压低内联脚本注入风险。

---

## Preload `contextBridge` 白名单：为什么不能透传通用 `invoke(channel, payload)`

新手写 Electron Preload 脚本时最常犯的错误，是认为“我已经开了 `contextIsolation: true`，所以只要把 `ipcRenderer.invoke` 包一层暴露给前端就行了”：

```ts
// 反面示例：等价于把整张 IPC 通道表完全交给不可信前端
contextBridge.exposeInMainWorld('electron', {
  invoke: (channel: string, data: unknown) => ipcRenderer.invoke(channel, data),
})
```

这种写法会让隔离防线形同虚设：因为未来主进程只要新增任何一条内部高危通道（比如“卸载更新包”“读取系统密钥”“执行宿主重启”），渲染进程里的任何脚本都可以随意拼出那个字符串通道名去调用它。

`@my-dsh/ui-labs` 的 `electron-ipc.ts` 展示了 `my-dsh/apps/desktop/` 所采用的正确范式：**类型级 `IpcChannelMap` 与运行时 `ALLOWED_IPC_CHANNELS` 白名单双重锁定**。只有在白名单集合里显式登记过的有限通道才允许穿透到主进程，其余任何字符串（包括原型链属性名如 `toString`、`constructor` 或拼错的通道名）都会在触达底层传输层前直接抛出 `UnauthorizedIpcChannelError`。

在通道设计上，Preload 还坚持两条额外原则：

- **业务语义化，而非原语化**：暴露给渲染进程的应该是 `session:send`、`session:list`、`config:get`、`shell:resize` 这类领域动作，而不是 `fs:readFile`、`shell:exec` 这种可以任意组合的危险操作系统原语。
- **不暴露原始 `event` 对象**：监听主进程推送的事件时，只把校验后的业务载荷字段传给前端回调，绝不把携带 `event.sender` 的原始 Electron `IpcMainEvent` 暴露出去。
- **主进程侧二次校验**：Preload 白名单保护的是正常路径，但主进程注册 `ipcMain.handle` 时仍然必须校验 `event.senderFrame.url` 确属受控应用 origin，并对输入载荷做运行时 schema 校验（例如限制 `cols`、`rows` 为合理正整数，检查 `sessionId` 不含路径穿越字符）。

---

## `desktop-host` 独立 Node IPC 生命周期：`listen(0)`、重启与优雅排空

把整个 `my-dsh` 内核（微内核 IoC、LLM 网关、工具子进程、Git Worktree、文件监听）直接跑在 Electron 主进程里，是一种短期省事、长期痛苦的架构。主要有两个致命缺陷：

1. **阻塞 UI 事件循环**：一旦会话索引重建、gzip 解压或同步扫描仓库耗时 300 毫秒，整个 Electron 窗口的拖动、菜单和快捷键就会一起卡死。
2. **故障爆炸半径过大**：某个工具插件或原生模块崩溃（segfault / 未捕获异常）会直接带崩整个桌面应用，导致用户未保存的编辑上下文全部丢失；同时 Electron 自带的 Node ABI 往往与用户本地系统 Node 工具链版本不一致。

因此，`my-dsh/apps/desktop/` 把内核下沉为一个独立的子进程——**`desktop-host`**，并通过受控的本地端口与结构化 Node IPC 通道（`process.send` / `process.on('message')`）与主进程协同工作：

![desktop-host 启动时序：listen(0) 动态端口、就绪握手与优雅排空](/images/v7-desktop-ipc-sequence.svg)

整条生命周期由六个关键步骤组成，并且完全受 `DesktopHostLifecycle` 显式状态机（`idle -> booting -> ready -> shutting_down -> stopped`，任何阶段可转入 `fatal`）约束：

1. **动态端口分配（`listen(0)`）**：主进程绝不硬编码类似 `3081` 这样的固定端口——用户的机器上可能已经跑着另一个开发实例，或者正被防火墙占用。`desktop-host` 在绑定 `127.0.0.1` 时传入端口 `0`，由操作系统内核分配一个空闲临时端口，再通过父子进程之间的私有 IPC 通道回传 `{ type: 'ready', port, origin, token }`。
2. **鉴权令牌与环回隔离**：即使服务只绑定在 `127.0.0.1`，同一台电脑上的其他进程或恶意浏览器标签页理论上仍可能尝试探测该端口。主进程在启动 `desktop-host` 时通过环境变量或 IPC 注入一份随机一次性令牌（ephemeral bearer token），渲染进程通过 `window.__DSH_BOOT__` 携带该令牌访问本地 HTTP/WS 接口，防止跨站请求伪造或本地端口劫持。
3. **健康检查与有限重试重启**：运行期间，主进程监听子进程的 `exit` 与 `error` 事件，并维持轻量心跳探测。如果 `desktop-host` 意外崩溃，主进程不会直接白屏退出，而是先清理旧端口映射，再按指数退避策略尝试自动重启（例如最多连续重启 3 次）；在重启窗口内，桌面窗口顶栏会明确提示“正在恢复本地宿主服务”，恢复成功后自动刷新连接并保留用户的会话历史视图。如果超过重试上限，状态机转入 `fatal` 并弹出诊断面板，展示最近 stderr 摘要和导出日志按钮。
4. **优雅排空（Graceful Drain）**：当用户关闭桌面应用或点击菜单“退出”时，主进程并不会立刻 `SIGKILL` 子进程，否则正在进行的 JSONL 会话写入可能被腰斩，或者工具启动的编译子进程变成孤儿进程。正确的关闭顺序是：
   - 主进程状态切换为 `shutting_down`，停止向 `desktop-host` 派发新请求；
   - 通过 IPC 发送 `{ type: 'shutdown', timeoutMs: 5000 }`；
   - `desktop-host` 停止监听新连接，等待进行中的流式响应收尾或主动取消 `AbortController`，终止全部托管的工具进程组，刷写并关闭所有 `SessionHandle` 文件句柄与租约锁；
   - 完成清理后向主进程回报 `{ type: 'drained' }` 并自行以 `0` 退出；
   - 只有在超过排空超时阈值（如 5 秒）子进程仍未退出时，主进程才发送兜底 `SIGKILL`，保证退出动作最终可控。

下面是一个管理 `desktop-host` 重启退避策略的纯函数示例，它将“允许自动重启”与“进入人工诊断”之间的边界固定下来：

```ts
export interface HostRestartPolicy {
  readonly maxRestarts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
}

export interface HostRestartDecision {
  readonly shouldRestart: boolean
  readonly delayMs: number
  readonly attempt: number
}

export function decideHostRestart(
  consecutiveFailures: number,
  policy: HostRestartPolicy,
): HostRestartDecision {
  if (consecutiveFailures > policy.maxRestarts) {
    return {
      shouldRestart: false,
      delayMs: 0,
      attempt: consecutiveFailures,
    }
  }
  const exponent = Math.max(0, consecutiveFailures - 1)
  const rawDelay = policy.baseDelayMs * Math.pow(2, exponent)
  return {
    shouldRestart: true,
    delayMs: Math.min(rawDelay, policy.maxDelayMs),
    attempt: consecutiveFailures,
  }
}
```

这套“先优雅排空、后兜底强杀”加上“有限退避自动重启”的组合，是桌面 Agent 区别于演示级壳子应用的关键分水岭：它把崩溃的影响限制在子进程内部，同时保证用户数据和磁盘状态始终处于一致状态。

---

## 小结

桌面端开发的难点不在于把网页包成 `.dmg` 或 `.exe`，而在于把浏览器不可信模型与操作系统高权限能力之间隔出一道清晰、窄小的通道。`my-dsh/apps/desktop/` 用加固的 `BrowserWindow` 三开关锁死渲染进程，用类型与运行时双重校验的 `contextBridge` 白名单取代危险的通用 IPC 透传，并用独立 `desktop-host` 子进程配合 `listen(0)`、临时令牌与优雅排空托管全部内核服务。

---

## 动手练习

1. **校验安全基线函数**：写一条测试，检查 `createHardenedWebPreferences('/tmp/preload.js')` 返回对象同时满足 `sandbox === true`、`contextIsolation === true`、`nodeIntegration === false`、`webSecurity === true` 且对象本身处于 `Object.isFrozen` 状态。
2. **模拟白名单越权攻击**：使用 `@my-dsh/ui-labs` 的 `createTypedPreloadBridge`，分别尝试通过 `invokeUnsafe` 调用 `'fs:readFile'`、`'__proto__'` 和 `'constructor'`，断言全部抛出 `UnauthorizedIpcChannelError` 且底层 mock transport 的调用计数严格为 `0`。
3. **验证重启退避边界**：用 `{ maxRestarts: 3, baseDelayMs: 250, maxDelayMs: 1000 }` 调用 `decideHostRestart`，依次传入 `1`、`2`、`3`、`4`，核对延迟序列是否为 `250ms`、`500ms`、`1000ms` 以及第 4 次失败时 `shouldRestart === false`。
4. **推演排空超时场景**：假设 `desktop-host` 中有一个工具子进程忽略了 `SIGTERM`，导致 5 秒排空窗口耗尽。请写出主进程在这一刻应当记录哪些诊断信息、按什么顺序执行兜底清理，才能避免留下占用临时文件的孤儿进程。
