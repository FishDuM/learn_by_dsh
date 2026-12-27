/**
 * 零内核改动全栈插件 2：设置卡片与会话格式迁移插件（`settings-migration-plugin`）。
 *
 * 演练扩展点：
 * - 在 `SettingsCardRegistry` 中注册类型化设置卡片（带默认值与写前校验）；
 * - 在 `MigrationRegistry` 中注册相邻版本迁移规则 `v2 -> v3`；
 * - 作用域销毁时自动注销设置卡片与迁移规则，无残留副作用。
 */

import type { Context, PluginDefinition } from '../../../core/src/index.ts'
import type { MigrationRegistry, SettingsCardRegistry } from '../platform.ts'

export const SETTINGS_MIGRATION_PLUGIN_NAME = 'settings-migration-plugin'
export const MIGRATION_CARD_ID = 'session-format-settings'

export type SessionFormatSettings = {
  targetSchemaVersion: number
  autoMigrateOnLoad: boolean
  tracePrefix: string
}

/**
 * 构造设置卡片 + `v2 -> v3` 会话迁移规则插件。
 */
export function createSettingsMigrationPlugin(
  initial?: Partial<SessionFormatSettings>,
): PluginDefinition {
  return {
    name: SETTINGS_MIGRATION_PLUGIN_NAME,
    inject: ['settingsCards', 'migrations'],
    apply(ctx: Context) {
      const settingsCards = ctx.get<SettingsCardRegistry>('settingsCards')!
      const migrations = ctx.get<MigrationRegistry>('migrations')!

      // 1. 注册类型化设置卡片
      const card = settingsCards.register<SessionFormatSettings>({
        id: MIGRATION_CARD_ID,
        title: '会话格式与迁移设置',
        description: '控制会话记录 v2 -> v3 自动升级与追踪标识前缀。',
        schema: {
          targetSchemaVersion: {
            defaultValue: 3,
            description: '目标会话 schema 版本',
            validate: (v) =>
              Number.isInteger(v) && v >= 2 && v <= 10
                ? undefined
                : '版本号必须为 2..10 之间的整数',
          },
          autoMigrateOnLoad: {
            defaultValue: true,
            description: '加载旧版本会话时是否自动升级',
          },
          tracePrefix: {
            defaultValue: 'dsh-v3',
            description: '迁移后写入的 traceId 前缀',
            validate: (v) =>
              typeof v === 'string' && v.trim().length > 0
                ? undefined
                : 'tracePrefix 不能为空',
          },
        },
        initial,
      })

      // 2. 注册 v2 -> v3 迁移规则
      const unregisterMigration = migrations.register({
        fromVersion: 2,
        toVersion: 3,
        name: 'v2-to-v3-trace-envelope',
        migrate: (record, seq) => {
          const prefix = card.registry.get('tracePrefix')
          const existingId = typeof record['id'] === 'string' ? record['id'] : `seq-${seq}`
          return {
            ...record,
            schemaVersion: 3,
            migratedFrom: 2,
            traceId: `${prefix}-${existingId}`,
          }
        },
      })

      // 卸载时清理设置卡片与迁移规则
      ctx.scope.onDispose(() => {
        unregisterMigration()
        card.unregister()
      })
    },
  }
}
