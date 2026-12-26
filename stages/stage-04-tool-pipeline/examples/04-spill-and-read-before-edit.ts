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
