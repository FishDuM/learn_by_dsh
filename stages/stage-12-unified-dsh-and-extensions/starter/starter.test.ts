/**
 * 阶段 12 练习 TDD 测试套件（共 6 项，运行 `pnpm test:starter` 按红->绿节奏逐个通关）
 */

import { describe, expect, it } from 'vitest'
import { createStarterCodeReviewPlugin } from './custom-plugin.ts'
import { createStarterUnifiedDsh } from './unified-runtime.ts'

describe('Stage 12 Starter · 统一运行时与全栈插件 TDD', () => {
  it('1. 应能启动统一 MiniContext 宿主并列出核心服务', async () => {
    const dsh = await createStarterUnifiedDsh({ profile: 'web' })
    try {
      expect(dsh.ctx.listServices().length).toBeGreaterThanOrEqual(5)
    } finally {
      await dsh.dispose()
    }
  })

  it('2. dumpConfig() 应返回包含 profile 与 patch 层的 JSON 配置', async () => {
    const dsh = await createStarterUnifiedDsh({
      profile: 'sdk-minimal',
      patchYaml: 'settings:\n  model: deepseek-reasoner\n',
    })
    try {
      const cfg = JSON.parse(dsh.dumpConfig()) as { profile: string }
      expect(cfg.profile).toBe('sdk-minimal')
    } finally {
      await dsh.dispose()
    }
  })

  it('3. runPrompt() 应完成工具调用、gzip 落盘并更新 unreadCount', async () => {
    const dsh = await createStarterUnifiedDsh({ profile: 'cli' })
    try {
      const res = await dsh.runPrompt('运行 ts 诊断')
      expect(res.reply.length).toBeGreaterThan(0)
      expect(res.persistedPath.endsWith('.gz')).toBe(true)
      expect(res.unreadCount).toBe(1)
    } finally {
      await dsh.dispose()
    }
  })

  it('4. useExtension() 应能零内核修改挂载自定义插件', async () => {
    const dsh = await createStarterUnifiedDsh({ profile: 'web' })
    try {
      const disposePlugin = dsh.useExtension(createStarterCodeReviewPlugin())
      expect(typeof disposePlugin).toBe('function')
      disposePlugin()
    } finally {
      await dsh.dispose()
    }
  })

  it('5. 插件应能注册并响应 /review 斜杠命令', async () => {
    const dsh = await createStarterUnifiedDsh({ profile: 'web' })
    try {
      dsh.useExtension(createStarterCodeReviewPlugin())
      const res = await dsh.executeSlashCommand('/review src/index.ts')
      expect(res.handled).toBe(true)
    } finally {
      await dsh.dispose()
    }
  })

  it('6. 重复调用 dispose() 应保持幂等且不抛出异常', async () => {
    const dsh = await createStarterUnifiedDsh({ profile: 'cli' })
    await dsh.dispose()
    await dsh.dispose()
    expect(dsh.ctx.disposed).toBe(true)
  })
})
