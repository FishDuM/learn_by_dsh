# 8.2 `Session-Follow` 实时推流协议：双通道分离、断线重连与阅读状态同步

> **本讲目标**：拆解实时 AI Web 应用中最容易出 bug 的状态同步问题——为什么流式 token 不能写进持久日志，为什么物理连接重连和逻辑 `follow()` 代次替换必须解耦，以及如何用 `afterSeq` 追帧与 `SessionReadState` 让多标签页在断网后依然保持一致。
>
> **配套实验**：`pnpm stage8:ex2`

---

## 1. 两个典型的线上故障：刷新清空，或者回复渲染两遍

在浏览器里渲染一个正在思考和调用工具的 Agent，新手最容易写出两个极端实现：

1. **把每个 token 都 `append()` 进 Session 日志**：一段 2,000 字回复落盘 1,500 条 `token/delta` 事件。磁盘体积暴涨，回放历史消息时光是反序列化就卡顿好几秒。
2. **只推流不持久化**：用户聊到一半误触刷新，或者过地铁断网 2 秒，屏幕瞬间清空，刚才刚跑完的工具输出再也找不回来。

就算避开了这两个极端，还有一个更隐蔽的同步 bug 经常在上线后出现：**流式生成刚结束的那一帧，屏幕底部突然并排出现两条一模一样的助手回复**——一条是刚落盘的持久 `assistant/message`，另一条是忘记清理的瞬态草稿。

`Session-Follow` 双通道协议专门把不同频率、不同可靠性的数据拆开处理：

```text
订阅建立: GET /api/sessions/:id/follow?afterSeq=N
   │
   ├── 1. baseline         → 完整权威快照（解决刷新 / 新标签页 / 重连初始对齐）
   ├── 2. event            → 仅在 turn/step/user/assistant/tool/compaction 落盘时推送（携带严格递增 seq）
   ├── 3. live-chunk       → 高频转发 reasoning/text 增量，不落盘，live-end 时立刻清除草稿
   └── 4. approval-changed → 瞬态挂起审批列表变更（多标签页同步弹出或收起审批按钮）
```

---

## 2. `afterSeq` 游标与断线无损追帧

看看 `StudioHost.subscribeFollow(sessionId, listener, afterSeq)` 里的重连分支：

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

模拟一次“进电梯断网 3 秒”的完整时序：

1. 客户端最后确认收到的持久事件序号是 `seq = 1`，随后连接断开；
2. 断网期间服务端继续跑完工具调用和模型结算，追加了 `seq = 2, 3, 4, 5, 6, 7`；
3. 出电梯后前端携带 `?afterSeq=1` 重新建连；
4. 服务端先发出 `baseline` 原子校正整体状态，再按序重放 `[2, 3, 4, 5, 6, 7]`——既不丢事件，也不重复写入。

---

## 3. 物理恢复与逻辑恢复解耦

生产级客户端的重连逻辑比单个 SSE 重试还要多拆一层——**物理恢复与逻辑恢复彼此独立**（完整的 Typert RPC Gateway 与连接代次实现见[阶段 11.3：Typert RPC Gateway 与已读状态机](/stages/stage-11/03-typert-rpc-gateway-and-read-state)）：

1. **物理层（Gateway mux & Connection）**：Gateway 负责恢复物理 WebSocket 或 HTTP 长连接；连接就绪后，`Connection` 发布一个新的可用 **generation**（由内部 `$events` 逻辑流的首帧 `ready` 建立，且确保 Host listener 已经挂载完成，先于任何 controller 的 baseline 读取）。
2. **逻辑层（各业务 `RemoteStream`）**：拿到新的 generation 后，每个 `RemoteStream` 各自重开自己的 logical source。传输层失败可以重试；但业务错误、非法 opening item 或协议违例会直接终止所属 logical stream，避免在脏协议上无限重连。

不同数据域按自身语义决定恢复方式：

- **持久 Session journal**：校验逻辑 `seq` 闭区间，并用新 generation 的 opening snapshot 原子替换保留窗口；翻看更早历史时传 `beforeSeq`，补齐序号缺口时则省略该参数。
- **瞬态 control 与 Workspace 流**：断开期间保留最后一次发布的值（避免侧边栏闪烁清空），重连时用新的 opening baseline 整体替换。
- **普通 forwarded notification**：**不做 replay**。凡是需要可靠恢复的状态域，必须自带 baseline、cursor 或显式 query。

**权衡取舍**：每次重连都用 opening `baseline` 原子替换本地窗口，会比“只拉增量 diff”多传输一点快照字节，但它彻底消灭了客户端状态机逐渐分叉的风险，也不需要维护一套全局通用的 `resync()` 黑魔法。

---

## 4. `liveDraft` 清理时机与 SSE 服务端生命周期

在 `StudioHost` 构造函数里，瞬态草稿的生命周期非常短：

- 收到 `agent/assistant-stream` 的 `chunk` 帧 → 追加进 `this.liveDrafts.get(agent.id)` 并广播 `live-chunk`；
- 收到 `end` 帧 → 立刻 `this.liveDrafts.delete(agent.id)` 并广播 `live-end`。

因为在 `end` 触发时，完整消息（或带 `interrupted: true` 的已生成前缀）已经写进持久 `Session` 日志，并会作为 `event` 帧推给前端。若草稿晚删一步，下一次 `projectFromSession()` 就会把同一段话渲染两遍。

写 Node.js 原生 SSE 服务端（`studio-server.ts`）还有 3 个容易踩坑的细节：

1. **显式调用 `res.flushHeaders()`**：避免部分反向代理或浏览器在收到第一段 `data:` 之前一直干等响应头。
2. **在 `req.on('close', ...)` 中注销 `unsubscribe()` 与 `activeSseResponses.delete(res)`**：否则每次刷新页面都会留下一个幽灵订阅者，长跑几小时必然 OOM。
3. **优雅关机前主动遍历 `activeSseResponses` 调用 `.end()`**：SSE 是不会自己结束的长连接，不先关闭它们，`server.close()` 永远不会回调，自动化测试和滚动部署都会卡死。

---

## 5. 多标签页未读提醒：`SessionReadState` 同步模型

顺带看一眼 `dsh` 在 `web-client.zh.md` 里设计的**阅读提醒（`ui-session-status`）**。它在宿主内存中维护每位使用者的已读位置，且**完全不修改模型历史**：

- **`SessionReadState`**：包含 `sessionId`、最近结束的 `completedTurn`、该轮是否失败 `failed`、已确认的 `readTurn` 与手动未读标记 `manualUnread`。当 `manualUnread === true` 或 `completedTurn > readTurn` 时，会话判定为未读。
- **`SessionReadAction`**：`unread` 设置手动标记；`read` 清除标记并把阅读位置推进到 `throughTurn`；`acknowledge` 只推进位置不改标记。位置单调递增，且不会越过宿主最近完成的轮次。
- **`SessionReadFrame`**：每代同步流首帧发 `type: 'baseline'` 带全量可访问记录，后续每条 `type: 'changed'` 带一条已保存的完整 `state`；重连直接替换上一代记录。

这套设计和 `Session-Follow` 的哲学完全一致：**修改命令只返回成功或失败，前端只通过有序订阅流更新本地投影，重连靠首帧 baseline 对齐。**

---

## 6. 常见反模式对照

| 反面做法 | 后果 | 正确做法 |
| :--- | :--- | :--- |
| 每个流式字符都调用 `session.append()` | JSONL 日志膨胀百倍，拖慢回放与投影 | 仅结算后写 `assistant/message`，过程走瞬态 `live-chunk` |
| 断线重连后只订阅未来新事件 | 断网期间产生的工具结果与回复永久丢失 | 支持 `?afterSeq=N` + opening `baseline` 原子对齐 |
| 关机时忘记结束打开的 SSE 响应 | `server.close()` 永远不返回，测试进程挂死 | 用 `activeSseResponses` 追踪并在关机前统一 `.end()` |
| 客户端在 `live-end` 之外靠定时器猜草稿过期 | 与持久消息交叉闪烁或重复渲染 | 严格在 `live-end`（且持久事件已落盘）时删除草稿 |
| 依赖无 replay 的普通通知维护重要状态 | 弱网环境永久丢状态 | 为有状态域提供 `baseline` + cursor 或显式 query |

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage8:ex2`，重点核对两行输出：
1. 首次订阅的帧类型统计类似 `{ baseline: 1, event: 8, 'live-chunk': 24, 'live-end': 1 }`——一眼看清高频瞬态分块和少量持久事件的边界。
2. 带 `afterSeq=1` 重连后，精确补齐 `[ 2, 3, 4, 5, 6, 7 ]`。

**自测思考题：**
1. 客户端收到 `baseline` 帧时，如果本地还留着一段 `live: true` 的旧草稿，应该保留还是丢弃？为什么？
2. 为什么在 `SessionReadAction` 中要区分 `read`（清除 `manualUnread` 并推进 `readTurn`）和 `acknowledge`（只推进 `readTurn`）？
3. 当两个浏览器标签页同时打开同一个 `sessionId`，其中一个标签页点击了“允许审批”，另一个标签页是通过哪一类帧隐藏审批卡片的？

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

## 8. 前沿拓展实验室

1. **SSE 心跳保活**：每 15 秒向所有打开的 SSE 连接发送 `: ping\n\n` 注释帧，防止反向代理或公司防火墙在空闲 60 秒后静默掐断连接。
2. **`Last-Event-ID` 标准断点续传**：发送 `event` 帧时附带 SSE 字段 `id: ${ev.seq}\n`，让浏览器原生 `EventSource` 重连时自动携带 `Last-Event-ID` 请求头。
3. **单通道多路复用**：在[阶段 11.3](/stages/stage-11/03-typert-rpc-gateway-and-read-state) 中，我们会用一条物理通道复用会话列表、后台任务、阅读提醒与多条 `follow()` 逻辑流，各自保持独立 generation。
