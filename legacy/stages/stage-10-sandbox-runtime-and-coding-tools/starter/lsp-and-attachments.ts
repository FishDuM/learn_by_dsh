/**
 * 阶段 10 练习骨架 3：LSP 原子注册表与内容寻址附件仓库（`TODO` 实现区）
 */

export type LspOperation = 'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover'

export interface LspProvider {
  readonly id: string
  readonly extensions: string[]
  execute(operation: LspOperation, request: { filePath: string; position: { line: number; character: number } }): unknown
}

export class LspService {
  registerProvider(_provider: LspProvider): void {
    // TODO: 原子化校验 id 与小写带前导点的扩展名，冲突抛出 LSP_CONFLICT
    throw new Error('TODO: implement LspService.registerProvider')
  }
}

export function parseImageHeader(_buffer: Buffer): { mime: string; width: number; height: number } | null {
  // TODO: 解析 PNG IHDR / GIF / JPEG SOF / WEBP RIFF 二进制头
  throw new Error('TODO: implement parseImageHeader')
}

export class LocalAttachmentStore {
  constructor(_options: { rootDir: string }) {}

  putImage(_data: Buffer, _declaredMime?: string): { digest: string; width: number; height: number } {
    // TODO: 校验魔数与 MIME 一致性并按 sha256-<hex> 内容寻址落盘
    throw new Error('TODO: implement LocalAttachmentStore.putImage')
  }
}
