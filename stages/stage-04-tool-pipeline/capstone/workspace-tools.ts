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
