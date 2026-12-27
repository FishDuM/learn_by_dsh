# 02 浏览器工作台：React + Vite 双视图 Web Studio 与插槽架构

终端 TUI 适合键盘流高频操作，但当会话里同时出现长篇架构分析、几十次工具调用、多张截图附件、结构化轨迹回放和实时插件面板时，浏览器的二维排版、路由隔离与富媒体渲染能力就不可替代了。`my-dsh/apps/web/` 是这套系统的官方 Web Studio，它基于 React + Vite 构建，但在架构上做出了一个克制却极其重要的决定：**严格隔离“对话视图（`ui-chat`）”与“轨迹审计视图（`ui-trajectory`）”**，并通过 `ui-slots` 把所有扩展面板收口为可声明、可卸载的受控插槽。

本章从双视图隔离的动机出发，依次拆解 `ui-slots` 插件渲染、右侧边栏状态与未读角标（unread badge）、宿主注入的启动 manifest 契约，以及真实生产构建（`pnpm web:build`）与开发期热更新的工程边界。

---

## 为什么必须把 `ui-chat` 和 `ui-trajectory` 严格隔离

很多早期 Agent Web 界面习惯把所有信息堆进同一个“超级聊天流”：用户在看助手回答的同时，屏幕里穿插着原始 JSON-RPC 载荷、工具耗时、上下文压缩事件、token 计费流水、沙箱策略判断和模型重试堆栈。短会话下看起来“信息很全”，但只要任务超过二十步，界面就会同时在两个维度失控：

1. **认知维度失控**：面向最终结果的读者只想看“问题是什么、修改了哪些文件、结论是否可靠”，并不希望在每一段自然语言中间跨过三百行原始 stdout 日志。
2. **渲染性能失控**：聊天消息是低频更新的富文本与代码块，而运行轨迹（trajectory）是高频追加的扁平事件流。把两者耦合在同一个 React 列表与同一份状态切片里，任何一条内部心跳或工具进度增量都会迫使整棵聊天组件树重新比对。

因此，`my-dsh/apps/web/` 在模块边界和状态订阅两个层面实行了严格的双视图隔离：

![Web Studio 的 ui-chat 与 ui-trajectory 双视图隔离架构](/images/v7-web-dual-view-isolation.svg)

- **`ui-chat` 视图（以结论与协作为中心）**：只订阅由 `SessionProjectionRegistry` 计算出的对话投影（用户消息、助手正文、精简后的工具状态摘要卡片、附件预览、审批卡片）。它屏蔽内部重试、投影重建与原始网络帧，保持阅读节奏稳定；同时对长代码块和 diff 卡片采用按需展开策略，避免单条大输出撑爆滚动条。
- **`ui-trajectory` 视图（以事件与调试为中心）**：直接读取规范化的只追加事件时间线，按时间轴展示每一轮推理的 `turnId`、精确的输入/输出 token 计数、缓存命中率、工具六步管道每一步的耗时分布、沙箱分类结果以及关联的错误码。它适合工程师排查“为什么模型在这一步选错了工具”或对比不同提示词版本的执行轨迹。

两个视图之间**禁止互相 import 内部组件或私有 hook**，它们唯一允许共享的是来自底层协议包的不变事件类型，以及一个轻量的顶层视图协调器（负责通过 `sessionId + eventSeq` 完成双向跳转）。例如，当用户在 `ui-chat` 里发现某张工具卡片报错时，点击“在轨迹中查看”只会修改路由参数（或触发一次纯定位事件），让 `ui-trajectory` 自动滚动并高亮对应 `eventSeq`；反过来，调试完轨迹回到对话视图时，聊天滚动位置和未发送的草稿不会丢失。

为了避免单包代码在长时间运行后出现状态串扰，`ui-chat` 和 `ui-trajectory` 各自持有独立的 `useSyncExternalStore` 订阅选择器。即使 `ui-trajectory` 正在以每秒 20 条的速度接收工具原始 stdout，只要没有产生新的对话投影版本，`ui-chat` 的渲染计数严格保持为 `0`。

---

## `ui-slots`：让第三方插件安全地扩展 Web 界面

如果每新增一个功能（比如代码评审摘要面板、模型用量仪表盘、本地 PyTorch 推理延迟曲线）都要直接去改 `apps/web/src/App.tsx`，那微内核的“零内核修改扩展”承诺在前端层就会立刻破产。为此，Web Studio 把界面骨架划分为一组具名插槽（Slots），由 `@my-dsh/protocols` 中的 `SlotRegistry` 统一管理。

![ui-slots 插件渲染区域、右侧边栏与未读角标状态流](/images/v7-web-slots-and-sidebar.svg)

常见插槽及其基数（cardinality）约束如下：

| 插槽名称 | 基数约束 | 所在区域 | 典型用途 |
| --- | --- | --- | --- |
| `sidebar.tabs` | `multiple` | 右侧边栏标签页 | 挂载代码评审、设置迁移、文件变更树等插件面板 |
| `chat.composer.actions` | `multiple` | 输入框右侧操作区 | 附加模型参数开关、快捷模板、语音或附件入口 |
| `chat.message.footer` | `multiple` | 助手消息底部 | 展示评审标记、token 成本徽章、一键复现命令 |
| `trajectory.inspector` | `single` | 轨迹视图详情侧栏 | 自定义某类事件载荷的结构化解析器 |
| `header.status` | `multiple` | 顶栏状态指示区 | 显示本地 PyTorch GPU 温度、MCP 连接数等轻量指示器 |

这里有两个容易被忽略但对生产稳定性至关重要的设计细节：

1. **错误边界隔离（Per-Slot Error Boundary）**：插件渲染函数是第三方或业务团队提供的代码，随时可能在某个异常数据字段上抛出 `TypeError`。每一个插槽渲染节点都被包裹在独立的 React `ErrorBoundary` 中。如果某个右侧边栏插件崩溃，界面只会把**那一个插槽区域**降级成带错误详情和重试按钮的占位卡片，而不会拖垮整个聊天输入区或让用户丢掉未发送的提示词。
2. **受控上下文与卸载清理**：插件通过注册回调收到只读的视图快照和有限动作句柄（如 `openSession`、`jumpToEvent`），不能直接操作 `window.__DSH_BOOT__` 内部私有结构或篡改其他插件的 DOM。当插件被停用或热重载时，`SlotRegistry.register()` 返回的 disposer 函数会被自动调用，插槽列表立即更新，避免出现“插件已经停了但侧边栏还留着僵尸标签”的现象。

下面这段精简核心逻辑展示了 React 端如何安全订阅并渲染某个具名插槽，同时尊重基数约束与排序权重：

```ts
export interface WebSlotContribution {
  readonly id: string
  readonly slot: string
  readonly order: number
  readonly title: string
  readonly render: () => unknown
}

export function selectSlotContributions(
  entries: readonly WebSlotContribution[],
  slotName: string,
  cardinality: 'single' | 'multiple',
): readonly WebSlotContribution[] {
  const matched = entries
    .filter((item) => item.slot === slotName)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  if (cardinality === 'single') {
    return matched.slice(-1)
  }
  return matched
}
```

注意 `cardinality === 'single'` 时取 `matched.slice(-1)` 的语义：在确定性排序（先按 `order`、再按 `id` 字典序）后，高优先级贡献稳定覆盖默认实现，不会依赖对象遍历顺序或模块加载的随机先后。

---

## 右侧边栏与未读角标（Unread Badge）的精确状态机

多会话并行工作是 Web Studio 的高频场景：工程师可能一边让会话 A 跑完整的单元测试重构，一边切到会话 B 里写设计文档。此时右侧边栏（以及会话列表项）承担着两个职责：**第一，保持当前工作上下文可随时展开/收起而不遮挡主阅读区；第二，用准确、克制的未读角标告知用户哪些后台会话出现了新进展**。

很多应用在实现“未读角标”时图省事，只维护一个布尔值 `hasUnread`。但一旦用户同时开了两个标签页、刷新浏览器、或者只是在后端触发了一次不可见的元数据更新（如标题生成、缓存水位刷新），布尔值就会疯狂误报，最终导致用户对所有红点彻底麻木。

Web Studio 直接复用 `@my-dsh/protocols` 里的 `SessionReadStateStore`，使用**单调递增的事件序列号（Sequence Watermark）**精确计算未读状态：

- 每个会话维护 `latestVisibleSeq`（最近一条**面向用户的可见消息或需要审批事件**的序列号，过滤掉心跳、内部投影日志等噪声）；
- 用户在每个会话上维护 `lastReadSeq`（客户端在页面可见、且用户真正滚动/停留到该会话时上报的已读水位）；
- 只有当 `latestVisibleSeq > lastReadSeq` 时，该会话才显示未读状态；如果存在尚未处理的审批请求，角标升级为高优先级的“待确认”标记；
- 当用户在 A 会话中浏览时，B 会话完成了一轮工具调用并输出最终结论，侧边栏无需弹窗打断，只需要把 B 的角标计数加一；一旦用户切回 B 且 `document.visibilityState === 'visible'`，前端才向宿主发送一次防抖后的 `markRead(sessionId, latestVisibleSeq)`。

右侧边栏本身的宽度与折叠状态持久化到浏览器本地存储（`localStorage`）的命名空间键中，并在视口宽度低于窄屏阈值（如 960px）时自动切换为抽屉覆盖模式，保证在笔记本分屏或侧边栏预览里依然拥有充足的正文阅读宽度。

---

## 宿主注入启动契约、Postmortem 0003 与 `pnpm web:build`

Web Studio 还有一个非常关键的架构边界：**它不是一个能脱离后端宿主独立运行的纯静态 SPA**。浏览器里的前端代码需要知道当前会话连接哪个 WebSocket/HTTP origin、启用了哪些客户端插件 bundle、以及运行在生产模式还是开发模式。这些信息由 `dsh web` 宿主在返回 `index.html` 时动态注入为 `window.__DSH_BOOT__` 对象。

第 6 卷第 6 章提到过浏览器循环事故，而在 Web 开发期还发生过另一起高度相关的工程事故——**Postmortem 0003**：某个 Web agent 在修改主题样式后，直接读取 `apps/web/package.json` 并在 5173 端口启动了裸 Vite 服务器；看到 HTTP 200 就宣布验收成功，但浏览器实际抛出 `window.__DSH_BOOT__ is missing or not an object` 并显示白屏。更糟糕的是，它随后又在 3334 端口起了另一个替代服务器并只检查了那个替代端口，完全没有验证用户原本正在使用的 3081 页面。

这起事故给 `my-dsh/apps/web/` 留下了三条硬性工程防线：

1. **拒绝裸 Vite 独立监听**：如果有人在没有完整 `dsh web` 宿主环境的条件下直接以服务模式启动 `apps/web` 的 Vite，配置层会在 `listen()` 之前主动快速失败并给出明确提示，而不是返回一个“HTTP 200 但必然白屏”的空壳页面。
2. **明确区分生产构建与开发期 HMR**：运行 `pnpm web:build`（内部执行 `vite build my-dsh/apps/web`）会把 React 应用、CSS 与入口模块打包为静态产物到 `dist/` 目录，供 `dsh web` 宿主静态托管；生产模式下验证任何改动必须**先执行构建，再刷新宿主提供的原始规范 URL（`$DSH_WEB_URL`）**。而在开发模式下，客户端插件 bundle 的重建可以由源码 watcher 驱动 HMR，Web shell 本身改动则仍需刷新验证。
3. **身份显式化**：宿主在启动时会通过提示词区段与 `$DSH_WEB_URL` 环境变量明确发布当前 GUI 的规范环回地址与运行模式，避免人工或自动化流程把“构建成功”“某个端口返回 200”和“目标页面已生效”混为一谈。

下面是一段用于构建前自检的启动清单校验函数，它可以在前端挂载 React 根节点之前把缺失字段一次报清楚，避免后续渲染阶段抛出难以定位的 `Cannot read properties of undefined`：

```ts
export interface WebBootManifest {
  readonly origin: string
  readonly mode: 'production' | 'development'
  readonly sessionId?: string
  readonly pluginBundles: readonly string[]
}

export function validateBootManifest(raw: unknown): WebBootManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('window.__DSH_BOOT__ is missing or not an object. Start via dsh web.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.origin !== 'string' || !/^https?:\/\//.test(obj.origin)) {
    throw new Error('Invalid __DSH_BOOT__.origin: expected http(s) URL.')
  }
  if (obj.mode !== 'production' && obj.mode !== 'development') {
    throw new Error('Invalid __DSH_BOOT__.mode: expected production or development.')
  }
  if (!Array.isArray(obj.pluginBundles) || !obj.pluginBundles.every((x) => typeof x === 'string')) {
    throw new Error('Invalid __DSH_BOOT__.pluginBundles: expected string array.')
  }
  return {
    origin: obj.origin,
    mode: obj.mode,
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : undefined,
    pluginBundles: [...obj.pluginBundles],
  }
}
```

---

## 小结

`my-dsh/apps/web/` 的设计核心是**边界清晰**：视图层把面向结果的 `ui-chat` 与面向调试的 `ui-trajectory` 隔离开，避免彼此拖慢性能和污染注意力；扩展层通过 `ui-slots` 和独立错误边界收拢第三方插件；协作层用单调序列水位替代脆弱的布尔值驱动右侧边栏未读角标；部署与验收层则通过 `window.__DSH_BOOT__` 契约和 `pnpm web:build` 确保前端永远对着真实宿主运行。

---

## 动手练习

1. **验证插槽排序与单/多基数规则**：为 `selectSlotContributions` 编写测试用例，构造 3 个同槽位但 `order` 不同（含相同 `order` 时的 `id` 字典序）的贡献对象，分别断言 `multiple` 和 `single` 模式下的返回顺序与元素个数。
2. **排查未读水位边界**：假设某个后台会话在序列号 42 产生了一条用户可见的助手回复，随后在序列号 43 到 50 之间只产生了 8 条内部 `metadata` 投影刷新。设计一个函数判定：当用户 `lastReadSeq` 为 `42` 时，未读角标应该亮起还是保持熄灭？当用户切到该标签页但浏览器窗口处于最小化（`hidden`）状态时，是否应该推进 `lastReadSeq`？
3. **测试启动 manifest 守卫**：分别向 `validateBootManifest` 传入 `undefined`、缺少协议头的 `origin: 'localhost:3081'`、非法的 `mode: 'preview'` 以及合法对象，检查错误提示是否能帮助开发者在第一秒定位到“未通过 `dsh web` 启动”。
4. **阅读并核对双视图隔离原则**：如果现在要新增一个“本地模型延迟监控面板”，它应当挂载到哪一个 `ui-slots` 区域？需要订阅哪类数据流？怎样做才能保证它绝不会反向 import `ui-chat` 的内部组件？
