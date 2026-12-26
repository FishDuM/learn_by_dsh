/**
 * ============================================================================
 * Stage 11 · 端到端 Capstone 演示（Protocols & Multi-Surface）
 * ----------------------------------------------------------------------------
 * 一键串联展示本阶段所有核心能力，并在 `finally` 中释放所有服务器、定时器和子进程：
 * 1. 有状态 PTC 运行时（对象身份 `stateOwner` + `tool/ptc-dispatch` 审计轨迹）
 * 2. 真实 MCP Streamable HTTP（JSON & SSE 双响应帧）
 * 3. 真实 ACP NDJSON 子进程桥（`disposeAcpChild` 优雅退出）
 * 4. Vixie Cron 求值 + `ScheduleService` + HMAC-SHA256 GitHub Webhook
 * 5. Typert 类型化 RPC 网关 + 连接代次重连 + `SessionReadStateStore`
 * 6. `ui-slots` + 独立双视图 + Desktop IPC + `DshLauncher`
 * ============================================================================
 */

import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
  AcpSubprocessBridge,
} from './protocols-hub.ts'
import {
  nextCronTime,
  ScheduleService,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from './automation-triggers.ts'
import {
  TypertGateway,
  createRemoteClient,
  SessionReferenceManager,
  SessionReadStateStore,
} from './typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  DesktopHostIpcCoordinator,
  DshSdkClient,
  type RawSessionLogEntry,
} from './dsh-platform.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

async function main() {
  console.log('=== Stage 11 Capstone: dsh Protocols & Multi-Surface ===')

  // 1. 有状态 PTC
  const ptc = new StatefulPtcRuntime()
  const owner = { session: 'demo-owner' }
  try {
    await ptc.run('state.count = 10; return await callTool("add", { a: state.count, b: 5 })', {
      stateOwner: owner,
      programFormat: 'function-body',
      tools: {
        add: (input) => {
          const { a, b } = input as { a: number; b: number }
          return a + b
        },
      },
    })
    const res2 = await ptc.run('state.count += 1; return state.count', {
      stateOwner: owner,
      programFormat: 'scoped-repl',
    })
    console.log('[1/6] StatefulPtcRuntime:', { value: res2.value, auditCount: ptc.getAuditLog().length })
  } finally {
    ptc.release(owner)
  }

  // 2. MCP Streamable HTTP
  const mcpServer = new McpStreamableHttpServer()
  mcpServer.registerTool({
    name: 'echo',
    description: 'Echo message',
    handler: ({ text }) => ({ echoed: text }),
  })
  mcpServer.registerResource({
    uri: 'dsh://book/stage11',
    name: 'Stage 11 Summary',
    read: () => 'Protocols & Multi-Surface Capstone',
  })
  mcpServer.registerPrompt({
    name: 'review',
    description: 'Review prompt',
    render: ({ file }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Review ${file}` } }],
    }),
  })
  try {
    const { url } = await mcpServer.start(0)
    const mcpClient = new McpStreamableHttpClient(url)
    const toolRes = await mcpClient.callTool('echo', { text: 'hello-mcp' }, { preferSse: true })
    const resData = await mcpClient.readResource('dsh://book/stage11')
    console.log('[2/6] MCP Streamable HTTP:', {
      toolText: toolRes.content[0]?.text,
      resource: resData.contents[0]?.text,
    })
  } finally {
    await mcpServer.close()
  }

  // 3. ACP NDJSON 子进程桥
  const acpScript = path.resolve(__dirname, 'sample-acp-agent.ts')
  const acp = new AcpSubprocessBridge(acpScript)
  try {
    await acp.start()
    const init = await acp.request<{ agentInfo: { name: string } }>('initialize')
    const created = await acp.request<{ sessionId: string }>('session/new', { cwd: process.cwd() })
    const prompted = await acp.request<{ reply: string }>('session/prompt', {
      sessionId: created.sessionId,
      prompt: 'ping from capstone demo',
    })
    console.log('[3/6] ACP Subprocess:', { agent: init.agentInfo.name, reply: prompted.reply })
  } finally {
    await acp.dispose()
  }

  // 4. Vixie Cron + ScheduleService + GitHub Webhook
  const nextRun = nextCronTime('0 9 15 * 1', new Date('2026-01-01T00:00:00Z'), 'Asia/Shanghai')
  const schedule = new ScheduleService({ minDeliveryIntervalMs: 1000 })
  schedule.create({
    name: 'daily-digest',
    timing: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
    target: 'session',
    targetSessionId: 's-main',
  })
  const webhookRuntime = new WebhookRuntime()
  const receivedEvents: string[] = []
  const disposeRule = webhookRuntime.register({
    id: 'gh-push',
    provider: 'github',
    event: 'push',
    handler: (delivery) => {
      receivedEvents.push(`${delivery.provider}:${delivery.event}`)
    },
  })
  const ghAdapter = new GitHubWebhookAdapter({ secret: 'demo-secret', runtime: webhookRuntime })
  try {
    const { url } = await ghAdapter.start(0)
    const body = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }))
    const sig = `sha256=${crypto.createHmac('sha256', 'demo-secret').update(body).digest('hex')}`
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': sig,
      },
      body,
    })
    await new Promise((r) => setTimeout(r, 30))
    console.log('[4/6] Automation:', {
      nextCronIso: nextRun.toISOString(),
      scheduleCount: schedule.list().length,
      webhookStatus: resp.status,
      receivedEvents,
    })
  } finally {
    await disposeRule()
    await ghAdapter.close()
    schedule.dispose()
  }

  // 5. Typert Gateway + SessionReference + ReadState
  const gateway = new TypertGateway()
  gateway.registry.registerInvocation({
    name: 'math.double',
    mode: 'unary',
    validateArgs: (v): v is { n: number } =>
      typeof v === 'object' && v !== null && typeof (v as { n?: unknown }).n === 'number',
    handler: ({ n }) => n * 2,
  })
  const client = createRemoteClient(gateway)
  const stream = client.openStream<string>('session.output')
  const doubled = await client.invoke<{ n: number }, number>('math.double', { n: 21 })
  client.reconnect()
  const refs = new SessionReferenceManager()
  const releaseRef = refs.acquire('s-demo')
  releaseRef()
  const readState = new SessionReadStateStore()
  readState.recordTurnCompleted('s-demo', 3)
  console.log('[5/6] Typert & State:', {
    doubled,
    generationAfterReconnect: client.generation,
    reopenedStreamCount: client.reopenedStreams.length,
    evicted: refs.evictIdle(),
    unread: readState.isUnread('s-demo'),
  })
  stream.close()
  client.dispose()

  // 6. Slots + Dual Views + Desktop IPC + SDK
  const slots = new SlotRegistry()
  slots.declareSlot({ slotId: 'header.action', ownerPlugin: 'core', cardinality: 'multiple', scope: 'global' })
  slots.contribute({ id: 'a', slotId: 'header.action', ownerPlugin: 'p1', priority: 10, value: 'Settings' })
  const entries: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: 'Hi', timestamp: 1 },
    { id: '2', type: 'tool_call', toolName: 'ls', input: {}, durationMs: 12, timestamp: 2 },
    { id: '3', type: 'assistant', text: 'Done', timestamp: 3 },
  ]
  const desktop = new DesktopHostIpcCoordinator()
  const sdk = new DshSdkClient({ profile: 'sdk-minimal' })
  try {
    const boot = await desktop.boot()
    const cfg = sdk.connect()
    console.log('[6/6] Multi-Surface:', {
      slotCount: slots.resolve('header.action').length,
      chatBubbles: buildChatView(entries).messageCount,
      trajectorySteps: buildTrajectoryView(entries).steps.length,
      desktopPort: boot.port,
      sdkProfile: cfg.profile,
    })
  } finally {
    await sdk.dispose()
    await desktop.shutdown()
  }

  console.log('=== Stage 11 Capstone Demo Finished Cleanly ===')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
