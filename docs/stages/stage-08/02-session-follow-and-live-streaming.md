# 8.2 `Session-Follow` 实时推流协议：持久事件、瞬态帧与断线无损追帧

> **本讲目标**：彻底解决实时 AI Web 应用中最棘手的“双源同步难题”！这一讲我们将对照 `deepseek-harness` 官方 `docs/subsystems/web-client.zh.md`，从第一性原理拆解 **为什么不能把每个 token 都写进持久 Session 日志、为什么必须区分 `baseline` / `event` / `live-chunk` / `approval-changed` 四种帧，以及如何用 `afterSeq` 实现毫秒级断线无损追帧**。
>
> **配套实验**：`pnpm stage8:ex2`

---

## 1. 痛点引入：做实时流式 Web UI 最容易踩的两个极端

当你在浏览器里渲染一个正在打字思考的 AI Agent 时，新手最常写出两种糟糕方案：

1. **极端 A（每个 token 都落盘进 Session）**：一次 2,000 字回复产生 1,500 条 `token/delta` 事件写入 JSONL——磁盘暴涨 100 倍、回放慢如蜗牛、数据库瞬间被打爆！
2. **极端 B（只推流不持久）**：用户聊到一半不小心刷新了页面（或者地铁里断了 2 秒网），屏幕瞬间清空一片空白，再也看不到刚才发生了什么！

**`deepseek-harness` 的黄金分割解法是：`Session-Follow` 双通道协议！**

```text
订阅建立: GET /api/sessions/:id/follow?afterSeq=N
   │
   ├── ① 首帧 baseline        → 完整权威快照（解决刷新 / 新开标签页 / 初始同步）
   ├── ② 持久帧 event          → 仅在 turn/step/user/assistant/tool/compaction 落盘时推送（携带严格递增 seq！）
   ├── ③ 瞬态帧 live-chunk     → 高频低延迟转发 reasoning/text 增量，不写入持久日志，生成完毕立刻清草稿！
   └── ④ 控制帧 approval-changed → 瞬态挂起审批列表变更（允许/拒绝按钮实时弹入与消失）
```

---

## 2. 第一性原理：`afterSeq` 游标与断线重连追帧

看看 `StudioHost.subscribeFollow(sessionId, listener, afterSeq)` 中那段简洁却无比可靠的代码：

```ts
if (afterSeq !== undefined && agent) {
  // 1. 断线重连补帧模式：先推权威 baseline 快照，原子校正客户端视图状态。
  listener({ type: 'baseline', snapshot: snap })
  // 2. 再按序重放所有严格大于 afterSeq 的持久事件，实现不丢不重追帧。
  for (const ev of agent.session.events()) {
    if (ev.seq > afterSeq) {
      listener({ type: 'event', event: ev, snapshot: snap })
    }
  }
} else {
  // 首次订阅：直接推送当前权威 baseline 快照即可。
  listener({ type: 'baseline', snapshot: snap })
}
```

**让我们推演一次真实的“断网 3 秒再重连”：**
1. 用户端最后收到的持久事件是 `seq = 1`，此时手机进电梯断网；
2. 电梯里 3 秒内，服务端继续完成了模型调用，追加了 `seq = 2, 3, 4, 5, 6, 7`；
3. 出电梯后前端携带 `?afterSeq=1` 重新发起 SSE 连接；
4. 服务端先发 `baseline` 原子校正整体状态，再按序重放 **`[2, 3, 4, 5, 6, 7]`**——**一条不丢、一条不重！**

---

## 3. SSE 服务端的生命周期细节：防 Socket 泄漏与僵尸订阅

写 Node.js 原生 SSE 服务器（`studio-server.ts`）时，有 3 个极易忽略的生产细节：

1. **必须显式调用 `res.flushHeaders()`**：否则某些反向代理或浏览器客户端在收到第一段 `data:` 之前会一直干等响应头；
2. **必须在 `req.on('close', ...)` 中注销 `unsubscribe()` 与 `activeSseResponses.delete(res)`**：否则每刷新一次浏览器，内存里就永久多留一个幽灵监听器，几小时后 OOM；
3. **优雅关机必须主动 `sseRes.end()`**：因为 SSE 是永不自动关闭的长连接，如果 `server.close()` 前不先结束 `activeSseResponses`，Node.js 进程和自动化测试就会永远挂在那里退不出来！

---

## 4. 为什么瞬态 `live-chunk` 的草稿清理放在 `live-end`？

在 `StudioHost` 构造函数里：
- 收到 `agent/assistant-stream` 的 `chunk` 帧 → 追加进 `this.liveDrafts.get(agent.id)` 并广播 `live-chunk`；
- 收到 `end` 帧 → **立刻 `this.liveDrafts.delete(agent.id)`** 并广播 `live-end`！

**为什么要这么严格？** 因为 `end` 帧触发时，完整消息（或带 `interrupted: true` 的前缀）已经写入持久 `Session` 日志并作为 `event` 帧推给了前端！如果不及时删除 `liveDraft`，下一次 `projectFromSession()` 就会在屏幕底部把同一段话**渲染两遍**！

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`studio-host.ts`） |
| :--- | :--- | :--- |
| 每个流式字符都调用 `session.append()` | JSONL 日志膨胀百倍，严重拖慢 `deriveMessages()` | 仅结算后写 `assistant/message`，过程走瞬态 `live-chunk` |
| 客户端断线重连后只订阅未来新事件 | 断网期间产生的工具结果与回复永久丢失 | 支持 `?afterSeq=N` + Opening `baseline` 快照原子对齐 |
| 服务器关闭时忘记结束 SSE 响应流 | `server.close()` 永远不回调，测试与部署滚动更新卡死 | 用 `activeSseResponses` Set 跟踪，关机前统一 `.end()` |
| 客户端自己维护一份独立的 `messages[]` 不信任 `baseline` | 多标签页打开同一会话时状态逐渐分叉 | 每次重连以服务端 `baseline` 原子替换本地投影窗口 |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/docs/subsystems/web-client.zh.md`：
- 官方将物理恢复（WebSocket / HTTP 传输重连）与逻辑恢复（`follow()` 新开 generation）明确解耦；
- 官方 `follow()` 首帧同样携带当前 header、tail page、cursor 与完整 projection baseline，并且强调：**普通 forwarded notification 不会 replay；凡是需要可靠恢复的状态域，必须提供 baseline、cursor 或显式 query！**

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage8:ex2`，重点核对两行输出：
1. 首次订阅收到的帧类型统计类似 `{ baseline: 1, event: 8, 'live-chunk': 24, 'live-end': 1 }`——一眼看清 **24 个高频瞬态分块与 8 个持久事件**的清晰边界！
2. 带 `afterSeq=1` 重连后精准补齐 `[ 2, 3, 4, 5, 6, 7 ]`！

**自测思考题：**
1. 如果客户端收到 `baseline` 帧的同时，发现自己之前渲染了一段 `live: true` 的草稿，应该保留旧草稿还是覆盖掉？
2. 为什么我们在 `studio-server.ts` 中为 SSE 响应显式设置了 `Cache-Control: no-cache` 和 `Connection: keep-alive`？
3. 当同时有 2 个浏览器标签页打开了同一个 `sessionId`，其中一个标签页点击了“允许审批”，另一个标签页是通过哪一种帧立刻隐藏审批弹窗的？

---

<!-- BEGIN FULL-SOURCE:stage8-ex2-follow -->

### 完整可运行源码（Session-Follow SSE 实时推流与断线补帧）

#### 示例 8-2：Session-Follow 与 afterSeq 补帧实验

完整文件：`stages/stage-08-studio-and-evals/examples/02-session-follow-sse-stream.ts`

```ts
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
```

<!-- END FULL-SOURCE:stage8-ex2-follow -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（SSE 心跳保活）**：每 15 秒向所有打开的 SSE 连接发送 `: ping\n\n` 注释帧，防止 Nginx 或公司防火墙在空闲 60 秒后悄悄掐断连接；
2. **拓展 B（`Last-Event-ID` 标准断点续传）**：在发送 `event` 帧时附上标准 SSE 字段 `id: ${ev.seq}\n`，这样浏览器原生 `EventSource` 重连时就会自动带上 `Last-Event-ID` 请求头！
3. **拓展 C（多路复用通道）**：参照 `dsh` Gateway 设计，用单个 WebSocket/SSE 通道同时订阅会话列表更新、后台任务状态与多个会话的 `follow` 流！
