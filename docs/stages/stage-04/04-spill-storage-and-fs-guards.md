# 4.4 2026 上下文减负利器：Spill 大输出溢写与 Read-Before-Edit 先读后改防线

> **本讲目标**：彻底告别 2023 年粗暴的 `output.slice(0, 2000)` 截断！这一讲我们将深入学习 `deepseek-harness` 的两大现代工程绝技：**Spill 大输出溢写存储（落盘返句柄 + 按行按需回读）** 与 **Read-Before-Edit 先读后改不变式 + 路径穿越防线 + Compact Diff 返回**。
>
> **配套实验**：`pnpm stage4:ex4`

---

## 1. 为什么“粗暴截断工具大输出”是隐形智商杀手？

几乎所有刚写编程助手的人都会遇到这个场景：Agent 执行了一次测试或构建命令，结果输出了 1,200 行日志。
- **不截断**：50,000 字符直塞进 `messages[]` → 一轮吃掉 20,000 Token，不仅烧爆预算，还把后面的对话直接顶出上下文窗口！
- **粗暴截断 `text.slice(0, 1500)`**：前 1,500 字符全是 `compiling module 1... compiling module 2...`，真正的致命报错 `ERROR: 数据库连接池耗尽!` 躺在 **第 50 行 / 第 850 行**，被一刀砍没了！模型只能睁着眼睛瞎猜！

### 2026 年的优雅解法：Spill（溢写存储 Seam）

把操作系统里的 **Virtual Memory / Swap** 思维搬进 Context Engineering：
1. **无损落盘**：当任意工具输出超过 `maxInlineChars`（例如 800/4000 字符），`tools/post-execute` 自动把**完整原文**原样保存进 `ctx.spillStore` 磁盘文件；
2. **返回紧凑预览 + 不透明句柄（`locator`）**：塞给模型的不再是几万字垃圾日志，而是一份干净的：
   - 头部预览（前 160 字符）
   - 尾部预览（后 160 字符）
   - **定位句柄 `locator`**（如 `spill_1_ws_read_c1.txt`）与精确行号提示
3. **模型按需分页精准查阅**：模型调用 `read_spill({ locator, startLine: 48, maxLines: 5 })` 只把真正有用的 5 行读进上下文！——**省下 95% Token，且信息丢失率 = 0%！**

![阶段 4：2026 工具安全护城河 —— Spill 溢写、Read-Before-Edit 与审批缓存](/images/stage4-spill-and-sandbox.svg)

---

## 2. 逐行剖析 `spill-store.ts` 的两个精妙细节

### 2.1 绝不让 `read_spill` 自己触发递归溢写！

看看 `createSpillPolicyPlugin()` 中挂载 `tools/post-execute` 的这行保护：

```ts
const applySpill = (res: ToolExecutionOutcome): ToolExecutionOutcome => {
  // 1. 关键防御：read_spill 本身绝不能再次触发溢写，否则会陷入“溢写套娃死循环”！
  if (env.name === 'read_spill') return res
  // 2. 仅对首块为 text 且字符数超出内联上限的结果执行落盘溢写
  const first = res.content[0]
  if (!first || first.type !== 'text' || first.text.length <= maxInlineChars) {
    return res
  }
  // 3. 无损写入 SpillStore，获取不透明 locator 与分页回读提示
  const ref = store.saveText({
    toolName: env.name,
    callId: env.callId,
    content: first.text,
  })
  ...
```

请想象一下如果没有 `if (env.name === 'read_spill') return res`：模型调用 `read_spill` 想读一段 1,000 字符的代码，结果又被当成大输出存成了 `spill_2_...` 要求模型再去调 `read_spill`……**无限套娃直到把磁盘写满！**

### 2.2 为什么 `locator` 是“不透明句柄”，而不是直接让模型传绝对路径？

在 `SpillStoreService` 中，我们维护一张 `this.records: Map<string, { filePath, bytes, totalLines, toolName }>`：
- 模型拿到的只是一个安全编号 `spill_1_ws_read_c1.txt`；
- 回读时只能查 `this.records.get(locator)`——**即使模型被 Prompt 注入诱惑去传 `locator: "../../../etc/passwd"`，也会直接因为查不到记录而安全拒读！**
- 未来把本地文件后端换成 S3/SQLite/内存 Redis 时，上层工具与模型提示词一行都不用改！

---

## 3. 文件系统工具三大防线（`workspace-tools.ts`）

### 防线 1：严密的路径边界校验（别忘了 `startsWith` 经典漏洞！）

很多新手写目录防穿越时是这样写的：

```ts
// ❌ 经典安全漏洞：prefix 撞名绕过！
// 如果 workspaceRoot = "/tmp/app"，恶意路径 = "/tmp/app-secret/.env"
// "/tmp/app-secret/.env".startsWith("/tmp/app") === true !!
if (!full.startsWith(workspaceRoot)) throw new Error('越界')

// ✅ 正确写法（见 workspace-tools.ts）：务必补齐路径分隔符 path.sep！
function resolveSafePath(workspaceRoot: string, relPath: string): string {
  // 1. 先解析为绝对路径，消除相对片段与 `..`
  const full = path.resolve(workspaceRoot, relPath)
  // 2. 确保根目录前缀以 path.sep 结尾，防止同前缀兄弟目录绕过边界检查
  const rootWithSep = workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep
  if (full !== workspaceRoot && !full.startsWith(rootWithSep)) {
    throw new Error(`路径越界：不允许访问工作区之外的路径 "${relPath}"`)
  }
  return full
}
```

> [!CAUTION]
> **`startsWith('/tmp/app')` 漏洞在真实安全审计中屡见不鲜！** 永远记住：检查目录归属时必须先判断 `full === root` 或 `full.startsWith(root + path.sep)`！

### 防线 2：Read-Before-Edit（先读后改不变式）

AI 编程助手最令人崩溃的翻车行为就是：**根本没看过文件里现在写了什么，全凭记忆“盲改”或覆盖写文件！**

我们在 `createWorkspaceToolsPlugin` 闭包里维护一个 `observedFiles = new Set<string>()`：
- 每当 `ws_read` 成功读取某个文件，登记 `observedFiles.add(full)`；
- 当 `ws_edit` 尝试编辑某个文件时，第一行立刻检查：
  ```ts
  // Read-Before-Edit 守卫：full 已由 resolveSafePath 规整为绝对路径，不在 observedFiles 中一律拒绝盲改
  if (!observedFiles.has(full)) {
    throw new Error(`READ_BEFORE_EDIT: 严禁盲改未读取的文件 "${args.path}"！请先调用 ws_read。`)
  }
  ```
- **同时要求 `findText` 必须精确匹配原文件片段！** 只要模型出现一丝幻觉记错了代码，替换会安全失败并反馈给模型重新 `ws_read`，绝不会默默把你的源码改烂！

### 防线 3：返回紧凑 Unified Diff 预览

成功修改后不返整份大文件（省 Token + 方便人类一眼审查！），而是返回清晰的行级 Diff：

```diff
--- a/app.ts
+++ b/app.ts
-1: export const port = 3000;
+1: export const port = 8080;
```

---

## 4. 对照 `deepseek-harness` 官方源码

打开 `reference/deepseek-harness/docs/subsystems/spill.zh.md` 与 `docs/tool-execution-pipeline.zh.md`：
- 官方将 `Spill` 设计为标准能力 Seam（`ctx.spillStore` + `dsh-spill-local` 提供方 + `dsh-spill-policy` 消费策略），`SpillLocator` 使用品牌类型避免与普通路径混淆；
- 官方 `tool-fs` 同样严格实现了 **先读后编辑检查**（通过 `fs/observed` 会话事件持久记录观察事实——哪怕进程重启恢复，Agent 依然记得它读过哪些文件！）；
- `fs/write-intent` 与 `fs/edit-intent` 能力事件还允许安全插件在真正落盘前拦截文件写入！

---

## 5. 动手实验与思考题

运行本讲实验脚本，亲眼见证 80 行日志被自动 Spill 落盘后又被精准回读出第 50 行报错，以及未读盲改被拦下：

```bash
pnpm stage4:ex4
```

**思考题：**
1. 如果你把 `workspaceRoot` 设为 `/Users/demo/project`，且工作区里存在一个**软链接（symlink）**指向 `/etc/hosts`，仅仅靠 `path.resolve()` 能防住越界吗？（提示：思考 `fs.realpathSync()`！）
2. 在 `ws_edit` 中，如果一个文件被**外部编辑器**改过内容，而 Agent 仍以为自己 5 分钟前读过（还在 `observedFiles` 里），怎么升级成“乐观锁防覆盖”？（提示：在 `observedFiles` 中同时记录文件读取时的 `mtimeMs` 或内容 `SHA-256` 哈希！）
3. 当 `ws_read` 读取 80 行触发 Spill 后，如果模型连续调了 3 次 `read_spill` 读同一份文件，会不会出现并发安全问题？为什么？

---

## 6. 源码附录说明

下方自动同步块完整嵌入了 `04-spill-and-read-before-edit.ts`、`spill-store.ts` 与 `workspace-tools.ts` 全部 3 个源文件，零省略可直接跟着敲出完整功能！

## 7. 源码阅读引导

建议重点对照 `spill-store.ts` 中的 `applySpill` 对异步/同步 `next()` 返回值的兼容处理——无论下游工具返回的是普通对象还是 `Promise`，middleware 都能稳定生效。

<!-- BEGIN FULL-SOURCE:stage4-ex4-spill -->

### 完整可运行源码（Spill 溢写 + 工作区工具与 Read-Before-Edit）

#### 示例 4-4：Spill 溢写与 Read-Before-Edit 实验

完整文件：`stages/stage-04-tool-pipeline/examples/04-spill-and-read-before-edit.ts`

```ts
/**
 * 示例 4-4：Spill 大输出自动溢写 + 分页回读 & Read-Before-Edit 先读后改防线
 *
 * 运行：pnpm stage4:ex4
 * 演示两项 2026 生产级 Agent 工程能力：
 * 1. 超长日志无损落盘并返回不透明 locator，通过 read_spill 精准回读中段第 50 行报错；
 * 2. 未经 ws_read 读取的文件禁止直接 ws_edit 盲改，先读后改则成功并生成紧凑 Unified Diff。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from '../capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../capstone/workspace-tools.ts'

async function main(): Promise<void> {
  // 1. 构建隔离临时工作区，准备 80 行日志（第 50 行埋入 ERROR）与待编辑的 app.ts
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s4-ex4-'))
  const tmpSpill = path.join(tmpWork, '.spills')
  fs.writeFileSync(
    path.join(tmpWork, 'server.log'),
    Array.from({ length: 80 }, (_, i) => `LINE ${i + 1}: ${i === 49 ? 'ERROR: 数据库连接池耗尽!' : 'INFO 正常心跳'}`).join('\n'),
    'utf8',
  )
  fs.writeFileSync(path.join(tmpWork, 'app.ts'), 'export const port = 3000;\n', 'utf8')

  try {
    // 2. 挂载注册表、低阈值 Spill 策略（300 字符即溢写）与受守卫工作区工具插件
    const ctx = new MiniContext('s4-ex4')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSpillPolicyPlugin({ spillDir: tmpSpill, maxInlineChars: 300, previewChars: 80 }))
    ctx.plugin(createWorkspaceToolsPlugin(tmpWork))

    const tools = ctx.getService<ToolRegistry>('tools')
    const spills = ctx.getService<SpillStoreService>('spillStore')

    // 3. 实验一：读取超长 server.log，预期返回紧凑头尾预览与不透明 locator，完整原文已安全落盘
    //    相比粗暴 slice 截断，模型不会因此永久丢失第 50 行的数据库连接池错误
    console.log('=== 1. 读取 80 行日志 -> 自动触发 Spill 溢写（保留完整文件不丢第 50 行错误！）===')
    const readLog = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c1', name: 'ws_read', arguments: '{"path":"server.log","maxLines":100}' }],
    })
    console.log((readLog.results[0]?.content[0] as { text: string }).text)

    // 4. 实验二：凭 locator 调用 read_spill 分页读取第 48~52 行
    //    关键不变式：read_spill 在 post-execute 中会被显式跳过，避免再次触发递归溢写
    const locator = spills.list()[0]!.locator
    console.log('\n=== 2. 模型按需调用 read_spill 精准查看第 48~52 行 ===')
    const paged = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c2', name: 'read_spill', arguments: JSON.stringify({ locator, startLine: 48, maxLines: 5 }) }],
    })
    console.log((paged.results[0]?.content[0] as { text: string }).text)

    // 5. 实验三：未调用 ws_read 直接盲改 app.ts，预期被 Read-Before-Edit 拦截并提示先读取
    //    错误会转化为标准 tool/result (isError: true)，引导模型主动先读文件再重试编辑
    console.log('\n=== 3. 验证 Read-Before-Edit：未读 app.ts 直接编辑会被拦截 ===')
    const blindEdit = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'c3', name: 'ws_edit', arguments: '{"path":"app.ts","findText":"3000","replaceText":"8080"}' }],
    })
    console.log('  盲改结果:', (blindEdit.results[0]?.content[0] as { text: string }).text)

    // 6. 实验四：同批先 ws_read 登记 observedFiles，再 ws_edit（独占屏障）成功替换并返回紧凑 Diff
    //    因 ws_edit 为独占屏障，必定等 ws_read 完全提交并更新 observedFiles 后才开始执行
    console.log('\n=== 4. 先 ws_read 再 ws_edit -> 成功修改并产出 Unified Diff ===')
    const readThenEdit = await tools.executeBatch({
      calls: [
        { type: 'tool-call', id: 'c4', name: 'ws_read', arguments: '{"path":"app.ts"}' },
        { type: 'tool-call', id: 'c5', name: 'ws_edit', arguments: '{"path":"app.ts","findText":"3000","replaceText":"8080"}' },
      ],
    })
    console.log((readThenEdit.results[1]?.content[0] as { text: string }).text)

    ctx.dispose()
  } finally {
    // 7. 清理临时目录，保持宿主环境整洁
    fs.rmSync(tmpWork, { recursive: true, force: true })
  }
}

main()
```

#### 配套核心模块：spill-store.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/spill-store.ts`

```ts
/**
 * 阶段 4 大作业模块：Spill 大输出溢写存储与策略插件（ctx.spillStore）
 *
 * 对应 dsh 源码：packages/spill/spill/src/types.ts & docs/subsystems/spill.zh.md
 *
 * 为什么 2026 年的 Agent 不再“粗暴截断工具大输出”？
 * - 粗暴截断（slice(0, 2000)）：构建报错的真正原因往往在第 850 行，截断直接把答案扔掉了！
 * - Spill 溢写：把完整原文原样落盘到独立文件，返回紧凑的“头尾预览 + 不透明定位符 locator + 按行回读提示”，
 *   让模型按需调用 `read_spill(locator, startLine, maxLines)` 精准查阅任意片段——既省 Token 又零信息丢失！
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolExecutionEnvelope, type ToolExecutionOutcome, type ToolRegistry } from './tool-pipeline.ts'

/**
 * Spill 落盘后返回给上层与模型的引用凭证。
 *
 * 安全不变式：`locator` 是**不透明定位符（opaque locator）**，并非文件系统真实路径。
 * 模型只能凭该句柄向 `SpillStoreService` 查询索引表，无法借此拼接 `../` 读取宿主任意文件。
 */
export interface SpillRef {
  /** 不透明定位符 ID（由存储层生成并维护映射，不可当作路径直接信任） */
  readonly locator: string
  /** 完整内容的 UTF-8 字节数 */
  readonly bytes: number
  /** 完整内容按换行符拆分的物理总行数 */
  readonly totalLines: number
  /** 面向模型的取回提示文案，指导其使用 read_spill 分页读取 */
  readonly retrievalHint: string
}

/**
 * 写入一条 Spill 溢写记录时的输入参数。
 */
export interface SaveSpillInput {
  /** 产生大输出的工具名称（会经正则清洗后嵌入文件名） */
  readonly toolName: string
  /** 对应的工具调用 ID（用于区分同工具的多次溢写） */
  readonly callId: string
  /** 需要无损落盘的完整文本内容 */
  readonly content: string
}

/**
 * `read_spill` 分页回读后的结构化结果。
 */
export interface SpillReadResult {
  /** 命中的不透明定位符 */
  readonly locator: string
  /** 实际返回的起始行号（1-based，已钳制到合法范围） */
  readonly startLine: number
  /** 实际返回的结束行号（1-based，含） */
  readonly endLine: number
  /** 该溢写文件的总行数 */
  readonly totalLines: number
  /** 截取出的行切片文本 */
  readonly content: string
}

/**
 * 本地文件版 Spill 溢写存储服务（挂载为 `ctx.spillStore`）。
 *
 * 职责：
 * - 将超长工具输出原样落盘到独立 `baseDir` 目录；
 * - 维护内存索引 `records`（locator -> 元数据与真实路径），隔绝模型对真实路径的直接访问；
 * - 提供带范围钳制的按行分页读取能力。
 */
export class SpillStoreService {
  /** 溢写文件根目录（构造时已规整为绝对路径） */
  readonly baseDir: string
  /** 不透明定位符到磁盘文件元数据的受控映射表 */
  private readonly records = new Map<string, { filePath: string; bytes: number; totalLines: number; toolName: string }>()
  /** 进程内自增序号，确保同一会话多次溢写不会互相覆盖文件名 */
  private counter = 0

  /**
   * @param baseDir 用于存放溢写文本文件的目录路径
   */
  constructor(baseDir: string) {
    // 1. 解析为绝对路径并确保目录存在（recursive: true 保证幂等）
    this.baseDir = path.resolve(baseDir)
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /**
   * 将完整文本内容持久化保存为一份 Spill 文件并返回不透明定位符。
   * @param input 工具名、调用 ID 与原始文本
   * @returns 包含不透明 `locator`、字节数、总行数与回读提示的 `SpillRef`
   */
  saveText(input: SaveSpillInput): SpillRef {
    // 1. 自增计数并清洗工具名与 callId，防止特殊字符或路径分隔符污染文件名
    this.counter += 1
    const safeTool = input.toolName.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeCall = input.callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const locator = `spill_${this.counter}_${safeTool}_${safeCall}.txt`
    const filePath = path.join(this.baseDir, locator)
    // 2. 以 UTF-8 原样落盘完整文本，确保零信息丢失
    fs.writeFileSync(filePath, input.content, 'utf8')

    // 3. 统计真实 UTF-8 字节数与物理行数，并登记到受控映射表
    const bytes = Buffer.byteLength(input.content, 'utf8')
    const totalLines = input.content.split('\n').length
    this.records.set(locator, { filePath, bytes, totalLines, toolName: input.toolName })

    // 4. 返回不透明 locator 与面向模型的分页调用提示，不暴露宿主磁盘绝对路径
    return {
      locator,
      bytes,
      totalLines,
      retrievalHint: `完整输出已保存至 ${locator}（共 ${totalLines} 行 / ${bytes} 字节）。如需查看具体片段，请调用 read_spill({ locator: "${locator}", startLine: 1, maxLines: 50 })。`,
    }
  }

  /**
   * 按不透明定位符分页读取溢写文件内容。
   * @param locator 由 `saveText` 返回的定位符 ID（未知或非法 ID 会直接抛错）
   * @param startLine 起始行号（1-based，默认第 1 行）
   * @param maxLines 单次最多返回行数（默认 50，硬上限 200 防止一次回读再次撑爆上下文）
   * @returns 分页切片及实际起止行号信息
   */
  readLines(locator: string, startLine = 1, maxLines = 50): SpillReadResult {
    // 1. 仅允许查表命中已登记的 locator，彻底阻断路径穿越攻击
    const rec = this.records.get(locator)
    if (!rec || !fs.existsSync(rec.filePath)) {
      throw new Error(`找不到 spill 定位符: "${locator}"`)
    }
    // 2. 读入全文并按行切分，随后对 startLine 与 maxLines 执行安全边界钳制
    const allLines = fs.readFileSync(rec.filePath, 'utf8').split('\n')
    const start = Math.max(1, Math.min(allLines.length, Math.floor(startLine)))
    const limit = Math.max(1, Math.min(200, Math.floor(maxLines)))
    // 3. 将 1-based 行号转换为 0-based 数组下标切片
    const slice = allLines.slice(start - 1, start - 1 + limit)
    return {
      locator,
      startLine: start,
      endLine: start + slice.length - 1,
      totalLines: allLines.length,
      content: slice.join('\n'),
    }
  }

  /**
   * 列出当前存储中已登记的全部溢写记录摘要（供 CLI 排查与测试断言使用）。
   * @returns 不含宿主真实绝对路径的摘要列表
   */
  list(): Array<{ locator: string; toolName: string; bytes: number; totalLines: number }> {
    return [...this.records.entries()].map(([locator, meta]) => ({
      locator,
      toolName: meta.toolName,
      bytes: meta.bytes,
      totalLines: meta.totalLines,
    }))
  }
}

/**
 * 自动溢写策略插件的配置选项。
 */
export interface SpillPolicyOptions {
  /** Spill 文件落盘目录 */
  readonly spillDir: string
  /** 超过多少字符触发自动溢写（默认 800） */
  readonly maxInlineChars?: number
  /** 预览保留头部与尾部字符数（默认 160） */
  readonly previewChars?: number
}

/**
 * 创建 Spill 自动溢写策略插件。
 *
 * 组合动作：
 * 1. 创建并暴露 `ctx.spillStore` 服务；
 * 2. 自动向 `ctx.tools` 注册只读且并发安全的 `read_spill` 分页回读工具；
 * 3. 在 `tools/post-execute` waterfall 上拦截超长文本输出并改写为紧凑预览 + `retrievalHint`。
 *
 * @param options 溢写目录与阈值配置
 * @returns 插件定义
 */
export function createSpillPolicyPlugin(options: SpillPolicyOptions): PluginDefinition {
  const maxInlineChars = options.maxInlineChars ?? 800
  const previewChars = options.previewChars ?? 160

  return {
    name: 'spill-policy',
    inject: ['tools'],
    provides: ['spillStore'],
    apply(ctx: MiniContext) {
      // 1. 初始化并向当前作用域提供 spillStore 服务
      const store = new SpillStoreService(options.spillDir)
      ctx.provide('spillStore', store)

      // 2. 注册配套回读工具 read_spill（纯只读查询，标记 isConcurrencySafe: true）
      const tools = ctx.getService<ToolRegistry>('tools')
      tools.register(
        defineTool<{ locator: string; startLine?: number; maxLines?: number }>({
          name: 'read_spill',
          description: '按行分页回读被 Spill 自动溢写落盘的完整工具输出',
          parameters: {
            locator: { type: 'string', description: 'Spill 返回的定位符 ID', required: true },
            startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
            maxLines: { type: 'integer', description: '读取行数（默认 50，最多 200）' },
          },
          isConcurrencySafe: true,
          async execute(args) {
            return store.readLines(args.locator, args.startLine ?? 1, args.maxLines ?? 50)
          },
        }),
      )

      // 3. 在 tools/post-execute 上挂载后置改写钩子（先调 next() 等下游生成结果，再检查是否超长）
      ctx.on(
        'tools/post-execute',
        (
          env: ToolExecutionEnvelope,
          out: ToolExecutionOutcome,
          next: () => Promise<ToolExecutionOutcome> | ToolExecutionOutcome,
        ) => {
          const maybe = next()

          /**
           * 对单条工具输出执行按需溢写改写。
           * 不变式：必须跳过 read_spill 本身，避免“回读大片段 -> 又被溢写 -> 再回读”的无限递归。
           */
          const applySpill = (res: ToolExecutionOutcome): ToolExecutionOutcome => {
            // 3.1 递归防护：read_spill 本身不再触发递归溢写
            if (env.name === 'read_spill') return res
            // 3.2 仅对首块为 text 且长度超过内联上限的结果触发溢写
            const first = res.content[0]
            if (!first || first.type !== 'text' || first.text.length <= maxInlineChars) {
              return res
            }
            // 3.3 无损保存完整原文并拿到不透明定位符与回读提示
            const ref = store.saveText({
              toolName: env.name,
              callId: env.callId,
              content: first.text,
            })
            // 3.4 截取头尾预览，保留最常见的开头上下文与结尾报错信息
            const head = first.text.slice(0, previewChars)
            const tail = first.text.slice(-previewChars)
            const summary = [
              `[Spill 自动溢写] 原始输出共 ${first.text.length} 字符（已超过内联上限 ${maxInlineChars}）。`,
              ref.retrievalHint,
              `--- 头部预览 ---\n${head}`,
              `--- 尾部预览 ---\n${tail}`,
            ].join('\n\n')

            // 3.5 返回浅拷贝的新 outcome，避免原地修改下游共享对象
            return {
              ...res,
              content: [{ type: 'text', text: summary }],
            }
          }

          // 3.6 兼容下游 next() 返回 Promise 或同步值的两种情形
          if (maybe && typeof (maybe as Promise<ToolExecutionOutcome>).then === 'function') {
            return (maybe as Promise<ToolExecutionOutcome>).then(applySpill)
          }
          return applySpill(maybe as ToolExecutionOutcome)
        },
      )
    },
  }
}
```

#### 配套核心模块：workspace-tools.ts

完整文件：`stages/stage-04-tool-pipeline/capstone/workspace-tools.ts`

```ts
/**
 * 阶段 4 大作业模块：受守卫本地工作区工具插件（含 Read-Before-Edit 防线与 Unified Diff 生成）
 *
 * 对应 dsh 源码：packages/fs/tool-fs/ & docs/tool-execution-pipeline.zh.md
 *
 * 内置三道安全与工程防线：
 * 1. `path.sep` 边界校验（防止 `/tmp/app` 被 `/tmp/app-secret` 前缀撞名绕过）与 `.env*` 单调红线；
 * 2. Read-Before-Edit 不变式：用 `observedFiles` 集合追踪本会话真正读过的文件，拒绝盲改；
 * 3. Compact Diff 输出：编辑完成后仅返回变更行差异，节省 Token 且便于人类审阅。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolRegistry } from './tool-pipeline.ts'

/**
 * 将相对路径安全解析为工作区内的绝对路径，阻止路径穿越越界。
 *
 * 安全不变式：不能只用 `full.startsWith(workspaceRoot)` 判断目录归属！
 * 当 `workspaceRoot` 为 `/tmp/app` 时，`/tmp/app-secret/.env` 也会满足错误的前缀判断；
 * 必须显式补齐 `path.sep` 后校验 `full === workspaceRoot || full.startsWith(rootWithSep)`。
 *
 * @param workspaceRoot 已规范化的工作区根目录绝对路径
 * @param relPath 待解析的目标路径（通常为相对路径）
 * @returns 确认位于工作区边界内的绝对路径
 */
function resolveSafePath(workspaceRoot: string, relPath: string): string {
  // 1. 解析目标为规范绝对路径，消除 `.` 与 `..` 片段
  const full = path.resolve(workspaceRoot, relPath)
  // 2. 确保比较前缀以系统路径分隔符结尾，防止同前缀兄弟目录绕过
  const rootWithSep = workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep
  if (full !== workspaceRoot && !full.startsWith(rootWithSep)) {
    throw new Error(`路径越界：不允许访问工作区之外的路径 "${relPath}"`)
  }
  return full
}

/**
 * 生成紧凑的行级 Unified Diff 文本，供模型与人类快速确认改动范围。
 * @param relPath 用于 diff 头部的相对路径标签
 * @param before 修改前的完整文本
 * @param after 修改后的完整文本
 * @returns 仅包含变更行（`-行号:` / `+行号:`）的紧凑差异文本
 */
function buildCompactDiff(relPath: string, before: string, after: string): string {
  const oldLines = before.split('\n')
  const newLines = after.split('\n')
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`]
  const max = Math.max(oldLines.length, newLines.length)
  for (let i = 0; i < max; i++) {
    const o = oldLines[i]
    const n = newLines[i]
    if (o !== n) {
      if (o !== undefined) lines.push(`-${i + 1}: ${o}`)
      if (n !== undefined) lines.push(`+${i + 1}: ${n}`)
    }
  }
  return lines.join('\n')
}

/**
 * 创建受守卫的本地工作区文件工具插件。
 *
 * 注册 4 个工具：
 * - `ws_list`、`ws_read`、`ws_grep`：纯只读工具，显式标记 `isConcurrencySafe: true`；
 * - `ws_edit`：会改写磁盘文件的独占写工具，显式标记 `isConcurrencySafe: false` 并受 Read-Before-Edit 约束。
 *
 * @param workspaceRoot 工作区根目录（插件内部会通过 `path.resolve` 固化为绝对路径）
 * @returns 插件定义
 */
export function createWorkspaceToolsPlugin(workspaceRoot: string): PluginDefinition {
  const resolvedRoot = path.resolve(workspaceRoot)

  return {
    name: 'workspace-tools',
    inject: ['tools'],
    apply(ctx: MiniContext) {
      const tools = ctx.getService<ToolRegistry>('tools')
      /**
       * Read-Before-Edit 状态集合：记录本会话已被 `ws_read` 真实读取过的文件绝对路径。
       * 只有存在于此集合的文件，才允许 `ws_edit` 执行原地替换，从机制上杜绝模型凭记忆盲改。
       */
      const observedFiles = new Set<string>()

      // 1. 注册单调安全守卫（不可被审批弹窗或 pre-execute 钩子放行）：
      //    同时阻断路径穿越工作区与碰触 .env* 凭据文件这两条绝对红线
      tools.addGuard((env) => {
        if (env.name === 'ws_list' || env.name === 'ws_read' || env.name === 'ws_edit' || env.name === 'ws_grep') {
          const rawTarget = String(env.arguments.path ?? '.')
          const full = path.resolve(resolvedRoot, rawTarget)
          // 1.1 使用带 path.sep 的前缀检查，杜绝同前缀目录逃逸
          const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
          if (full !== resolvedRoot && !full.startsWith(rootWithSep)) {
            return { action: 'deny', reason: `路径越界：拒绝访问工作区之外的 "${rawTarget}"` }
          }
          // 1.2 基于 basename 拦截 .env、.env.local、.env.production 等所有凭据文件
          if (path.basename(full).startsWith('.env')) {
            return { action: 'deny', reason: `安全红线：严禁读取或修改凭据文件 "${rawTarget}"` }
          }
        }
        // 1.3 未命中本守卫红线时必须返回 abstain（弃权），交由其他守卫继续判定
        return { action: 'abstain' }
      })

      // 2. 注册目录列表工具 ws_list（只读、可与其他只读工具并行）
      tools.register(
        defineTool<{ path?: string }>({
          name: 'ws_list',
          description: '列出工作区指定目录下的文件和子目录（并发安全只读）',
          parameters: {
            path: { type: 'string', description: '相对工作区路径，默认 "."' },
          },
          isConcurrencySafe: true,
          timeoutMs: 3000,
          async execute(args) {
            const target = resolveSafePath(resolvedRoot, args.path ?? '.')
            const entries = fs
              .readdirSync(target, { withFileTypes: true })
              // 过滤体积庞大且无关业务代码的目录，避免输出噪音淹没模型上下文
              .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            return { directory: args.path ?? '.', entries }
          },
        }),
      )

      // 3. 注册文件读取工具 ws_read（只读并发安全；成功读取后登记 observedFiles 解锁后续编辑）
      tools.register(
        defineTool<{ path: string; startLine?: number; maxLines?: number }>({
          name: 'ws_read',
          description: '读取工作区文本文件并记录已读状态（编辑任何文件前必须先读取！）',
          parameters: {
            path: { type: 'string', description: '相对工作区文件路径', required: true },
            startLine: { type: 'integer', description: '起始行号，默认 1' },
            maxLines: { type: 'integer', description: '读取行数，默认 80' },
          },
          isConcurrencySafe: true,
          timeoutMs: 3000,
          async execute(args) {
            const full = resolveSafePath(resolvedRoot, args.path)
            const content = fs.readFileSync(full, 'utf8')
            // 3.1 写入 Read-Before-Edit 观测记录，使用规范化后的绝对路径避免 `./a.ts` 与 `a.ts` 键不一致
            observedFiles.add(full)
            const lines = content.split('\n')
            const start = Math.max(1, args.startLine ?? 1)
            const limit = Math.max(1, Math.min(400, args.maxLines ?? 80))
            // 3.2 返回带 1-based 行号的文本切片，便于模型精确引用行位置
            const numbered = lines
              .slice(start - 1, start - 1 + limit)
              .map((line, i) => `${start + i}: ${line}`)
              .join('\n')
            return `文件: ${args.path}（共 ${lines.length} 行）\n${numbered}`
          },
        }),
      )

      // 4. 注册关键词搜索工具 ws_grep（只读并发安全，内部跳过 .env* 与常见大目录并限制最多 40 条命中）
      tools.register(
        defineTool<{ path?: string; keyword: string }>({
          name: 'ws_grep',
          description: '在工作区文本文件中搜索关键词（并发安全只读）',
          parameters: {
            path: { type: 'string', description: '搜索子目录，默认 "."' },
            keyword: { type: 'string', description: '搜索关键词（大小写不敏感）', required: true },
          },
          isConcurrencySafe: true,
          timeoutMs: 5000,
          async execute(args) {
            const rootDir = resolveSafePath(resolvedRoot, args.path ?? '.')
            const kw = args.keyword.toLowerCase()
            const matches: string[] = []

            /** 递归遍历目标目录，收集大小写不敏感的文本行匹配（上限 40 条防输出爆炸） */
            const walk = (dir: string) => {
              if (matches.length >= 40) return
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                // 双重纵深防御：即使守卫只拦截了顶层 path，遍历子目录时也跳过 .env* 凭据文件
                if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.env')) continue
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) {
                  walk(full)
                } else if (/\.(ts|js|mjs|json|md|yml|yaml|txt)$/i.test(entry.name)) {
                  const lines = fs.readFileSync(full, 'utf8').split('\n')
                  for (let i = 0; i < lines.length; i++) {
                    if (lines[i]!.toLowerCase().includes(kw)) {
                      const rel = path.relative(resolvedRoot, full)
                      matches.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 100)}`)
                      if (matches.length >= 40) return
                    }
                  }
                }
              }
            }
            walk(rootDir)
            return matches.length > 0 ? matches.join('\n') : `未找到包含 "${args.keyword}" 的匹配项`
          },
        }),
      )

      // 5. 注册文件编辑工具 ws_edit（独占写屏障：强制 Read-Before-Edit + 精确匹配替换 + 返回紧凑 Diff）
      tools.register(
        defineTool<{ path: string; findText: string; replaceText: string }>({
          name: 'ws_edit',
          description: '精准替换工作区文件内容并返回 Unified Diff（独占写操作，必须先调用 ws_read！）',
          parameters: {
            path: { type: 'string', description: '相对工作区文件路径', required: true },
            findText: { type: 'string', description: '需要替换的精确原文片段', required: true },
            replaceText: { type: 'string', description: '替换后的新文本片段', required: true },
          },
          isConcurrencySafe: false,
          timeoutMs: 3000,
          async execute(args) {
            const full = resolveSafePath(resolvedRoot, args.path)
            // 5.1 Read-Before-Edit 校验：未经过 ws_read 读取的文件一律禁止盲改
            if (!observedFiles.has(full)) {
              throw new Error(`READ_BEFORE_EDIT: 严禁盲改未读取的文件 "${args.path}"！请先调用 ws_read。`)
            }
            const before = fs.readFileSync(full, 'utf8')
            // 5.2 精确片段匹配：若模型产生幻觉记错原代码，立即失败反馈而非静默覆盖
            if (!before.includes(args.findText)) {
              throw new Error(`未在 "${args.path}" 中找到精确匹配片段: ${JSON.stringify(args.findText)}`)
            }
            // 5.3 执行替换并落盘，随后返回紧凑行级 Diff 供人类/模型核验
            const after = before.replace(args.findText, args.replaceText)
            fs.writeFileSync(full, after, 'utf8')
            const diff = buildCompactDiff(args.path, before, after)
            return `已成功编辑 ${args.path}\n${diff}`
          },
        }),
      )
    },
  }
}
```

<!-- END FULL-SOURCE:stage4-ex4-spill -->

---

## 8. 2026 前沿拓展实验室

1. **为什么 `Spill` 与 `Session` 结合后威力倍增？** 在 `deepseek-harness` 中，不仅是工具大输出，就连**引用历史会话（`session-reference`）**也可以先保存到 `spillStore`，只在主上下文里留一段精炼摘要 + `retrievalHint`，彻底打破“引用一个长会话就立刻爆窗口”的魔咒！
2. **动手挑战**：为 `workspace-tools.ts` 加上基于 **`SHA-256` 内容哈希** 的过期检测——若文件在 `ws_read` 后被外部修改，`ws_edit` 自动拒绝并提示 `"文件已被外部修改，请重新 ws_read 后再编辑"`！
3. **下一讲实战**：阶段 4 的压轴大作业 **[4.5 从零构建『Guarded Workspace Runner』完整项目](/stages/stage-04/05-capstone-guarded-workspace-runner)**！
