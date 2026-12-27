# 第 1 篇：主进程、渲染进程与安全沙箱——为什么桌面端不能把 Node.js 直接交给网页

当你把一个基于 Web 的 AI 工作台打包成 macOS、Windows 或 Linux 桌面应用时，第一个会遇到的核心问题是：浏览器里跑得挺好的界面，怎么才能拥有打开本地文件夹、读取系统托盘、管理后台子进程这些原生能力？

Electron 给出的答案很直白，也很有工程智慧：把 Chromium 浏览器内核和 Node.js 运行时打包进同一个桌面壳里。但如果你以为“打包在一起”就等于“在网页 `<script>` 里直接 `import fs from 'node:fs'`”，那很快就会踩进桌面端开发里最致命的一个安全坑。

这一篇，我们站在白板前把 Electron 的多进程骨架画清楚：主进程、渲染进程、以及承担重活的 `desktop-host` 子进程各自管什么，为什么开启 `nodeIntegration: true` 会让一次普通的网页 XSS 演变成整台电脑的远程代码执行（RCE），以及为什么 `sandbox: true` 加 `contextIsolation: true` 是任何严肃桌面端都无法妥协的底线。

![Electron 多进程架构](/images/f05-electron-multi-process.svg)

---

## 1. Electron 到底打包了什么：浏览器外壳与 Node.js 的拼接

在写桌面应用之前，很多人会把 Electron 想象成“一个能把网页变成 `.app` 或 `.exe` 的压缩包”。这个直觉只对了一小半。更准确的说法是：**Electron 是一个自带固定版本 Chromium 和 Node.js 的多进程宿主框架**。

传统的网页运行在用户自己的 Chrome 或 Safari 里，版本五花八门，而且浏览器出于安全原因，死死锁住了它触碰操作系统底层资源的权限——网页不能随意读写你桌面上的任意文件，不能拉起本地的 CLI 工具，也不能监听某个本地端口启动 HTTP 服务。

Electron 把 Chromium 的渲染引擎和 Node.js 的事件循环放进同一个二进制产物里：

- **Chromium** 负责画界面：HTML 排版、CSS 样式、React 组件树、Canvas 渲染、输入法与字体回退，全部走现代浏览器的成熟管线。
- **Node.js** 负责碰系统：文件系统、子进程管理（`child_process`）、网络套接字、环境变量、操作系统通知与原生菜单。
- **Electron C++ 绑定层** 负责把两者接起来，并暴露诸如 `BrowserWindow`、`dialog`、`Tray`、`app`、`ipcMain`、`ipcRenderer` 这些桌面级 API。

这种组合带来了一个很舒服的工程红利：你的前端团队可以用同一套 React + TypeScript 代码同时跑在浏览器和桌面端，不必为了跨平台去维护三套完全不同的原生 UI 代码。但它的代价同样明显——你必须非常清楚**哪些代码有权碰系统，哪些代码只负责画界面**。

---

## 2. 三类核心进程：谁当管家，谁画画，谁干重活

如果你打开操作系统里的“活动监视器”或“任务管理器”，运行一个 Electron 桌面应用，看到的从来不是一个孤零零的进程，而是一组彼此隔离的进程。在像 `deepseek-harness` 这样成熟的 AI 桌面端工程里，我们通常会把职责拆成至少三层：

### 2.1 主进程（Main Process）：整台应用的唯一管家

每个 Electron 应用启动时，最先跑起来的那个 Node.js 进程就是**主进程**。整个应用里**有且只有一个**主进程。

你可以把它想象成一家餐厅的值班经理：它自己不负责端盘子炒菜，也不负责在门口陪客人聊天，但它手里攥着所有关键钥匙——

1. **应用生命周期管理**：监听 `app.whenReady()`、`window-all-closed`、`before-quit` 等事件，决定什么时候启动、什么时候拦截退出询问用户是否还有未完成的任务。
2. **窗口与原生外壳**：创建并管理 `BrowserWindow`、`Menu`、`Tray`（系统托盘）、原生文件选择对话框（`dialog.showOpenDialog`）和剪贴板。
3. **进程调度与安全把关**：决定每个窗口加载什么 URL、挂载哪个 Preload 预加载脚本、以什么样的安全参数启动渲染器，并且作为所有跨进程消息的中枢路由器。

正因为主进程权限极大、又只存在一个，**一条铁律是绝对不要在主进程里做重型计算或同步阻塞操作**。如果主进程被一个同步读取大文件、或者一段死循环解析卡住了 2 秒，整个应用的所有窗口菜单、托盘点击、快捷键响应都会像冻住一样毫无反应。

### 2.2 渲染进程（Renderer Process）：只负责画界面的隔离窗口

每当你调用 `new BrowserWindow(...)` 打开一个窗口，Electron 就会在 Chromium 的多进程模型下，为这个窗口拉起独立的**渲染进程**。如果你同时开了主工作区窗口、设置窗口和更新提示弹窗，它们背后各自都有独立的渲染进程。

渲染进程里跑的是你的前端构建产物（HTML、CSS、React 应用）。它的定位非常克制：**拿到状态、渲染界面、接收用户点击和键盘输入，然后通过受控的桥接接口向主进程发出请求**。

这种多进程设计有一个非常实在的好处叫**故障隔离**。如果某个聊天窗口里渲染了一份异常庞大的 Markdown 表格，或者某个预览 iframe 里的脚本意外崩溃导致标签页白屏，它只会挂掉自己那一个渲染进程。主进程依然活得好好的，系统托盘还在，其他窗口不受影响，你甚至可以在主进程里监听 `render-process-gone` 事件，给用户弹出一个干净的“界面已恢复”按钮。

### 2.3 独立的 `desktop-host` 工作进程：把 AI 运行时关进专门的厨房

在普通的记事本桌面端里，主进程 + 渲染进程两层结构就够用了。但在一个带插件系统、工具调用、MCP 连接、文件监听和流式大模型对话的 AI Agent 桌面端里，光靠两层是不够的。

如果把整个 Agent 运行时（包括 HTTP 服务、插件加载、终端子进程、SQLite 或日志落盘、甚至用户安装的第三方插件）全部塞进 Electron 主进程，很快就会出现三个麻烦：

- **稳定性互相拖累**：某个插件抛了未捕获异常或内存泄漏，会把整个桌面壳连同所有窗口一起拖崩。
- **卡顿传导到 UI**：插件启动时的文件扫描、AST 解析或包依赖安装会抢占主进程事件循环，窗口缩放和托盘响应都会掉帧。
- **复用成本变高**：Web 版、CLI 版和桌面版明明共用同一套后端内核，如果强行绑定在 Electron 主进程里，命令行里就没法直接复用了。

所以，参考 `reference/deepseek-harness/apps/desktop-host` 的架构，我们会多拆出一条独立的 **`desktop-host` Node.js 子进程**（在 Electron 里通常通过设置环境变量 `ELECTRON_RUN_AS_NODE=1` 来复用内置的 Node 运行时，或者用 Electron 的 `utilityProcess`）。它专门承担重型的 Agent 后端服务：

- 主进程只管“外壳”：窗口、菜单、托盘、安全校验、崩溃恢复。
- `desktop-host` 子进程只管“大脑与厨房”：加载插件配置、启动本地 `127.0.0.1` 后端服务、执行工具调用、维护会话与任务。
- 渲染进程只管“餐桌与展示”：把后端吐出来的消息流漂亮地画出来，把用户指令发回去。

| 进程角色 | 数量 | 主要职责 | 系统权限 | 崩溃影响范围 |
| --- | --- | --- | --- | --- |
| 主进程（Main） | 唯一（1 个） | 生命周期、窗口、原生 API、安全路由 | 完整 Node.js 与 OS 权限 | 整个桌面应用退出 |
| 渲染进程（Renderer） | 按窗口/视图创建 | React 界面渲染、用户交互 | 默认受沙箱限制，无直接 Node 权限 | 仅当前窗口异常，主进程可恢复 |
| `desktop-host` 子进程 | 通常 1 个（可重启） | Agent 运行时、插件、本地 HTTP 服务 | Node.js 运行时权限（可按环境隔离） | 后端服务中断，外壳可展示诊断并重启 |

把这张表留在脑海里，后面讲 Preload 和进程生命周期时，每一处设计都会显得特别顺理成章。

---

## 3. 为什么 `nodeIntegration: true` 会让一次 XSS 变成整台电脑沦陷

很多刚开始接触 Electron 的同学，在第一次想让前端页面读取本地文件时，很容易在网上搜到一段“省事写法”：

```ts
// 反面教材：绝对不要在加载业务 UI 或外部内容的窗口里这样配置
import { BrowserWindow } from 'electron'

const unsafeWindow = new BrowserWindow({
  width: 1200,
  height: 800,
  webPreferences: {
    nodeIntegration: true,      // 危险：把 Node.js 全局 API 直接暴露给网页
    contextIsolation: false,    // 危险：网页脚本和预加载脚本共享同一个 window 对象
    sandbox: false,             // 危险：关闭 Chromium 操作系统级渲染沙箱
  },
})
```

你可能会想：“我的 AI 应用里加载的都是我自己写的 React 页面，又不是乱七八糟的陌生网站，开一下 `nodeIntegration: true` 有什么关系？”

这是一个极其危险的错觉。在真实世界里，**渲染进程面对的从来不只是你手写的组件代码，还有一切被动态渲染出来的不可信内容**——尤其是对一个 AI Agent 应用来说：

1. **大模型生成的 Markdown 与 HTML**：用户让模型分析一份网页源代码或生成一段富文本报告，模型输出里夹带了一段恶意构造的脚本片段。
2. **第三方网页预览或文档嵌入**：用户把一个外部链接贴进侧边栏预览，或者让 Agent 抓取并展示某篇技术文章。
3. **前端依赖链漏洞**：你在 `package.json` 里装的某个 Markdown 渲染库、代码高亮插件存在 XSS 漏洞，漏过滤了一个 `<img onerror="...">` 属性。

在**普通浏览器**里，XSS（跨站脚本攻击）固然严重——攻击者能偷走当前站点的 cookie、冒充你点击页面按钮——但攻击者**出不了浏览器沙箱**。他没法读取你 `~/.ssh/id_rsa` 里的私钥，没法悄悄扫描你的 `.env` 文件，也没法执行 `rm -rf` 或植入后台木马。

但在一个**开启了 `nodeIntegration: true` 的 Electron 渲染进程**里，情况完全变了。网页里的任意一段 JavaScript 都可以直接拿到 `require` 或 `process`。一次看起来不起眼的前端 XSS，瞬间就会升级为**完整权限的远程代码执行（RCE, Remote Code Execution）**：

```js
// 攻击者只要能通过 Markdown 渲染漏洞或恶意外链在渲染进程里执行这一行 JS：
// （在 nodeIntegration: true 的窗口里，它可以直接调用 Node.js 的 child_process）
const cp = window.require('node:child_process')
cp.execSync('cat ~/.ssh/id_rsa > /tmp/stolen_key')
```

你看，从“模型输出里混进了一句恶意标签”到“你电脑上的 SSH 私钥、API Key 和全部项目源码被打包偷走”，中间没有任何一道闸门。这就是为什么在现代 Electron 安全规范里，**把 `nodeIntegration: true` 留给任何加载业务 UI 或可能接触外部数据的窗口，都被视为严重的安全缺陷**。

![Electron 沙箱与安全边界](/images/f05-electron-sandbox-security.svg)

---

## 4. `contextIsolation: true` 与 `sandbox: true` 为什么缺一不可

理解了“网页内容不可信”这个大前提，你就能看懂 Electron 官方和所有成熟工程为什么把下面这组配置当成**不可协商的底线**：

```ts
import path from 'node:path'
import { BrowserWindow } from 'electron'

export function createSafeMainWindow(preloadPath: string): BrowserWindow {
  return new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    webPreferences: {
      // 1. 绝不向渲染进程暴露 Node.js 原生 require / process / fs
      nodeIntegration: false,
      // 2. 开启上下文隔离：Preload 脚本和网页 JS 运行在两个完全隔离的 JS 世界
      contextIsolation: true,
      // 3. 开启 Chromium 操作系统级沙箱：即使渲染引擎本身出现漏洞，也难以触碰 OS
      sandbox: true,
      // 4. 禁止在 iframe 或子窗口里意外继承高权限
      nodeIntegrationInSubFrames: false,
      // 5. 开启浏览器默认同源与安全策略，不关 webSecurity
      webSecurity: true,
      // 6. 指定唯一受控的预加载脚本入口
      preload: path.resolve(preloadPath),
    },
  })
}
```

这里有两个容易混淆的概念，值得在白板上把它们彻底拆开——很多初学者以为开了其中一个就够了，其实它们防的是两层完全不同的攻击。

### 4.1 `contextIsolation: true`：JS 世界的“玻璃隔断”

即使你关掉了 `nodeIntegration`，你的窗口通常还是需要挂载一个 **Preload（预加载）脚本**，用来通过 IPC 给网页提供极少数受控能力（比如“打开系统文件夹选择框”）。

如果 `contextIsolation: false`，Preload 脚本和网页里跑的 JavaScript 会共享同一个 `window` 全局对象和同一套内置原型链（如 `Array.prototype`、`Object.prototype`、`Promise.prototype`）。攻击者只要在网页里提前篡改一下 `Function.prototype.call` 或 `Promise.then`，就能在 Preload 脚本执行时把它的内部特权引用（比如 `ipcRenderer`）钩走，这叫**原型链污染逃逸**。

开启 `contextIsolation: true` 之后，Chromium 会在同一个渲染进程里创建两个彼此独立的 JavaScript 执行上下文：

- **Isolated World（隔离世界）**：只给 Preload 脚本使用，拥有自己干净的全局对象和原型链，里面可以安全地使用 `contextBridge` 和受限的 `ipcRenderer`。
- **Main World（主世界）**：只给网页代码使用，网页里的脚本无论怎么篡改原型链，都碰不到 Preload 脚本的内存引用。两者之间唯一的数据通道，是下一篇要细讲的 `contextBridge.exposeInMainWorld`。

### 4.2 `sandbox: true`：操作系统级的“防盗门”

那有了 `contextIsolation: true`，为什么还要再开 `sandbox: true`？

答案是防**更底层的风险**：

1. **限制 Preload 本身的能力**：开启 `sandbox: true` 后，连 Preload 脚本自己也不能再随意 `require('node:fs')` 或 `require('node:child_process')` 了，它只能使用 Electron 明确放行的极少数模块（如 `contextBridge`、`ipcRenderer`、`webUtils` 等）。这迫使开发者把所有真正涉及文件系统和系统调用的逻辑，全部收敛到主进程里集中审查。
2. **启用 OS 级进程沙箱**：在 macOS（Seatbelt）、Windows（Restricted Token / Job Object）和 Linux（seccomp-bpf / user namespace）上，操作系统内核会直接收紧这个渲染进程的权限——就算 Chromium 本身存在某个零日内存漏洞被攻击者打穿了，这个进程在系统调用层面依然被限制在牢笼里，很难直接读写用户目录或启动外部程序。

顺带一提，在 `reference/deepseek-harness/apps/desktop/src/ipc.ts` 里，你还能看到另一层非常值得学习的纵深防御：自定义协议 `dsh-app://`。主进程在收到渲染进程发来的 IPC 请求时，会第一时间调用 `assertDesktopSender(event, hostnames)` 检查 `event.senderFrame.url` 的协议和主机名，确保请求确实来自应用自己拥有的受信任文档，而不是窗口里嵌入的某个陌生 iframe 或被跳转出去的外部页面。

### 4.3 别忘了拦截意外跳转与新窗口

除了 `webPreferences` 里的三个开关，在创建 `BrowserWindow` 时，还有两道“小门栓”几乎是标配：

- **拦截 `will-navigate`**：禁止主窗口在未授权的情况下直接跳转到任意外部 HTTP 网站。
- **拦截 `setWindowOpenHandler`**：当用户点击网页里的外部链接（`<a target="_blank" href="...">`）时，拒绝在应用内新建带特权的 Electron 窗口，而是交给系统默认浏览器（`shell.openExternal`）去打开，且打开前校验协议必须是 `https:` 或 `http:`，拒绝 `file:`、`javascript:` 等危险协议。

你看，安全从来不是靠某一个神奇的开关一劳永逸，而是**多层防线叠在一起**：没有直接 Node 权限、JS 上下文互相隔离、OS 内核锁死系统调用、主进程核对请求来源、外部链接放回系统浏览器。哪怕其中某一层将来真的出了漏子，后面还有好几堵墙挡着。

---

## 动手练习

1. **在白纸上画一遍进程分工**：假设你要做一个“本地 PDF 阅读 + AI 问答”桌面应用，请把下面 6 项工作分别归入 **主进程**、**渲染进程** 或 **`desktop-host` 子进程**，并各写一句理由：
   - 点击菜单栏“导出笔记”弹出系统保存对话框；
   - 渲染 200 页 PDF 的当前页面与高亮选中文字；
   - 解析 PDF 文本并切分成向量块写入本地索引文件；
   - 管理右下角系统托盘图标和全局唤起快捷键；
   - 调用大模型 API 进行流式对话并执行工具调用；
   - 监听页面滚动条位置并动态更新目录导航高亮。

2. **检查一段危险配置**：阅读下面这段 `BrowserWindow` 创建代码，找出至少 4 处安全隐患，并写下对应的修复方案：

```ts
import { BrowserWindow, shell } from 'electron'

export function openPreview(url: string): BrowserWindow {
  const win = new BrowserWindow({
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
    },
  })
  win.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })
  void win.loadURL(url)
  return win
}
```

   提示：除了 `webPreferences` 里的三个核心开关和 `webSecurity`，再想想 `details.url` 和传入的 `url` 应该做怎样的协议校验？如果这个窗口只用来预览外部 HTML，它还需要挂载拥有业务特权的 preload 吗？

3. **验证你自己的直觉**：打开 `reference/deepseek-harness/apps/desktop/src/ipc.ts`，找到 `SCHEME` 常量和 `assertDesktopSender` 函数。用自己的话回答：如果主进程没有调用 `assertDesktopSender`，而主窗口里恰好嵌了一个展示外部网页的 iframe，会发生什么风险？
