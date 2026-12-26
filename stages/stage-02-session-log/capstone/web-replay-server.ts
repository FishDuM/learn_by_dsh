/**
 * 阶段 2 大作业模块：零依赖本地 Web 可视化会话回放服务器 (Session TimeMachine Web UI)
 *
 * 运行方式：
 *   pnpm stage2:web
 *
 * 核心设计亮点：
 * 1. 纯函数 `renderReplayHtml(sessions)`：把任意 `Session[]` 渲染为自包含暗黑主题 HTML 单页应用，
 *    既可以直接在本地 `node:http` 服务中实时返回，也能一键导出为可离线分享的单文件 HTML！
 * 2. 一键切换 3 大视图，直观对比事件溯源核心分离原则：
 *    - 原始 Append-only 事件流（含 `seq` / `surfaceOp` 标记 / 被压缩遮蔽的虚线卡片 / 完整 JSON）
 *    - 模型可见 Surface 视图（`deriveMessages()`）
 *    - 人类完整 Transcript 视图（`transcript()`）
 * 3. 安全防护：内联 JSON 前执行 `<`、`>` Unicode 转义，防止会话内容含 `</script>` 触发提前闭合或 XSS。
 */

import * as http from 'node:http'
import * as path from 'node:path'
import { JsonlSessionStore, Session } from './session-engine.ts'
import { loadAllStoredSessions, summarizeSession } from './search-index.ts'

/** 传给前端回放页或 `/api/sessions` JSON 接口的单个会话序列化载荷 */
export interface ReplayPayloadItem {
  readonly id: string
  /** 顶部/侧边栏展示的统计摘要 */
  readonly summary: ReturnType<typeof summarizeSession>
  /** 完整的仅追加原始事件数组 */
  readonly events: readonly ReturnType<Session['events']>[number][]
  /** 当前处于模型可见 Surface 上的事件 `seq` 列表（前端转为 Set 做 O(1) 状态徽章判断） */
  readonly surfaceSeqs: number[]
  /** `deriveMessages()` 纯函数投影出的模型可见消息列表 */
  readonly derivedMessages: ReturnType<Session['deriveMessages']>
  /** `transcript()` 投影出的人类完整对话消息列表 */
  readonly transcriptMessages: ReturnType<Session['transcript']>
}

/**
 * 将内存中的 `Session[]` 投影为纯数据载荷数组，同时复用于 HTML 内嵌与 `/api/sessions` 接口。
 *
 * @param sessions 要展示的会话列表
 * @returns 可安全 JSON 序列化的回放载荷数组
 */
export function buildReplayPayload(sessions: readonly Session[]): ReplayPayloadItem[] {
  return sessions.map((s) => ({
    id: s.id,
    summary: summarizeSession(s),
    events: s.events(),
    surfaceSeqs: s.surfaceNodes().map((e) => e.seq),
    derivedMessages: s.deriveMessages(),
    transcriptMessages: s.transcript(),
  }))
}

/**
 * 对即将内嵌进 HTML `<script>` 标签的 JSON 字符串做尖括号转义。
 * 如果某条历史消息里恰好包含 `</script>`，未经转义会提前结束 script 标签并造成 XSS 注入。
 */
function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

/**
 * 纯函数：把一组会话渲染为完全自包含的暗黑主题 HTML 回放单页应用。
 * 零外部 CDN/字体/脚本依赖，断网双击即可在浏览器中交互式查看。
 *
 * @param sessions 待渲染的会话集合
 * @returns 完整的 HTML 文档字符串
 */
export function renderReplayHtml(sessions: readonly Session[]): string {
  // 1. 构建纯数据载荷并执行 `<script>` 安全转义
  const payload = buildReplayPayload(sessions)
  const serialized = escapeJsonForScript(payload)

  // 2. 拼接自包含 HTML 文档（样式 + 骨架 + 内联 vanilla JS 交互脚本）
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Session TimeMachine — 会话时光机回放器</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0b1120; color: #e2e8f0; display: flex; height: 100vh; }
    aside { width: 270px; background: #0f172a; border-right: 1px solid #1e293b; padding: 16px; overflow-y: auto; }
    aside h1 { font-size: 16px; margin: 0 0 12px; color: #38bdf8; }
    .session-btn { width: 100%; text-align: left; background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; cursor: pointer; }
    .session-btn.active { border-color: #38bdf8; background: #0c4a6e; }
    .session-meta { font-size: 11px; color: #94a3b8; margin-top: 4px; }
    main { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    header { padding: 12px 18px; background: #0f172a; border-bottom: 1px solid #1e293b; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .tab { padding: 6px 12px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; cursor: pointer; font-size: 13px; }
    .tab.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
    input[type="search"] { margin-left: auto; background: #1e293b; border: 1px solid #334155; color: #f8fafc; border-radius: 6px; padding: 6px 10px; width: 240px; }
    .content { flex: 1; overflow-y: auto; padding: 18px; }
    .card { background: #152033; border: 1px solid #26354d; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
    .card.shadowed { opacity: 0.65; border-style: dashed; border-color: #7c3aed; }
    .badge { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; margin-right: 6px; background: #334155; color: #e2e8f0; }
    .badge.surface { background: #065f46; color: #a7f3d0; }
    .badge.replace { background: #581c87; color: #e9d5ff; }
    .badge.shadow { background: #450a0a; color: #fca5a5; }
    pre { background: #0b1120; border-radius: 6px; padding: 10px; overflow-x: auto; font-size: 12px; margin: 8px 0 0; color: #bae6fd; }
  </style>
</head>
<body>
  <aside>
    <h1>🕰️ Session TimeMachine</h1>
    <div id="sessionList"></div>
  </aside>
  <main>
    <header>
      <button class="tab active" data-view="events">原始事件日志 (Append-only)</button>
      <button class="tab" data-view="surface">模型可见视图 (deriveMessages)</button>
      <button class="tab" data-view="transcript">人类完整记录 (transcript)</button>
      <input id="filter" type="search" placeholder="按关键词过滤..." />
    </header>
    <div class="content" id="content"></div>
  </main>
  <script>
    // 注入由服务端安全转义后的全部会话快照数据
    const SESSIONS = ${serialized};
    // 前端视图状态：当前选中会话下标、当前激活标签页、当前过滤关键词
    let currentIdx = 0;
    let currentView = 'events';
    let keyword = '';

    const listEl = document.getElementById('sessionList');
    const contentEl = document.getElementById('content');
    const filterEl = document.getElementById('filter');

    // 渲染进 innerHTML 前转义 HTML 特殊字符，防止历史消息中的标签破坏页面结构
    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 渲染左侧会话列表，若为 fork 分支则附带显示父会话血缘
    function renderList() {
      listEl.innerHTML = SESSIONS.map((s, i) => {
        const cls = i === currentIdx ? 'session-btn active' : 'session-btn';
        const parentInfo = s.summary.parentSessionId ? ' · fork自 ' + s.summary.parentSessionId : '';
        return '<button class="' + cls + '" onclick="selectSession(' + i + ')">' +
          '<div><strong>' + esc(s.id) + '</strong></div>' +
          '<div class="session-meta">' + s.summary.eventCount + ' 事件 · ' + s.summary.surfaceCount + ' surface' + esc(parentInfo) + '</div>' +
        '</button>';
      }).join('');
    }

    // 根据当前会话、当前 Tab 和关键词过滤条件渲染右侧主内容区
    function renderContent() {
      const s = SESSIONS[currentIdx];
      if (!s) { contentEl.innerHTML = '<p>暂无会话数据。</p>'; return; }
      const q = keyword.trim().toLowerCase();
      // 转为 Set 以便 O(1) 判断任意事件是否仍在活跃 Surface 上
      const surfSet = new Set(s.surfaceSeqs);

      // 视图 1：完整原始事件日志，高亮 replace 区间与被遮蔽的历史节点
      if (currentView === 'events') {
        const rows = s.events.filter(e => !q || JSON.stringify(e).toLowerCase().includes(q));
        contentEl.innerHTML = rows.map(e => {
          const isSurface = surfSet.has(e.seq);
          const isReplace = e.surfaceOp && e.surfaceOp.op === 'replace';
          // 携带 surfaceOp 但不在当前 surfaceSet 中，说明该旧消息已被后续 replace 遮蔽
          const isShadowed = e.surfaceOp && !isSurface;
          const badges = [
            '<span class="badge">seq=' + e.seq + '</span>',
            '<span class="badge">' + esc(e.type) + '</span>',
            isReplace ? '<span class="badge replace">replace(' + e.surfaceOp.startSeq + '..' + e.surfaceOp.endSeq + ')</span>' : '',
            isSurface ? '<span class="badge surface">可见 Surface</span>' : (isShadowed ? '<span class="badge shadow">已被压缩遮蔽</span>' : ''),
          ].join('');
          return '<div class="card ' + (isShadowed ? 'shadowed' : '') + '">' + badges + '<pre>' + esc(JSON.stringify(e.data, null, 2)) + '</pre></div>';
        }).join('') || '<p>无匹配事件</p>';
        return;
      }

      // 视图 2/3：切换展示 deriveMessages（模型可见）或 transcript（人类完整记录）
      const msgs = currentView === 'surface' ? s.derivedMessages : s.transcriptMessages;
      const filtered = msgs.filter(m => !q || JSON.stringify(m).toLowerCase().includes(q));
      contentEl.innerHTML = filtered.map((m, idx) =>
        '<div class="card"><span class="badge">#' + (idx + 1) + '</span><span class="badge surface">' + esc(m.role) + '</span>' +
        '<pre>' + esc(JSON.stringify(m.content, null, 2)) + '</pre></div>'
      ).join('') || '<p>无匹配消息</p>';
    }

    // 绑定会话切换、Tab 切换与实时搜索框输入事件
    window.selectSession = (i) => { currentIdx = i; renderList(); renderContent(); };
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentView = btn.dataset.view;
        renderContent();
      });
    });
    filterEl.addEventListener('input', () => { keyword = filterEl.value; renderContent(); });
    // 首屏初始化渲染
    renderList();
    renderContent();
  </script>
</body>
</html>`
}

/**
 * 创建零依赖本地 HTTP 回放服务器。
 *
 * 路由表：
 * - `GET /api/sessions`: 返回当前全部会话的 JSON 载荷（便于程序化检查与自动化测试）
 * - `GET /` 或 `GET /?...`: 返回自包含 HTML 回放页面
 * - 其他路径：返回 404 Not Found
 *
 * @param getSessions 每次请求时动态拉取最新会话列表的回调（因此刷新页面即可看到新写入的 JSONL 会话）
 * @returns 尚未调用 `listen()` 的 `http.Server` 实例，方便测试绑定随机端口 `0`
 */
export function createReplayServer(getSessions: () => readonly Session[]): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? '/'
    // 1. JSON API 路由
    if (url === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(buildReplayPayload(getSessions()), null, 2))
      return
    }
    // 2. HTML 单页应用路由（兼容带查询参数的首页 URL）
    if (url === '/' || url.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(renderReplayHtml(getSessions()))
      return
    }
    // 3. 兜底 404
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  })
}

/**
 * 构造一组内置演示会话（主线 `demo-main` + 分叉分支 `demo-branch`）。
 * 当本地数据目录尚为空时，CLI 与 Web 回放器自动使用它来直观演示 Fork 与 Surface Replace。
 */
export function buildSampleSessionsForReplay(): Session[] {
  // 1. 创建主线会话并记录第 1 轮问答
  const main = new Session('demo-main', { cwd: '/workspace', label: '架构调研主线' })
  main.append('turn/start', { turn: 1 })
  const u1 = main.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '什么是事件溯源会话日志？' }] },
  })
  const a1 = main.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '事件溯源就是把一切状态变更追加为不可变日志，模型上下文由 deriveMessages() 纯函数派生。' }],
    },
  })
  main.append('turn/end', { turn: 1, reason: 'completed' })

  // 2. 在第 1 轮助手回答处分叉出平行分支，探索 SQLite 对比话题
  const branch = main.fork('demo-branch', a1.seq)
  branch.append('turn/start', { turn: 2 })
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2b', source: 'user', content: [{ type: 'text', text: '在分支里对比 SQLite 与 JSONL 的差异' }] },
  })
  branch.append('turn/end', { turn: 2, reason: 'completed' })

  // 3. 回到主线执行一次 Surface Replace 压缩，展示主线第 1 轮被遮蔽但不影响已分叉的分支与 transcript
  main.append('turn/start', { turn: 2 })
  main.append(
    'user/message',
    {
      turn: 2,
      step: 1,
      message: {
        role: 'user',
        id: 'sum1',
        source: 'compaction-summary',
        content: [{ type: 'text', text: '[摘要] 第 1 轮已解释事件溯源核心概念。' }],
      },
    },
    { op: 'replace', startSeq: u1.seq, endSeq: a1.seq },
  )
  main.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2', source: 'user', content: [{ type: 'text', text: '为什么压缩不删原日志？' }] },
  })
  main.append('turn/end', { turn: 2, reason: 'completed' })

  return [main, branch]
}

// 入口保护：仅当通过 node/tsx 直接运行本文件时才绑定监听端口，被 test/cli import 时绝不产生副作用
const isEntrypoint = process.argv[1]?.endsWith('web-replay-server.ts')
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 4310)
  const dataDir = path.resolve(process.env.SESSION_DIR ?? '.mini-dsh-data/sessions')
  const store = new JsonlSessionStore(dataDir)
  // 每次请求动态扫描目录；若目录为空则优雅回退到内置演示会话
  const server = createReplayServer(() => {
    const stored = loadAllStoredSessions(store)
    return stored.length > 0 ? stored : buildSampleSessionsForReplay()
  })
  // 仅绑定 127.0.0.1 回环地址，避免在局域网暴露本地历史对话
  server.listen(port, '127.0.0.1', () => {
    console.log(`🕰️ Session TimeMachine 回放器已启动: http://127.0.0.1:${port}`)
    console.log(`   数据目录: ${dataDir}（若为空则自动展示内置示例会话）`)
  })
}
