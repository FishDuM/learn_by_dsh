/**
 * 插件 4：仿 dsh-hmr 的配置驱动动态热重载引擎（ctx.hmr）
 *
 * 读取 JSON 配置中的 `enabledPlugins` 与 `pluginConfigs`，
 * 每次应用配置时只对发生变化的插件执行增量 diff 操作：
 * - 被移除插件：调用 disposer（作用域树递归 LIFO 清理，零泄漏！）；
 * - 新增插件：从工厂创建并挂载，保存其 disposer 与配置序列化快照；
 * - 配置变更插件：先 dispose 旧实例，再用新配置重新挂载；
 * - 未变化插件：保持运行不动，避免无谓的状态丢失与抖动。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Disposer, PluginDefinition } from '../mini-cordis.ts'
import type { LoggerService } from './logger-plugin.ts'

/**
 * 宿主引擎配置文件结构。
 */
export interface HostConfigFile {
  /** 当前期望处于启用状态的插件工厂 ID 列表。 */
  readonly enabledPlugins: readonly string[]
  /** 可选：按插件 ID 索引的独立配置对象映射。 */
  readonly pluginConfigs?: Record<string, Record<string, unknown>>
}

/**
 * 插件工厂函数：接收该插件对应的 JSON 配置对象，返回全新可挂载的 `PluginDefinition`。
 * 每次重载都重新调用工厂，避免旧插件实例的闭包状态残留到新实例。
 */
export type PluginFactory = (config: Record<string, unknown>) => PluginDefinition

/**
 * 一次配置应用/热重载操作的增量变更摘要。
 */
export interface HmrReloadSummary {
  /** 本次新挂载上线的插件 ID 列表。 */
  readonly mounted: string[]
  /** 本次被移除并完成清理的插件 ID 列表。 */
  readonly disposed: string[]
  /** 本次因配置变更而“先卸后挂”完成重载的插件 ID 列表。 */
  readonly reloaded: string[]
  /** 配置未发生任何变化、保持原状运行的插件 ID 列表。 */
  readonly unchanged: string[]
}

/**
 * 挂载到 `ctx.hmr` 的热重载管理服务契约。
 */
export interface ConfigWatcherService {
  /** 解析后的配置文件绝对路径。 */
  readonly configPath: string
  /** 注册一个可被配置文件引用的插件工厂。 */
  registerFactory(id: string, factory: PluginFactory): void
  /** 列出所有已注册工厂 ID（按字典序）。 */
  listFactories(): string[]
  /** 列出当前处于挂载状态的动态插件 ID（按字典序）。 */
  listMounted(): string[]
  /** 根据传入的配置对象执行增量 diff 热挂载/热卸载/热重载。 */
  applyConfig(config: HostConfigFile): HmrReloadSummary
  /** 从磁盘 JSON 文件读取最新配置并立即应用。 */
  reloadFromFile(): HmrReloadSummary
  /** 便捷切换单个插件的启用状态并应用变更。 */
  setPluginEnabled(id: string, enabled: boolean): HmrReloadSummary
  /** 将配置对象格式化写入磁盘 JSON 文件（自动创建父目录）。 */
  saveConfig(config: HostConfigFile): void
}

/** 内部记录：保存已挂载动态插件的清理句柄与上次应用时的配置快照。 */
interface MountedRecord {
  readonly disposer: Disposer
  /** 通过 JSON.stringify 得到的配置指纹，用于快速判断配置是否发生变更。 */
  readonly serializedConfig: string
}

/**
 * 创建配置驱动的热重载引擎插件定义。
 *
 * @param configPath JSON 配置文件路径（内部会转为绝对路径）。
 */
export function createConfigWatcherPlugin(configPath: string): PluginDefinition {
  const resolvedPath = path.resolve(configPath)

  return {
    name: 'config-watcher-hmr',
    inject: ['logger'],
    provides: ['hmr'],
    apply(ctx) {
      const logger = ctx.getService<LoggerService>('logger')
      // 已注册的插件工厂目录：id -> factory
      const factories = new Map<string, PluginFactory>()
      // 当前活跃的动态插件实例记录：id -> { disposer, serializedConfig }
      const mounted = new Map<string, MountedRecord>()
      // 最近一次成功应用的配置快照，供 `setPluginEnabled` 在此基础上增量修改
      let currentConfig: HostConfigFile = { enabledPlugins: [], pluginConfigs: {} }

      const service: ConfigWatcherService = {
        configPath: resolvedPath,
        registerFactory(id, factory) {
          factories.set(id, factory)
        },
        listFactories: () => [...factories.keys()].sort(),
        listMounted: () => [...mounted.keys()].sort(),
        applyConfig(nextConfig) {
          const summary: HmrReloadSummary = { mounted: [], disposed: [], reloaded: [], unchanged: [] }
          const nextSet = new Set(nextConfig.enabledPlugins)
          const nextConfigs = nextConfig.pluginConfigs ?? {}

          // 1. 先卸载被移除的插件（遍历快照以安全地边遍历边从 Map 删除），
          //    优先释放旧服务与旧命令，避免接下来新插件挂载时触发重名冲突
          for (const [id, rec] of [...mounted.entries()]) {
            if (!nextSet.has(id)) {
              rec.disposer()
              mounted.delete(id)
              summary.disposed.push(id)
              logger.info('hmr', `已热卸载插件: ${id}`)
            }
          }

          // 2. 逐项处理目标配置中启用的插件：新增、重载或保持不变
          for (const id of nextConfig.enabledPlugins) {
            const factory = factories.get(id)
            if (!factory) {
              logger.warn('hmr', `配置引用了未知插件工厂: ${id}`)
              continue
            }
            const cfg = nextConfigs[id] ?? {}
            const serialized = JSON.stringify(cfg)
            const prev = mounted.get(id)

            if (!prev) {
              // 2a. 新增插件：挂载到 `ctx.rootContext` 而非 HMR 自身子作用域，
              //     避免动态插件树深嵌套；同时仍由下方 `ctx.effect` 统一兜底清理
              const disposer = ctx.rootContext.plugin(factory(cfg))
              mounted.set(id, { disposer, serializedConfig: serialized })
              summary.mounted.push(id)
              logger.info('hmr', `已热挂载插件: ${id}`)
            } else if (prev.serializedConfig !== serialized) {
              // 2b. 配置变更：严格“先卸载旧实例、再挂载新实例”，确保旧副作用归零且不撞重名保护
              prev.disposer()
              const disposer = ctx.rootContext.plugin(factory(cfg))
              mounted.set(id, { disposer, serializedConfig: serialized })
              summary.reloaded.push(id)
              logger.info('hmr', `配置变更，已热重载插件: ${id}`)
            } else {
              // 2c. 配置完全一致：跳过重建，保留原有运行时状态
              summary.unchanged.push(id)
            }
          }

          // 3. 保存浅拷贝快照，防止调用方后续原地修改入参数组或对象污染内部状态
          currentConfig = {
            enabledPlugins: [...nextConfig.enabledPlugins],
            pluginConfigs: { ...nextConfigs },
          }
          return summary
        },
        reloadFromFile() {
          // 1. 同步读取并解析配置文件，做最小必要的结构校验
          const raw = fs.readFileSync(resolvedPath, 'utf8')
          const parsed = JSON.parse(raw) as HostConfigFile
          if (!Array.isArray(parsed.enabledPlugins)) {
            throw new Error(`配置文件 ${resolvedPath} 缺少 enabledPlugins 数组`)
          }
          // 2. 复用统一的增量 diff 应用流程
          return service.applyConfig(parsed)
        },
        setPluginEnabled(id, enabled) {
          // 基于当前快照使用 Set 去重增删目标插件 ID，并保留其余插件配置不变
          const set = new Set(currentConfig.enabledPlugins)
          if (enabled) set.add(id)
          else set.delete(id)
          const updated: HostConfigFile = {
            enabledPlugins: [...set],
            pluginConfigs: currentConfig.pluginConfigs,
          }
          return service.applyConfig(updated)
        },
        saveConfig(config) {
          fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
          fs.writeFileSync(resolvedPath, JSON.stringify(config, null, 2), 'utf8')
        },
      }

      // 暴露 `hmr` 服务，并注册兜底清理逻辑：
      // 因为动态插件挂载在 `rootContext` 上，当 HMR 插件自身被卸载时，必须显式回收它托管的所有插件
      ctx.provide('hmr', service)
      ctx.effect(() => {
        for (const rec of mounted.values()) {
          rec.disposer()
        }
        mounted.clear()
      })
    },
  }
}
