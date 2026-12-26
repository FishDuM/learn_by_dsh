/**
 * 阶段 2 完整独立项目：Session TimeMachine 交互式终端工具
 *
 * 运行方式：
 *   pnpm stage2:cli
 *
 * 支持命令：
 * - `/list`: 列出所有会话及其事件数、Surface 数、Transcript 数和估算 Token
 * - `/search <词>`: 跨会话全文检索关键词，标注命中是否在活跃 Surface 上
 * - `/inspect <id>`: 在终端打印指定会话的 Markdown 时间线
 * - `/fork <id> <newId>`: 从源会话创建独立分支并立即持久化为 `.v1.jsonl`
 * - `/export-html`: 生成离线自包含 HTML 时光机回放页
 * - `/export-md <id>`: 将指定会话时间线保存为 `.timeline.md` 文件
 * - `/quit` 或 `/exit`: 退出交互控制台
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { exportSessionTimelineMarkdown, loadAllStoredSessions, searchSessions, summarizeSession } from './search-index.ts'
import { JsonlSessionStore } from './session-engine.ts'
import { buildSampleSessionsForReplay, renderReplayHtml } from './web-replay-server.ts'

/**
 * 启动 REPL 交互循环，管理会话浏览、搜索、分叉与离线导出。
 */
async function main(): Promise<void> {
  // 1. 初始化持久化仓库目录（可通过 SESSION_DIR 环境变量覆盖）
  const dataDir = path.resolve(process.env.SESSION_DIR ?? '.mini-dsh-data/sessions')
  const store = new JsonlSessionStore(dataDir)
  // 若磁盘目录为空，回退到内置演示会话以便开箱即用体验全部命令
  const memoryFallback = buildSampleSessionsForReplay()
  const getSessions = () => {
    const stored = loadAllStoredSessions(store)
    return stored.length > 0 ? stored : memoryFallback
  }

  // 2. 创建基于 Promise 的 readline 接口并打印欢迎面板与命令清单
  const rl = readline.createInterface({ input, output })
  console.log('======================================================')
  console.log('🕰️ Session TimeMachine 交互式控制台')
  console.log('可用命令: /list  /search <词>  /inspect <id>  /fork <id> <newId>  /export-html  /export-md <id>  /quit')
  console.log('======================================================\n')

  try {
    // 3. 主交互循环：逐行读取用户指令并分发处理
    while (true) {
      const line = (await rl.question('timemachine > ')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 每条指令执行前重新读取最新会话集合，确保刚创建的 fork 分支立即可见
      const sessions = getSessions()

      // 命令：列出所有会话核心统计摘要
      if (line === '/list') {
        for (const s of sessions) {
          const sum = summarizeSession(s)
          console.log(`  - ${sum.id} | events=${sum.eventCount} surface=${sum.surfaceCount} transcript=${sum.transcriptCount} estTokens=${sum.estimatedSurfaceTokens}`)
        }
        continue
      }

      // 命令：跨会话关键词搜索（打印是否仍在 Surface 上）
      if (line.startsWith('/search ')) {
        const kw = line.slice(8).trim()
        const hits = searchSessions(sessions, kw)
        console.log(`共找到 ${hits.length} 条命中：`)
        for (const h of hits) {
          console.log(`  [${h.sessionId}#${h.seq}] ${h.type} (${h.onSurface ? 'Surface' : '历史'}): ${h.snippet}`)
        }
        continue
      }

      // 命令：查看指定会话的完整 Markdown 时间线
      if (line.startsWith('/inspect ')) {
        const id = line.slice(9).trim()
        const target = sessions.find((s) => s.id === id)
        console.log(target ? exportSessionTimelineMarkdown(target) : `未找到会话: ${id}`)
        continue
      }

      // 命令：从源会话分叉出新分支并立刻落盘（attach 返回解绑函数，立即调用即完成首写并释放订阅）
      if (line.startsWith('/fork ')) {
        const parts = line.split(/\s+/)
        const srcId = parts[1]
        const dstId = parts[2]
        const src = sessions.find((s) => s.id === srcId)
        if (!src || !dstId) {
          console.log('用法: /fork <源会话ID> <新分支ID>')
          continue
        }
        const child = src.fork(dstId)
        // attach(child) 会把 header + 继承前缀 + end-seed 同步写入磁盘，返回的函数立即解绑
        store.attach(child)()
        console.log(`✅ 已创建分支会话 "${dstId}" 并落盘至 ${store.filePath(dstId)}`)
        continue
      }

      // 命令：把当前全部会话导出为离线可交互的单文件 HTML 回放页
      if (line === '/export-html') {
        const target = path.resolve('.mini-dsh-data/session-timemachine-replay.html')
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, renderReplayHtml(sessions), 'utf8')
        console.log(`✅ 已导出离线可交互 HTML 回放页: ${target}`)
        continue
      }

      // 命令：导出指定会话为 Markdown 时间线文件
      if (line.startsWith('/export-md ')) {
        const id = line.slice(11).trim()
        const target = sessions.find((s) => s.id === id)
        if (!target) {
          console.log(`未找到会话: ${id}`)
          continue
        }
        const outFile = path.resolve(`.mini-dsh-data/${id}.timeline.md`)
        fs.mkdirSync(path.dirname(outFile), { recursive: true })
        fs.writeFileSync(outFile, exportSessionTimelineMarkdown(target), 'utf8')
        console.log(`✅ 已导出 Markdown 时间线: ${outFile}`)
        continue
      }

      // 兜底提示：未知指令
      console.log('未知命令，请输入 /list /search /inspect /fork /export-html /export-md /quit')
    }
  } finally {
    // 无论正常退出还是异常中断，始终关闭 readline 释放标准输入句柄
    rl.close()
  }
}

// 入口保护：仅当直接运行本文件时启动交互循环，避免被导入时阻塞进程
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
