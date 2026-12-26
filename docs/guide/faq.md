# 小白常见问题排查 (FAQ)

## 1. 没有 DeepSeek API Key 可以学完整套教程吗？

**完全可以！** 本仓库的所有示例代码、6 个大作业、18 个单元测试以及 `pnpm mini-dsh` 交互终端都内置了离线 `MockLlmAdapter`。它会真实模拟流式输出（包括推理 `reasoning-delta`、正文 `text-delta` 和工具调用 `tool-call-delta`）、429 限流重试、工具并发与子代理委派。

当你准备好真实 API Key 时，只需设置 `DEEPSEEK_API_KEY` 环境变量即可无缝切换。

## 2. 运行 `pnpm install` 时提示 `ERR_PNPM_IGNORED_BUILDS` 怎么办？

pnpm v10+ 默认禁止依赖执行构建脚本（如 `esbuild`）。本项目根目录已经配置好了 `pnpm-workspace.yaml`：

```yaml
packages:
  - '.'

allowBuilds:
  esbuild: true
```

请确保你位于项目根目录再执行 `pnpm install`。

## 3. 为什么拉取官方源码 `scripts/fetch-dsh.sh` 超时？

GitHub 在部分网络环境下需要配置代理。只需在运行脚本前指定代理环境变量即可：

```bash
https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890 bash scripts/fetch-dsh.sh
```

## 4. 我准备把本项目推到我自己的 GitHub 仓库，怎么开启在线文档（GitHub Pages）？

本仓库已经内置了 `.github/workflows/deploy-docs.yml` 自动部署流水线！你只需 3 步：

1. 将本地代码推送到你的 GitHub 仓库 `main` 分支。
2. 打开 GitHub 仓库页面的 **Settings → Pages**。
3. 将 **Build and deployment → Source** 改为 **GitHub Actions**。

此后每次 `git push` 到 `main`，GitHub Actions 会自动构建 VitePress 并发布你的专属在线文档站点（URL 通常为 `https://<你的用户名>.github.io/<仓库名>/`）。

## 5. `reference/deepseek-harness/` 会被我不小心提交到自己的 GitHub 仓库吗？

**不会！** `.gitignore` 已经明确忽略了 `reference/deepseek-harness/`，同时保留了 `scripts/fetch-dsh.sh` 供你和其他学习者按需拉取，确保你的 Git 历史干净轻量。
