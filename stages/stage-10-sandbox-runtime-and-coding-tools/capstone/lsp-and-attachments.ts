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
