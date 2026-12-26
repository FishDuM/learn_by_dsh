# 新生起步 3：搭建 `my-dsh` 工作区、Git 生存与看懂报错

看懂别人写好的代码，和自己敢打开一个空白文件夹从零敲出完整系统，中间只隔着两件事：**一套稳当的工程骨架**，以及**遇到红字报错不慌张的排错习惯**。

这一篇带你亲手搭出和全书完全一致的 `my-dsh` 工作区，学会 5 个保命的 Git 命令（以及阶段 10 会用到的 `git worktree` 直觉），再掌握怎么 10 秒钟定位 TypeScript 与 Node.js 报错。

![从空目录到可测试工程：my-dsh 工作区装配图](/images/zero-workspace-bootstrap.svg)

---

## 1. 从空白目录初始化 `my-dsh`

找一个路径里尽量没有中文和空格的磁盘位置，在终端里逐行执行：

```bash
mkdir my-dsh
cd my-dsh
pnpm init
pnpm add -D typescript tsx vitest @types/node
```

打开新生成的 `package.json`，确保包含 `"type": "module"`（启用现代 `import` / `export` 模块语法），并加上三个最常用的脚本：

```json
{
  "name": "my-dsh",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "tsx": "^4.19.2",
    "typescript": "^5.7.2",
    "vitest": "^3.0.5"
  },
  "engines": {
    "node": ">=20.0.0"
  }
}
```

## 2. 配置严格的 `tsconfig.json`（你的免费私教）

很多初学者觉得“严格模式红线好多好烦”。其实正好相反——**TypeScript 的严格检查是在你运行程序之前，免费帮你抓住拼错的字段名、漏判的 `undefined` 和写错的参数顺序**。

在根目录新建 `tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": false,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "allowImportingTsExtensions": true,
    "noEmit": true
  },
  "include": ["stages/**/*.ts"],
  "exclude": ["node_modules", "docs"]
}
```

只需要记住三个关键开关的作用：

1. **`"strict": true`**：打开全套类型安全网，不允许把 `null` 或 `undefined` 当成正常值直接调用 `.length` 之类的方法。
2. **`"noUncheckedIndexedAccess": true`**：当你写 `const first = arr[0]` 时，编译器会提醒你“`first` 可能是 `undefined`（万一数组是空的呢？）”，逼你在源头就写好防御判断。
3. **`"allowImportingTsExtensions": true` + `"noEmit": true`**：允许你在 `import` 语句里直接写 `.ts` 后缀（例如 `import { foo } from './bar.ts'`），配合 `tsx` 直接运行，免去繁琐的打包编译步骤。

---

## 3. 配置双轨 Vitest：参考答案与 `starter/` 动手练习

在根目录创建 `vitest.config.ts` 与 `vitest.starter.config.ts`。这样就把“完整参考实现测试”和“你自己的红绿 TDD（测试驱动开发：先看测试红灯，再写代码变绿）练习测试”隔离开了：

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['stages/**/*.test.ts'],
    exclude: ['**/starter/**', 'node_modules/**'],
    environment: 'node',
    globals: false,
  },
})
```

```ts
// vitest.starter.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['stages/**/starter/**/*.test.ts'],
    exclude: ['node_modules/**'],
    environment: 'node',
    globals: false,
  },
})
```

在本书配套仓库里，从大模型原理实验（`stages/llm-training-lab/`）到阶段 0～12，每一个模块都采用完全一致的三段式目录：

```text
stages/stage-XX-topic/
├── examples/          # 4 个单主题可运行实验（跟着正文边读边跑）
├── starter/           # 给你的空白练习骨架：完整类型 + TODO 提示 + starter.test.ts
└── capstone/          # 完整参考实现、CLI/Web 入口、demo.ts 与验收测试
```

每学完一个阶段，最扎实的练法是**红 → 绿 → 复盘**：

```bash
# 1. 先跑练习测试，看清每一条 TODO 红灯就是你要实现的需求
pnpm test:starter stages/stage-01-plugin-kernel/starter

# 2. 按大作业章节的 V1 -> V2 -> V3 里程碑逐个填空实现
# 3. 跑类型检查 + 练习测试，全部变绿才算真正长在自己脑子里！
pnpm typecheck && pnpm test:starter stages/stage-01-plugin-kernel/starter
```

---

## 4. 大一新生 Git 生存指南与 `git worktree` 直觉

写代码最怕改着改着把昨天还能跑的版本改坏了，却退不回去。**Git 就是给你的代码文件夹拍“时光快照”的工具**。日常先会这 5 条命令就能保命：

```bash
git status            # 看看我现在改了哪些文件（先看再动手，好习惯！）
git diff              # 逐行对比我改前和改后的具体差异
git add .             # 把当前改动放进“待拍照清单”（暂存区）
git commit -m "完成阶段1插件内核"   # 正式拍一张快照并写上备注
git log --oneline -5  # 查看最近 5 张快照的历史记录
```

### 顺便提前懂第 10 阶段的 `git worktree`

当你将来让 `dsh` 同时派 2 个 Agent 并行修不同的 bug 时，如果它们挤在同一个目录里改同一份代码，肯定会互相覆盖打架。

传统办法是 `git clone` 完整复制好几份仓库——太占硬盘了。**`git worktree`** 的绝妙之处在于：**共享同一份底层 `.git` 历史仓库，但在旁边额外挂出好几个互相隔离的工作目录**（例如 `.agents/worktrees/fix-login` 和 `.agents/worktrees/add-tests`）。每个 Agent 在自己的独立目录里放心改代码、跑测试，互不干扰！

---

## 5. 看到红字报错不要慌：10 秒读懂两类最常见报错

新手遇到报错最容易做的事是“立刻关掉重来”或者“把整段胡乱改一通”。其实红字报错是电脑在**热心地给你递线索**，学会只看关键行就能快速定位：

### 类型报错（`tsc --noEmit`）

```text
stages/stage-01-plugin-kernel/starter/mini-cordis.ts:42:15 - error TS2532: Object is possibly 'undefined'.
```

从左往右拆成 4 块看：
1. **哪个文件**：`mini-cordis.ts`；
2. **第几行第几列**：第 42 行第 15 列；
3. **错误编号**：`TS2532`；
4. **人话原因**：这个对象可能是 `undefined`（加一个 `if (!obj) return` 或 `?.` 就解决了）。

### 运行时堆栈报错（Stack Trace）

```text
TypeError: Cannot read properties of undefined (reading 'name')
    at runTool (/Users/alice/my-dsh/stages/stage-04/tool.ts:88:21)
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)
```

读堆栈只有一条口诀：**从上往下找第一行“属于你自己项目代码”的路径**（跳过 `node:internal/...` 和 `node_modules/...`），点进那一行，90% 的 bug 当场原形毕露！

---

## 6. 本篇小结与下一步

到这里，终端、进程、网络、JSONL、加密、工作区、Git 和排错都已经准备妥当。在正式进入 TypeScript 语法前，还有最后一篇极其重要、却最容易被新手教程跳过的底层课：**为什么单线程 Node.js 不会卡死，以及断电时怎么保证会话文件不被写碎**。

点击进入：**[新生起步 4：事件循环、闭包回收与崩溃一致性](/guide/freshman-camp/04-event-loop-closures-and-crash-safety)**。
