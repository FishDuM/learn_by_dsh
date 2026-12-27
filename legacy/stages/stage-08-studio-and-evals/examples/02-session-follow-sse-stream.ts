/**
 * 示例 8-2：Session-Follow 推流协议（baseline + 持久 event + 瞬态 live-chunk + afterSeq 补帧）
 *
 * 运行：pnpm stage8:ex2
 *
 * 实验目标与预期输出：
 * 1. 首次订阅后发送一句“你好”，统计收到的各类型 `FollowFrame` 数量，直观验证
 *    “少量持久 `event` + 大量高频瞬态 `live-chunk` + 1 次 `baseline` + 1 次 `live-end`”的双通道分离；
 * 2. 模拟断线重连并携带 `afterSeq = 1`，验证系统先发权威 `baseline` 再精确重放 `seq > 1` 的持久事件，不丢不重。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createMiniDshStudio } from '../capstone/studio-host.ts'

async function main(): Promise<void> {
  // 1. 准备隔离临时目录与 web 形态的 StudioHost（自动审批便于无人值守运行）。
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ex2-'))
  const host = await createMiniDshStudio({ workspaceRoot: sandbox, profile: 'web', autoApprove: true })
  try {
    // 2. 创建演示会话并建立首次 Follow 订阅，按 frame.type 累计帧数量。
    const handle = await host.createSession('follow-demo')
    const seenTypes: Record<string, number> = {}
    const unsub = host.subscribeFollow(handle.agent.id, (frame) => {
      seenTypes[frame.type] = (seenTypes[frame.type] ?? 0) + 1
    })

    // 3. 发送普通问候并等待整轮生成结束，随后立即退订结束首次观察窗口。
    host.sendPrompt(handle.agent.id, '你好')
    await handle.agent.whenIdle()
    unsub()

    // 观察重点：live-chunk 数量远多于持久 event，但均未写入 Session 事件日志。
    console.log('1. 首次订阅收到的帧类型统计:', seenTypes)

    // 4. 模拟客户端最后已确认 seq=1 后断线重连：传入 afterSeq=1，收集重放出的持久事件 seq。
    const replayEvents: number[] = []
    const unsub2 = host.subscribeFollow(
      handle.agent.id,
      (frame) => {
        if (frame.type === 'event') replayEvents.push(frame.event.seq)
      },
      1,
    )
    unsub2()
    // 观察重点：输出应严格只包含 seq > 1 的连续递增序号（如 [2, 3, 4, 5, 6, 7]）。
    console.log('2. 断线重连（afterSeq=1）精准补齐的新事件 seq:', replayEvents)
  } finally {
    // 5. 回收宿主资源并删除临时工作区。
    await host.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
