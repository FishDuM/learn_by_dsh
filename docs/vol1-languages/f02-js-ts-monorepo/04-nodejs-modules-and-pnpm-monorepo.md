# 第 4 篇：模块化与 Monorepo——Node.js ESM 与 pnpm 多包工程

当你只写 50 行小练习时，所有代码塞在一个文件里完全没问题。

但当你准备亲手搭起一个包含**工具库、智能体核心、网页前端、终端界面（TUI）、桌面应用（Electron）**的完整系统时，把几万行代码全堆进同一个文件，就像把衣服、锅碗瓢盆和电钻全塞进一个大麻袋——想找根螺丝刀都得翻半小时。

这一篇，我们带你走进现代 Node.js 工程的“收纳哲学”：**ESM 模块系统、`node:` 内置百宝箱，以及用 `pnpm-workspace.yaml` 搭建像乐高积木一样的 Monorepo（单仓库多包架构）**。

---

## 1. 现代 ESM 模块：`import` / `export` 与 `import type`

你可以把每一个 `.ts` 文件想象成一个**功能专一的小工坊**：
- **`export`（对外窗口）**：工坊决定把哪些成品摆在橱窗里，允许别的文件拿走使用；没写 `export` 的变量和函数，都是工坊内部的私密工具，外面碰不到。
- **`import`（采购清单）**：另一个文件想用某个成品时，在文件开头写明“从哪个路径买哪个名字”。

在现代 Node.js 工程里（也就是 `package.json` 里写了 `"type": "module"` 的项目），这套标准语法叫 **ESM（ECMAScript Modules）**。你偶尔在老教程里看到的 `require(...)` 和 `module.exports`，是上一代的 CommonJS 写法，在本书的新代码里我们统一只用现代 ESM！

![Node.js 现代 ESM 模块导入导出、import type 擦除与内置 node: 模块](/images/f02-node-esm-modules.svg)

在 TypeScript + `tsx` 工程里，还有两个非常值得记住的黄金规则：

1. **带 `.ts` 后缀的相对路径导入**：在本仓库的 `tsconfig.json` 里，我们开启了 `"allowImportingTsExtensions": true`，所以你可以非常直白地写 `import { safePath } from "./safe-path.ts"`，所见即所得，不用猜它编译后会变成 `.js` 还是 `.mjs`。
2. **`import type` 只在编译期借图纸，运行时彻底消失**：如果你只想导入一个 `interface` 或 `type`，请加上 `type` 关键词（例如 `import type { OrderItem } from "./types.ts"`）。这样 `tsx` 运行时能干干脆脆地把整行擦掉，绝对不会产生多余的文件加载！

来看 `my-dsh/packages/util/src/index.ts`（我们仓库里真实存在的入口文件！）是怎么当“总前台”重新导出所有子模块的：

```ts
// 导出路径安全工具（真正会在运行时执行的 JS 函数和类）
export {
  PathBoundaryError,
  assertSafeWorkspacePath,
  resolveSafeWorkspacePath,
} from "./safe-path.ts"

// 导出原子文件写入工具，同时用 type 标注仅用于编译期检查的类型
export {
  appendJsonlRecord,
  writeFileAtomic,
  type RecoverJsonlResult,
} from "./atomic-fs.ts"
```

这种专门负责“把包内所有公开工具集中摆在门口”的 `index.ts`，在工程里常被称为**桶文件（Barrel File）**。外部使用者不用记住你内部有几个文件，直接写 `import { writeFileAtomic } from "@my-dsh/util"` 就全部拿到了！

### 试着跑一下：查看当前仓库的模块模式

在终端跑一行命令，亲眼看看根目录 `package.json` 的模块模式与 Node 版本要求：

```bash
node -e '
const fs = require("node:fs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
console.log({ name: pkg.name, type: pkg.type, engines: pkg.engines });
'
# 预期输出：{ name: 'learn-llm-and-dsh', type: 'module', engines: { node: '>=20.0.0' } }
```

*(小彩蛋：在 `node -e` 里临时用 `require` 没问题；如果要直接用 ESM 的 `import`，只要加上参数 `--input-type=module` 就行！)*

---

## 2. Node.js 20+ 内置 `node:` 百宝箱：不用装依赖也能干大事

很多初学者以为：“想读写文件、发 HTTP 请求、算加密哈希，是不是必须先上网 `npm install` 一堆第三方包？”

其实不需要！Node.js 自带了一整套**开箱即用、性能极高、且无需额外下载**的系统工具箱。现代规范推荐在所有内置模块名前面加上 **`node:` 前缀**，一眼就能分清“这是 Node.js 官方内置的”还是“从外面装的第三方包”。

下面这张“百宝箱速查地图”，你后面写 `my-dsh` 和 OS/网络专题时天天都会用到：

| 内置模块名 | 生活比喻 | 它最擅长干什么？ | 本书后续哪里会用到？ |
| --- | --- | --- | --- |
| `node:fs` / `node:fs/promises` | 档案管理员 | 读写文件、建目录、原子替换保存 | 日志记录、配置读写、M01 存储实验 |
| `node:path` | 地址导航员 | 安全拼接路径、防 `../` 越界访问 | `safe-path.ts` 工作区安全边界 |
| `node:net` | 裸光纤插座 | 直接建立 TCP 连接、收发字节流 | `net-stream-crypto.ts`、M02 网络栈 |
| `node:http` | 前台接线员 | 启动本地 HTTP 服务、处理 SSE 流 | `my-dsh` 本地 API 与流式响应 |
| `node:crypto` | 保险箱锁匠 | 计算 SHA-256 指纹、HMAC 签名校验 | 安全校验、防篡改签名、常量时间比较 |
| `node:zlib` | 真空压缩袋 | `gzip` 压缩与解压大文本日志 | 日志归档、减少网络传输体积 |
| `node:child_process` | 分身工头 | 启动外部命令/子进程、管理进程组 | `process-group.ts` 工具执行器 |

来看一段 15 行的小代码，同时用上 `node:path` 和 `node:crypto`——零第三方依赖，秒跑！

```ts
// 从 Node.js 官方百宝箱导入路径工具和加密工具
import path from "node:path"
import crypto from "node:crypto"

// 用 path.join 安全拼接路径（自动适配 macOS/Linux 的 / 和 Windows 的 \）
const configPath = path.join("my-dsh", "packages", "util", "package.json")

// 用 crypto 计算一段文字的 SHA-256 唯一指纹（常用来验证内容有没有被改过）
const digest = crypto
  .createHash("sha256")
  .update("hello my-dsh")
  .digest("hex")

console.log("拼接后的路径：", configPath)
console.log("SHA-256 指纹前 16 位：", digest.slice(0, 16))
```

### 试着跑一下：用 ESM 直接调用 `node:crypto`

在终端加上 `--input-type=module`，亲手算一次字符串的 SHA-256 指纹：

```bash
node --input-type=module -e '
import crypto from "node:crypto";
import path from "node:path";
console.log("path:", path.join("a", "b", "c.ts"));
console.log("hash:", crypto.createHash("sha256").update("hello").digest("hex").slice(0, 12));
'
# 预期输出：
# path: a/b/c.ts
# hash: 2cf24dba5fb0
```

::: details 进阶小贴士：为什么一定要加 node: 前缀？
早年人们习惯直接写 `import fs from "fs"`，但万一某个恶意的第三方 npm 包也起名叫 `fs` 或者 `path`，就可能造成混淆甚至供应链风险。加上 `node:` 前缀（比如 `node:fs`）就像在电话号码前拨区号一样，Node.js 会**100% 强制从官方内置库加载**，速度更快、也更安全。
:::

---

## 3. `pnpm` Monorepo：把一个大项目拆成井然有序的“乐高工厂”

当我们的系统越长越大，你会遇到两个经典选择：
- **多仓库（Polyrepo）**：网页建一个 Git 仓库、后端建一个、公共工具库再建一个。每次改一个公共函数，要在 3 个仓库间来回发版、对版本号，累得够呛！
- **单仓库多包（Monorepo）**：**全部放在同一个 Git 仓库里**，但用文件夹把职责拆得清清楚楚，包与包之间直接本地引用、瞬间同步！

看看我们当前仓库根目录里的 `pnpm-workspace.yaml`（只有 7 行，却撑起了整个架构）：

```yaml
packages:
  - '.'
  - 'my-dsh/packages/*'
  - 'my-dsh/apps/*'

allowBuilds:
  esbuild: true
```

这几行配置翻译成人话就是：告诉 `pnpm` 包管理器，“**请把根目录、以及 `my-dsh/packages/` 和 `my-dsh/apps/` 下面的每一个子文件夹，都当成互相认识的独立乐高积木（Workspace 包）**！”

![pnpm-workspace.yaml 驱动的 my-dsh Monorepo 依赖拓扑图](/images/f02-pnpm-monorepo-graph.svg)

这张拓扑图里，所有依赖的流向非常干净，**底层绝不反向依赖上层**：
- **底座积木 `my-dsh/packages/*`**：存放可复用的纯能力包，例如现在已经就位的 `@my-dsh/util`（路径安全、原子写入、进程组、网络流与加密）。后面我们还会继续往上叠核心协议、智能体运行时等积木。
- **成品应用 `my-dsh/apps/*`**：存放直接面向用户的终端界面（Ink TUI）、网页前端（React Web）或桌面客户端（Electron）。它们像搭乐高一样直接引用底座包，不用复制粘贴代码！

而且 `pnpm` 有一个特别贴心的绝招叫**内容寻址硬链接**：哪怕你仓库里有 10 个子包都用到了同一个版本的 `typescript`，硬盘上其实**只存 1 份**，其他子包通过软/硬链接秒级共享，既省空间又飞快！

---

## 4. 承前启后：从 F02 出发，接下来要搭什么？

走到这里，你已经完成了**卷一：双语言核心里的 JS/TS 与工程化地基**。回顾一下你现在已经掌握的能力：

- **第 1 篇**：能看懂并写出 `const`/`let`、箭头函数、对象解构、数组三件套流水线（`filter`/`map`/`reduce`）、可选链 `?.` 和不会踩坑的 `??`。
- **第 2 篇**：彻底理解了单线程事件循环、`Promise` 三态、`async`/`await`、无线急停按钮 `AbortSignal` 和幂等 `dispose()`。
- **第 3 篇**：掌握了 TypeScript 编译期检查 vs 运行时擦除、泛型、可辨识联合 `Result<T, E>`、`as const`、`satisfies` 与 `declare module`。
- **第 4 篇**：看懂了现代 ESM、`node:` 内置百宝箱以及 `pnpm-workspace.yaml` 驱动的 Monorepo 多包仓库。

接下来，这些能力会直接派上大用场：
- **F03（React 与现代前端）**：你在第 1 篇学的 `{ ...obj }`、`map` 和第 3 篇学的 Props `interface`，就是 React 渲染界面的全部基本功。
- **F04（Ink TUI 与真实 `node-pty`）**：用 React 组件画命令行终端界面，并用 `node:child_process` / `node-pty` 驱动真实终端会话。
- **F05（Electron 桌面应用）**：在主进程里用 `node:fs`/`node:path`，在渲染进程里用 React，搭出跨平台桌面端。
- **M01–M02（操作系统与网络原理）**：直接基于本篇的 `node:fs`、`node:net`、`node:http` 和 `node:crypto` 动手剖析底层机制！

---

## 5. 动手实验

### 实验 1：一键盘点仓库里的全部 `my-dsh` 源码文件（必做）

打开终端，用 `node:fs` 检查 `@my-dsh/util` 包目前暴露了哪些入口文件：

```bash
node --input-type=module -e '
import fs from "node:fs";
const pkg = JSON.parse(fs.readFileSync("my-dsh/packages/util/package.json", "utf8"));
const files = fs.readdirSync("my-dsh/packages/util/src");
console.log("包名:", pkg.name, "导出入口:", pkg.exports);
console.log("src 目录文件:", files.sort());
'
```

预期输出（按字母排序）：

```text
包名: @my-dsh/util 导出入口: { '.': './src/index.ts' }
src 目录文件: [ 'atomic-fs.ts', 'index.ts', 'net-stream-crypto.ts', 'process-group.ts', 'safe-path.ts', 'ts-foundations.test.ts', 'ts-foundations.ts', 'util.test.ts' ]
```

### 实验 2：跑一次真实的单元测试与类型检查

在仓库根目录依次执行类型检查与单元测试，亲眼看看整个 Monorepo 的底座有多稳固：

```bash
pnpm typecheck && pnpm test
```

预期输出末尾会看到所有测试全部通过（绿色 `PASS`），没有任何类型报错。

### 思考题

1. 为什么在 TypeScript 文件里，如果只导入一个 `interface` 或 `type`，推荐写成 `import type { Foo } from "./foo.ts"` 而不是普通的 `import { Foo }`？
2. 在 Monorepo 里，如果 `apps/web` 和 `packages/util` 互相引用（`A` 依赖 `B`，`B` 又依赖 `A`），会产生什么问题？（提示：想想“先有鸡还是先有蛋”的循环依赖！）

---

## 6. 前沿拓展

在现代大型 Monorepo 里，除了 `pnpm-workspace.yaml` 之外，你还会经常听到另外两个好朋友的名字：

- **`workspace:*` 协议**：当 `apps/web` 在自己的 `package.json` 里依赖 `"@my-dsh/util": "workspace:*"` 时，它告诉 `pnpm`“别去网上下载，直接连我旁边文件夹里的源码！”这样改一行工具代码，应用端立刻生效。
- **构建缓存与任务编排（如 Turborepo / Nx）**：当一个仓库成长到 50 个子包时，每次只改了其中一个小包，没必要把另外 49 个全重新编译和测试一遍。增量构建工具会算好每个包的指纹，只重跑受影响的那一小块！

::: details 进阶小贴士：如何判断一个新功能应该放进 packages/ 还是 apps/？
这里有一个特别好用的判断标准：**“它能不能脱离具体界面独立运行和测试？”**
- 如果一段逻辑（比如路径防越界检查、SSE 流切分、HMAC 签名）既能在网页里用、也能在命令行里用，就放进 `my-dsh/packages/*`；
- 如果它专门负责“长什么样、按钮怎么点、怎么打包成安装包”，就放进 `my-dsh/apps/*`。

坚持这个简单原则，你的项目就算长到十万行代码，结构依然会像刚装修好的样板房一样清爽！
:::
