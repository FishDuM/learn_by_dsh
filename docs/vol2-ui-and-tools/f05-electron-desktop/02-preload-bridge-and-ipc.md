# 第 2 篇：Preload 预加载桥与强类型 IPC 白名单

上一篇我们立下了三条不能退让的规矩：渲染进程关掉 `nodeIntegration`、打开 `contextIsolation`、打开 `sandbox`。

规矩立好了，新的现实问题立刻来了：既然渲染进程手里什么系统权限都没有，那用户在 React 界面里点击“选择工作区目录”、“保存文件到桌面”或者“切换自动更新通道”的时候，网页怎么才能通知主进程把活干完？

答案就是 Electron 的 **Preload 预加载脚本 + IPC（进程间通信）**。如果把主进程比作金库后台的柜员，把渲染进程比作大厅里的普通访客，那么 Preload 就是防弹玻璃上的那个传话窗口——它只开了几个尺寸固定、写明用途的小口子，绝不会把整把柜台钥匙递出去。

这一篇，我们从原理到工程落地，把 `contextBridge.exposeInMainWorld` 的工作原理、两类 IPC 通信模式的选择、未知通道的白名单拦截，以及与 `my-dsh/packages/ui-labs/src/electron-ipc.ts` 中 `createTypedPreloadBridge` 对齐的强类型桥接设计一次讲透。

![Electron Preload 隔离桥与 IPC 通信](/images/f05-electron-preload-ipc.svg)

---

## 1. Preload 脚本与 `contextBridge`：防弹玻璃上的传话窗口

很多初学者第一次写 Preload 脚本时，容易犯一个看似无害、其实很危险的错误：

```ts
// 反面教材：不要把原始 ipcRenderer 整个暴露给网页！
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronApi', {
  invoke: (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  send: (channel: string, ...args: unknown[]) => ipcRenderer.send(channel, ...args),
  on: (channel: string, listener: (...args: unknown[]) => void) => {
    ipcRenderer.on(channel, listener)
  },
})
```

你可能会觉得：“这样写多省事啊！以后每加一个新功能，我都不用改 Preload 脚本了，前端想调哪个通道直接传字符串就行。”

请把这种写法彻底划掉。**把泛用的 `ipcRenderer.invoke(channel, ...args)` 直接暴露到 `window` 上，等于把防弹玻璃拆掉了一大半**。原因有三个：

1. **权限边界完全消失**：网页里的任何脚本（包括 XSS 注入的恶意代码）都可以随意探测和调用主进程注册的所有 IPC 通道，哪怕某个通道本来只打算给启动引导页或设置窗口使用。
2. **泄露内部事件对象**：如果直接透传 `ipcRenderer.on(channel, listener)`，回调函数的第一个参数是 Electron 内部的 `IpcRendererEvent` 对象，它的 `sender` 属性在旧版本或不当封装下可能暴露额外能力。正确做法是在 Preload 里剥离掉 `event`，只把业务载荷（payload）传给回调函数。
3. **缺少退订清理机制**：如果不返回一个显式的 `unsubscribe` 清理函数，React 组件每次卸载重挂都会不断叠加监听器，最终造成内存泄漏和重复触发。

正确的姿势是：**使用 `contextBridge.exposeInMainWorld`，只暴露按业务语义命名、参数固定、返回值明确的“最小能力方法”**。

举个例子，在 `reference/deepseek-harness/apps/desktop/src/preload-app.ts` 中，你会看到它不会暴露任何泛用的 `invoke`，而是严格按照功能分域挂载：

- `window.__DSH_DIRECTORY_PICKER__` 只提供一个 `pick(): Promise<string | null>` 方法，连通道名字符串都不让网页知道；
- `window.dshOnboarding` 只提供 `hasApiKey()` 和 `setActive(active)`；
- `window.dshDesktop` 则把文件保存、剪贴板读取、快捷键配置、更新状态订阅等能力收拢成一份强类型接口对象。

此外，`preload-app.ts` 里还做了两层非常值得学习的细节检查：

- **来源与顶层框架校验**：先检查 `location.protocol === 'dsh-app:' && location.hostname === 'app' && process.isMainFrame`，确认当前确实是应用自己的主窗口顶层文档，而不是里面嵌着的第三方 iframe。
- **使用 `webUtils.getPathForFile(file)` 替代旧的 `file.path`**：在开启沙箱并升级到现代 Electron 后，拖拽文件拿到真实磁盘路径需要通过 Preload 里安全封装的 `webUtils.getPathForFile`，只把路径字符串传给主进程或网页，不开放其他文件系统权限。

---

## 2. 双向请求与单向推送：两类 IPC 模式怎么选

Electron 的 IPC 模块提供了好几组 API，初学者很容易在 `send`、`sendSync`、`invoke`、`handle`、`on` 之间犯迷糊。其实在现代桌面端工程里，我们只需要重点掌握**两种标准模式**，外加牢记**尽量不用第三种**。

### 2.1 请求-响应模式：`ipcRenderer.invoke` + `ipcMain.handle`

这是日常业务开发里使用频率最高（大概占 85%）的模式。当你希望“渲染进程发起一个动作，然后 `await` 主进程把结果或错误返回”时，就用这一对：

- 渲染进程（通过 Preload 封装）调用 `ipcRenderer.invoke(channel, payload)`，它会返回一个 `Promise`。
- 主进程通过 `ipcMain.handle(channel, async (event, payload) => { ... })` 处理请求，正常 `return` 的值会自动作为 `Promise` 的解析结果传回前端，抛出的 `Error` 会让前端的 `Promise` 进入 reject 状态。

它的好处是天然异步、支持结构化克隆（Structured Clone）传输对象、二进制 `Uint8Array` 等数据，而且调用关系一对一，非常清晰。比如“打开文件夹选择框”、“保存导出文件”、“读取当前更新通道”、“获取设备脱敏信息”，全都是典型的 `invoke` / `handle`。

### 2.2 主进程主动推送模式：`webContents.send` + `ipcRenderer.on`

很多时候，变化不是前端主动问出来的，而是主进程自己先知道的。比如：

- 系统深色/浅色主题切换了；
- 后台更新检查发现新版本，下载进度从 10% 跳到了 65%；
- 用户按下了全局快捷键；
- 应用语言环境被另一个设置窗口改写了。

这时候，主进程需要通过目标窗口的 `win.webContents.send(channel, payload)` 主动把事件推给渲染进程；Preload 脚本里则用 `ipcRenderer.on(channel, handler)` 接住，剥离掉 `_event` 参数后转发给前端注册的 `listener`，并且**务必返回一个退订函数 `() => ipcRenderer.off(channel, handler)`**。

### 2.3 为什么尽量远离 `ipcRenderer.sendSync`

`sendSync` 是同步 IPC。渲染进程发出请求后，会**原地卡死整个 JavaScript 主线程和页面绘制**，直到主进程处理完毕返回结果。如果主进程刚好在等磁盘 I/O 或弹窗，用户的整个窗口就会变成未响应状态。除了极其罕见、必须在网页首屏脚本执行前同步读取极小本地状态的场景外，新代码里基本应该一律使用异步的 `invoke` / `handle`。

| 通信方向 | API 组合 | 返回值 | 典型场景 |
| --- | --- | --- | --- |
| 渲染 → 主（需要结果） | `ipcRenderer.invoke` / `ipcMain.handle` | `Promise<Result>` | 弹窗选目录、保存文件、读写设置 |
| 渲染 → 主（只通知不等结果） | `ipcRenderer.send` / `ipcMain.on` | `void` | 汇报 UI 当前状态、切换引导态标记 |
| 主 → 渲染（主动广播事件） | `webContents.send` / `ipcRenderer.on` | 配合返回 `unsubscribe()` | 更新下载进度、主题变化、快捷键触发 |
| 渲染 → 主（同步阻塞） | `ipcRenderer.sendSync` | 直接返回值 | 尽量避免，仅极少数启动期只读元数据 |

![Electron IPC 通道类型与白名单校验](/images/f05-electron-ipc-channels.svg)

---

## 3. 强类型白名单与拒绝未知通道

在 TypeScript 工程里，IPC 最容易退化成“字符串魔法”：主进程写了 `'app:pickDir'`，Preload 写成了 `'app:pickDirectory'`，编译期一切绿灯，运行时点按钮才发现报 `No handler registered`。

更严重的是安全角度：**如果没有显式的通道白名单，调用方就可能绕过预期边界去请求未授权的通道**。

在我们的教学实现 `my-dsh/packages/ui-labs/src/electron-ipc.ts` 里，核心思路就是用 TypeScript 的泛型映射表和运行时的 `Set` 白名单，同时锁死“编译期类型”和“运行期通道”。核心函数叫 `createTypedPreloadBridge`，它通常需要接收两张强类型契约：

- **`InvokeContract`**：描述所有“请求 → 响应”通道的入参类型与返回类型；
- **`EventContract`**：描述所有“主进程推送事件”通道的载荷类型。

下面我们写一段完整、零省略、可以直接在 TypeScript 中运行的示范实现，把“白名单校验、拒绝未知通道、剥离事件对象、返回退订函数”这四个关键动作串在一起：

```ts
// 1. 定义强类型的 IPC 通道契约（编译期防手误）
export interface DesktopInvokeMap {
  'app:getVersion': { args: []; result: string }
  'dialog:pickDirectory': { args: [{ title?: string }]; result: string | null }
  'settings:setTheme': { args: ['light' | 'dark' | 'system']; result: { ok: boolean } }
}

export interface DesktopEventMap {
  'update:progress': { percent: number; version: string }
  'theme:changed': { effectiveTheme: 'light' | 'dark' }
}

// 2. 最小化的底层传输接口（方便在真实 Electron 和单测里自由替换）
export interface RawIpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (_event: unknown, payload: unknown) => void): void
  off(channel: string, listener: (_event: unknown, payload: unknown) => void): void
}

export interface BridgeConfig<
  TInvoke extends Record<string, { args: readonly unknown[]; result: unknown }>,
  TEvent extends Record<string, unknown>,
> {
  readonly allowedInvokeChannels: readonly (keyof TInvoke & string)[]
  readonly allowedEventChannels: readonly (keyof TEvent & string)[]
}

export class UnknownIpcChannelError extends Error {
  readonly channel: string
  readonly kind: 'invoke' | 'event'

  constructor(kind: 'invoke' | 'event', channel: string) {
    super(`Rejected unknown IPC ${kind} channel: "${channel}"`)
    this.name = 'UnknownIpcChannelError'
    this.kind = kind
    this.channel = channel
  }
}

// 3. 创建强类型、带运行时白名单校验的 Preload 桥接对象
export function createTypedPreloadBridge<
  TInvoke extends Record<string, { args: readonly unknown[]; result: unknown }>,
  TEvent extends Record<string, unknown>,
>(ipc: RawIpcRendererLike, config: BridgeConfig<TInvoke, TEvent>) {
  const invokeAllowlist = new Set<string>(config.allowedInvokeChannels)
  const eventAllowlist = new Set<string>(config.allowedEventChannels)

  return {
    async invoke<K extends keyof TInvoke & string>(
      channel: K,
      ...args: TInvoke[K]['args']
    ): Promise<TInvoke[K]['result']> {
      if (!invokeAllowlist.has(channel)) {
        throw new UnknownIpcChannelError('invoke', channel)
      }
      return (await ipc.invoke(channel, ...args)) as TInvoke[K]['result']
    },

    on<K extends keyof TEvent & string>(
      channel: K,
      listener: (payload: TEvent[K]) => void,
    ): () => void {
      if (!eventAllowlist.has(channel)) {
        throw new UnknownIpcChannelError('event', channel)
      }
      // 剥离底层 Electron _event，避免把内部对象泄露给渲染进程回调
      const wrapped = (_event: unknown, payload: unknown): void => {
        listener(payload as TEvent[K])
      }
      ipc.on(channel, wrapped)
      return () => {
        ipc.off(channel, wrapped)
      }
    },
  }
}
```

请留意这段代码里一个非常容易被忽略的细节：**为什么我们已经有 TypeScript 类型 `keyof TInvoke` 了，还要在运行时再建一个 `Set` 白名单？**

因为 TypeScript 的类型在编译成 JavaScript 之后就**完全擦除了**。如果渲染进程里有一段外部代码或者被强制 `as any` 的调用传入了 `'shell:exec'`，编译器帮不了你；只有在运行时显式做 `invokeAllowlist.has(channel)` 判断，才能真的把非法通道拦在门外并抛出 `UnknownIpcChannelError`。

另外，别忘了在**主进程那一侧**也要做同样的防御：

1. **校验调用来源（Sender Validation）**：像 `reference/deepseek-harness/apps/desktop/src/ipc.ts` 里的 `assertDesktopSender(event, ['app'])` 一样，检查 `event.senderFrame` 的协议和主机名。
2. **校验入参形状（Payload Validation）**：永远不要相信渲染进程传上来的参数就一定符合 TypeScript 类型。比如设置主题，主进程应该显式检查值是不是 `'light' | 'dark' | 'system'` 之一，而不是直接拿字符串去拼路径或命令。
3. **控制错误细节**：主进程抛出的错误会序列化回传给渲染进程，不要把本地用户的敏感环境变量、完整密钥或内部堆栈直接塞进面向用户的错误文案里。

---

## 4. 在真实工程里怎么组织“桥接层”与“单测”

还有一个让很多开发者头疼的问题：IPC 代码一沾上 `electron` 包，单元测试就很难跑，因为 Node.js 测试环境里没有 Chromium 窗口。

上面的 `RawIpcRendererLike` 抽象正好顺手解决了这个问题。在生产环境里，Preload 脚本把 Electron 提供的 `ipcRenderer` 传给 `createTypedPreloadBridge`；在 Vitest 单元测试里，你只需要传一个十几行的内存 fake 对象，就能完整验证：

- 合法的 `invoke` 通道能否正确透传参数并返回强类型结果；
- 非法通道字符串（哪怕被强转为 `any`）是否会立刻抛出 `UnknownIpcChannelError`；
- `on` 订阅收到的事件回调里，是否已经剥离了底层 `_event` 对象；
- 调用返回的 `unsubscribe()` 函数之后，后续推送是否不会再触发回调。

把“通道契约”、“运行时白名单”和“底层传输依赖注入”拆开，你写出来的桌面端桥接层既能在安全评审里站得住脚，也能像普通 TypeScript 工具模块一样轻松做自动化测试。

---

## 动手练习

1. **扩充一条业务通道**：在上面的 `DesktopInvokeMap` 和 `DesktopEventMap` 中，自己新增一条请求通道 `'file:saveText'`（参数为 `{ defaultName: string; content: string }`，返回 `{ savedPath: string | null }`）以及一条事件通道 `'host:statusChanged'`（载荷为 `{ phase: 'starting' | 'ready' | 'fatal' }`）。同时检查白名单数组 `allowedInvokeChannels` 和 `allowedEventChannels` 是否同步补齐。

2. **思考“双重防线”**：假设某个粗心的同事在 Preload 脚本里漏把 `'dialog:pickDirectory'` 加进 `allowedInvokeChannels`，但 `DesktopInvokeMap` 类型定义里有它。请问：
   - TypeScript 编译会报错吗？
   - 运行时前端调用它会发生什么？
   - 反过来，如果它只在主进程注册了 `ipcMain.handle('debug:dumpEnv', ...)`，但没有加进 Preload 的白名单，网页里还能调通吗？

3. **对照真实源码观察细节**：打开 `reference/deepseek-harness/apps/desktop/src/preload-app.ts`，找到 `updates.subscribe` 和 `keyboard.subscribe` 两处代码。观察它们在调用 `ipcRenderer.on` 时，为什么都要先在本地定义一个 `handle` 函数，并返回一个调用 `ipcRenderer.off` 的闭包？再看 `keyboard.subscribe` 里，它在转发 `input` 事件之前额外检查了哪些 DOM 条件？
