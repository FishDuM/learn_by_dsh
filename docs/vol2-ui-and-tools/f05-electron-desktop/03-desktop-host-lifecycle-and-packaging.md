# 第 3 篇：`desktop-host` 子进程生命周期、端口零策略与打包签名

前两篇我们把桌面壳的“骨架”和“传话窗口”搭好了：主进程负责安全路由与原生外壳，渲染进程跑在沙箱里画界面，两者之间通过强类型白名单 IPC 通信。

这一篇我们把最后两块工程拼图补齐：

第一块是**重型后端的隔离与生命周期**——怎么把庞大的 AI Agent 运行时关进独立的 `desktop-host` 子进程里，用 `listen(0)` 避开本地端口冲突，并且完整跑通 `boot-inject → ready → fatal/restart → graceful shutdown` 这条状态机；

第二块是**独立数据目录与分发打包**——为什么桌面端不能随手污染用户原有的 CLI 配置，以及代码是怎么从 `vite build` 和 `tsc` 一步步变成 macOS `.dmg`、Windows `.exe` 和 Linux `.AppImage`，最后经过签名与公证才能顺利发到用户电脑上的。

![desktop-host 子进程生命周期与随机端口监听](/images/f05-desktop-host-port0.svg)

---

## 1. 为什么用 `listen(0)` 而不是写死 `localhost:3000`

当你把一个 Web 后端搬进桌面应用时，最容易踩的坑之一就是写死端口号，比如 `http://127.0.0.1:3000` 或 `http://127.0.0.1:8080`。

在开发者自己的笔记本上，你打开终端跑一下，3000 端口通常空闲着，一切看起来都很顺利。但到了真实用户的电脑上，情况就千奇百怪了：

- 用户本来就在跑一个本地的 Next.js 或 Vite 开发服务器，已经占用了 3000 端口；
- 用户同时开了两个不同版本的桌面端（或者上一个异常退出的进程还没释放端口）；
- 某些公司安全软件或代理工具占用了常见的固定端口段。

一旦端口被占用，子进程就会直接抛出 `EADDRINUSE`，桌面应用在用户面前连首屏都进不去。

正确的工程做法非常简单，而且是操作系统原生保证的：**监听回环地址 `127.0.0.1` 的 `0` 号端口，也就是 `listen(0)`**。

在 `reference/deepseek-harness/apps/desktop-host/src/index.ts` 里，你可以直接看到启动参数：

```ts
args: ['--no-open', '--host', '127.0.0.1', '--port', '0']
```

当你把端口设为 `0` 时，操作系统内核会从临时端口池里**原子性地挑一个当前绝对空闲的随机端口**分配给你。同时把主机绑定在 `127.0.0.1`（本地回环地址）而不是 `0.0.0.0`，意味着局域网里其他设备根本访问不到这个服务，进一步缩小了攻击面。

等 `desktop-host` 子进程真正把 HTTP 服务监听起来之后，它再读取实际分配到的端口号，拼成形如 `http://127.0.0.1:54321/` 的 URL，通过 Node.js 的 IPC 通道（`process.send`）汇报给 Electron 主进程。主进程在 `host-process.ts` 里用 `isOwnedHostUrl` 严格校验这个 URL——协议必须是 `http:` 或 `https:`，主机名必须是 `127.0.0.1`，不能带用户名、密码、查询参数或路径——确认无误后，才把它交给前端窗口去加载或连接。

---

## 2. `desktop-host` 子进程的五段生命周期

把 Agent 运行时拆成一个独立子进程后，主进程不再是“直接调用一个函数”，而是在管理一个活生生的外部进程。参考 `reference/deepseek-harness/apps/desktop/src/host-process.ts` 和 `apps/desktop-host/src/index.ts`，我们可以把它的完整生命周期拆成五个清晰阶段：

### 2.1 启动与凭据注入（`starting` / `boot-inject`）

主进程调用 `child_process.spawn` 拉起内置 Node 模式的 `desktop-host` 子进程（通过设置 `ELECTRON_RUN_AS_NODE=1` 复用桌面包自带的运行时，这样用户电脑上哪怕没装 Node.js 也能跑起来），并且开启 IPC 通道（`stdio: [..., 'ipc']`）。

子进程启动后，先生成本次运行的唯一 `runId`，立刻向主进程发回 `{ type: 'starting', runId }`。紧接着，主进程通过 IPC 把本次会话的临时鉴权密钥（以及必要的启动注入配置）安全地发给子进程——注意，**密钥走 IPC 通道而不是命令行参数 `argv`**，因为同一台机器上的其他进程很容易通过 `ps` 命令看到完整的命令行参数，却看不到父子进程之间的私有 IPC 管道。

### 2.2 就绪握手（`ready`）

子进程拿到密钥、加载完桌面专属 profile 配置、初始化好插件树并成功完成 `127.0.0.1:0` 的监听后，向主进程发送 `{ type: 'ready', url, injections }`。

主进程收到 `ready` 事件后，才会放行加载界面或通知渲染进程“后端已就绪，可以开始建立对话连接了”。在 `ready` 到达之前，用户看到的是干净的启动占位画面，不会出现一连串刺眼的红字网络报错。

### 2.3 故障上报与可恢复重启（`fatal` / `restart`）

子进程是可能崩溃的——可能是用户刚装了一个有语法错误的第三方插件，可能是本地凭据 JSON 文件被意外改坏，也可能是某个原生模块段错误直接退出。

因此，主进程必须同时盯住两条线：

- **主动报错**：子进程在 `try/catch` 或未捕获异常处理器里尽量收集完整诊断信息（受长度上限保护，比如 `MAX_HOST_DIAGNOSTIC_CHARS = 64 * 1024`，避免超大日志撑爆 IPC），发送 `{ type: 'fatal', message, diagnostic }`；
- **静默退出**：监听子进程的 `exit` / `close` 事件。如果在没有发起关闭流程的情况下意外退出，主进程同样判定为一次致命失败。

收到失败后，主进程不会直接闪退，而是切到崩溃恢复界面：把人类可读的原因和可折叠的技术诊断展示给用户，并提供“重试重启”或“安全模式排查”按钮，让用户能体面地把后端重新拉起来。

### 2.4 退出前巡检与优雅关闭（`graceful shutdown`）

当用户点击关闭窗口或按下 `Cmd+Q` / `Alt+F4` 时，主进程不能一上来就粗暴地 `child.kill('SIGKILL')`。如果后端正好在写会话日志、或者正在跑一个文件修改任务，强杀很容易把文件写出一半导致损坏。

完整的优雅关闭顺序通常是：

1. **退出巡检（可选但强烈推荐）**：主进程先发一条带 `requestId` 和超时上限（如 `QUIT_INSPECTION_DEADLINE_MS = 2000`）的巡检请求，问子进程“现在还有没有正在进行的任务或定时任务？”如果子进程说有，就弹窗请用户确认。
2. **发送软关闭信号**：主进程通过 IPC 发送 `{ type: 'shutdown' }`。
3. **子进程清理收尾**：子进程中止所有进行中的拖放/文件读取任务（`AbortController`），调用应用树的 `shutdown.shutdown(0)` 让各个插件有序释放数据库连接、定时器与子进程，然后回传 `{ type: 'shutdown-complete' }`，并主动 `process.disconnect()`。
4. **兜底强杀计时器**：因为子进程里偶尔可能有某个顽固插件留着未释放的句柄导致进程迟迟不退，主进程在发送 `shutdown` 时必须设一个超时定时器（例如几秒）。一旦超时仍未收到 `shutdown-complete` 或进程未退出，再升级为 `SIGTERM` 甚至 `SIGKILL` 强制收尾，防止桌面应用变成杀不掉的僵尸进程。

---

## 3. 隔离的桌面用户数据目录（Profile Isolation）

很多开发者同时也是重度 CLI 用户，电脑的 `~/.dsh` 或类似目录下已经放着自己平时调试用的配置、插件和会话记录。如果桌面版直接读写同一份目录，很容易出现两个非常令人崩溃的 Bug：

- **版本互相踩坏**：用户装了一个桌面版 Beta 或正式版，它的配置 schema 和本地命令行版本不一致，把原来 CLI 的配置文件改写坏了。
- **插件依赖打架**：桌面版需要内置特定的运行时依赖与环境变量，一旦和用户全局 Node 环境里的插件混在一起，升级桌面版时极易出现加载失败。

解决思路非常干净：**给桌面版使用独立的 user-data / profile 目录**。

在 Electron 里，可以通过 `app.getPath('userData')` 拿到符合操作系统规范的应用专属目录：

- macOS：`~/Library/Application Support/<AppName>`
- Windows：`%APPDATA%\<AppName>`
- Linux：`$XDG_CONFIG_HOME/<AppName>` 或 `~/.config/<AppName>`

然后在这棵目录下面清晰地拆出配置文件、缓存、日志和桌面专属的 `profile` 目录，把 `runtimeDir`（随安装包只读分发的运行时代码）和 `projectDir`（用户可写的数据与插件目录）彻底分开。这样一来，哪怕用户把桌面版卸载重装、升级大版本，代码可以整体替换，用户的本地数据目录却依然干干净净、不会互相打架。

![Electron 应用构建打包与签名公证流程](/images/f05-electron-build-package.svg)

---

## 4. 从源码到安装包：`vite build`、`tsc`、`electron-builder` 与签名公证

代码在开发模式下跑通了，怎么交给一个根本没装 Node.js、pnpm 和 VS Code 的普通用户？这就是构建、打包、签名和公证要干的活。

### 4.1 先把三份产物各自编译出来

一个典型的 Electron + React + `desktop-host` 工程，打包前至少要把三份代码分别编译成纯 JavaScript 静态产物：

1. **渲染进程前端（`vite build`）**：把 React 组件、CSS、图标和资源文件打包进 `dist/renderer/`（或通过自定义协议 `dsh-app://` 提供的静态目录）。
2. **主进程与 Preload 脚本（`tsc` 或打包器）**：把 TypeScript 编译为 Electron 可直接加载的 `.js` / `.cjs` 文件。特别注意 Preload 在开启 `sandbox: true` 时往往需要打包成单文件形式，避免运行时在沙箱里找不到相对路径的 `require`。
3. **`desktop-host` 子进程运行时**：编译后端代码，并把子进程运行时需要的生产依赖整理到独立目录，避免把 `devDependencies`（比如 `vitest`、`typescript`、`vite`）全部塞进安装包里白白撑大体积。

### 4.2 再由 `electron-builder` 封装成各平台安装包

产物齐备后，打包工具（如 `electron-builder`）会帮你完成一系列繁琐的平台封装工作：

- 把对应平台和架构（如 `arm64` / `x64`）的 Electron 二进制框架下载下来，替换应用名称、图标、版本号和文件关联信息；
- 把你的应用代码和依赖打包进 `asar` 归档（减少大量小文件导致的 Windows 启动慢与杀毒软件误扫），或者把需要以子进程/原生二进制方式直接执行的文件通过 `asarUnpack` 解包到外面；
- 生成各平台用户习惯的分发格式：
  - **macOS**：`.dmg` 磁盘镜像（拖拽安装）与 `.zip`（常用于自动更新）；
  - **Windows**：`.exe` 安装器（如 NSIS，支持静默更新与开始菜单快捷方式）；
  - **Linux**：`.AppImage`（单文件免安装可执行）或 `.deb` / `.rpm`。

下面是一份精简清晰、无省略的 `electron-builder` 配置示例，你可以看到这些概念是怎么落到具体字段上的：

```json
{
  "appId": "com.example.my-dsh-desktop",
  "productName": "MyDSH",
  "directories": {
    "output": "release"
  },
  "files": [
    "dist/main/**/*",
    "dist/preload/**/*",
    "dist/renderer/**/*",
    "package.json"
  ],
  "extraResources": [
    {
      "from": "dist/desktop-host",
      "to": "desktop-host"
    }
  ],
  "asar": true,
  "mac": {
    "target": ["dmg", "zip"],
    "hardenedRuntime": true,
    "category": "public.app-category.developer-tools"
  },
  "win": {
    "target": ["nsis"]
  },
  "linux": {
    "target": ["AppImage"],
    "category": "Development"
  }
}
```

留意里面的 `extraResources` 字段：它把 `desktop-host` 放到安装包 `resources/` 下的真实目录，而不是压进 `asar` 归档里。因为独立的 Node.js 子进程需要直接读取里面的文件和原生模块，放在普通目录里是最稳妥、排查问题也最直观的做法。

### 4.3 签名（Code Signing）与公证（Notarization）的直觉

如果你把刚打包出来的 `.dmg` 或 `.exe` 直接发给朋友，他双击打开时十有八九会被系统拦下来：macOS 会弹窗提示“已损坏，无法打开”或“无法验证开发者”；Windows 会弹出蓝色的 SmartScreen 未知发布者警告。

这不是你的代码有 Bug，而是现代操作系统的信任机制在工作。你可以用寄快递的两张章来理解签名和公证：

- **代码签名（Code Signing）**：相当于**你自己公司盖在封箱胶带上的火漆印章**。你向苹果（Apple Developer ID）或微软信任的 CA 机构申请数字证书，在打包时用私钥给主程序和内部动态库逐个签名。只要安装包在传输过程中被篡改了哪怕一个字节，印章就对不上了，操作系统立刻会发现。
- **公证（Notarization，主要是 macOS）**：相当于**你把封好章的包裹寄给苹果安检中心做一次自动化安全扫描**。苹果确认里面没有已知恶意代码、并且所有二进制都开启了强化运行时（Hardened Runtime），就会给你贴一张“已检疫放行”的电子门票（Staple）。这样用户哪怕在离线状态下双击 `.dmg`，系统也敢放心启动。

理解了这一层直觉，你以后在 CI 里看到 `codesign`、`notarytool` 或证书环境变量时，就不会觉得它们是一堆神秘咒语了——它们只是为了让你的软件能够安全、体面地穿过操作系统门口的安检通道。

---

## 动手练习

1. **模拟 `listen(0)` 随机端口机制**：在终端里运行下面这行 Node.js 单行命令两次，观察操作系统每次分配的端口号是不是不一样的，以及为什么监听的是 `127.0.0.1`：

```bash
node -e "const http=require('node:http'); const s=http.createServer((q,r)=>r.end('ok')); s.listen(0,'127.0.0.1',()=>{console.log('bound:',s.address()); s.close();})"
```

2. **画出子进程超时兜底的状态机**：假设用户在桌面端正在运行一个耗时任务时点击了退出。请按时间顺序写出从主进程收到 `before-quit` 开始，到整个应用彻底退出的完整步骤，并标注**至少两个超时保护点**（分别是哪一步可能会卡住，超时后主进程应该做什么决策）。

3. **排查一次真实的打包问题**：假设你在 Windows 上打包 Electron 应用时，开发模式一切正常，但打包后双击启动报“找不到 `desktop-host/index.js`”。请根据本篇讲的 `asar` 与 `extraResources` 知识，列出 3 个你最先会检查的排查点。
