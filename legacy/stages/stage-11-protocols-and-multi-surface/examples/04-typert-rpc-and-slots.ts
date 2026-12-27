/**
 * 示例 04：Typert RPC 网关、连接代次重连与 ui-slots 独立双视图
 *
 * 演示要点：
 * 1. `TypertRegistry` 卸载 resolver 后仍保留 lookup wire 声明；
 * 2. 客户端重连自增连接代次并自动重开未关闭的逻辑流；
 * 3. `ui-slots` 优先级排序，以及 `buildChatView` 与 `buildTrajectoryView` 共享原始日志但不共享显示模型。
 */

import {
  TypertGateway,
  createRemoteClient,
  SessionReadStateStore,
} from '../capstone/typert-gateway.ts'
import {
  SlotRegistry,
  buildChatView,
  buildTrajectoryView,
  type RawSessionLogEntry,
} from '../capstone/dsh-platform.ts'

async function main() {
  const gateway = new TypertGateway()
  gateway.registry.declareLookup({ name: 'workspace', wireKey: 'ws_id' })
  const unload = gateway.registry.registerResolver('workspace', () => ({ id: 'ws-01' }))
  unload()
  console.log('卸载 resolver 后声明仍存在:', gateway.registry.hasDeclaration('workspace'))

  gateway.registry.registerInvocation({
    name: 'ping',
    mode: 'unary',
    validateArgs: (v): v is { text: string } =>
      typeof v === 'object' && v !== null && typeof (v as { text?: unknown }).text === 'string',
    handler: ({ text }) => `pong:${text}`,
  })

  const client = createRemoteClient(gateway)
  const stream = client.openStream<string>('session.events')
  console.log('RPC 结果:', await client.invoke<{ text: string }, string>('ping', { text: 'dsh' }))
  client.reconnect()
  console.log('重连后代次:', client.generation, '已重开逻辑流:', client.reopenedStreams)
  stream.close()
  client.dispose()

  const readState = new SessionReadStateStore()
  const unsub = readState.follow((frame) => console.log('[read-state]', frame))
  readState.recordTurnCompleted('s-1', 1)
  readState.mark('s-1', 'read')
  unsub()

  const slots = new SlotRegistry()
  slots.declareSlot({ slotId: 'sidebar.item', ownerPlugin: 'core', cardinality: 'multiple', scope: 'global' })
  slots.contribute({ id: 'a', slotId: 'sidebar.item', ownerPlugin: 'p1', priority: 1, value: 'Low' })
  slots.contribute({ id: 'b', slotId: 'sidebar.item', ownerPlugin: 'p2', priority: 100, value: 'High' })
  console.log('Slots 解析顺序:', slots.resolve('sidebar.item').map((s) => s.value))

  const logs: RawSessionLogEntry[] = [
    { id: '1', type: 'user', text: '跑一下测试', timestamp: 1 },
    { id: '2', type: 'tool_call', toolName: 'vitest', input: {}, durationMs: 200, timestamp: 2 },
    { id: '3', type: 'assistant', text: '全部通过！', timestamp: 3 },
  ]
  console.log('ui-chat 气泡数:', buildChatView(logs).messageCount)
  console.log('ui-trajectory 步骤数:', buildTrajectoryView(logs).steps.length)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
