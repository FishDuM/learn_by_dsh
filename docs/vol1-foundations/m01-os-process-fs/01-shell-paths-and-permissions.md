# 01. Shell 分词、路径安全与 POSIX 权限：守住 Agent 文件系统的第一道防线

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：怎么不让 AI 或程序“顺着路径跑出你的项目文件夹”。** 你不需要先背下所有 Linux 命令，只要跟着看清“终端怎么拆命令”和“软链接怎么指路”，就能亲手写出防越界的安全代码。文末的 `进阶深潜` 折叠块（大厂面试与 `3FS` 集群存储）是选读内容，初学时可以先跳过，先把主线跑通。
:::

![Shell 分词 argv 与 inode 目录项关系示意图](/images/m01-shell-argv-inode.svg)

当你第一次在终端里敲下 `ls -la /tmp` 或者在 AI Coding Agent 里让模型“帮我读一下 `src/index.ts`”，表面上只是一行轻飘飘的文字交互，背后却横跨了操作系统的三层核心契约：**Shell 命令分词契约**、**文件系统路径与 inode 寻址契约**、以及 **POSIX 权限位访问控制契约**。绝大多数线上安全事故（包括路径穿越读走 `/etc/passwd`、通过软链接逃逸修改宿主机 SSH 私钥、以及因为 macOS `/var` 指向 `/private/var` 导致沙箱误判）都源于工程师把“路径”当成普通字符串，把“命令”当成自然语言。

这一章我们从零基础出发，逐词拆解这些底层概念，先亲手写出一个会被击穿的“天真版”路径校验函数并当场跑崩，再沿着 `V1 → V2 → V3` 一路进化到工业级的 `resolveSafePath`（TypeScript）与 `resolve_safe_path`（Python），最后用真实终端命令观测 inode 与软链接的内核行为，并延伸到 AI Agent 安全与大模型训练集群的存储隔离前沿。

---

## 一、生活直觉与第一性原理

### 1.1 终端命令到底怎么被操作系统理解：argv、引号转义、退出码与 `$PATH`

把终端想象成一家严格按工单干活的工厂前台。你在键盘上敲入一行字符串，真正负责拆解这句话的不是操作系统内核，而是 **Shell**（例如 macOS 默认的 `zsh` 或 Linux 常见的 `bash`）。内核根本看不懂空格、引号或通配符，内核只接受一个标准化的数组——`argv`（argument vector，参数向量）。

比如你输入：

```bash
grep -n "hello world" notes.txt
```

Shell 会经过词法分析（分词、引号去除、变量展开等），把它切成四个独立元素，再交给内核去启动程序：

- `argv[0]`：`"grep"`（要执行的程序名）
- `argv[1]`：`"-n"`（选项参数）
- `argv[2]`：`"hello world"`（因为有双引号包裹，中间的空格**不会**触发切分，它被完整保留为一个参数）
- `argv[3]`：`"notes.txt"`（目标文件路径）

这里有三个新手最容易踩坑、但在安全与工程上极其关键的规则：

1. **单引号 vs 双引号 vs 反斜杠**：单引号 `'...'` 是“绝对原样”，里面的一切字符（包括 `$HOME` 和空格）都失去特殊含义；双引号 `"..."` 会保留空格，但依然允许 `$VAR` 变量展开和反斜杠转义；反斜杠 `\` 只转义紧跟其后的那一个字符。如果你写 `rm -rf $DIR/` 而 `$DIR` 刚好是空字符串或包含空格，Shell 会在你不知情的情况下把它拆成灾难性的参数列表。
2. **`$PATH` 查找机制**：为什么输入 `python3` 就能运行，而不需要输入 `/usr/bin/python3`？因为 Shell 会按冒号 `:` 分隔的顺序遍历环境变量 `$PATH` 中的每一个目录，找到第一个同名且具备可执行权限的文件就执行它。如果某天你遇到 `command not found`，第一反应应该是检查 `echo $PATH` 和 `which python3`，而不是怀疑系统坏了。
3. **退出码（Exit Code）**：每个程序结束时都会向父进程交回一个 `0 ~ 255` 的整数作为“工单结案状态”，保存在 Shell 的 `$?` 变量里。POSIX 约定 **`0` 代表成功，任何非 `0` 都代表失败或异常**（例如 `1` 是一般性错误，`2` 是命令行用法错误，`126` 是找到文件但不可执行，`127` 是找不到命令，`128 + 信号编号` 是被信号杀掉，比如 `137 = 128 + 9` 代表被 `SIGKILL` 强制终止）。

### 1.2 文件系统树、inode、硬链接与软链接

很多人以为“文件是存放在文件夹里的盒子”，文件夹名字就等于文件内容。在 POSIX（Unix / Linux / macOS）的世界里，真实结构比这优雅得多，也危险得多：**文件名和文件内容是彻底分离的**。

你可以把文件系统想象成一本巨大的图书馆：

- **目录（Directory）**：它本质上只是一张特殊的“检索卡片”，里面记录的是 `<文件名, inode 编号>` 的映射表。它并不真的把文件内容塞在自己肚子里。
- **inode（Index Node，索引节点）**：这才是文件真正的“档案卡”。每份文件都有一个唯一的编号（在同一个文件系统分区内唯一）。inode 里存着文件的大小、所有者 UID、所属组 GID、POSIX 权限位、时间戳（atime/mtime/ctime）、硬链接计数（link count），以及**指向磁盘真实数据块（Data Blocks）的指针**。注意：inode 里**不包含文件名**！

理解了“目录项 → inode → 数据块”这三层间接关系，你就能一秒分清硬链接和软链接：

- **硬链接（Hard Link）**：在目录卡片里再写一行 `<新名字, 同一个 inode 编号>`。两个名字地位完全平等，指向同一张档案卡和同一堆数据块。每增加一个硬链接，inode 里的引用计数 `+1`；执行 `rm` 删除一个名字只是把引用计数 `-1`，只有计数降到 `0` **并且没有任何进程还打开着这个文件**时，操作系统才会真正回收数据块。限制是硬链接不能跨文件系统分区，也不能随意指向目录（防止目录树成环）。
- **软链接（Symbolic Link / Symlink）**：它自己拥有一个**独立的 inode**，里面的数据块只存着另一条**路径字符串**（比如 `"../../etc/passwd"`）。你可以把它理解成“桌面快捷方式”或“指路牌”。正因为它只是记录路径文本，所以它可以跨分区、可以指向目录、也可以指向一个还不存在的目标（悬空软链接，dangling symlink）。

这正是 **macOS 最著名的真实工程坑** 的根源：在 macOS 上，系统根目录里的 `/var`、`/tmp` 和 `/etc` 其实都是**软链接**，它们分别指向 `/private/var`、`/private/tmp` 和 `/private/etc`。如果你在代码里记录的 workspace 根目录是 `/var/folders/xx/ws`，而系统某一步调用了 `realpath` 解析出了 `/private/var/folders/xx/ws/a.txt`，两者做朴素字符串前缀对比就会瞬间误报“路径越界”！

![软链接解析与原子写入流程示意图](/images/m01-symlink-and-atomic-write.svg)

### 1.3 POSIX `rwx` 权限位与 `chmod`

每次你运行 `ls -l`，最左边那一串 10 个字符（比如 `-rwxr-xr--` 或 `drwxr-x---`）就是 POSIX 的最小权限模型：

- 第 1 个字符表示文件类型：`-` 是普通文件，`d` 是目录，`l` 是软链接。
- 接下来 9 个字符每 3 个一组，依次对应：**所有者（User / `u`）**、**所属组（Group / `g`）**、**其他人（Others / `o`）**。
- 每组里的 `r`（读，`4`）、`w`（写，`2`）、`x`（执行，`1`）按二进制权重相加，就得到了经典的八进制数字表示法，例如 `chmod 755 script.sh` 代表 `u=rwx (4+2+1=7), g=rx (4+1=5), o=rx (4+1=5)`；而私钥文件通常要求 `chmod 600 id_ed25519`（仅所有者可读写，其他人零权限）。

新手最容易忽略的一个核心差异是：**`rwx` 对“目录”的含义和普通文件完全不同**：

- 对目录有 `r`：可以列出这个目录里有哪些文件名（`ls`）。
- 对目录有 `w`：可以在这个目录里创建、删除、重命名文件（注意：删不删得掉一个文件，取决于你对**所在目录**有没有 `w` 权限，而不是你对文件本身有没有 `w` 权限！）。
- 对目录有 `x`：可以“穿过”这个目录（`cd` 进去，或通过路径访问它里面的已知文件）。如果一个目录是 `rw-` 而没有 `x`，就算你知道里面有个 `a.txt`，内核也会拒绝你访问它。

---

## 二、先写“天真版”并亲手跑崩

假设我们正在给一个 AI Agent 写 `read_file` 工具，必须确保它只能读取工作区 `/tmp/demo-ws` 内部的文件。一个零基础工程师最直觉的写法，往往是“拼路径 + `startswith` 判断前缀”。

下面我们亲手构造两个实验：**天真 Node.js 版** 和 **真实攻击面演示**。在终端运行以下脚本，直接看它怎么被三种常见攻击手法瞬间打穿：

```bash
mkdir -p /tmp/demo-ws /tmp/demo-ws-evil
echo "SECRET_PROD_TOKEN=sk-prod-999" > /tmp/demo-ws-evil/secret.env
echo "HOST_PRIVATE_KEY=BEGIN_OPENSSH" > /tmp/host-secret.txt
ln -sf /tmp/host-secret.txt /tmp/demo-ws/innocent-link.txt

node -e '
const path = require("node:path");
const fs = require("node:fs");

function naiveResolve(root, userPath) {
  const joined = path.resolve(root, userPath);
  if (!joined.startsWith(root)) {
    throw new Error("Blocked: " + joined);
  }
  return joined;
}

const root = "/tmp/demo-ws";
const attacks = [
  "../demo-ws-evil/secret.env",
  "innocent-link.txt",
  "sub/\0ignored.txt",
];

for (const a of attacks) {
  try {
    const p = naiveResolve(root, a);
    console.log("BYPASSED ->", JSON.stringify(a), "=>", p);
    console.log("   READ:", fs.readFileSync(p, "utf8").trim());
  } catch (err) {
    console.log("ERROR ->", JSON.stringify(a), "=>", err.message);
  }
}
'
```

在 macOS 或 Linux 上运行，你会亲眼看到以下灾难性输出：

```text
BYPASSED -> "../demo-ws-evil/secret.env" => /tmp/demo-ws-evil/secret.env
   READ: SECRET_PROD_TOKEN=sk-prod-999
BYPASSED -> "innocent-link.txt" => /tmp/demo-ws/innocent-link.txt
   READ: HOST_PRIVATE_KEY=BEGIN_OPENSSH
ERROR -> "sub/\u0000ignored.txt" => The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '/tmp/demo-ws/sub/\x00ignored.txt'
```

看清楚这三条崩溃现场背后暴露的三个致命漏洞：

1. **兄弟目录前缀碰撞（Prefix Collision）**：`"/tmp/demo-ws-evil/secret.env".startsWith("/tmp/demo-ws")` 返回了 `true`！因为纯字符串根本不知道路径分隔符 `/` 才是目录边界。只要黑客在你的工作区旁边建一个同前缀的目录（比如 `/workspace-backup` 或 `/app-logs`），你的防线就形同虚设。
2. **软链接逃逸（Symlink Escape）**：`path.resolve` 是纯词法运算，**它根本不访问文件系统**！所以 `innocent-link.txt` 在字符串层面老老实实待在 `/tmp/demo-ws/` 下，但一旦 `fs.readFileSync` 把它交给操作系统内核，内核顺着软链接指路牌直接读走了 `/tmp/host-secret.txt`。
3. **空字节注入（NUL Byte Injection）**：在 C 语言和底层 POSIX 系统调用里，字符串以 `\0` 结尾。虽然新版 Node.js 和 Python 会在绑定层拦截它并抛异常，但如果不主动在入口拒绝 `\0`，异常栈和错误处理路径可能泄露敏感目录信息，甚至在某些原生扩展里触发截断漏洞。

还有一个更隐蔽的**第四个漏洞**：如果目标文件**还不存在**（比如 Agent 准备调用 `write_file` 创建 `link-to-etc/pwn.conf`，其中 `link-to-etc` 是指向 `/etc` 的软链接），直接对完整路径调用 `fs.realpathSync` 会因为文件不存在而抛出 `ENOENT`，很多开发者一慌张就写成 `catch { return path.resolve(root, userPath) }`——这一 `catch`，软链接逃逸的防线又被彻底打开了。

---

## 三、从 V1 → V2 → V3 分步手敲修复

现在我们用严谨的工程思维，把路径校验函数一步步加固到生产级。

### 3.1 V1：修复目录边界判定（告别 `startswith`）

第一步先把纯字符串前缀匹配换成**语义化的路径边界判断**：

- 在 TypeScript/Node.js 里，用 `path.relative(root, target)` 计算相对路径：只要结果不以 `..` 开头（且不等于 `..`），并且不是绝对路径（防止 Windows 跨盘符），`target` 才真正位于 `root` 之内。
- 在 Python 里，用标准库的 `os.path.commonpath([root, target]) == root` 来判断公共祖先目录是否严格等于 `root`。

这样 `"/tmp/demo-ws-evil/secret.env"` 相对于 `"/tmp/demo-ws"` 会得到 `"../demo-ws-evil/secret.env"`，立刻被拦在门外。

### 3.2 V2：接入 `realpath`，解决软链接逃逸与 macOS `/var → /private/var`

第二步必须让**文件系统真实参与解析**，而不能只做字符串算术：

1. **先对 `workspaceRoot` 做 `realpath`**：这会把 macOS 上的 `/var/...`、`/tmp/...` 统一归一化成 `/private/var/...`、`/private/tmp/...`。如果你漏了这一步，只对 `target` 做 `realpath`，在 macOS 上连合法文件 `a.txt` 都会因为 `/private/tmp/ws/a.txt` vs `/tmp/ws/a.txt` 而被误判越界。
2. **在入口显式拒绝空字节 `\0`**（`NUL byte`）。
3. **对 `target` 做 `realpath`**：展开路径中所有的 `.`、`..` 以及每一级目录的软链接。

### 3.3 V3：处理“尚不存在的目标文件”并对齐双语言工业实现

现在解决最棘手的第四个漏洞：当 Agent 要新建文件 `symlink-dir/new/deep/file.txt` 时，文件本身还不存在，怎么办？

核心算法非常干净，称为**最深已存在祖先回溯（Deepest Existing Ancestor Resolution）**：

1. 把目标路径从右向左逐级剥离（`dirname`），把剥下来的文件名压入 `missingParts` 栈中；
2. 不断重复，直到找到一个**真实存在于磁盘上**的祖先目录 `cursor`；
3. 对这个已存在的 `cursor` 执行 `realpath`（此时内核会忠实展开它路径上的所有软链接！）；
4. 再把 `missingParts` 按反向顺序拼接回去，得到完全展开后的 `realTarget`；
5. 最后再做一次边界检查（`path.relative` 或 `os.path.commonpath`）。

值得一提的是，Python 3.10+ 的 `os.path.realpath` 默认已经内置了这个“展开到最深已存在祖先再拼接后缀”的行为；而在 Node.js/TypeScript 里，`fs.realpathSync` 遇到不存在的路径会直接抛 `ENOENT`，所以我们必须亲手写出这段循环回溯。

下面是与 `my-dsh` 安全工具语义完全对齐的完整 TypeScript 实现：

```typescript
import fs from 'node:fs'
import path from 'node:path'

function isWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(rel)
}

function realpathAllowMissing(candidatePath: string): string {
  const missingParts: string[] = []
  let cursor = path.resolve(candidatePath)

  while (true) {
    try {
      const resolvedBase = fs.realpathSync(cursor)
      return missingParts.length === 0
        ? resolvedBase
        : path.join(resolvedBase, ...missingParts.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) {
        return path.resolve(candidatePath)
      }
      missingParts.push(path.basename(cursor))
      cursor = parent
    }
  }
}

export function resolveSafePath(workspaceRoot: string, userPath: string): string {
  if (userPath.includes('\0')) {
    throw new Error('路径包含非法空字节 (NUL byte)')
  }
  const realRoot = fs.realpathSync(path.resolve(workspaceRoot))
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(realRoot, userPath)
  const realTarget = realpathAllowMissing(candidate)

  if (!isWithinRoot(realRoot, realTarget)) {
    throw new Error(`路径越界：拒绝访问工作区之外的目标 ${userPath} -> ${realTarget}`)
  }
  return realTarget
}
```

而在 Python 侧，`llm-from-scratch/labs/m01_os/os_labs.py` 中的 `resolve_safe_path` 使用了完全等价的不变量（`os.path.realpath` + `os.path.commonpath` + 捕获跨盘符 `ValueError`）：

```python
import os

def resolve_safe_path(workspace_root: str | os.PathLike[str], user_path: str | os.PathLike[str]) -> str:
    raw_user = os.fspath(user_path)
    if "\x00" in raw_user:
        raise ValueError("路径包含非法空字节 (NUL byte)")

    real_root = os.path.realpath(os.fspath(workspace_root))
    candidate = raw_user if os.path.isabs(raw_user) else os.path.join(real_root, raw_user)
    real_target = os.path.realpath(candidate)

    try:
        common = os.path.commonpath([real_root, real_target])
    except ValueError as exc:
        raise ValueError(f"路径越界：无法与工作区建立公共根路径: {raw_user}") from exc

    if common != real_root:
        raise ValueError(f"路径越界：拒绝访问工作区之外的目标 {raw_user!r} -> {real_target!r}")

    return real_target
```

细看一个很容易被忽视的细节：`realpathAllowMissing` 里如果遇到 `userPath` 是 `innocent-file/child`，其中 `innocent-file` 是普通文件而不是目录，Node.js 会抛出 `ENOTDIR`；而如果遇到 `EACCES`（权限不足）或 `ELOOP`（软链接循环指向自己，如 `a -> b, b -> a`），它**不会**吞掉错误降级，而是直接向上抛出拒绝访问——安全防线的铁律永远是 **Fail-Closed（遇异常默认拒绝）**，绝不能 Fail-Open。

---

## 四、真实 OS / 进程 / 磁盘观测

光靠代码推理不够，工程师必须习惯用系统命令直接“看见”内核里的数据结构。在终端里执行下面这组观测命令，亲眼验证 inode、硬链接、软链接与 macOS `/tmp` 的真相：

```bash
rm -rf /tmp/m01-obs && mkdir -p /tmp/m01-obs
cd /tmp/m01-obs

# 1. 创建原始文件、硬链接和软链接
echo "hello inode" > orig.txt
ln orig.txt hard.txt
ln -s orig.txt soft.txt

# 2. 用 ls -li 查看第一列的 inode 编号、第三列的硬链接计数、以及文件类型首字母
ls -li

# 3. 观测 macOS/Linux 上 /tmp 与 /var 的真实软链接指向
ls -ld /tmp /var

# 4. 用 Python 对比 abspath 与 realpath 的本质差异
python3 -c '
import os
print("abspath(/tmp/m01-obs):", os.path.abspath("/tmp/m01-obs"))
print("realpath(/tmp/m01-obs):", os.path.realpath("/tmp/m01-obs"))
print("realpath(soft.txt):", os.path.realpath("soft.txt"))
'

# 5. 验证删除 orig.txt 后，硬链接依然完好无损，而软链接变成了悬空链接
rm orig.txt
cat hard.txt
cat soft.txt 2>&1 || echo "soft.txt exit code: $?"
```

你会观察到以下三个极具启发性的现象：

1. **`orig.txt` 与 `hard.txt` 的 inode 编号完全相同**，且硬链接计数列显示为 `2`；而 `soft.txt` 有自己**独立的 inode 编号**，文件类型是 `l`，权限位固定显示为 `lrwxrwxrwx`，真正决定你能不能读写的其实是目标文件的权限。
2. 在 macOS 上，`ls -ld /tmp /var` 会明确告诉你 `/tmp -> private/tmp`、`/var -> private/var`；因此 `abspath` 停留在 `/tmp/m01-obs`，而 `realpath` 会穿透软链接返回 `/private/tmp/m01-obs`。
3. 删除 `orig.txt` 后，`hard.txt` 的引用计数从 `2` 降为 `1`，数据块丝毫未损，依然能读出 `"hello inode"`；但 `soft.txt` 因为只存了 `"orig.txt"` 这串路径文本，立刻失效并报 `No such file or directory`，退出码为 `1`。

如果你想在更底层看“系统调用”到底干了什么，Linux 上可以使用 `strace -e trace=openat,lstat,readlink python3 ...`，macOS 上可以了解 `dtruss`（或用 Python/Node 直接打印 `os.lstat` / `os.stat` 对比）：`stat` 会跟随软链接看到目标的 inode，而 `lstat` 会停在软链接本身看到链接文件的 inode。

---

## 五、动手实验与思考题

### 实验 1：用 `pytest` / Python 实测你的路径防线

在仓库根目录运行 Python 验证脚本，确保所有攻击向量均被拦截、所有合法路径均放行：

```bash
python3 -c '
import os, tempfile
from pathlib import Path
import sys
sys.path.insert(0, "llm-from-scratch")
from labs.m01_os.os_labs import resolve_safe_path

with tempfile.TemporaryDirectory() as tmp:
    ws = Path(tmp) / "ws"
    evil = Path(tmp) / "ws-evil"
    ws.mkdir(); evil.mkdir()
    secret = evil / "secret.txt"
    secret.write_text("TOP_SECRET")
    link = ws / "escape.txt"
    link.symlink_to(secret)
    dir_link = ws / "escape-dir"
    dir_link.symlink_to(evil)

    assert resolve_safe_path(ws, "a/b.txt") == os.path.join(os.path.realpath(ws), "a/b.txt")
    for bad in ["../ws-evil/secret.txt", "escape.txt", "escape-dir/new.txt", "x\x00y"]:
        try:
            resolve_safe_path(ws, bad)
            raise AssertionError(f"居然放行了恶意路径: {bad}")
        except ValueError as e:
            print("成功拦截:", bad, "->", e)
'
```

### 实验 2：排错挑战——隐藏的硬链接与 TOCTOU 竞争条件

假设你在做安全代码审查，同事给你看下面这段“先校验再打开”的代码：

```python
safe_path = resolve_safe_path(ws, user_input)
time.sleep(0.05)  # 模拟校验后进行了权限查询或日志上报
content = open(safe_path, "r").read()
```

**思考题**：
1. 为什么在多线程或恶意本地进程并发场景下，这段代码依然可能被攻破？（提示：搜索 **TOCTOU**, Time-of-Check to Time-of-Use。）
2. 如果攻击者把 `ws/data.txt` 换成了指向 `/etc/hosts` 的软链接，或者在 `resolve_safe_path` 之后的一毫秒内把普通目录 `ws/sub` 原子替换成指向 `/etc` 的软链接，你该如何用 POSIX 的 `openat` + `O_NOFOLLOW` 从内核层面彻底消灭这个时间窗口？
3. 在 POSIX 权限模型里，为什么很多 Web/Agent 服务在容器里绝不能以 `root`（UID `0`）运行？如果目录权限是 `700`，但是一个非 `root` 用户拥有一个指向该目录外文件的硬链接，它能绕过目录权限吗？

---

## 六、大厂高频面试追问与前沿拓展

::: details 进阶深潜：大厂底层原理与面试追问（初学可先跳过）

### 面试追问 1：为什么 `path.normalize` / `os.path.normpath` 不能替代 `realpath`？
**回答要点**：`normpath` / `path.resolve` 是纯词法操作，只能折叠 `.` 和 `..`，既不接触磁盘，也完全看不见软链接。如果路径里存在 `a/link/../secret`，纯词法折叠会先消掉 `link/..` 得到 `a/secret`；但内核在真实寻址时，会先解引用 `link` 跳转到目标目录，再执行 `..`——两者的语义完全不同，必须交给 `realpath`（或逐级 `openat` + `O_NOFOLLOW`）解析。

### 面试追问 2：如何防御 AI Agent 工具调用中的“命令注入”和“路径穿越”？
**回答要点**：两道防线必须正交叠加。第一道是**执行层绝不拼接 Shell 字符串**：调用外部工具时优先使用 `execFile` / `subprocess.run([...], shell=False)` 直接传递 `argv` 数组，彻底消灭空格分词、引号逃逸、反引号命令替换和分号拼接注入。第二道是**文件层规范化 + 边界校验 + OS 沙箱**：在应用层使用 `resolveSafePath` 防御前缀碰撞、软链接逃逸与未创建文件逃逸；在生产高危场景下，再叠加操作系统级隔离（Linux 的 `mount namespace` / `bubblewrap` / `seccomp` 或 macOS 的 `sandbox-exec`）形成纵深防御。

### 前沿拓展：从本地 `resolveSafePath` 到 AI 训练集群与 `3FS` 存储视角

理解了 inode、目录项与路径解析的系统开销，你就能看懂大模型基础设施里一个针对训练吞吐定制的架构设计——比如 DeepSeek 开源的高性能分布式文件系统 **3FS（Fire-Flyer File System）**。

在万卡 GPU 训练和大规模推理（例如 KV Cache 卸载与 Checkpoint 读写）场景中，传统的 POSIX 文件系统经常卡在两个地方：
- 频繁的 `open` / `stat` / `realpath` 路径解析会产生海量**元数据（Metadata）随机读**，把目录树和 inode 锁打成瓶颈；
- 传统的硬链接与目录树更新需要强一致性元数据事务。

像 `3FS` 这类面向 AI 工作负载的现代分布式文件系统，利用 NVMe SSD + RDMA 网络以及基于 FoundationDB 的强一致元数据层，把“海量小文件随机读 / 顺序读 Checkpoint”优化到了压榨硬件极限的吞吐量，同时依然保持对 POSIX 目录与文件语义的友好兼容——因为只有理解了最底层的 `inode`、`path`、`fd` 边界，才能在 Agent 沙箱安全与千亿参数训练集群的存储性能之间做出精准的架构权衡。

:::

下一章，我们将走进运行在文件系统之上的生命体——**进程、进程组、环境变量清洗与信号阶梯**，看为什么一个没有做好进程组管理的超时杀进程操作，会让失控的孙子进程永远占满你的 GPU 显存和 CPU 核心。
