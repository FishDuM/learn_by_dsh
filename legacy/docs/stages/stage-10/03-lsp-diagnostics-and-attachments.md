# 10.3 LSP 语义导航、实时类型诊断与内容寻址附件：让代码工具真正“懂类型”且不信扩展名

> **本讲目标**：实现两项让本地编程 Agent 脱胎换骨的核心能力——**`ctx.lsp`**（原子化扩展名注册、封闭 4 操作协议、0-based/1-based 坐标无损互转，以及零服务器真实 `ts.createLanguageService` 后端）与 **`ctx.attachments`**（`sha256` 内容寻址落盘、真实二进制魔数解析与 `admitPromptContent` 不可变引用准入）。
>
> **配套实验**：`pnpm stage10:ex3`

---

## 1. 为什么 `grep` 查定义和信任 `.png` 后缀都会翻车

在只会文本搜索的早期编程 Agent 里，重构一个同名方法 `render()` 或 `reset()` 往往是一场赌博：`grep` 会把注释、字符串、另一个模块的同名函数全部捞出来，模型只能靠猜行号做编辑；更糟糕的是，改完代码之后如果不跑一遍全量 `tsc`，Agent 根本不知道自己是不是把某个调用方的参数类型改崩了。

另一头，多模态输入也藏着类似的“盲信文本元数据”陷阱。当用户往对话框拖进一张图片时，客户端可能传过来 `name: "diagram.png"` 和 `mime: "image/png"`，但实际字节流既可能是被人改了后缀的 JPEG，也可能是伪造的 HTML 文本，甚至是一个尺寸夸张的解压炸弹。如果运行时直接把这些原始 `Buffer` 塞进会话日志，不仅日志体积会瞬间膨胀，还会让损坏的图片在几轮对话后的模型请求里才突然报错。

本讲的两个模块就是为了把这两件事彻底做实：`ctx.lsp` 直接复用工作区自带的 TypeScript 编译器提供毫秒级真实 AST 与类型语义；`ctx.attachments` 则用内容寻址与二进制魔数校验把附件变成不可变、可去重、类型可信的引用。

![阶段 10：TypeScript Compiler API 零服务器 LSP 与内容寻址附件魔数校验流水线](/images/stage10-lsp-ts-api-and-attachments.svg)

---

## 2. `ctx.lsp`：原子化注册表、封闭 4 操作与坐标互转

打开 `stages/stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts`，先看协议与注册表边界。

### 两阶段原子注册：拒绝留下“半注册状态”

`LspService` 同时维护两张索引：`providersById` 与 `providersByExt`。假设系统里已经有一个提供者 `p1` 接管了 `.ts` 和 `.tsx`，此时另一个新提供者 `p2` 申请接管 `['.js', '.ts']`。如果边检查边写入，`.js` 先被写进了 `providersByExt`，接着检查 `.ts` 发现冲突抛错——结果 `p2` 虽然注册失败，却在 `.js` 上留下了一块幽灵占坑。

`registerProvider(provider)` 刻意拆成两个阶段：

1. **第一阶段（纯校验，零写入）**：把扩展名全部规范化为小写且带前导 `.`（如 `'TS'` → `'.ts'`）并去重；确认列表非空；确认 `provider.id` 未被占用；确认每一个规范化后的扩展名都未被其他提供者占用。只要有任何一项冲突，立刻抛出 `LspError('LSP_CONFLICT', ...)`。
2. **第二阶段（原子提交）**：全部校验通过后，才一次性把 `id` 和全部扩展名写入两张 `Map`。

这样一来，注册操作要么完整生效，要么对注册表毫无副作用。

### 封闭的 4 类语义操作与 0/1-based 坐标边界

面向 LLM 暴露的工具协议不宜把整套几十种 LSP method 原样倒出去。本模块收敛出最核心的封闭联合类型：

```ts
export type LspOperation =
  | 'goToDefinition'
  | 'findReferences'
  | 'goToImplementation'
  | 'hover'
```

另一个经常让模型偏一行的经典坑是**坐标系错位**：编辑器界面和 LLM 读代码时看到的是 `1-based` 行列号（第 1 行第 1 列），而 LSP 协议与 TypeScript `SourceFile.getPositionOfLineAndCharacter()` 使用的都是 `0-based` UTF-16 偏移。`toZeroBasedPosition()` 和 `toOneBasedPosition()` 把这层转换收敛成一对无损边界函数：在跨进编译器之前统一减 1（并 clamp 到 `>= 0`），返回 `LspLocation` 或 `LspDiagnostic` 给工具层之前统一加 1（clamp 到 `>= 1`），彻底杜绝调用方各自做 `+1`/`-1` 导致差之毫厘。

---

## 3. 零服务器真实 TypeScript Compiler API 后端

要给 Agent 提供真实的语义查询，其实未必需要每次启动一个沉重的独立 `tsserver` 子进程再走 JSON-RPC 管道。既然工作区本来就装着 `typescript` 包，直接调用 `ts.createLanguageService(host)` 就能在当前进程里获得百分百真实的 AST、符号绑定与类型检查能力。

`TypeScriptCompilerLspProvider` 通过一个轻量的内存虚拟 `LanguageServiceHost` 实现了这一能力：

- **声明接管范围**：`id = 'typescript-compiler-api'`，`extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']`；
- **最小虚拟标准库**：内置了一段精简的 `__dsh_minimal_lib.d.ts`（声明 `Boolean`、`Function`、`Number`、`Object`、`RegExp`、`String`、`Array<T>`、`Promise<T>`、`Console`）并开启 `noLib: true` 与 `skipLibCheck: true`。这样不必每次加载数百 KB 的完整 `lib.dom.d.ts`，冷启动与诊断刷新都能稳定控制在毫秒级，同时依然开启 `strict: true` 保证类型错误绝不放过；
- **版本化内存编辑同步**：每个文件在 `files` Map 里记录 `{ content, version }`。每次调用 `updateFile(filePath, content)` 都会递增 `version`，`LanguageService` 的增量缓存就会自动感知变动并在下一次查询或诊断时重新计算类型；
- **真实 4 操作实现**：
  - `goToDefinition` → `getDefinitionAtPosition(resolved, offset)`
  - `findReferences` → `findReferences(resolved, offset)`（展平所有引用分组并带上源码片段 `preview`）
  - `goToImplementation` → `getImplementationAtPosition(resolved, offset)`
  - `hover` → `getQuickInfoAtPosition(resolved, offset)`（通过 `ts.displayPartsToString()` 拼出完整类型签名与文档注释）
- **实时双通道诊断**：`getDiagnostics(filePath)` 同时合并 `getSyntacticDiagnostics` 与 `getSemanticDiagnostics`，用 `ts.flattenDiagnosticMessageText()` 扁平化错误信息，并映射为统一的 `'error' | 'warning' | 'info'` 级别和 `1-based` 坐标。

这意味着 Agent 刚把 `greet("dsh")` 改错成 `greet(123)`，不需要落盘也不需要起子进程，调用一次 `getDiagnostics(file)` 就能立刻拿到精确到行列的语义报错，闭环速度远超外部 CLI 编译。

---

## 4. `ctx.attachments`：内容寻址存储与二进制魔数校验

处理多模态附件和文件上传时，`LocalAttachmentStore` 遵循三条硬原则：**不信扩展名、不信客户端 MIME、不重复落盘**。

### 真实二进制魔数解析（`parseImageHeader`）

`parseImageHeader(buffer)` 直接检查二进制字节头，同时校验格式签名并提取真实像素宽高：

| 图片格式 | 魔数特征 | 尺寸解析规则 |
| :--- | :--- | :--- |
| `image/png` | 前 8 字节 `89 50 4E 47 0D 0A 1A 0A` 且 `[12..16]` 为 `IHDR` | 偏移 `16` 与 `20` 处读取大端 `uint32` 宽高 |
| `image/gif` | 前 6 字节为 `GIF87a` 或 `GIF89a` | 偏移 `6` 与 `8` 处读取小端 `uint16` 宽高 |
| `image/jpeg` | 前 3 字节为 `FF D8 FF` | 跳过填充与普通段，定位 `SOF0`/`SOF1`/`SOF2`（`0xC0`/`0xC1`/`0xC2`）读取大端 `uint16` 高与宽 |
| `image/webp` | `RIFF` + 4 字节长度 + `WEBP` | 支持 `VP8X`（24-bit 小端 + 1）、`VP8L`（位域解析）和 `VP8 `（14-bit 掩码）三种块格式 |

在 `putImage(data, declaredMime)` 里，校验顺序环环相扣：
1. 先检查字节数是否超过 `maxImageBytes`（默认 `10 MiB`），超限直接抛出 `AttachmentError('TOO_LARGE', ...)`；
2. 再调用 `parseImageHeader(data)` 解析魔数头，识别失败抛出 `AttachmentError('INVALID_IMAGE', ...)`；
3. 如果调用方传了 `declaredMime`，则必须与魔数解析出的真实 `header.mime` 一致（忽略大小写），否则抛出 `AttachmentError('MIME_MISMATCH', ...)`——伪造成 `image/jpeg` 的 PNG 会在这里被当场拒收；
4. 检查 `width` 和 `height` 是否超过 `maxImageDimension`（默认 `8192`），超尺寸同样抛出 `AttachmentError('TOO_LARGE', ...)`。

### `sha256` 内容寻址与 `admitPromptContent`

通过校验的二进制数据会经过 `persistContent(data)` 计算 SHA-256 十六进制摘要，落盘路径固定为：

```text
<rootDir>/attachments/v1/sha256-<hex>
```

如果该摘要对应的文件已经存在，直接跳过写入实现天然去重。对外暴露的 `admitPromptContent(parts)` 会把原始输入数组里的 `{ type: 'image', data, mime }` 和 `{ type: 'file', data, mime, name }` 升级为不可变的引用对象：

- `{ type: 'text', text }` 保持原样；
- 图片变为 `{ type: 'image_ref', ref: ImageAttachmentRef }`（含 `digest`、`mime`、`bytes`、`width`、`height`、`path`）；
- 普通文件变为 `{ type: 'file_ref', ref: FileAttachmentRef }`（含 `digest`、`mime`、`bytes`、`name`、`path`）。

从此，事件溯源日志（Stage 2）和会话回放只记录轻量、不可变的内容寻址引用，不再被几兆字节的 Base64 图片撑爆；同时每次读取都能通过 `digest` 确信拿到的是当初准入的那份确切字节。

---

## 动手实验与思考题

运行本讲配套实验，亲眼看看真实 `ts.createLanguageService` 的 `goToDefinition` / `findReferences` / `hover` / 实时诊断，以及 `LocalAttachmentStore` 如何解析魔数并拒绝伪造 MIME：

```bash
pnpm stage10:ex3
```

**自测思考题：**
1. 如果 `LspService.registerProvider()` 把 `this.providersByExt.set(ext, provider)` 写进冲突检查的同一个 `for` 循环里，传入一个包含 `['.js', '.ts']` 的冲突提供者后，系统会进入什么不一致状态？
2. 为什么 `TypeScriptCompilerLspProvider` 要把 `noLib: true` 配合一个极小的 `__dsh_minimal_lib.d.ts` 使用？如果换成在真实大型仓库里做完整 DOM 项目诊断，应该怎么调整 `getDefaultLibFileName`？
3. 当用户上传了一张完全相同的截图两次时，`LocalAttachmentStore` 磁盘上会保存几份文件？这种内容寻址设计在将来做附件垃圾回收（GC）时有什么好处与注意点？

<!-- BEGIN FULL-SOURCE:stage10-ex3-lsp -->

### 完整可运行源码（TypeScript Compiler API LSP 与内容寻址附件存储）

#### 示例 10-3：语义导航、类型诊断与魔数校验附件

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/examples/03-lsp-ts-api-and-attachments.ts`

```ts
/**
 * 示例 03：零服务器真实 TypeScript Compiler API LSP 与内容寻址图片附件仓库
 * 运行方式：`pnpm stage10:ex3`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LocalAttachmentStore,
  LspService,
  TypeScriptCompilerLspProvider,
} from '../capstone/lsp-and-attachments.ts'

async function main(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ex3-'))
  try {
    // 1. 真实 TypeScript Compiler API LSP 后端
    const lsp = new LspService()
    const tsLsp = new TypeScriptCompilerLspProvider()
    lsp.registerProvider(tsLsp)

    const file = path.join(tempDir, 'calc.ts')
    tsLsp.updateFile(
      file,
      [
        'export interface Adder { sum(a: number, b: number): number }',
        'export class BasicAdder implements Adder {',
        '  sum(a: number, b: number): number { return a + b }',
        '}',
        'const calc = new BasicAdder()',
        'const value = calc.sum(1, 2)',
      ].join('\n'),
    )

    console.log(
      '1. goToDefinition:',
      await lsp.execute('goToDefinition', { filePath: file, position: { line: 6, character: 20 } }),
    )
    console.log(
      '2. hover:',
      await lsp.execute('hover', { filePath: file, position: { line: 6, character: 20 } }),
    )
    console.log('3. clean diagnostics:', await lsp.getDiagnostics(file))

    // 实时注入类型错误并重新诊断
    tsLsp.updateFile(file, 'const broken: number = "oops"')
    console.log('4. live error diagnostics:', await lsp.getDiagnostics(file))
    tsLsp.dispose()

    // 2. 内容寻址附件仓库 + PNG IHDR 二进制魔数解析
    const png = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'ascii')
    png.writeUInt32BE(64, 16)
    png.writeUInt32BE(32, 20)

    const store = new LocalAttachmentStore({ rootDir: tempDir })
    const ref = store.putImage(png, 'image/png')
    console.log('5. stored image ref:', ref)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

void main()
```

#### 配套核心模块：lsp-and-attachments.ts

完整文件：`stages/stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts`

```ts
/**
 * 阶段 10 核心模块 3：`ctx.lsp`（真实 `ts.createLanguageService`） + `ctx.attachments`
 *
 * 设计亮点：
 * 1. **原子化 LSP 提供者注册（`LspService`）**：
 *    同时占用 `provider.id` 与全部规范化后的小写带点扩展名（如 `.ts`、`.tsx`）。
 *    任何一项冲突都会抛出 `LspError('LSP_CONFLICT')`，并且绝不留下半注册状态。
 * 2. **封闭 4 操作联合类型**：
 *    `'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'`，
 *    并提供 0-based UTF-16 ↔ 1-based 工具行列号无损互转辅助函数。
 * 3. **零服务器真实 TypeScript Compiler API 后端（`TypeScriptCompilerLspProvider`）**：
 *    直接复用工作区已安装的 `typescript` 编译器，通过轻量虚拟 `LanguageServiceHost`
 *    提供毫秒级的真实 AST/类型检查语义查询与实时诊断，无需启动独立 LSP 子进程。
 * 4. **内容寻址附件仓库与二进制魔数校验（`LocalAttachmentStore`）**：
 *    落盘路径固定为 `<root>/attachments/v1/sha256-<hex>`；
 *    解析真实 PNG (IHDR)、GIF (header)、JPEG (SOF)、WEBP (RIFF) 字节头提取宽高，
 *    拒绝伪造/不匹配的 MIME 或超尺寸图片。
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'

// ---------------------------------------------------------------------------
// LSP Service (ctx.lsp)
// ---------------------------------------------------------------------------

/** 封闭的 4 类 LSP 导航/查询操作。 */
export type LspOperation = 'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'

/** 1-based 工具层坐标（面向 LLM 与人类）。 */
export interface ToolCursorPosition {
  /** 从 1 开始的行号。 */
  line: number
  /** 从 1 开始的 UTF-16 列号。 */
  character: number
}

/** 0-based UTF-16 协议层坐标（面向 LSP 与编译器）。 */
export interface LspZeroBasedPosition {
  /** 从 0 开始的行号。 */
  line: number
  /** 从 0 开始的 UTF-16 列号。 */
  character: number
}

/** 1-based 工具坐标 → 0-based UTF-16 协议坐标。 */
export function toZeroBasedPosition(pos: ToolCursorPosition): LspZeroBasedPosition {
  return {
    line: Math.max(0, pos.line - 1),
    character: Math.max(0, pos.character - 1),
  }
}

/** 0-based UTF-16 协议坐标 → 1-based 工具坐标。 */
export function toOneBasedPosition(pos: LspZeroBasedPosition): ToolCursorPosition {
  return {
    line: Math.max(1, pos.line + 1),
    character: Math.max(1, pos.character + 1),
  }
}

/** LSP 诊断条目。 */
export interface LspDiagnostic {
  filePath: string
  line: number
  character: number
  severity: 'error' | 'warning' | 'info'
  code: number
  message: string
}

/** LSP 位置条目（1-based 工具坐标）。 */
export interface LspLocation {
  filePath: string
  line: number
  character: number
  endLine: number
  endCharacter: number
  preview?: string
}

/** LSP 查询请求。 */
export interface LspRequest {
  filePath: string
  position: ToolCursorPosition
}

/** LSP 提供者接口。 */
export interface LspProvider {
  readonly id: string
  /** 支持的文件扩展名（将自动规范化为小写且带前导 `.`）。 */
  readonly extensions: string[]
  execute(operation: LspOperation, request: LspRequest): Promise<unknown> | unknown
  getDiagnostics?(filePath: string): Promise<LspDiagnostic[]> | LspDiagnostic[]
}

/** LSP 强类型错误。 */
export class LspError extends Error {
  constructor(
    public readonly code: 'LSP_CONFLICT' | 'LSP_UNAVAILABLE' | 'LSP_INVALID_REQUEST',
    message: string,
  ) {
    super(message)
    this.name = 'LSP_ERROR'
  }
}

function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase()
  if (!trimmed) {
    throw new LspError('LSP_INVALID_REQUEST', 'LSP 扩展名不能为空')
  }
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`
}

/**
 * LSP 能力注册表与路由服务（`ctx.lsp`）。
 */
export class LspService {
  private readonly providersById = new Map<string, LspProvider>()
  private readonly providersByExt = new Map<string, LspProvider>()

  /**
   * 原子化注册 LSP 提供者：
   * 先完整校验 `id` 与所有扩展名是否冲突，全部通过后才一次性写入两个索引。
   */
  registerProvider(provider: LspProvider): void {
    const normalizedExts = [...new Set(provider.extensions.map(normalizeExtension))]
    if (normalizedExts.length === 0) {
      throw new LspError('LSP_INVALID_REQUEST', `LSP 提供者 ${provider.id} 至少需要声明一个扩展名`)
    }

    // 第一阶段：原子冲突检查（不修改任何内部状态）。
    if (this.providersById.has(provider.id)) {
      throw new LspError('LSP_CONFLICT', `LSP 提供者 ID 已存在: ${provider.id}`)
    }
    for (const ext of normalizedExts) {
      const existing = this.providersByExt.get(ext)
      if (existing) {
        throw new LspError(
          'LSP_CONFLICT',
          `LSP 扩展名 ${ext} 已被提供者 ${existing.id} 占用，拒绝 ${provider.id} 注册`,
        )
      }
    }

    // 第二阶段：全部通过，一次性提交注册。
    this.providersById.set(provider.id, provider)
    for (const ext of normalizedExts) {
      this.providersByExt.set(ext, provider)
    }
  }

  /** 按文件路径后缀解析对应提供者；不存在时抛出 `LspError('LSP_UNAVAILABLE')`。 */
  resolveProvider(filePath: string): LspProvider {
    const ext = path.extname(filePath).toLowerCase()
    const provider = this.providersByExt.get(ext)
    if (!provider) {
      throw new LspError('LSP_UNAVAILABLE', `未找到扩展名 ${ext || '(无)'} 对应的 LSP 提供者: ${filePath}`)
    }
    return provider
  }

  /** 执行封闭 4 操作之一。 */
  async execute<T = unknown>(operation: LspOperation, request: LspRequest): Promise<T> {
    const provider = this.resolveProvider(request.filePath)
    return (await provider.execute(operation, request)) as T
  }

  /** 获取指定文件的实时诊断结果。 */
  async getDiagnostics(filePath: string): Promise<LspDiagnostic[]> {
    const provider = this.resolveProvider(filePath)
    if (!provider.getDiagnostics) return []
    return await provider.getDiagnostics(filePath)
  }

  /** 列出已注册提供者及其接管的扩展名。 */
  listProviders(): Array<{ id: string; extensions: string[] }> {
    return [...this.providersById.values()].map((p) => ({
      id: p.id,
      extensions: [...new Set(p.extensions.map(normalizeExtension))],
    }))
  }
}

// ---------------------------------------------------------------------------
// TypeScript Compiler API Backend (zero-server ts.createLanguageService)
// ---------------------------------------------------------------------------

/** 最小虚拟 lib 声明：确保不加载数百 KB 标准库也能在 < 100ms 内完成类型诊断。 */
const MINIMAL_LIB_NAME = '__dsh_minimal_lib.d.ts'
const MINIMAL_LIB_SOURCE = `
interface Boolean {}
interface Function {}
interface Number {}
interface Object {}
interface RegExp {}
interface String { readonly length: number; }
interface Array<T> { readonly length: number; [n: number]: T; }
interface Promise<T> {}
interface Console { log(...args: any[]): void; }
declare var console: Console;
`

/**
 * 基于真实 `ts.createLanguageService` 的零服务器 TypeScript LSP 后端。
 * 支持实时内存编辑同步（`updateFile`）以及真实的 `goToDefinition`、`findReferences`、
 * `goToImplementation`、`hover` 与 `getDiagnostics`。
 */
export class TypeScriptCompilerLspProvider implements LspProvider {
  public readonly id = 'typescript-compiler-api'
  public readonly extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']

  private readonly files = new Map<string, { content: string; version: number }>()
  private readonly languageService: ts.LanguageService

  constructor(initialFiles: Record<string, string> = {}) {
    this.files.set(MINIMAL_LIB_NAME, { content: MINIMAL_LIB_SOURCE, version: 1 })
    for (const [filePath, content] of Object.entries(initialFiles)) {
      this.files.set(path.resolve(filePath), { content, version: 1 })
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.files.keys()],
      getScriptVersion: (fileName) => {
        const entry = this.files.get(fileName) ?? this.files.get(path.resolve(fileName))
        return entry ? String(entry.version) : '0'
      },
      getScriptSnapshot: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        const entry = this.files.get(resolved)
        if (entry) {
          return ts.ScriptSnapshot.fromString(entry.content)
        }
        if (fs.existsSync(resolved)) {
          const content = fs.readFileSync(resolved, 'utf8')
          this.files.set(resolved, { content, version: 1 })
          return ts.ScriptSnapshot.fromString(content)
        }
        return undefined
      },
      getCurrentDirectory: () => process.cwd(),
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        noLib: true,
        allowJs: true,
      }),
      getDefaultLibFileName: () => MINIMAL_LIB_NAME,
      fileExists: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        return this.files.has(resolved) || fs.existsSync(resolved)
      },
      readFile: (fileName) => {
        const resolved = fileName === MINIMAL_LIB_NAME ? fileName : path.resolve(fileName)
        const entry = this.files.get(resolved)
        if (entry) return entry.content
        return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined
      },
    }

    this.languageService = ts.createLanguageService(host)
  }

  /** 更新（或新增）内存中的虚拟文件内容，并递增版本号触发实时诊断刷新。 */
  updateFile(filePath: string, content: string): string {
    const resolved = path.resolve(filePath)
    const prev = this.files.get(resolved)
    this.files.set(resolved, { content, version: (prev?.version ?? 0) + 1 })
    return resolved
  }

  /** 读取内存中的文件内容。 */
  getFile(filePath: string): string | undefined {
    return this.files.get(path.resolve(filePath))?.content
  }

  /** 释放 LanguageService 内部资源。 */
  dispose(): void {
    this.languageService.dispose()
  }

  execute(operation: LspOperation, request: LspRequest): LspLocation[] | { contents: string } | null {
    const resolved = path.resolve(request.filePath)
    this.ensureLoaded(resolved)
    const sourceFile = this.getSourceFile(resolved)
    const zeroPos = toZeroBasedPosition(request.position)
    const offset = sourceFile.getPositionOfLineAndCharacter(zeroPos.line, zeroPos.character)

    switch (operation) {
      case 'goToDefinition': {
        const defs = this.languageService.getDefinitionAtPosition(resolved, offset) ?? []
        return defs.map((d) => this.textSpanToLocation(d.fileName, d.textSpan))
      }
      case 'findReferences': {
        const refs = this.languageService.findReferences(resolved, offset) ?? []
        const out: LspLocation[] = []
        for (const group of refs) {
          for (const ref of group.references) {
            out.push(this.textSpanToLocation(ref.fileName, ref.textSpan))
          }
        }
        return out
      }
      case 'goToImplementation': {
        const impls = this.languageService.getImplementationAtPosition(resolved, offset) ?? []
        return impls.map((impl) => this.textSpanToLocation(impl.fileName, impl.textSpan))
      }
      case 'hover': {
        const info = this.languageService.getQuickInfoAtPosition(resolved, offset)
        if (!info) return null
        const display = ts.displayPartsToString(info.displayParts)
        const doc = ts.displayPartsToString(info.documentation)
        return { contents: doc ? `${display}\n\n${doc}` : display }
      }
    }
  }

  /** 获取指定文件的语法与语义诊断列表（实时反映 `updateFile` 后的内容）。 */
  getDiagnostics(filePath: string): LspDiagnostic[] {
    const resolved = path.resolve(filePath)
    this.ensureLoaded(resolved)
    const syntax = this.languageService.getSyntacticDiagnostics(resolved)
    const semantic = this.languageService.getSemanticDiagnostics(resolved)
    const all = [...syntax, ...semantic]

    return all.map((diag) => {
      const start = diag.start ?? 0
      const sf = diag.file ?? this.getSourceFile(resolved)
      const zeroPos = sf.getLineAndCharacterOfPosition(start)
      const onePos = toOneBasedPosition(zeroPos)
      return {
        filePath: resolved,
        line: onePos.line,
        character: onePos.character,
        severity:
          diag.category === ts.DiagnosticCategory.Error
            ? 'error'
            : diag.category === ts.DiagnosticCategory.Warning
              ? 'warning'
              : 'info',
        code: diag.code,
        message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
      }
    })
  }

  private ensureLoaded(resolved: string): void {
    if (!this.files.has(resolved) && fs.existsSync(resolved)) {
      this.files.set(resolved, { content: fs.readFileSync(resolved, 'utf8'), version: 1 })
    }
    if (!this.files.has(resolved)) {
      throw new LspError('LSP_INVALID_REQUEST', `文件不存在且未加载到 LSP: ${resolved}`)
    }
  }

  private getSourceFile(resolved: string): ts.SourceFile {
    const program = this.languageService.getProgram()
    const sf = program?.getSourceFile(resolved)
    if (!sf) {
      throw new LspError('LSP_INVALID_REQUEST', `无法获取 TypeScript SourceFile: ${resolved}`)
    }
    return sf
  }

  private textSpanToLocation(fileName: string, span: ts.TextSpan): LspLocation {
    const resolved = path.resolve(fileName)
    const sf = this.getSourceFile(resolved)
    const startZero = sf.getLineAndCharacterOfPosition(span.start)
    const endZero = sf.getLineAndCharacterOfPosition(span.start + span.length)
    const startOne = toOneBasedPosition(startZero)
    const endOne = toOneBasedPosition(endZero)
    const text = this.files.get(resolved)?.content ?? ''
    const preview = text.slice(span.start, span.start + Math.min(span.length, 60))

    return {
      filePath: resolved,
      line: startOne.line,
      character: startOne.character,
      endLine: endOne.line,
      endCharacter: endOne.character,
      preview,
    }
  }
}

// ---------------------------------------------------------------------------
// LocalAttachmentStore (ctx.attachments)
// ---------------------------------------------------------------------------

/** 附件校验异常。 */
export class AttachmentError extends Error {
  constructor(
    public readonly code: 'INVALID_IMAGE' | 'MIME_MISMATCH' | 'TOO_LARGE' | 'NOT_FOUND',
    message: string,
  ) {
    super(message)
    this.name = 'AttachmentError'
  }
}

/** 从二进制魔数头解析出的图片元信息。 */
export interface ParsedImageHeader {
  mime: 'image/png' | 'image/gif' | 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

/** 不可变图片附件引用。 */
export interface ImageAttachmentRef {
  kind: 'image'
  digest: `sha256-${string}`
  mime: ParsedImageHeader['mime']
  bytes: number
  width: number
  height: number
  path: string
}

/** 不可变普通文件附件引用。 */
export interface FileAttachmentRef {
  kind: 'file'
  digest: `sha256-${string}`
  mime: string
  bytes: number
  name?: string
  path: string
}

/** 原始 Prompt 内容输入片段。 */
export type RawPromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mime: string }
  | { type: 'file'; data: Buffer; mime: string; name?: string }

/** 准入后的不可变 Prompt 内容片段。 */
export type AdmittedPromptPart =
  | { type: 'text'; text: string }
  | { type: 'image_ref'; ref: ImageAttachmentRef }
  | { type: 'file_ref'; ref: FileAttachmentRef }

/**
 * 解析真实二进制魔数头（不信任扩展名或客户端声明的 MIME），支持：
 * - PNG (`89 50 4E 47 0D 0A 1A 0A` + IHDR 大端宽高)
 * - GIF (`GIF87a` / `GIF89a` 小端宽高)
 * - JPEG (`FF D8 FF` + SOF0/SOF1/SOF2 大端宽高)
 * - WEBP (`RIFF....WEBP` + VP8X/VP8L/VP8 尺寸)
 */
export function parseImageHeader(buffer: Buffer): ParsedImageHeader | null {
  if (buffer.length < 10) return null

  // 1. PNG: 8 字节签名 + 4 字节长度 + "IHDR" + 4 字节宽 + 4 字节高（大端）
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a &&
    buffer.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    if (width > 0 && height > 0) return { mime: 'image/png', width, height }
    return null
  }

  // 2. GIF: GIF87a / GIF89a + 小端 uint16 宽/高
  if (buffer.length >= 10) {
    const sig = buffer.toString('ascii', 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = buffer.readUInt16LE(6)
      const height = buffer.readUInt16LE(8)
      if (width > 0 && height > 0) return { mime: 'image/gif', width, height }
      return null
    }
  }

  // 3. JPEG: FF D8 FF，扫描 SOF0/SOF1/SOF2 标记段读取大端 uint16 高/宽
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1]
      if (marker === undefined) break
      // 跳过填充字节 0xFF
      if (marker === 0xff) {
        offset += 1
        continue
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      if (offset + 4 >= buffer.length) break
      const segLen = buffer.readUInt16BE(offset + 2)
      if (segLen < 2) break
      // SOF0(0xC0) / SOF1(0xC1) / SOF2(0xC2)
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 9 <= buffer.length) {
          const height = buffer.readUInt16BE(offset + 5)
          const width = buffer.readUInt16BE(offset + 7)
          if (width > 0 && height > 0) return { mime: 'image/jpeg', width, height }
        }
        return null
      }
      offset += 2 + segLen
    }
    return null
  }

  // 4. WEBP: "RIFF" + uint32 size + "WEBP" + VP8X/VP8L/VP8 chunk
  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunkType = buffer.toString('ascii', 12, 16)
    if (chunkType === 'VP8X' && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3)
      const height = 1 + buffer.readUIntLE(27, 3)
      return { mime: 'image/webp', width, height }
    }
    if (chunkType === 'VP8L' && buffer.length >= 25) {
      const b0 = buffer[21] ?? 0
      const b1 = buffer[22] ?? 0
      const b2 = buffer[23] ?? 0
      const b3 = buffer[24] ?? 0
      const width = 1 + (((b1 & 0x3f) << 8) | b0)
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      return { mime: 'image/webp', width, height }
    }
    if (chunkType === 'VP8 ' && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff
      const height = buffer.readUInt16LE(28) & 0x3fff
      if (width > 0 && height > 0) return { mime: 'image/webp', width, height }
    }
  }

  return null
}

/** `LocalAttachmentStore` 构造选项。 */
export interface LocalAttachmentStoreOptions {
  /** 附件根目录，数据将写入 `<root>/attachments/v1/sha256-<hex>`。 */
  rootDir: string
  /** 单张图片允许的最大字节数（默认 10 MiB）。 */
  maxImageBytes?: number
  /** 单张图片允许的最大宽高像素（默认 8192）。 */
  maxImageDimension?: number
  /** 普通文件允许的最大字节数（默认 25 MiB）。 */
  maxFileBytes?: number
}

/**
 * 本地内容寻址附件仓库（`ctx.attachments`）。
 */
export class LocalAttachmentStore {
  private readonly storeDir: string
  private readonly maxImageBytes: number
  private readonly maxImageDimension: number
  private readonly maxFileBytes: number

  constructor(options: LocalAttachmentStoreOptions) {
    this.storeDir = path.join(options.rootDir, 'attachments', 'v1')
    this.maxImageBytes = options.maxImageBytes ?? 10 * 1024 * 1024
    this.maxImageDimension = options.maxImageDimension ?? 8192
    this.maxFileBytes = options.maxFileBytes ?? 25 * 1024 * 1024
  }

  /** 根据内容 SHA-256 计算内容寻址路径。 */
  pathForDigest(digest: `sha256-${string}`): string {
    return path.join(this.storeDir, digest)
  }

  /** 校验并存储图片附件，返回不可变 `ImageAttachmentRef`。 */
  putImage(data: Buffer, declaredMime?: string): ImageAttachmentRef {
    if (data.length > this.maxImageBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `图片字节数 ${data.length} 超过上限 ${this.maxImageBytes}`,
      )
    }

    const header = parseImageHeader(data)
    if (!header) {
      throw new AttachmentError('INVALID_IMAGE', '无法识别的二进制图片头（魔数校验失败）')
    }

    if (declaredMime && declaredMime.toLowerCase() !== header.mime) {
      throw new AttachmentError(
        'MIME_MISMATCH',
        `声明的 MIME (${declaredMime}) 与真实魔数类型 (${header.mime}) 不一致`,
      )
    }

    if (header.width > this.maxImageDimension || header.height > this.maxImageDimension) {
      throw new AttachmentError(
        'TOO_LARGE',
        `图片尺寸 ${header.width}x${header.height} 超过上限 ${this.maxImageDimension}`,
      )
    }

    const digest = this.persistContent(data)
    return {
      kind: 'image',
      digest,
      mime: header.mime,
      bytes: data.length,
      width: header.width,
      height: header.height,
      path: this.pathForDigest(digest),
    }
  }

  /** 存储普通文件附件，返回不可变 `FileAttachmentRef`。 */
  putFile(data: Buffer, mime: string, name?: string): FileAttachmentRef {
    if (data.length > this.maxFileBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `文件字节数 ${data.length} 超过上限 ${this.maxFileBytes}`,
      )
    }
    const digest = this.persistContent(data)
    return {
      kind: 'file',
      digest,
      mime,
      bytes: data.length,
      name,
      path: this.pathForDigest(digest),
    }
  }

  /** 判断指定摘要是否已存在于内容寻址仓库中。 */
  has(digest: `sha256-${string}`): boolean {
    return fs.existsSync(this.pathForDigest(digest))
  }

  /** 读取指定摘要对应的原始字节。 */
  get(digest: `sha256-${string}`): Buffer {
    const target = this.pathForDigest(digest)
    if (!fs.existsSync(target)) {
      throw new AttachmentError('NOT_FOUND', `附件不存在: ${digest}`)
    }
    return fs.readFileSync(target)
  }

  /**
   * 准入 Prompt 内容数组：将原始二进制上传升级为不可变内容寻址引用（`image_ref` / `file_ref`）。
   */
  admitPromptContent(parts: RawPromptPart[]): AdmittedPromptPart[] {
    return parts.map((part) => {
      if (part.type === 'text') {
        return { type: 'text', text: part.text }
      }
      if (part.type === 'image') {
        return { type: 'image_ref', ref: this.putImage(part.data, part.mime) }
      }
      return { type: 'file_ref', ref: this.putFile(part.data, part.mime, part.name) }
    })
  }

  private persistContent(data: Buffer): `sha256-${string}` {
    const hex = createHash('sha256').update(data).digest('hex')
    const digest = `sha256-${hex}` as const
    const target = this.pathForDigest(digest)
    if (!fs.existsSync(target)) {
      fs.mkdirSync(this.storeDir, { recursive: true })
      fs.writeFileSync(target, data)
    }
    return digest
  }
}
```

<!-- END FULL-SOURCE:stage10-ex3-lsp -->

---

## 前沿拓展

把零服务器 LSP 和内容寻址附件接入更大规模的编程 Agent 系统后，通常会继续演进出两类能力：

- **多语言 LSP 连接池与按需懒启动**：对于 Python（`pyright`）、Rust（`rust-analyzer`）或 Go（`gopls`）等没有 JS 内置编译器的语言，`LspService` 的 `LspProvider` 接口可以无缝挂接走 stdio JSON-RPC 的真实 LSP 服务器适配器，并按“首次打开某扩展名文件时启动、空闲超过 N 分钟回收”的策略管理常驻进程；
- **增量 `file_changed` 通知与诊断驱动自修复循环**：在真实编辑流水线（如 Stage 4 的 `ws_edit`）完成落盘后，主动把最新文本同步给 `tsLsp.updateFile()` 并附带新增的 `error` 级别诊断到工具返回值里，模型就能在同一轮推理中立刻察觉并修掉类型错误，把“改代码 → 跑编译 → 看报错 → 再改”的回合数压到最低。
