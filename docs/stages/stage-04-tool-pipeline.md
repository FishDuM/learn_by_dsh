# 阶段 4：工具注册表与受守卫的执行流水线（Tools Seam）

> [!TIP]
> **阶段 4 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `Guarded Workspace Runner`（6 步流水线 + 单调守卫 + 交互审批 + Spill 大输出溢写 + Read-Before-Edit 防线）！**

请按顺序阅读全新精写正文：

1. **[4.1 声明式 Tool Schema DSL、严格参数校验与白名单投影](/stages/stage-04/01-tool-schema-and-validation)**
2. **[4.2 六步受守卫执行流水线：Waterfall 策略、交互审批与单调安全守卫](/stages/stage-04/02-six-stage-guarded-pipeline)**
3. **[4.3 并行安全池、独占屏障与严格模型顺序提交](/stages/stage-04/03-parallel-pool-and-exclusive-barrier)**
4. **[4.4 2026 上下文减负利器：Spill 大输出溢写与 Read-Before-Edit 先读后改防线](/stages/stage-04/04-spill-storage-and-fs-guards)**
5. **[4.5 阶段 4 大作业实战：从零构建『Guarded Workspace Runner』](/stages/stage-04/05-capstone-guarded-workspace-runner)**

## 快速运行

```bash
pnpm stage4:ex1       # defineTool 参数 Schema 与白名单投影
pnpm stage4:ex2       # pre-execute 审批与单调安全守卫
pnpm stage4:ex3       # 并行安全池 vs 独占屏障调度
pnpm stage4:ex4       # Spill 大输出溢写与 Read-Before-Edit
pnpm stage4:capstone  # 全链路安全与调度演示
pnpm stage4:cli       # 启动交互式受守卫工具执行器
pnpm test stages/stage-04-tool-pipeline
```
