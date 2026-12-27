# 常见问题排查 (FAQ)

## 1. 我完全是大一新生，没学过后端/OS/AI，真的能看懂吗？

**能。** 这正是本次五部曲重构的核心目标：请严格按 **新生起步室（4 篇）→ TS 前置课（4 篇）→ 大模型原理与训练（5 篇）→ 阶段 0～11 → 阶段 12 总装与扩展** 的顺序阅读。每遇到一个新概念，书里都会先给生活直觉和 3 个数字的小例子，再上公式和代码。

## 2. 没有 DeepSeek API Key 或显卡，可以学完整套教程吗？

**完全可以！** 本书的大模型实验库（`stages/llm-training-lab/`）用纯 TypeScript 实现了可运行的迷你矩阵与梯度更新，不需要 GPU 或 Python；全部 13 个 Agent 阶段和 `pnpm dsh` 启动器都内置高保真离线模拟器。当你准备好真实 API Key 时，只需设置 `DEEPSEEK_API_KEY` 环境变量即可无缝直连真实模型：

```bash
DEEPSEEK_API_KEY=sk-你的密钥 pnpm dsh --prompt "解释一下这个目录的结构"
```

## 3. 怎么使用每一阶段的 `starter/` 练习骨架？

每个阶段（含 `stages/llm-training-lab/` 和 `stages/stage-12-unified-dsh-and-extensions/`）都提供了可编译的 `starter/` 目录，里面包含完整的 TypeScript 类型签名、分步 `TODO` 提示和配套的 `starter.test.ts`：

```bash
# 运行单个阶段的练习测试（默认会报 TODO 红灯，指导你逐个实现）
pnpm test:starter stages/stage-01-plugin-kernel/starter

# 全部写完后验收参考实现
pnpm typecheck && pnpm test
```

## 4. `pnpm dsh` 启动的是哪一阶段的代码？

`pnpm dsh` 直接启动 **阶段 12 终极总装运行时**（`stages/stage-12-unified-dsh-and-extensions/capstone/cli.ts`），把阶段 1～11 共 30 个核心服务装进同一个 `MiniContext` 宿主里。你可以这样玩：

```bash
# 打印叠加后的配置树 JSON
pnpm dsh --profile web --dump-config

# 启动带代码审查插件与真实 Web Studio 的完整系统
pnpm dsh --web --with-review-plugin
```

## 5. 运行 `pnpm install` 时提示 `ERR_PNPM_IGNORED_BUILDS` 怎么办？

pnpm v10+ 默认禁止依赖执行构建脚本（如 `esbuild`）。本项目根目录已经配置好了 `pnpm-workspace.yaml`：

```yaml
packages:
  - '.'

allowBuilds:
  esbuild: true
```

请确保你位于项目根目录再执行 `pnpm install`。

## 6. 阶段 10 的 `git worktree` 实验提示缺少 `user.name` 或 `user.email` 怎么办？

本书的自动化测试已经显式传入 `-c user.name=DSH -c user.email=dsh@example.com`，不依赖全局 Git 配置。如果你自己在空仓库里手动试验 `git commit`，也可以先执行：

```bash
git config user.name "Your Name"
git config user.email "you@example.com"
```

## 7. 我准备把本项目推到自己的 GitHub 仓库，怎么开启在线文档（GitHub Pages）？

本仓库已经内置了 `.github/workflows/deploy-docs.yml` 自动部署流水线！只需 3 步：

1. 将本地代码推送到你的 GitHub 仓库 `main` 分支。
2. 打开 GitHub 仓库页面的 **Settings → Pages**。
3. 将 **Build and deployment → Source** 改为 **GitHub Actions**。

此后每次 `git push` 到 `main`，GitHub Actions 会自动构建 VitePress 并发布你的专属在线文档站点。
