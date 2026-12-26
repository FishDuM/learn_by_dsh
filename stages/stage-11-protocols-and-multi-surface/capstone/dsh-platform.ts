/**
 * ============================================================================
 * Stage 11 · dsh 多端平台与统一启动器
 * ----------------------------------------------------------------------------
 * 本模块完成 12 阶段 `dsh` 工程书的最终端到端拼装：
 * 1. `SlotRegistry` (`ui-slots`)：声明归属权、基数约束（`single` / `multiple`）、
 *    作用域隔离与优先级排序。
 * 2. 独立的 `buildChatView(entries)` (`ui-chat`) 与 `buildTrajectoryView(entries)`
 *    (`ui-trajectory`)：两者消费同一份原始日志，但**绝不共享最终显示模型**。
 * 3. `DesktopHostIpcCoordinator`：模拟 Electron Node IPC 消息生命周期
 *    (`boot-inject` -> `ready` -> 临时端口 `0` -> `fatal` -> `shutdown` 排空)
 *    与隔离的桌面 Profile 目录。
 * 4. `DshLauncher` & `DshSdkClient`：统一支持 `web | cli | desktop | sdk | sdk-minimal`
 *    五种 Profile、分层 `--patch`、`--dump-config`，并内嵌支持 Chat / Trajectory
 *    双视图切换与实时未读角标的 HTML Web Studio。
 * ============================================================================
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { SessionReadStateStore } from './typert-gateway.ts'

// ============================================================================
// 一、ui-slots 插件化插槽注册表
// ============================================================================

export type SlotCardinality = 'single' | 'multiple'

export interface SlotDeclaration {
  slotId: string
  ownerPlugin: string
  cardinality: SlotCardinality
  scope: string
  description?: string
}

export interface SlotContribution<T = unknown> {
  id: string
  slotId: string
  ownerPlugin: string
  scope: string
  priority: number
  order: number
  value: T
}

/**
 * UI 插槽注册表（`ui-slots`）
 *
 * - 支持声明归属权：插件只能卸载自己拥有的插槽与贡献；
 * - 强制基数约束：`single` 插槽自动保留最高优先级条目；
 * - 按 `scope` 过滤并按 `priority` 降序（同优先级按注册顺序）排序。
 */
export class SlotRegistry {
  private readonly declarations = new Map<string, SlotDeclaration>()
  private readonly contributions = new Map<string, SlotContribution[]>()
  private seq = 0

  declareSlot(decl: SlotDeclaration): () => void {
    const existing = this.declarations.get(decl.slotId)
    if (existing && existing.ownerPlugin !== decl.ownerPlugin) {
      throw new Error(
        `Slot "${decl.slotId}" is already declared by plugin "${existing.ownerPlugin}"`,
      )
    }
    this.declarations.set(decl.slotId, { ...decl })
    return () => {
      if (this.declarations.get(decl.slotId)?.ownerPlugin === decl.ownerPlugin) {
        this.declarations.delete(decl.slotId)
        this.contributions.delete(decl.slotId)
      }
    }
  }

  contribute<T>(input: {
    id: string
    slotId: string
    ownerPlugin: string
    scope?: string
    priority?: number
    value: T
  }): () => void {
    const decl = this.declarations.get(input.slotId)
    if (!decl) {
      throw new Error(`Slot "${input.slotId}" is not declared`)
    }

    const entry: SlotContribution<T> = {
      id: input.id,
      slotId: input.slotId,
      ownerPlugin: input.ownerPlugin,
      scope: input.scope ?? decl.scope,
      priority: input.priority ?? 0,
      order: ++this.seq,
      value: input.value,
    }

    const list = this.contributions.get(input.slotId) ?? []
    list.push(entry)
    this.contributions.set(input.slotId, list)

    return () => {
      const current = this.contributions.get(input.slotId)
      if (!current) return
      const idx = current.findIndex((item) => item.id === entry.id && item.ownerPlugin === entry.ownerPlugin)
      if (idx >= 0) current.splice(idx, 1)
    }
  }

  /** 解析指定插槽在特定作用域下的有序贡献列表 */
  resolve<T = unknown>(slotId: string, scope?: string): SlotContribution<T>[] {
    const decl = this.declarations.get(slotId)
    if (!decl) return []
    const list = this.contributions.get(slotId) ?? []
    const filtered = scope ? list.filter((item) => item.scope === scope) : list.slice()

    filtered.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority
      return a.order - b.order
    })

    if (decl.cardinality === 'single') {
      return filtered.slice(0, 1) as SlotContribution<T>[]
    }
    return filtered as SlotContribution<T>[]
  }

  /** 卸载某个插件拥有的全部插槽声明与贡献 */
  disposeOwner(ownerPlugin: string): void {
    for (const [slotId, decl] of this.declarations) {
      if (decl.ownerPlugin === ownerPlugin) {
        this.declarations.delete(slotId)
        this.contributions.delete(slotId)
      }
    }
    for (const [slotId, list] of this.contributions) {
      this.contributions.set(
        slotId,
        list.filter((item) => item.ownerPlugin !== ownerPlugin),
      )
    }
  }
}

// ============================================================================
// 二、独立的 ui-chat 与 ui-trajectory 双视图构建器
// ============================================================================

/** 原始会话日志条目（两个视图的唯一共同输入） */
export interface RawSessionLogEntry {
  id: string
  type: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'system'
  text?: string
  toolName?: string
  input?: unknown
  output?: unknown
  durationMs?: number
  timestamp: number
}

/** `ui-chat` 专属气泡模型（面向终端用户对话体验） */
export interface ChatBubble {
  bubbleId: string
  role: 'user' | 'assistant'
  content: string
  toolSummary?: string[]
  timestamp: number
}

export interface ChatViewModel {
  surface: 'ui-chat'
  bubbles: ChatBubble[]
  messageCount: number
}

/** `ui-trajectory` 专属轨迹步骤模型（面向工程排障与审计） */
export interface TrajectoryStep {
  stepId: string
  index: number
  kind: 'prompt' | 'response' | 'tool-span' | 'system-note'
  label: string
  durationMs: number
  detail: unknown
  timestamp: number
}

export interface TrajectoryViewModel {
  surface: 'ui-trajectory'
  steps: TrajectoryStep[]
  totalToolCalls: number
  totalDurationMs: number
}

/**
 * 构建 `ui-chat` 视图模型（独立纯函数，不与 Trajectory 共享任何显示对象）
 */
export function buildChatView(entries: RawSessionLogEntry[]): ChatViewModel {
  const bubbles: ChatBubble[] = []
  let pendingTools: string[] = []

  for (const entry of entries) {
    if (entry.type === 'tool_call') {
      pendingTools.push(entry.toolName ?? 'unknown')
      continue
    }
    if (entry.type === 'tool_result' || entry.type === 'system') {
      continue
    }
    if (entry.type === 'user') {
      bubbles.push({
        bubbleId: `chat-${entry.id}`,
        role: 'user',
        content: entry.text ?? '',
        timestamp: entry.timestamp,
      })
      continue
    }
    if (entry.type === 'assistant') {
      const bubble: ChatBubble = {
        bubbleId: `chat-${entry.id}`,
        role: 'assistant',
        content: entry.text ?? '',
        timestamp: entry.timestamp,
      }
      if (pendingTools.length > 0) {
        bubble.toolSummary = pendingTools
        pendingTools = []
      }
      bubbles.push(bubble)
    }
  }

  return {
    surface: 'ui-chat',
    bubbles,
    messageCount: bubbles.length,
  }
}

/**
 * 构建 `ui-trajectory` 视图模型（独立纯函数，不与 Chat 共享任何显示对象）
 */
export function buildTrajectoryView(entries: RawSessionLogEntry[]): TrajectoryViewModel {
  const steps: TrajectoryStep[] = []
  let totalToolCalls = 0
  let totalDurationMs = 0

  entries.forEach((entry, idx) => {
    const duration = entry.durationMs ?? 0
    totalDurationMs += duration

    if (entry.type === 'tool_call') {
      totalToolCalls += 1
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'tool-span',
        label: `call:${entry.toolName ?? 'unknown'}`,
        durationMs: duration,
        detail: entry.input,
        timestamp: entry.timestamp,
      })
      return
    }
    if (entry.type === 'tool_result') {
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'tool-span',
        label: `result:${entry.toolName ?? 'unknown'}`,
        durationMs: duration,
        detail: entry.output,
        timestamp: entry.timestamp,
      })
      return
    }
    if (entry.type === 'system') {
      steps.push({
        stepId: `traj-${entry.id}`,
        index: idx,
        kind: 'system-note',
        label: 'system',
        durationMs: duration,
        detail: entry.text,
        timestamp: entry.timestamp,
      })
      return
    }

    steps.push({
      stepId: `traj-${entry.id}`,
      index: idx,
      kind: entry.type === 'user' ? 'prompt' : 'response',
      label: entry.type,
      durationMs: duration,
      detail: entry.text,
      timestamp: entry.timestamp,
    })
  })

  return {
    surface: 'ui-trajectory',
    steps,
    totalToolCalls,
    totalDurationMs,
  }
}

// ============================================================================
// 三、DesktopHostIpcCoordinator（模拟 Electron Node IPC）
// ============================================================================

export type DesktopIpcMessage =
  | { type: 'boot-inject'; profileDir: string; port: number; env: Record<string, string> }
  | { type: 'ready'; port: number; url: string; pid: number }
  | { type: 'fatal'; message: string }
  | { type: 'shutdown'; reason: string }

/**
 * 桌面端宿主 IPC 协调器
 *
 * 模拟 Electron 主进程与内嵌 Node Host 之间的消息握手：
 * - 分配隔离的桌面 Profile 目录；
 * - 使用临时端口 `0` 启动本地服务；
 * - 支持 `boot-inject` -> `ready`、`fatal` 上报与 `shutdown` 优雅排空。
 */
export class DesktopHostIpcCoordinator extends EventEmitter {
  readonly profileDir: string
  readonly messages: DesktopIpcMessage[] = []
  private state: 'idle' | 'booting' | 'ready' | 'fatal' | 'stopped' = 'idle'
  private server: http.Server | null = null
  private port = 0

  constructor(baseDir = os.tmpdir()) {
    super()
    this.profileDir = path.join(baseDir, `dsh-desktop-profile-${process.pid}-${Date.now()}`)
  }

  get currentState() {
    return this.state
  }

  get boundPort() {
    return this.port
  }

  private record(msg: DesktopIpcMessage): void {
    this.messages.push(msg)
    this.emit(msg.type, msg)
  }

  /** 发送 `boot-inject` 并拉起临时端口 `0` 的本地 Host */
  async boot(env: Record<string, string> = {}): Promise<{ port: number; url: string; profileDir: string }> {
    if (this.state === 'ready' && this.server) {
      return {
        port: this.port,
        url: `http://127.0.0.1:${this.port}`,
        profileDir: this.profileDir,
      }
    }

    this.state = 'booting'
    fs.mkdirSync(this.profileDir, { recursive: true })
    this.record({
      type: 'boot-inject',
      profileDir: this.profileDir,
      port: 0,
      env,
    })

    const server = http.createServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, surface: 'desktop-host', profileDir: this.profileDir }))
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })

    const addr = server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    const url = `http://127.0.0.1:${this.port}`
    this.state = 'ready'
    this.record({ type: 'ready', port: this.port, url, pid: process.pid })

    return { port: this.port, url, profileDir: this.profileDir }
  }

  /** 上报致命错误并转入 fatal 状态 */
  reportFatal(message: string): void {
    this.state = 'fatal'
    this.record({ type: 'fatal', message })
  }

  /** 执行 shutdown 排空并清理监听端口与隔离 Profile 目录 */
  async shutdown(reason = 'user-exit'): Promise<void> {
    if (this.state === 'stopped') return
    this.record({ type: 'shutdown', reason })

    if (this.server) {
      const srv = this.server
      this.server = null
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }

    this.state = 'stopped'
    fs.rmSync(this.profileDir, { recursive: true, force: true })
  }
}

// ============================================================================
// 四、DshLauncher（统一多 Profile 启动器）与 DshSdkClient
// ============================================================================

export type DshProfileName = 'web' | 'cli' | 'desktop' | 'sdk' | 'sdk-minimal'

export interface DshResolvedConfig {
  profile: DshProfileName
  version: string
  model: string
  surfaces: {
    web: boolean
    cli: boolean
    desktop: boolean
    sdk: boolean
  }
  features: {
    statefulPtc: boolean
    mcpHttp: boolean
    acpBridge: boolean
    schedule: boolean
    webhook: boolean
    typertGateway: boolean
    uiSlots: boolean
  }
  server: {
    host: string
    port: number
  }
  patchesApplied: string[]
}

const BASE_CONFIGS: Record<DshProfileName, DshResolvedConfig> = {
  web: {
    profile: 'web',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: true, cli: false, desktop: false, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: true,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  cli: {
    profile: 'cli',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: true, desktop: false, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: false,
      webhook: false,
      typertGateway: false,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  desktop: {
    profile: 'desktop',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: true, cli: false, desktop: true, sdk: false },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: true,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  sdk: {
    profile: 'sdk',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: false, desktop: false, sdk: true },
    features: {
      statefulPtc: true,
      mcpHttp: true,
      acpBridge: true,
      schedule: true,
      webhook: true,
      typertGateway: true,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
  'sdk-minimal': {
    profile: 'sdk-minimal',
    version: '1.0.0',
    model: 'deepseek-chat',
    surfaces: { web: false, cli: false, desktop: false, sdk: true },
    features: {
      statefulPtc: false,
      mcpHttp: false,
      acpBridge: false,
      schedule: false,
      webhook: false,
      typertGateway: true,
      uiSlots: false,
    },
    server: { host: '127.0.0.1', port: 0 },
    patchesApplied: [],
  },
}

/** 简单的递归深合并，用于分层 `--patch` 配置覆盖 */
function deepMerge<T extends Record<string, unknown>>(target: T, source: Record<string, unknown>): T {
  const output: Record<string, unknown> = { ...target }
  for (const [key, val] of Object.entries(source)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      output[key] &&
      typeof output[key] === 'object' &&
      !Array.isArray(output[key])
    ) {
      output[key] = deepMerge(
        output[key] as Record<string, unknown>,
        val as Record<string, unknown>,
      )
    } else {
      output[key] = val
    }
  }
  return output as T
}

/** 渲染内嵌的 HTML Web Studio（含 Chat / Trajectory 双视图切换与未读角标） */
function renderWebStudioHtml(
  config: DshResolvedConfig,
  chatView: ChatViewModel,
  trajectoryView: TrajectoryViewModel,
  unreadCount: number,
): string {
  const chatJson = JSON.stringify(chatView.bubbles, null, 2)
  const trajJson = JSON.stringify(trajectoryView.steps, null, 2)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>dsh Web Studio (${config.profile})</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 24px; background: #0f172a; color: #e2e8f0; }
    header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
    button { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; padding: 6px 14px; border-radius: 6px; cursor: pointer; }
    button.active { background: #2563eb; border-color: #3b82f6; }
    .badge { background: #ef4444; color: #fff; font-size: 12px; padding: 2px 8px; border-radius: 999px; }
    pre { background: #1e293b; padding: 16px; border-radius: 8px; overflow: auto; }
  </style>
</head>
<body>
  <header>
    <h1>dsh Web Studio</h1>
    <span id="unread-badge" class="badge">未读 ${unreadCount}</span>
    <button id="btn-chat" class="active" onclick="show('chat')">ui-chat</button>
    <button id="btn-traj" onclick="show('trajectory')">ui-trajectory</button>
  </header>
  <pre id="panel-chat">${chatJson}</pre>
  <pre id="panel-traj" style="display:none">${trajJson}</pre>
  <script>
    function show(mode) {
      document.getElementById('panel-chat').style.display = mode === 'chat' ? 'block' : 'none';
      document.getElementById('panel-traj').style.display = mode === 'trajectory' ? 'block' : 'none';
      document.getElementById('btn-chat').className = mode === 'chat' ? 'active' : '';
      document.getElementById('btn-traj').className = mode === 'trajectory' ? 'active' : '';
    }
  </script>
</body>
</html>`
}

export interface DshLauncherOptions {
  profile: DshProfileName
  patches?: Array<Record<string, unknown>>
  patchLabels?: string[]
}

/**
 * 统一 `dsh` 启动器
 */
export class DshLauncher {
  readonly config: DshResolvedConfig
  readonly readStateStore = new SessionReadStateStore()
  readonly slots = new SlotRegistry()
  private webServer: http.Server | null = null
  private sampleEntries: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: '检查 Stage 11 构建状态', timestamp: Date.now() - 3000 },
    { id: '2', type: 'tool_call', toolName: 'run_typecheck', input: { strict: true }, durationMs: 120, timestamp: Date.now() - 2500 },
    { id: '3', type: 'tool_result', toolName: 'run_typecheck', output: { ok: true }, durationMs: 20, timestamp: Date.now() - 2300 },
    { id: '4', type: 'assistant', text: '类型检查全部通过。', timestamp: Date.now() - 2000 },
  ]

  constructor(options: DshLauncherOptions) {
    const base = BASE_CONFIGS[options.profile]
    if (!base) {
      throw new Error(`Unknown dsh profile: ${String(options.profile)}`)
    }
    let merged: DshResolvedConfig = structuredClone(base)
    const labels = options.patchLabels ?? []
    for (let i = 0; i < (options.patches ?? []).length; i++) {
      merged = deepMerge(
        merged as unknown as Record<string, unknown>,
        options.patches![i]!,
      ) as unknown as DshResolvedConfig
      merged.patchesApplied.push(labels[i] ?? `patch-${i + 1}`)
    }
    this.config = merged
  }

  /** 返回规范化的 `--dump-config` 快照 */
  dumpConfig(): DshResolvedConfig {
    return structuredClone(this.config)
  }

  /** 启动内嵌 Web Studio HTTP 服务 */
  async startWebServer(port = this.config.server.port, host = this.config.server.host): Promise<{ url: string; port: number }> {
    if (this.webServer) {
      const addr = this.webServer.address()
      const currentPort = typeof addr === 'object' && addr ? addr.port : port
      return { url: `http://${host}:${currentPort}`, port: currentPort }
    }

    const server = http.createServer((req, res) => {
      const pathname = (req.url ?? '/').split('?')[0]
      if (pathname === '/api/config') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(this.dumpConfig(), null, 2))
        return
      }
      if (pathname === '/api/views') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            chat: buildChatView(this.sampleEntries),
            trajectory: buildTrajectoryView(this.sampleEntries),
          }),
        )
        return
      }

      const unreadCount = this.readStateStore.isUnread('default') ? 1 : 0
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(
        renderWebStudioHtml(
          this.config,
          buildChatView(this.sampleEntries),
          buildTrajectoryView(this.sampleEntries),
          unreadCount,
        ),
      )
    })

    this.webServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })

    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    return { url: `http://${host}:${boundPort}`, port: boundPort }
  }

  /** 优雅关闭内嵌 Web 服务 */
  async dispose(): Promise<void> {
    if (!this.webServer) return
    const srv = this.webServer
    this.webServer = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

/**
 * 面向嵌入式 TypeScript 应用的 SDK 客户端
 */
export class DshSdkClient {
  private readonly launcher: DshLauncher
  private connected = false

  constructor(options: { profile?: DshProfileName; patches?: Array<Record<string, unknown>> } = {}) {
    this.launcher = new DshLauncher({
      profile: options.profile ?? 'sdk',
      patches: options.patches,
    })
  }

  get isConnected(): boolean {
    return this.connected
  }

  connect(): DshResolvedConfig {
    this.connected = true
    return this.launcher.dumpConfig()
  }

  getConfig(): DshResolvedConfig {
    return this.launcher.dumpConfig()
  }

  buildViews(entries: RawSessionLogEntry[]): { chat: ChatViewModel; trajectory: TrajectoryViewModel } {
    return {
      chat: buildChatView(entries),
      trajectory: buildTrajectoryView(entries),
    }
  }

  async dispose(): Promise<void> {
    this.connected = false
    await this.launcher.dispose()
  }
}
