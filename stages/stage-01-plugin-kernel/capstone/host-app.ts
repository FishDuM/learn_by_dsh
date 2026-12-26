/**
 * 阶段 1 完整独立项目：MiniCordis 可热插拔自动化宿主引擎 (交互式控制台)
 *
 * 运行方式：
 *   pnpm stage1:cli
 *
 * 你可以实时敲命令、启用/禁用限流守卫插件、热重载配置、查看作用域树与审计日志，
 * 亲眼验证“零停机热插拔 + 零内存泄漏”的微内核力量！
 */

import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { MiniContext } from './mini-cordis.ts'
import { createBuiltinCommandsPlugin } from './plugins/builtin-commands-plugin.ts'
import { createCommandBusPlugin, type CommandBusService } from './plugins/command-bus-plugin.ts'
import { createConfigWatcherPlugin, type ConfigWatcherService } from './plugins/config-watcher-plugin.ts'
import { createLoggerPlugin } from './plugins/logger-plugin.ts'
import { createRateLimitPlugin } from './plugins/rate-limit-plugin.ts'

/**
 * 组装并启动一个完整的 MiniCordis 宿主引擎实例。
 *
 * 设计亮点：核心基础设施本身全都是平等插件，没有任何写死在宿主里的业务分支；
 * 可选的动态扩展插件（如 `rate-limit`、`greeting-ext`）则交由 `hmr` 插件按配置驱动增删与重载。
 *
 * @param configPath 可选的 JSON 配置文件路径；默认写入系统临时目录并带当前进程 PID 防止并发测试冲突。
 * @returns 根上下文 `ctx`、命令总线 `commands` 与热重载服务 `hmr` 句柄。
 */
export function createHostEngine(configPath?: string) {
  // 1. 准备默认临时配置文件路径，使多次运行或并行测试彼此隔离
  const cfgPath = configPath ?? path.join(os.tmpdir(), `mini-cordis-host-${process.pid}.json`)
  const ctx = new MiniContext('host')

  // 2. 故意打乱挂载顺序，验证微内核的 inject 拓扑自动激活能力：
  //    - builtin-commands 依赖 ['commands', 'logger']
  //    - command-bus 与 config-watcher-hmr 依赖 ['logger']
  //    - logger-audit 最后才挂载；它一就绪，上面三个挂起插件会在两轮循环内自动全部激活
  ctx.plugin(createBuiltinCommandsPlugin())
  ctx.plugin(createCommandBusPlugin())
  ctx.plugin(createConfigWatcherPlugin(cfgPath))
  ctx.plugin(createLoggerPlugin({ level: 'info', maxEntries: 100 }))

  // 3. 此时基础服务已就绪，从上下文取出 HMR 引擎并注册支持热插拔的插件工厂
  const hmr = ctx.getService<ConfigWatcherService>('hmr')
  // 3a. 注册安全与限流中间件工厂：支持动态调整桶容量 `capacity` 与补充速率 `refillPerSec`
  hmr.registerFactory('rate-limit', (cfg) =>
    createRateLimitPlugin({
      capacity: typeof cfg.capacity === 'number' ? cfg.capacity : 4,
      refillPerSec: typeof cfg.refillPerSec === 'number' ? cfg.refillPerSec : 1,
    }),
  )
  // 3b. 注册示例业务扩展工厂：演示如何把动态命令绑定到插件自身的作用域 `c`，
  //     这样热卸载或重载时旧的 `greet` 命令会自动注销，不会发生重名冲突
  hmr.registerFactory('greeting-ext', (cfg) => ({
    name: 'greeting-ext',
    inject: ['commands'],
    apply(c) {
      const prefix = typeof cfg.prefix === 'string' ? cfg.prefix : '你好'
      c.getService<CommandBusService>('commands').register(
        {
          name: 'greet',
          description: '动态热加载的问候插件命令',
          handler: (args) => `${prefix}，${args.join(' ') || '开发者'}！`,
        },
        c,
      )
    },
  }))

  // 4. 写入初始默认配置并立即执行一次配置应用，挂载两个可热插拔插件
  const defaultConfig = {
    enabledPlugins: ['rate-limit', 'greeting-ext'],
    pluginConfigs: {
      'rate-limit': { capacity: 4, refillPerSec: 1 },
      'greeting-ext': { prefix: '欢迎来到 MiniCordis' },
    },
  }
  hmr.saveConfig(defaultConfig)
  hmr.applyConfig(defaultConfig)

  // 5. 返回宿主核心控制面句柄，供 CLI、演示脚本或集成测试调用
  return {
    ctx,
    commands: ctx.getService<CommandBusService>('commands'),
    hmr,
  }
}

/**
 * 交互式命令行 REPL 主循环。
 * 支持两类输入：
 * - 以 `/` 开头的宿主控制指令（`/enable`、`/disable`、`/reload`、`/quit`）；
 * - 普通命令（如 `help`、`calc 12 * 8`、`sys:tree`），统一交由 `command-bus` 的 waterfall 管道执行。
 */
async function main(): Promise<void> {
  // 1. 启动宿主引擎并创建 Promise 风格的标准输入输出读取器
  const engine = createHostEngine()
  const rl = readline.createInterface({ input, output })

  console.log('\x1b[36m==============================================================\x1b[0m')
  console.log('🧩 \x1b[1mMiniCordis 可热插拔自动化宿主引擎\x1b[0m')
  console.log('   输入 help 查看命令 | /enable <id> | /disable <id> | /reload | /quit')
  console.log('   可动态热插拔的插件 ID: rate-limit, greeting-ext')
  console.log('\x1b[36m==============================================================\x1b[0m\n')

  try {
    // 2. 持续读取用户输入；无论正常退出还是异常中断，finally 都会执行优雅销毁
    while (true) {
      const line = (await rl.question('\x1b[32mhost > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 2a. 动态热挂载指定工厂插件
      if (line.startsWith('/enable ')) {
        const id = line.slice(8).trim()
        const s = engine.hmr.setPluginEnabled(id, true)
        console.log('热挂载结果:', JSON.stringify(s), '\n')
        continue
      }
      // 2b. 动态热卸载指定插件（触发作用域树递归 LIFO 清理）
      if (line.startsWith('/disable ')) {
        const id = line.slice(9).trim()
        const s = engine.hmr.setPluginEnabled(id, false)
        console.log('热卸载结果:', JSON.stringify(s), '\n')
        continue
      }
      // 2c. 从磁盘 JSON 重新读取配置并执行增量 diff 重载
      if (line === '/reload') {
        console.log('配置重载结果:', JSON.stringify(engine.hmr.reloadFromFile()), '\n')
        continue
      }

      // 2d. 其他输入全部交由命令总线执行，并附带执行耗时反馈
      const res = await engine.commands.execute(line)
      console.log(res.ok ? res.output : `\x1b[31m${res.output}\x1b[0m`)
      console.log(`\x1b[90m  ↳ (${res.durationMs}ms)\x1b[0m\n`)
    }
  } finally {
    // 3. 关闭终端句柄并销毁根作用域，确保所有插件及其副作用按 LIFO 顺序彻底回收
    rl.close()
    engine.ctx.dispose()
    console.log('👋 宿主引擎已优雅销毁，所有副作用已按 LIFO 顺序清理。')
  }
}

// 仅在直接作为脚本入口运行时启动 REPL，避免被测试或 demo import 时误进入交互循环
const isEntrypoint = process.argv[1]?.endsWith('host-app.ts')
if (isEntrypoint) {
  void main()
}
