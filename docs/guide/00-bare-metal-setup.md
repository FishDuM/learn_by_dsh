# 第 0 篇：零软件裸机装机与环境全配置（macOS / Windows / Linux）

假设你手里现在只有一台刚拆封的电脑——没有装过 Python，没有装过 Node.js，没有装过 Git，甚至连代码编辑器都没下载。这一篇带你**一步不跳**地把整套双工程开发环境（`llm-from-scratch/` + `my-dsh/`）亲手装起来，并跑通第一次真实的 **PyTorch 矩阵乘法** 和 **TypeScript 自动化测试**。

> **装机铁律**：每一节结尾都有一条「验证命令」。只有看到与本文一致的预期输出，再往下走下一步；遇到红字报错不要跳过，直接对照本节底部的「常见踩坑急救」排查。

---

## 1. 先认识我们要装的 5 个工具（各干什么用）

![五件核心开发工具装配图：终端、Git、Python+PyTorch、Node+pnpm 与 VS Code](/images/f00-bare-metal-stack.svg)

不需要一次背完所有概念，先把这张装配清单刻在脑海里：

| 工具 | 负责工程 | 一句话角色 | 最低要求 |
| :--- | :--- | :--- | :--- |
| **终端（Terminal）** | 全部 | 用文字向操作系统发命令、启动程序、看报错 | 系统自带即可 |
| **Git** | 全部 | 代码版本时光机、拉取源码、创建 `git worktree` 隔离目录 | `>= 2.40` |
| **Python + `.venv` + PyTorch** | `llm-from-scratch/` | 真机训练大模型、微调（LoRA/QLoRA）、GRPO 强化学习 | Python `3.11 ~ 3.13` |
| **Node.js + pnpm** | `my-dsh/` & 文档站 | 运行 TypeScript、React 前端、TUI 终端与 Monorepo 管理 | Node `>= 20`（推荐 22 LTS） |
| **VS Code** | 全部 | 写代码、看类型报错红线、断点调试 | 最新稳定版 |

---

## 2. 第一步：打开终端并装好系统包管理器

包管理器就像是“**专门给程序员用的无广告应用商店**”——敲一行命令就能把 Git、Python、Node.js 干净地装好并自动配置环境变量，不用去各个网站翻找安装包。

### macOS（Apple Silicon M1/M2/M3/M4 推荐）

1. 按 `Command + 空格`，输入 `Terminal`（或后续换装体验更好的 `iTerm2`）回车打开。
2. 先安装苹果官方命令行开发工具（提供 `git`、`clang` C/C++ 编译器，后面编译 `node-pty` 原生终端模块也会用到）：

```bash
xcode-select --install
```

弹出对话框后点击「安装」，等待完成。如果提示 `already installed`，直接跳过。

3. 安装 **Homebrew** 包管理器：

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

> **Apple Silicon 必看**：安装结束时终端会提示两行 `Next steps`，一定要复制执行它们，把 `/opt/homebrew/bin` 加进你的 `PATH`，否则重启终端后会报 `zsh: command not found: brew`。

4. 验证：

```bash
brew --version
# 预期输出类似：Homebrew 4.x.x
```

### Windows 10 / 11（强烈推荐配合 WSL2）

做底层操作系统、进程组（`killpg`）、Linux 命名空间沙箱（Bubblewrap/Landlock）和 PyTorch 训练时，**WSL2（Windows Subsystem for Linux）** 能让你在 Windows 上获得与生产服务器 100% 一致的 Linux 体验：

1. 在开始菜单搜索 **PowerShell**，右键选择「以管理员身份运行」。
2. 执行一键安装 Ubuntu WSL2：

```powershell
wsl --install -d Ubuntu-24.04
```

3. 按提示重启电脑后，打开新出现的 `Ubuntu` 终端，设置一个英文用户名和密码。此后本教程里所有 Linux/macOS 命令都可以直接在 WSL2 里照抄执行。
4. （可选）如果你只用原生 Windows：Windows 11 已自带 `winget` 包管理器（执行 `winget --version` 验证）。

### Linux（Ubuntu / Debian）

```bash
sudo apt update && sudo apt install -y curl git build-essential ca-certificates
```

---

## 3. 第二步：安装并配置 Git（含 SSH 密钥）

```bash
# macOS
brew install git

# Ubuntu / WSL2
sudo apt install -y git

# Windows 原生（未用 WSL2）
winget install --id Git.Git -e --source winget
```

验证安装并设置你的提交身份（把引号内容换成你的真实信息）：

```bash
git --version
git config --global user.name "YourName"
git config --global user.email "you@example.com"
git config --global init.defaultBranch main
```

（可选但推荐）为 GitHub 生成现代 `ed25519` SSH 密钥，以后 `git push` 再也不用输密码：

```bash
ssh-keygen -t ed25519 -C "you@example.com"
# 一路回车即可；然后查看公钥内容并粘贴到 GitHub → Settings → SSH and GPG keys
cat ~/.ssh/id_ed25519.pub
```

---

## 4. 第三步：安装 Node.js 22 LTS 与 pnpm

我们直接安装当前最稳健的 **Node.js 22 LTS**，再启用现代高速包管理器 **pnpm**：

```bash
# macOS
brew install node@22 pnpm
echo 'export PATH="/opt/homebrew/opt/node@22/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc

# Ubuntu / WSL2（使用 NodeSource 官方仓库）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo corepack enable && corepack prepare pnpm@latest --activate

# Windows 原生
winget install --id OpenJS.NodeJS.LTS -e
npm install -g pnpm
```

验证：

```bash
node -v   # 预期：v22.x.x（>= v20 即可）
pnpm -v   # 预期：10.x ~ 12.x
```

### 常见踩坑急救：`ERR_PNPM_IGNORED_BUILDS`

pnpm 10+ 为了安全默认拦截依赖的构建脚本（例如 `esbuild` 和后面会用到的 `node-pty`）。本仓库根目录的 `pnpm-workspace.yaml` 已经配置了 `allowBuilds: { esbuild: true }`，**请确保你在仓库根目录执行 `pnpm install`**。

---

## 5. 第四步：安装 Python 3.13、创建 `.venv` 并装通 PyTorch（MPS / CUDA / CPU）

![.venv 独立工具房与 llm-from-scratch / my-dsh 双工程目录地图](/images/f00-venv-and-workspace.svg)

**为什么一定要用虚拟环境 `.venv`？**  
因为系统自带的 Python 可能同时被其他软件依赖。如果把 PyTorch、Transformers 等几十个大包直接塞进全局 Python，迟早会发生版本打架。`.venv` 就像给本项目划出的一间**独立工具房**，想装什么随便装、想删掉重建只需要 `rm -rf .venv`。

### 5.1 安装 Python 3.11 ~ 3.13

```bash
# macOS
brew install python@3.13

# Ubuntu / WSL2
sudo apt install -y python3 python3-venv python3-pip

# Windows 原生
winget install --id Python.Python.3.13 -e
```

验证：`python3 --version`（应输出 `Python 3.11.x` ~ `3.13.x`）。

### 5.2 在项目根目录创建 `.venv` 并安装 PyTorch

```bash
# 1. 创建本地隔离虚拟环境（已写入 .gitignore，绝不会误提交到 Git）
python3 -m venv .venv

# 2. 激活虚拟环境（Linux / macOS / WSL2）
source .venv/bin/activate
# Windows PowerShell 则执行：.venv\Scripts\Activate.ps1

# 3. 升级 pip 并按你的显卡硬件选择一条命令安装 PyTorch：
python -m pip install --upgrade pip

# 情况 A：macOS Apple Silicon (M1/M2/M3/M4) — 自动包含 MPS Metal GPU 加速
pip install torch numpy pytest

# 情况 B：Linux / WSL2 / Windows + NVIDIA 显卡（CUDA 12.4）
# pip install torch --index-url https://download.pytorch.org/whl/cu124
# pip install numpy pytest

# 情况 C：无独立显卡（纯 CPU 也能跑通本教程全部小模型实验）
# pip install torch --index-url https://download.pytorch.org/whl/cpu
# pip install numpy pytest
```

### 5.3 两个真实高频踩坑急救

1. **macOS python.org 安装器报 `SSL: CERTIFICATE_VERIFY_FAILED`**：  
   这是因为 Python 没挂载系统根证书。临时加上 `SSL_CERT_FILE=/etc/ssl/cert.pem` 即可立即恢复：
   ```bash
   SSL_CERT_FILE=/etc/ssl/cert.pem REQUESTS_CA_BUNDLE=/etc/ssl/cert.pem .venv/bin/pip install torch numpy pytest
   ```
   （也可运行一次 `/Applications/Python\ 3.13/Install\ Certificates.command` 一劳永逸。）
2. **下载 PyTorch 太慢或超时**：  
   - 若你有本地代理：在命令前加 `https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890`；
   - 国内直连可加 `-i https://pypi.tuna.tsinghua.edu.cn/simple`（清华大学镜像源）。

---

## 6. 第五步：安装 VS Code 与 4 个必备扩展

1. 从官网下载安装 [Visual Studio Code](https://code.visualstudio.com/)。
2. 在左侧扩展商店搜索并安装这 4 个官方扩展：
   - **Python** & **Pylance**（Microsoft 官方：语法高亮、跳转、类型提示）
   - **ESLint**（前端/TypeScript 代码规范检查）
   - **GitLens**（直观查看每一行代码的历史改动）
   - **Markdown All in One**（顺手写笔记和预览文档）
3. 在 VS Code 打开本仓库根目录后，按 `Cmd+Shift+P`（Windows 按 `Ctrl+Shift+P`），输入 `Python: Select Interpreter`，选中 **`.venv/bin/python`**。

---

## 7. 最终一站式验收（全部通过才算装机完成）

在仓库根目录执行下面 4 条命令：

```bash
# 1. 安装 TypeScript / VitePress / Vitest 工作区依赖
pnpm install

# 2. 运行 TypeScript 严格类型检查与自动化测试（my-dsh/packages/util）
pnpm typecheck && pnpm test

# 3. 实测你的 Python 3.13 + PyTorch MPS/CUDA/CPU 真实矩阵乘法算力
pnpm py:env-check

# 4. 运行 M01-M02 全部 Python 底层实验测试
pnpm py:test
```

当你看到 `pnpm py:env-check` 打印出类似下面的真实输出，并且 `pnpm test` 与 `pnpm py:test` 全部绿灯通过：

```text
Device selected : mps   (或 cuda / cpu)
Matmul 1024x1024: OK  (elapsed: ~X.X ms)
```

环境已经准备就绪。接下来，先花 3 分钟浏览 [全书八卷总路线图](/guide/roadmap) 了解整体顺序，然后进入 **[第 1 篇：5 分钟写出第一个程序](/guide/01-first-program)** 或 **[F01-1：Python 变量、数字与字符串](/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings)**。
