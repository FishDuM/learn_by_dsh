/**
 * 示例 8-1：Profile / Bundle 纯插件化总装（CLI 与 Web 共用同一套 StudioHost）
 *
 * 运行：pnpm stage8:ex1
 *
 * 实验目标与预期输出：
 * - 通过单个 `createMiniDshStudio({ profile: 'cli', enableLoopbackMcp: true })` 一次性装配全部 16 个插件；
 * - 终端应打印出当前 profile、模型适配器信息、16 个完整工具清单（含 `read_spill`、`ws_*`、`skill`、`run_code`、`goal_*`、`team_task_*` 与 4 个 `mcp_demo_*`）、内置 Skill 以及已连接的回环 MCP 服务。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createMiniDshStudio } from '../capstone/studio-host.ts'

async function main(): Promise<void> {
  // 1. 创建隔离临时目录作为工作区根目录，避免示例运行污染当前仓库。
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ex1-'))
  // 2. 以 cli profile 装配完整 StudioHost，并开启内置回环 MCP 演示服务。
  const host = await createMiniDshStudio({ workspaceRoot: sandbox, profile: 'cli', enableLoopbackMcp: true })
  try {
    // 3. 检查运行形态与模型适配器（无 DEEPSEEK_API_KEY 时自动回退到 mock）。
    console.log('Profile:', host.profile, '| Provider/Model:', `${host.provider}/${host.model}`)
    // 4. 列出 root 作用域下所有对模型可见的工具 Schema，验证 16 个工具已无缝汇总到同一注册表。
    console.log('已装配工具总数:', host.tools.listSchemas('root').length)
    console.log('工具清单:', host.tools.listSchemas('root').map((t) => t.name).join(', '))
    // 5. 核验内置 Skills 预热结果与 MCP 回环服务连接状态（含该服务注册的工具数量）。
    console.log('已装配技能:', (await host.skills.list()).map((s) => s.name))
    console.log('已连接 MCP:', host.mcp.listConnections().map((c) => `${c.serverId}(${c.toolNames.length})`))
  } finally {
    // 6. 按标准顺序销毁宿主并清理临时目录，确保零句柄泄漏。
    await host.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
