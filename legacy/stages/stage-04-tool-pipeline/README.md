# 阶段 4：工具注册表与受守卫的执行流水线（Tools Seam）

> 详细图文教程请阅读：`docs/stages/stage-04-tool-pipeline.md`

## 本阶段目标

实现 DeepSeek Harness 最具工程含金量的工具流水线：参数 Schema 校验、白名单投影、三段式 waterfall + 单调安全守卫、有界并发池 + 独占屏障调度，以及作用域工具权限过滤。

## 运行示例代码

```bash
pnpm stage4:ex1   # defineTool 参数 Schema DSL 与白名单投影
pnpm stage4:ex2   # pre-execute 审批弹窗 + 单调守卫（安全底线）
pnpm stage4:ex3   # 并行安全工具 vs 独占屏障调度时间线演示
```

## 大作业任务：实现 `ToolRegistry` 完整执行流水线

参考实现位于 `capstone/tool-pipeline.ts`，演示入口位于 `capstone/demo.ts`。

### 验收标准

- [ ] `projectToolSchema()` 只向模型暴露 `name`/`description`/`parameters`
- [ ] `tools/pre-execute` 支持 `allow`/`deny`/`ask`，审批服务缺席时默认 fail-closed 拒绝
- [ ] 单调守卫无法被上层审批绕过
- [ ] 并发安全工具并行执行、非并发安全工具形成独占屏障、结果按模型顺序写入 Session
- [ ] `restrict()` 按作用域链过滤继承工具
- [ ] 运行 `pnpm stage4:capstone` 和 `pnpm test stages/stage-04-tool-pipeline` 全部通过
