/**
 * 阶段 8 大作业模块 3：零依赖 Web Studio HTTP + SSE Session-Follow 实时服务器
 *
 * 提供端点：
 * - GET  /                                 暗黑主题交互式 Web UI（思维链折叠、工具卡片、审批弹窗、Fork、Goal HUD）
 * - GET  /api/sessions                     列出会话
 * - POST /api/sessions                     新建会话
 * - GET  /api/sessions/:id/snapshot        拉取当前 ConversationSnapshot
 * - POST /api/sessions/:id/prompt          发送用户消息
 * - POST /api/sessions/:id/steer           运行中途纠偏
 * - POST /api/sessions/:id/cancel          优雅取消当前轮次
 * - POST /api/sessions/:id/fork            精确 Fork 新分支会话
 * - POST /api/approvals/:approvalId        提交审批决定（allow-once / allow-session / deny）
 * - GET  /api/sessions/:id/follow?afterSeq=N  SSE 实时推流（baseline + event + live-chunk）
 *
 * 零外部 Web 框架依赖：仅用 Node.js 内置 `node:http`，完整展示 SSE 首帧刷新、连接跟踪与优雅关机细节。
 */

import * as http from 'node:http'
import * as path from 'node:path'
import type { ApprovalChoice } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createMiniDshStudio, type StudioHost } from './studio-host.ts'

/**
 * 读取并解析 HTTP 请求体为 JSON 对象；空请求体安全回退为 `{}`。
 */
async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  // Node.js IncomingMessage 是异步可迭代流，逐块收集 Buffer 再统一拼接以正确处理多字节 UTF-8 字符。
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw) as Record<string, unknown>
}

/**
 * 统一发送 UTF-8 JSON 响应并结束连接。
 */
function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

/**
 * 内置零构建依赖的暗黑主题单页 Web Studio（HTML + CSS + 原生 JS）。
 *
 * 安全说明：
 * - 用户消息、模型正文、思考链内容、工具输出与压缩摘要均使用 `textContent` 渲染，防止 XSS 注入；
 * - 思考链仅用 `innerHTML` 创建固定静态 `<summary>` 外壳，真正的 `n.reasoning` 仍走 `textContent`；
 * - 审批卡片展示了内部工具名与参数文本；若暴露至多用户生产环境，建议也改为 `createElement` + `textContent`。
 */
const STUDIO_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mini-DSH Studio</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif; background: #0f172a; color: #e2e8f0; display: grid; grid-template-columns: 240px 1fr; height: 100vh; }
  aside { background: #111827; border-right: 1px solid #334155; padding: 16px; display: flex; flex-direction: column; gap: 8px; overflow: auto; }
  main { display: flex; flex-direction: column; height: 100vh; }
  header { padding: 12px 20px; border-bottom: 1px solid #334155; display: flex; justify-content: space-between; align-items: center; background: #1e293b; }
  #feed { flex: 1; padding: 20px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
  footer { padding: 12px 20px; border-top: 1px solid #334155; display: flex; gap: 8px; background: #1e293b; }
  input { flex: 1; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
  button { padding: 8px 14px; border-radius: 8px; border: none; background: #0284c7; color: white; cursor: pointer; font-weight: 600; }
  button.sec { background: #334155; }
  button.danger { background: #dc2626; }
  .card { padding: 12px 14px; border-radius: 10px; background: #1e293b; border: 1px solid #334155; }
  .user { background: #0c4a6e; border-color: #38bdf8; align-self: flex-end; max-width: 78%; }
  .assistant { background: #1e293b; border-color: #475569; max-width: 86%; white-space: pre-wrap; }
  .tool { background: #0b1220; border-color: #334155; font-family: monospace; font-size: 12px; }
  .thinking { color: #94a3b8; font-size: 12px; margin-bottom: 6px; }
  .approval { background: #451a03; border-color: #f59e0b; }
  .sess-btn { text-align: left; background: #1e293b; border: 1px solid #334155; }
  .sess-btn.active { border-color: #38bdf8; background: #0c4a6e; }
</style>
</head>
<body>
<aside>
  <h3 style="margin:0 0 8px 0;color:#38bdf8;">Mini-DSH Studio</h3>
  <button id="newBtn">+ 新建会话</button>
  <div id="sessions"></div>
</aside>
<main>
  <header>
    <div><strong id="curTitle">未选择会话</strong> <span id="statusBadge" style="color:#34d399;margin-left:8px;"></span></div>
    <div style="display:flex;gap:8px;">
      <button class="sec" id="forkBtn">Fork 分支</button>
      <button class="danger" id="cancelBtn">停止</button>
    </div>
  </header>
  <div id="feed"></div>
  <footer>
    <input id="promptInput" placeholder="输入指令，例如：修复 math.ts 的 bug 或 读取 .env" />
    <button id="sendBtn">发送</button>
  </footer>
</main>
<script>
// 当前激活的会话 ID 与对应 SSE EventSource 连接句柄
let currentId = null;
let es = null;
// 拉取会话列表并用 textContent 安全渲染侧边栏按钮
async function refreshSessions() {
  const list = await fetch('/api/sessions').then(r => r.json());
  const box = document.getElementById('sessions');
  box.innerHTML = '';
  for (const s of list) {
    const b = document.createElement('button');
    b.className = 'sess-btn' + (s.id === currentId ? ' active' : '');
    b.textContent = s.id + ' (' + s.events + ')';
    b.onclick = () => selectSession(s.id);
    box.appendChild(b);
  }
  // 首次打开页面时自动选中第一个会话
  if (!currentId && list.length) selectSession(list[0].id);
}
// 根据权威 ConversationSnapshot 全量重绘消息区与挂起审批卡片
function render(snap) {
  document.getElementById('curTitle').textContent = snap.sessionId;
  document.getElementById('statusBadge').textContent = snap.status;
  const feed = document.getElementById('feed');
  feed.innerHTML = '';
  for (const n of snap.nodes) {
    const div = document.createElement('div');
    div.className = 'card ' + n.kind;
    // 用户消息、工具输出与压缩摘要一律使用 textContent 防止 XSS 脚本执行
    if (n.kind === 'user') div.textContent = n.text;
    else if (n.kind === 'assistant') {
      if (n.reasoning) {
        const d = document.createElement('details');
        d.className = 'thinking';
        // 仅用固定静态标签创建 details 外壳，动态思考内容仍通过 textContent 写入
        d.innerHTML = '<summary>思考过程' + (n.live ? ' (生成中...)' : '') + '</summary><div></div>';
        d.querySelector('div').textContent = n.reasoning;
        div.appendChild(d);
      }
      const p = document.createElement('div');
      p.textContent = n.text;
      div.appendChild(p);
    } else if (n.kind === 'tool') {
      div.textContent = '[' + n.status + '] ' + n.name + ' ' + n.arguments + (n.output ? '\\n' + n.output : '');
    } else if (n.kind === 'compaction') {
      div.textContent = '上下文压缩 ' + n.tokensBefore + ' -> ' + n.tokensAfter + ' tokens';
    }
    feed.appendChild(div);
  }
  // 渲染挂起审批卡片（来自 snap.pendingApprovals）；生产环境建议对工具参数同样改用 textContent
  for (const a of (snap.pendingApprovals || [])) {
    const div = document.createElement('div');
    div.className = 'card approval';
    div.innerHTML = '<strong>需要审批:</strong> ' + a.toolName + ' ' + a.argumentsText + ' ';
    const y = document.createElement('button'); y.textContent = '允许本次'; y.onclick = () => approve(a.approvalId, 'allow-once');
    const n = document.createElement('button'); n.className = 'danger'; n.textContent = '拒绝'; n.onclick = () => approve(a.approvalId, 'deny');
    div.appendChild(y); div.appendChild(document.createTextNode(' ')); div.appendChild(n);
    feed.appendChild(div);
  }
  // 新消息到达后自动滚动到底部
  feed.scrollTop = feed.scrollHeight;
}
// 回传用户对指定审批请求的裁决
async function approve(id, choice) {
  await fetch('/api/approvals/' + id, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ choice }) });
}
// 切换会话：先关闭旧 EventSource 防止内存与连接泄漏，再建立新 SSE follow 流
function selectSession(id) {
  currentId = id;
  if (es) es.close();
  let lastSnap = null;
  es = new EventSource('/api/sessions/' + encodeURIComponent(id) + '/follow');
  es.onmessage = (ev) => {
    const frame = JSON.parse(ev.data);
    // baseline 与 event 帧携带完整最新快照，直接覆盖渲染并刷新侧栏事件计数
    if (frame.type === 'baseline' || frame.type === 'event') { lastSnap = frame.snapshot; render(lastSnap); refreshSessions(); }
    // approval-changed 仅原地替换审批列表，无需再发额外 HTTP 请求拉全量快照
    if (frame.type === 'approval-changed' && lastSnap) { lastSnap.pendingApprovals = frame.pendingApprovals; render(lastSnap); }
  };
}
// 绑定新建、发送、Fork 分支与停止按钮的 REST 控制动作
document.getElementById('newBtn').onclick = async () => {
  const s = await fetch('/api/sessions', { method: 'POST' }).then(r => r.json());
  await refreshSessions(); selectSession(s.id);
};
document.getElementById('sendBtn').onclick = async () => {
  const inp = document.getElementById('promptInput');
  if (!currentId || !inp.value.trim()) return;
  const text = inp.value.trim(); inp.value = '';
  await fetch('/api/sessions/' + encodeURIComponent(currentId) + '/prompt', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ text }) });
};
document.getElementById('forkBtn').onclick = async () => {
  if (!currentId) return;
  const s = await fetch('/api/sessions/' + encodeURIComponent(currentId) + '/fork', { method: 'POST' }).then(r => r.json());
  await refreshSessions(); selectSession(s.id);
};
document.getElementById('cancelBtn').onclick = async () => {
  if (!currentId) return;
  await fetch('/api/sessions/' + encodeURIComponent(currentId) + '/cancel', { method: 'POST' });
};
// 页面加载后立即拉取初始会话列表
refreshSessions();
</script>
</body>
</html>`

/**
 * 已启动的 Web Studio 服务句柄，提供访问地址与保证无挂起 Socket 的优雅关闭方法。
 */
export interface RunningStudioServer {
  /** 可直接访问的服务根 URL（固定绑定回环地址 `127.0.0.1`） */
  readonly url: string
  /** 实际监听端口号（传 `port = 0` 时为操作系统分配的空闲端口） */
  readonly port: number
  /** 先主动结束所有打开的 SSE 长连接，再关闭 HTTP 服务器 */
  close(): Promise<void>
}

/**
 * 启动绑定于 `127.0.0.1` 的零依赖 HTTP + SSE Web Studio 服务器。
 *
 * 生命周期关键不变式：
 * - 用 `activeSseResponses` 追踪所有未关闭的 SSE 响应；
 * - SSE 建连后立刻调用 `res.flushHeaders()`，防止客户端或代理在首帧前阻塞等待；
 * - 在 `req.on('close')` 中及时退订并移出 Set，杜绝刷新页面导致的幽灵监听器泄漏；
 * - `close()` 必须先结束所有 SSE 响应再调 `server.close()`，否则 Node.js 测试进程会永久挂起。
 *
 * @param host 共享的 `StudioHost` 核心实例
 * @param port 监听端口；传 `0` 表示自动分配随机空闲端口（推荐用于测试与演示）
 */
export function startStudioServer(host: StudioHost, port = 0): Promise<RunningStudioServer> {
  // 追踪当前处于打开状态的 SSE 响应流，用于优雅关机时统一主动结束连接。
  const activeSseResponses = new Set<http.ServerResponse>()

  const server = http.createServer(async (req, res) => {
    try {
      // 1. 解析请求路径与方法，所有路径匹配都显式 decodeURIComponent 以兼容特殊字符 ID。
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'

      // 2. 首页路由：返回内置单页暗黑 Web UI。
      //    响应头显式声明 charset=utf-8，避免浏览器将中文界面文本误解码为乱码。
      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(STUDIO_HTML)
        return
      }

      // 3. 会话列表与创建路由。
      //    GET 返回宿主内存中的所有会话摘要（ID、idle/running 状态、事件数与 lastSeq）；
      //    POST 支持客户端自定义 id 或由宿主自动生成唯一 ID，返回 201 Created。
      if (method === 'GET' && url.pathname === '/api/sessions') {
        sendJson(res, 200, host.listSessions())
        return
      }

      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJsonBody(req)
        const handle = await host.createSession(typeof body.id === 'string' ? body.id : undefined)
        sendJson(res, 201, { id: handle.agent.id })
        return
      }

      // 4. 审批裁决路由：默认按最安全的 'deny' 兜底，防止缺参意外放行。
      //    调用 host.resolveApproval() 后会立刻唤醒被挂起的工具流水线，并广播 approval-changed。
      const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)$/)
      if (method === 'POST' && approvalMatch) {
        const body = await readJsonBody(req)
        const choice = (body.choice ?? 'deny') as ApprovalChoice
        const ok = host.resolveApproval(decodeURIComponent(approvalMatch[1]!), choice)
        sendJson(res, ok ? 200 : 404, { ok })
        return
      }

      // 5. 单会话 REST 控制面与 SSE 推流路由。
      //    所有动作共享统一的正则提取，并显式 decodeURIComponent 以支持含特殊字符的 sessionId。
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/([a-z-]+)$/)
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!)
        const action = sessionMatch[2]!

        // snapshot：返回当前完整权威 ConversationSnapshot（含折叠后的节点、审批、Goal 与 Team 状态）。
        if (method === 'GET' && action === 'snapshot') {
          const snap = host.getSnapshot(sessionId)
          if (!snap) return sendJson(res, 404, { error: 'session not found' })
          return sendJson(res, 200, snap)
        }

        // prompt 与 steer 为异步入队操作，返回 202 Accepted 表示已接收进入对应队列。
        // 真正的执行结果通过 SSE /follow 实时推回，不会阻塞 HTTP POST 连接。
        if (method === 'POST' && action === 'prompt') {
          const body = await readJsonBody(req)
          const ok = host.sendPrompt(sessionId, String(body.text ?? ''))
          return sendJson(res, ok ? 202 : 404, { ok })
        }

        if (method === 'POST' && action === 'steer') {
          const body = await readJsonBody(req)
          const ok = host.steer(sessionId, String(body.text ?? ''))
          return sendJson(res, ok ? 202 : 404, { ok })
        }

        // cancel：向运行中的轮次发出协作式取消信号，保留已完成前缀并返回 200。
        if (method === 'POST' && action === 'cancel') {
          const ok = host.cancel(sessionId)
          return sendJson(res, ok ? 200 : 404, { ok })
        }

        // fork：基于 Stage 2 的 Session.fork() 创建保留完整历史前缀的独立新分支会话。
        if (method === 'POST' && action === 'fork') {
          const handle = await host.forkSession(sessionId)
          if (!handle) return sendJson(res, 404, { error: 'session not found' })
          return sendJson(res, 201, { id: handle.agent.id })
        }

        // 6. SSE Session-Follow 实时推流端点，支持 `?afterSeq=N` 断线无损追帧。
        //    客户端断开重连时带上最后已确认的持久事件序号 afterSeq，
        //    服务端会先发权威 baseline，再精确重放 seq > afterSeq 的新持久事件。
        if (method === 'GET' && action === 'follow') {
          if (!host.getAgent(sessionId)) return sendJson(res, 404, { error: 'session not found' })
          const afterSeqParam = url.searchParams.get('afterSeq')
          const afterSeq = afterSeqParam !== null ? Number(afterSeqParam) : undefined

          // 设置标准 SSE 响应头：禁用缓存并保持长连接，防止中间代理缓冲数据帧。
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          })
          // 立刻刷新响应头，确保客户端不必等待第一条 data 帧就进入已连接态。
          // 某些 HTTP 客户端和反向代理若未看到 flushHeaders()，可能会在首帧到来前挂起 fetch()。
          res.flushHeaders()
          activeSseResponses.add(res)

          // 将 FollowFrame 序列化为标准 SSE data 帧（以空行 `\n\n` 分隔消息）。
          // 写入前检查 res.writableEnded，避免向已关闭的连接写入触发未捕获流异常。
          const unsubscribe = host.subscribeFollow(
            sessionId,
            (frame) => {
              if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify(frame)}\n\n`)
              }
            },
            Number.isFinite(afterSeq) ? afterSeq : undefined,
          )

          // 客户端断开时立即移出追踪集合并退订监听器，杜绝刷新页面引起的幽灵订阅泄漏。
          req.on('close', () => {
            activeSseResponses.delete(res)
            unsubscribe()
          })
          return
        }
      }

      // 7. 未匹配任何路由时统一返回 404 JSON。
      sendJson(res, 404, { error: 'Not Found' })
    } catch (err) {
      // 统一捕获异常（如非法 JSON 请求体），返回 500 而不崩溃整个服务进程。
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 8. 仅监听回环地址 127.0.0.1，避免演示服务意外暴露到局域网。
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: async () => {
          // 必须先主动关闭所有长连接 SSE 响应，否则 server.close() 会无限等待。
          for (const sseRes of activeSseResponses) {
            sseRes.end()
          }
          activeSseResponses.clear()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

// 仅作为独立脚本启动时才创建默认 'welcome' 会话并监听端口，方便被 demo 与测试安全导入。
// 环境变量支持：WORKSPACE_ROOT（工作区路径）、PORT（监听端口）、DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL。
const isEntrypoint = process.argv[1]?.endsWith('studio-server.ts')
if (isEntrypoint) {
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const port = Number(process.env.PORT ?? 4310)
  void (async () => {
    // 使用 profile='web' 启动共享宿主，未传 DEEPSEEK_API_KEY 时自动走离线 Mock 模式。
    const host = await createMiniDshStudio({
      workspaceRoot,
      profile: 'web',
      apiKey: process.env.DEEPSEEK_API_KEY,
      baseUrl: process.env.DEEPSEEK_BASE_URL,
      model: process.env.DEEPSEEK_MODEL,
    })
    // 预建一个默认欢迎会话，让浏览器首次打开就能直接开始对话。
    await host.createSession('welcome')
    const srv = await startStudioServer(host, port)
    console.log(`🚀 Mini-DSH Studio 已启动: ${srv.url}`)
  })()
}
