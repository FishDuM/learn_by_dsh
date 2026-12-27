/**
 * 插件 5：内置实用与系统诊断命令插件集
 *
 * 集中提供日常体验命令（`help`、`echo`、`calc`）与微内核可观测诊断命令
 * （`sys:services`、`sys:tree`、`sys:pending`、`sys:logs`）。
 * 这些命令本身同样是普通插件注册进 `commands` Seam 的，不享受任何内核特权。
 */

import type { PluginDefinition, ScopeTreeNode } from '../mini-cordis.ts'
import type { CommandBusService } from './command-bus-plugin.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 将 `ScopeTreeNode` 树形快照递归格式化为类似 `tree` 命令的 ASCII 缩进文本，
 * 直观展示每个作用域节点的监听器数量与未执行 disposer 数量。
 *
 * @param node 当前遍历的作用域节点。
 * @param prefix 祖先层级传递下来的缩进前缀（根节点传入空串）。
 * @param isLast 当前节点是否是父节点的最后一个孩子，用于选择 `└──` 或 `├──`。
 */
export function formatScopeTree(node: ScopeTreeNode, prefix = '', isLast = true): string {
  // 1. 根节点无连接线，子节点根据是否末尾分支选择树形符号
  const connector = prefix === '' ? '' : isLast ? '└── ' : '├── '
  const line = `${prefix}${connector}${node.scopeId}  (listeners=${node.listenerCount}, disposers=${node.disposerCount})`
  // 2. 为下层子节点计算缩进：非末尾兄弟需继续绘制竖线 `│   `
  const nextPrefix = prefix === '' ? '  ' : `${prefix}${isLast ? '    ' : '│   '}`
  const childLines = node.children.map((c, idx) =>
    formatScopeTree(c, nextPrefix, idx === node.children.length - 1),
  )
  return [line, ...childLines].join('\n')
}

/**
 * 创建内置命令插件定义。
 * 声明同时依赖 `commands` 与 `logger`：即使最先挂载，也会等二者就绪后才自动激活。
 */
export function createBuiltinCommandsPlugin(): PluginDefinition {
  return {
    name: 'builtin-commands',
    inject: ['commands', 'logger'],
    apply(ctx) {
      // 从共享上下文解析依赖的两个基础服务 Seam；能进入 apply() 说明微内核已保证它们就绪
      const commands = ctx.getService<CommandBusService>('commands')
      const logger = ctx.getService<LoggerService>('logger')

      // 1. 帮助命令：动态读取当前命令注册表，热挂载/卸载插件后列表自动同步更新
      //    注意所有 register() 都传入本插件专属作用域 `ctx`，确保本插件卸载时所有命令自动注销
      commands.register(
        {
          name: 'help',
          description: '列出所有当前已挂载插件注册的可用命令',
          handler: () =>
            // 将命令名右填充至 14 字符对齐，便于在终端等宽字体下整齐展示
            commands
              .list()
              .map((c) => `  ${c.name.padEnd(14)} ${c.description}`)
              .join('\n'),
        },
        ctx,
      )

      // 2. 回显命令：最简单的无副作用命令，适合用来演示令牌桶限流与黑名单拦截
      commands.register(
        {
          name: 'echo',
          description: '原样回显输入参数（可用于测试令牌桶限流）',
          handler: (args) => args.join(' ') || '(空)',
        },
        ctx,
      )

      // 3. 安全四则运算命令：采用显式参数解析而非 `eval`，杜绝任意代码执行风险
      commands.register(
        {
          name: 'calc',
          description: '安全四则运算（用法: calc 12 * 8）',
          handler: (args) => {
            // 3a. 严格限定为三元表达式 `<左数> <运算符> <右数>`，简化解析并避免歧义
            if (args.length !== 3) throw new Error('用法: calc <左数> <+|-|*|/> <右数>')
            const a = Number(args[0])
            const op = args[1]
            const b = Number(args[2])
            // 3b. 拦截非数字输入（如 `calc foo + 1`），抛出的异常会被命令总线统一包装为 ok=false
            if (Number.isNaN(a) || Number.isNaN(b)) throw new Error('操作数必须是有效数字')
            // 3c. 显式分派四则运算符，并对除零做防御检查
            switch (op) {
              case '+':
                return String(a + b)
              case '-':
                return String(a - b)
              case '*':
                return String(a * b)
              case '/':
                if (b === 0) throw new Error('除数不能为 0')
                return String(a / b)
              default:
                throw new Error(`不支持的运算符: ${op}`)
            }
          },
        },
        ctx,
      )

      // 4. 服务目录诊断：查看当前微内核已注册的所有服务键名
      //    在 `rate-limit-plugin.ts` 中，`sys:*` 前缀命令均豁免令牌桶限流
      commands.register(
        {
          name: 'sys:services',
          description: '查看当前微内核已注册的全部服务键名',
          handler: () => `已注册服务: [${ctx.listServices().join(', ')}]`,
        },
        ctx,
      )

      // 5. 作用域树诊断：必须从 `ctx.rootContext` 出发打印整棵节点树，
      //    否则只会看到 `plugin:builtin-commands` 自己这一个孤立叶子节点
      commands.register(
        {
          name: 'sys:tree',
          description: '打印实时作用域树（验证插件挂载与零泄漏卸载）',
          handler: () => formatScopeTree(ctx.rootContext.inspectTree()),
        },
        ctx,
      )

      // 6. 等待队列诊断：列出所有尚未激活的插件及缺失依赖，并附带循环依赖环路检测
      commands.register(
        {
          name: 'sys:pending',
          description: '诊断尚未激活的插件及其缺失的依赖服务',
          handler: () => {
            const pending = ctx.inspectPendingPlugins()
            // 无等待插件时直接早退，跳过循环依赖图遍历开销
            if (pending.length === 0) return '✅ 所有插件均已激活，无阻塞依赖。'
            const cycles = ctx.detectCircularDependencies()
            const lines = pending.map((p) => `  - ${p.name} 缺失依赖: [${p.missing.join(', ')}]`)
            // 若同时存在环路死锁，则在清单末尾追加高亮警告行
            if (cycles.length > 0) {
              lines.push(...cycles.map((c) => `  ⚠️ ${c.description}`))
            }
            return lines.join('\n')
          },
        },
        ctx,
      )

      // 7. 审计日志诊断：从 `logger` 环形缓冲读取最近 N 条记录
      //    使用 `Number.isFinite` 同时过滤 `NaN`、`Infinity` 与 `-Infinity`，异常时安全回退到 10
      commands.register(
        {
          name: 'sys:logs',
          description: '查看最近 N 条结构化审计日志（默认 10 条）',
          handler: (args) => {
            const n = args[0] ? Number(args[0]) : 10
            const items = logger.recent(Number.isFinite(n) ? n : 10)
            if (items.length === 0) return '(暂无日志)'
            return items.map((r) => `  [${r.level.toUpperCase()}][${r.source}] ${r.message}`).join('\n')
          },
        },
        ctx,
      )
    },
  }
}
