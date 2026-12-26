/**
 * 阶段 9 核心整合模块：`createProductionKernel()`
 *
 * 将以下 4 大生产级子系统装配到 Stage 1 `MiniContext` 微内核上：
 * 1. `config-loader.ts`：YAML 解析、Profile/Bundle/Patch 合成与 HMR 协调器；
 * 2. `production-persistence.ts`：gzip 压缩代际会话存储与 `SessionHandle` 单写锁；
 * 3. `session-projections.ts`：`ctx.sessionProjections` 同步折叠与头部缓存判定；
 * 4. `wire-extensions.ts`：DeepSeek LLM API 线协议扩展与两阶段水位线事务。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  composeProfileConfig,
  dumpComposedConfig,
  type ComposedProfileConfig,
  type ComposeProfileInput,
} from './config-loader.ts'
import { ProductionSessionStore } from './production-persistence.ts'
import { SessionProjectionCache, SessionProjectionRegistry } from './session-projections.ts'
import {
  DeepSeekLlmApiExtensionRegistry,
  PluginPackageInventoryContributor,
  ReplayStateGuard,
  SessionLogExtensionContributor,
} from './wire-extensions.ts'

export * from './config-loader.ts'
export * from './production-persistence.ts'
export * from './session-projections.ts'
export * from './wire-extensions.ts'

/** 生产内核构建选项 */
export interface ProductionKernelOptions {
  /** 会话压缩代际落盘目录 */
  storageDir: string
  /** 可选：有界写后批处理窗口（毫秒） */
  batchWindowMs?: number
  /** 可选：Profile/Bundle/YAML 合成输入 */
  configInput?: ComposeProfileInput
}

/** 装配完成的生产级内核句柄 */
export interface ProductionKernel {
  readonly ctx: MiniContext
  readonly config: ComposedProfileConfig
  readonly dumpConfig: () => string
  readonly store: ProductionSessionStore
  readonly sessionProjections: SessionProjectionRegistry
  readonly projectionCache: SessionProjectionCache
  readonly wireRegistry: DeepSeekLlmApiExtensionRegistry
  readonly packageInventory: PluginPackageInventoryContributor
  readonly sessionLogExtension: SessionLogExtensionContributor
  readonly replayStateGuard: ReplayStateGuard
}

/**
 * 构建并装配完整的阶段 9 生产级内核，同时将关键服务挂载到 `MiniContext` 上供插件注入。
 */
export function createProductionKernel(options: ProductionKernelOptions): ProductionKernel {
  const ctx = new MiniContext('dsh-production-kernel')

  // 1. 分层合成配置
  const config = composeProfileConfig(
    options.configInput ?? {
      profile: {
        name: 'default',
        version: '1.0.0',
        bundles: ['core'],
        settings: { model: 'deepseek-chat', maxTokens: 4096 },
      },
      bundles: [
        {
          name: 'core',
          version: '1.0.0',
          defaults: { logLevel: 'info', maxTokens: 2048 },
          plugins: [{ name: 'session-persistence', enabled: true }],
        },
      ],
    },
  )

  // 2. 初始化压缩代际会话存储
  const store = new ProductionSessionStore({
    baseDir: options.storageDir,
    batchWindowMs: options.batchWindowMs ?? 25,
  })

  // 3. 初始化同步折叠投影注册中心与头部缓存读取器
  const sessionProjections = new SessionProjectionRegistry()
  const projectionCache = new SessionProjectionCache(sessionProjections)

  // 4. 初始化 DeepSeek 线协议扩展体系
  const wireRegistry = new DeepSeekLlmApiExtensionRegistry()
  const packageInventory = new PluginPackageInventoryContributor()
  const sessionLogExtension = new SessionLogExtensionContributor()
  const replayStateGuard = new ReplayStateGuard()

  // 挂载为 MiniContext 标准服务，践行 Stage 1 万物皆插件 / 依赖注入哲学
  ctx.provide('config', config)
  ctx.provide('sessionStore', store)
  ctx.provide('sessionProjections', sessionProjections)
  ctx.provide('projectionCache', projectionCache)
  ctx.provide('wireRegistry', wireRegistry)
  ctx.provide('replayStateGuard', replayStateGuard)

  return {
    ctx,
    config,
    dumpConfig: () => dumpComposedConfig(config),
    store,
    sessionProjections,
    projectionCache,
    wireRegistry,
    packageInventory,
    sessionLogExtension,
    replayStateGuard,
  }
}
