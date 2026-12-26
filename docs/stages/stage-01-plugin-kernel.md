# 阶段 1：万物皆插件（仿 Cordis 微内核）

> [!TIP]
> **阶段 1 已全面升级为 5 讲书本级深度分卷 + 完整独立宿主引擎项目 `mini-cordis-engine`！**

请从以下目录按顺序阅读全新精写正文：

1. **[1.1 从 300 行脚本到失控巨兽：为什么 DeepSeek Harness 选择“万物皆插件”](/stages/stage-01/01-why-everything-is-a-plugin)**
2. **[1.2 Context IoC、声明式 `inject` 与「能力 Seam 三角模型」](/stages/stage-01/02-context-ioc-and-capability-seams)**
3. **[1.3 五种事件分发模式与 Waterfall 洋葱中间件深度实战](/stages/stage-01/03-five-event-dispatch-modes)**
4. **[1.4 作用域树、可逆副作用与零停机热重载（HMR）](/stages/stage-01/04-scope-tree-effects-and-hmr)**
5. **[1.5 大作业实战：从零构建『MiniCordis 可热插拔自动化宿主引擎』](/stages/stage-01/05-capstone-plugin-host-engine)**

## 快速运行

```bash
pnpm stage1:ex1       # 共享上下文与声明式依赖注入
pnpm stage1:ex2       # 5 种事件分发模式
pnpm stage1:ex3       # 作用域隔离与可逆副作用清理
pnpm stage1:ex4       # 能力 Seam 热替换演示
pnpm stage1:capstone  # 宿主引擎端到端演示
pnpm stage1:cli       # 交互式 MiniCordis 宿主控制台
pnpm test stages/stage-01-plugin-kernel
```
