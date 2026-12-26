# 阶段 1：万物皆插件——亲手造 Cordis 微内核

> 详细图文教程请阅读 `docs/stages/stage-01/` 下的全部 5 篇正文章节。

## 本阶段目标

深入理解 DeepSeek Harness 的底层骨架 **Cordis**，升级实现带依赖诊断与循环依赖检测的 `MiniCordis` 微内核，并构建一个完整的可热插拔自动化宿主引擎 **`mini-cordis-engine`**。

## 运行示例与完整项目

```bash
pnpm stage1:ex1       # 共享上下文与声明式依赖注入
pnpm stage1:ex2       # 5 种事件分发模式（emit/waterfall/parallel/serial/bail）
pnpm stage1:ex3       # 作用域隔离与可逆副作用清理
pnpm stage1:ex4       # 能力 Seam 三角模型与运行中零停机热切换
pnpm stage1:capstone  # 自动化宿主引擎端到端演示
pnpm stage1:cli       # 启动交互式 MiniCordis 宿主控制台（支持动态 /enable /disable /reload）
```

## 验收测试

```bash
pnpm test stages/stage-01-plugin-kernel
```
