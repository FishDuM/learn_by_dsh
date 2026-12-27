import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export type SupportedImageMime = 'image/png' | 'image/gif' | 'image/jpeg' | 'image/webp'

export interface AttachmentMetadata {
  readonly id: string
  readonly sha256: string
  readonly mimeType: SupportedImageMime
  readonly sizeBytes: number
  readonly createdAt: number
  readonly originalName?: string
}

/**
 * 通过文件头魔数（magic bytes）识别真实图片格式，防止伪造扩展名或错误 MIME 欺骗下游模型。
 */
export function detectImageMimeType(data: Buffer): SupportedImageMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png'
  }

  // GIF: "GIF87a" 或 "GIF89a"
  if (
    data.length >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return 'image/gif'
  }

  // JPEG: FF D8 FF
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }

  // WEBP: "RIFF" + 4 字节大小 + "WEBP"
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp'
  }

  return null
}

function extensionForMime(mime: SupportedImageMime): string {
  switch (mime) {
    case 'image/png':
      return '.png'
    case 'image/gif':
      return '.gif'
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
  }
}

export class AttachmentValidationError extends Error {
  public readonly code: 'UNSUPPORTED_IMAGE_MAGIC' | 'MIME_MISMATCH' | 'ATTACHMENT_TOO_LARGE'

  constructor(code: 'UNSUPPORTED_IMAGE_MAGIC' | 'MIME_MISMATCH' | 'ATTACHMENT_TOO_LARGE', message: string) {
    super(message)
    this.name = 'AttachmentValidationError'
    this.code = code
  }
}

export interface AttachmentStoreOptions {
  readonly rootDir: string
  readonly maxBytes?: number
}

/**
 * 内容寻址附件存储（`sha256-<hex>`）：
 * 自动去重、校验 PNG/GIF/JPEG/WEBP 魔数，并按哈希分片落盘。
 */
export class AttachmentStore {
  private readonly rootDir: string
  private readonly maxBytes: number
  private readonly index = new Map<string, AttachmentMetadata>()

  constructor(options: AttachmentStoreOptions) {
    this.rootDir = options.rootDir
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024
  }

  private blobPath(id: string, mime: SupportedImageMime): string {
    const hex = id.replace(/^sha256-/, '')
    return path.join(this.rootDir, hex.slice(0, 2), `${id}${extensionForMime(mime)}`)
  }

  public put(
    data: Buffer,
    options?: { readonly declaredMimeType?: string; readonly originalName?: string },
  ): AttachmentMetadata {
    if (data.byteLength > this.maxBytes) {
      throw new AttachmentValidationError(
        'ATTACHMENT_TOO_LARGE',
        `附件大小 ${data.byteLength} 字节超过上限 ${this.maxBytes} 字节`,
      )
    }

    const detectedMime = detectImageMimeType(data)
    if (!detectedMime) {
      throw new AttachmentValidationError(
        'UNSUPPORTED_IMAGE_MAGIC',
        '仅支持合法的 PNG/GIF/JPEG/WEBP 图像魔数',
      )
    }

    if (options?.declaredMimeType && options.declaredMimeType !== detectedMime) {
      throw new AttachmentValidationError(
        'MIME_MISMATCH',
        `声明的 MIME 类型 "${options.declaredMimeType}" 与真实魔数 "${detectedMime}" 不一致`,
      )
    }

    const sha256 = createHash('sha256').update(data).digest('hex')
    const id = `sha256-${sha256}`

    const existing = this.index.get(id)
    if (existing) {
      return existing
    }

    const targetPath = this.blobPath(id, detectedMime)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, data)
    }

    const meta: AttachmentMetadata = {
      id,
      sha256,
      mimeType: detectedMime,
      sizeBytes: data.byteLength,
      createdAt: Date.now(),
      originalName: options?.originalName,
    }
    this.index.set(id, meta)
    return meta
  }

  public has(id: string): boolean {
    const meta = this.index.get(id)
    if (!meta) return false
    return fs.existsSync(this.blobPath(id, meta.mimeType))
  }

  public metadata(id: string): AttachmentMetadata | undefined {
    return this.index.get(id)
  }

  public get(id: string): { readonly metadata: AttachmentMetadata; readonly data: Buffer } | undefined {
    const meta = this.index.get(id)
    if (!meta) return undefined
    const targetPath = this.blobPath(id, meta.mimeType)
    if (!fs.existsSync(targetPath)) return undefined
    return {
      metadata: meta,
      data: fs.readFileSync(targetPath),
    }
  }

  public delete(id: string): boolean {
    const meta = this.index.get(id)
    if (!meta) return false
    const targetPath = this.blobPath(id, meta.mimeType)
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath)
    }
    this.index.delete(id)
    return true
  }
}
