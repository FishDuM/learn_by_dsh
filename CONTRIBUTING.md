# 贡献指南 (Contributing)

感谢你对 **Learn Agent with DSH** 的关注！无论是修复文档错别字、补充小白易懂的图示，还是为 Mini-DSH 添加新的示例插件，都非常欢迎。

## 本地开发与检查

在提交 Pull Request 之前，请先在本地运行全套检查：

```bash
# 1. 安装依赖
pnpm install

# 2. TypeScript 严格类型检查
pnpm typecheck

# 3. 运行全部 6 个阶段的自动化单元测试
pnpm test

# 4. 验证 VitePress 在线文档构建无报错
pnpm docs:build
```

## 目录约定

- **教程文档**放在 `docs/stages/` 或 `docs/guide/`，代码块必须标明语言（如 ` ```ts `、` ```bash `）。
- **图示资源**放在 `docs/public/images/`，优先使用轻量、清晰的 SVG。
- **阶段代码**放在 `stages/stage-0X-xxx/` 下，新增大作业功能请同步补充对应的 Vitest 测试用例，并保持**无需外部 API Key 即可离线运行通过**。

## 提交信息风格

推荐使用 Conventional Commits 规范：
- `docs: 补充阶段 4 单调守卫原理解析`
- `feat(stage-06): 为 Mini-DSH 新增自定义工具示例`
- `fix(stage-03): 修复 SSE 断行拼接边界问题`
- `test: 补充上下文压缩配对边界用例`
