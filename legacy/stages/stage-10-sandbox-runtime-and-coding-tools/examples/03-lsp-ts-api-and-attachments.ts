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
