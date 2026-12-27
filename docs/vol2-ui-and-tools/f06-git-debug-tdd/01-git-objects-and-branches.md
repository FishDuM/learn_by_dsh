# Git 的底牌：内容寻址对象图与可移动的分支指针

几乎每个刚接触 Git 的开发者，脑海里都会先形成一个看似合理、但其实不太准确的画面：Git 像一个特别聪明的文档比较器，你每提交一次，它就把这次改了哪几行、删了哪几行存成一张“补丁清单”；等你回看历史时，它再把补丁一张张叠起来。

这个理解在早期的版本控制系统（比如 CVS、SVN 的某些存储方式）里确实成立，但在 Git 里并不是这么回事。如果只把它当成“行级 diff 工具”，后面遇到分离头指针（detached `HEAD`）、变基（`rebase`）时哈希值全变、或者“提交好像丢了却又能找回来”这些现象，你会一直觉得 Git 在变魔术。

其实 Git 的底层模型比想象中朴素得多。打开 `.git/` 目录，它本质上是一个**内容寻址的有向无环图（Content-Addressed DAG）**，外加几个只有几十字节的文本指针文件。只要把这张图在白板上画清楚，后面几乎所有 Git 命令都能自己推出来。

![Git 内容寻址对象与 DAG 结构](/images/f06-git-objects-dag.svg)

## 1. Git 不是“存 diff 的工具”，而是“按内容编号的快照库”

当你执行一次 `git commit` 时，Git 关注的并不是“第 12 行把 `timeout` 从 3000 改成了 5000”，而是“**此刻整个项目目录下每个文件到底长什么样**”。

你可能会立刻担心：如果每次提交都拍一张全量快照，项目有 500 个文件，改了一个字符就存 500 个文件，硬盘不会很快爆掉吗？

Git 用一个很经典的设计化解了这个问题：**内容寻址（Content Addressing）**。它不按文件名、也不按版本号给数据编号，而是直接把数据内容送进哈希函数（传统仓库使用 SHA-1，得到 40 位十六进制字符串；现代 Git 也支持 SHA-256），用算出来的哈希值作为这份数据的唯一门牌号。

这样做直接带来三个非常实在的好处：

- **天然去重**：这 500 个文件里，如果 499 个没动过，它们的哈希值和上一次完全一样。Git 不需要再存一份，新的目录快照里只要继续引用原来那个哈希值就行了。
- **天然防篡改**：只要文件里哪怕翻转了一个比特，算出来的哈希值就会面目全非。你可以随时校验仓库里任何一份历史数据有没有在磁盘上损坏。
- **不可变性（Immutability）**：Git 对象一旦写进 `.git/objects/` 就不会被就地修改。所谓的“修改”，永远是创建一个拥有新哈希值的新对象。

这也解释了一个日常工作里常遇到的现象：为什么 `git diff` 看起来像是存了补丁？因为 diff 是 Git 在你查看时**临时算出来的**——它把两个快照里的文件拿出来一对比，展示差异给你看，但底层存的依然是完整快照（当然，为了节省磁盘空间，Git 定期打包 `packfile` 时会做底层二进制 delta 压缩，但那是存储优化层的事，逻辑模型始终是完整快照）。

## 2. 四种不可变对象与 `.git/objects/` 的真实模样

Git 内部只有四种核心对象，把它们的关系理顺，整个仓库的数据结构就全部装进脑子里了：

1. **`blob`（数据块）**：保存单个文件的原始字节内容。有意思的是，`blob` **不包含文件名，也不包含权限和修改时间**。如果项目里有两个一模一样的文件（比如 `a.txt` 和 `b.txt` 内容完全相同），它们在 `.git/objects/` 里只会对应同一个 `blob`。
2. **`tree`（目录树）**：相当于文件夹的清单。每一行记录一个条目：文件模式（比如普通文件 `100644`、可执行文件 `100755`、子目录 `040000`）、对象类型、哈希值，以及名字。`tree` 可以指向 `blob`，也可以指向下一层的子 `tree`，一层层嵌套就还原出了完整的目录结构。
3. **`commit`（提交）**：历史记录的节点。里面记录的信息很少、很干净：一个根 `tree` 的哈希（代表这次提交时的整个项目快照）、零个或多个父提交 `parent` 的哈希、作者和提交者信息（含时间戳），以及你写的提交说明。
4. **`tag`（附注标签）**：就是我们用 `git tag -a v1.0 -m "..."` 创建的对象。它指向某个目标对象（通常是某个 `commit`），额外保存标签名、打标签的人和说明文字。顺带一提，不带 `-a` 的轻量标签（lightweight tag）连对象都不创建，只是一个单纯的引用文件。

这四种对象在磁盘上的存储格式完全统一。Git 先在原始字节前面拼上一小段 ASCII 头部：

```text
<type> <byte_size>\0<raw_content>
```

这里的 `\0` 是 ASCII 码为 0 的空字节（null byte）。接着，Git 对“头部 + 原始内容”整体计算 SHA-1 哈希，比如得到 `e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`（顺便说一句，这是空文件的著名哈希值）。然后 Git 把这段完整字节用 zlib 压缩，存到：

```text
.git/objects/e6/9de29bb2d1d6434b8b29ae775ad8c2e48c5391
```

为什么要用前两位字符建一个子目录（`e6/`），剩下的 38 位做文件名？因为早期的很多文件系统在单个目录下放几万个文件时查找会变慢。拆成 256 个子目录（`00` 到 `ff`）是一种非常务实的工程折中，既简单又把单目录文件数压低了两个数量级。

把 `commit` 的 `parent` 指针连起来，你就得到一张**有向无环图（DAG）**：

- **有向**：每个子提交都指向它的父提交（注意箭头是从新指向旧，而不是从旧指向新）。
- **无环**：因为父提交的哈希值写进了子提交的内容里，计算哈希时父提交必须已经存在，你不可能在没有改写哈希的前提下造出一个“指向未来”的环。
- **合并提交（Merge Commit）**：它只是同时拥有两个（或更多）`parent` 哈希的普通 `commit` 对象而已。

### 对照代码：`readRealGitObject` 是怎么读出真实 Git 对象的

在 `my-dsh/packages/ui-labs/src/git-debug-tdd.ts` 的实验模块里，我们不会去伪造一套假的 Git 模拟器，而是直接用 Node.js 的 `node:fs` 和 `node:zlib` 去读取磁盘上真实的 `.git/objects/` 文件。理解 `readRealGitObject` 的逻辑非常有助于把刚才的概念落到实处：

```ts
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export interface GitObjectInfo {
  hash: string
  type: 'blob' | 'tree' | 'commit' | 'tag'
  size: number
  body: string
}

/**
 * 读取 .git/objects/ 下的松散对象，解压并拆出头部与正文。
 */
export function readLooseGitObject(gitDir: string, hash: string): GitObjectInfo {
  if (!/^[0-9a-f]{40}$/i.test(hash)) {
    throw new Error(`无效的 SHA-1 哈希: ${hash}`)
  }

  const objectPath = path.join(gitDir, 'objects', hash.slice(0, 2), hash.slice(2))
  const compressed = fs.readFileSync(objectPath)
  const raw = zlib.inflateSync(compressed)

  const nulIndex = raw.indexOf(0)
  if (nulIndex === -1) {
    throw new Error(`对象缺少空字节分隔符: ${hash}`)
  }

  const header = raw.subarray(0, nulIndex).toString('utf8')
  const [type, sizeText] = header.split(' ')
  const size = Number(sizeText)
  const payload = raw.subarray(nulIndex + 1)

  if (payload.byteLength !== size) {
    throw new Error(`对象长度不匹配: 头部声明 ${size} 字节，实际 ${payload.byteLength} 字节`)
  }

  return {
    hash,
    type: type as GitObjectInfo['type'],
    size,
    body: payload.toString('utf8'),
  }
}
```

这段代码其实把 Git 的松散对象（loose object）读取协议写透了：按前 2 位/后 38 位拼路径、用 `zlib.inflateSync` 解压、找到第一个值为 `0` 的字节切开头部和正文、核对字节长度。没有任何黑盒魔法。唯一需要注意的是：如果一个对象已经被 Git 打包进了 `.git/objects/pack/*.pack`，它就不再作为单独的松散文件存在，那时用 `git cat-file -p <hash>` 命令就能同时兼容松散对象和 packfile。

## 3. 分支其实只是一个 41 字节的文本指针

理解了不可变的对象图之后，再看“分支（branch）”就会觉得格外轻巧。

在很多其他工具里，创建一个分支仿佛要把整个代码库复制一份。但在 Git 里，分支既不复制代码，也不是一组提交的集合。**一个分支，就是 `.git/refs/heads/` 目录下的一个普通文本文件，里面通常只有 41 个字节**：40 个十六进制字符（某个 `commit` 的哈希值），加上一个换行符 `\n`。

当你把 `main` 分支往前推进了一次提交，Git 做的事非常克制：

1. 根据暂存区（index）写出新的 `tree` 对象和 `blob` 对象；
2. 写出一个新的 `commit` 对象，它的 `parent` 指向旧的 `main` 哈希；
3. 把 `.git/refs/heads/main` 这个 41 字节的文件改写成新 `commit` 的哈希。

正因为分支只是一个轻飘飘的指针，你在 Git 里创建分支、切换分支、删除分支才几乎是瞬间完成的。删除一个分支时，Git 也并没有立刻去擦除历史提交对象——它只是撕掉了贴在那个提交上的便签。那些没有标签指着的提交，在垃圾回收（`git gc`）真正运行之前，依然安静地躺在 `.git/objects/` 里。

> 顺便记一个很容易忽略的细节：既然分支只是指向单个提交的指针，那么“这条分支包含哪些提交”，其实是从那个指针出发、顺着 `parent` 箭头一路往回走所能**可达（reachable）**的所有提交。

![Git 分支指针与 HEAD 指向关系](/images/f06-git-branch-head-pointer.svg)

## 4. `HEAD` 与分离头指针（detached `HEAD`）

如果分支是指向提交的指针，那 Git 怎么知道“**你现在站在哪条分支上**”？靠的就是 `.git/HEAD` 这个文件。

正常情况下，当你处于 `main` 分支上时，打开 `.git/HEAD`，你会看到一行字：

```text
ref: refs/heads/main
```

这叫**符号引用（symbolic ref）**。它表达的是一层间接指向：`HEAD` → `refs/heads/main` → 具体的提交哈希。这时候你每次执行 `git commit`，Git 顺着 `HEAD` 找到 `main`，把新提交的哈希写进 `refs/heads/main`，于是分支指针自然跟着你往前走。

那什么是**分离头指针（detached `HEAD`）**呢？

当你执行了 `git checkout <某个提交哈希>`，或者检出了一个 tag（如 `git checkout v1.0`），或者停留在远程跟踪分支 `origin/main` 上时，Git 没法把 `HEAD` 绑定到一个可移动的本地分支上，于是它直接把那串 40 位提交哈希写进了 `.git/HEAD`：

```text
a1b2c3d4e5f60718293a4b5c6d7e8f9012345678
```

这就是所谓的 detached `HEAD`——“头指针”脱离了任何分支，直接指着某个具体的历史节点。很多新手第一次看到终端里一大段 `You are in 'detached HEAD' state` 提示会紧张，以为仓库坏了。其实一点也没坏，它只是在提醒你一件事：

- 如果你只是想**看一看旧代码、跑个测试**，完全没问题，看完了 `git switch main` 就能回去。
- 如果你在这里**顺手做了新提交**，`HEAD` 会跟着新提交往前走，但**没有任何分支指针指着这些新提交**。一旦你切回 `main`，这些新提交就不再被任何分支引用，看起来就像“消失”了。

解决起来也很干脆：只要在切走之前，执行一句：

```bash
git switch -c fix/from-detached
```

它会在你当前 `HEAD` 所指的提交上新建一个 41 字节的分支文件，然后把 `HEAD` 重新挂回这个新分支上。那些提交就稳稳地被接住了。

## 5. 从图结构的角度重新看日常命令

一旦你脑海里有“不可变对象图 + 分支指针 + `HEAD`”这三样东西，很多以前需要死记硬背的命令会变得非常透明：

- **`git status`**：对比三棵树——`HEAD` 指向的 `commit` 里的 `tree`、暂存区（`.git/index`）、以及工作目录里的真实文件。
- **`git add`**：把工作目录里修改过的文件内容写成一个新 `blob` 放进 `.git/objects/`，并更新暂存区里对应的哈希记录。注意，此时 `commit` 还没发生，但内容已经进了对象库。
- **`git switch -c feature`**：在当前 `HEAD` 所指的哈希处新建 `.git/refs/heads/feature`，再把 `.git/HEAD` 改写为 `ref: refs/heads/feature`。
- **`git reset --soft / --mixed / --hard`**：三者的第一步完全一样——把当前分支指针强行挪到目标提交。区别只在于动不动后面两层：`--soft` 不动暂存区和工作区；`--mixed`（默认）顺便重置暂存区；`--hard` 连工作目录里的文件一起覆盖。

理解了这层结构，下次再看到 Git 报错或者状态奇怪时，你不需要凭感觉猜命令，只需要问自己三个问题：**对象库里现在有什么？各条分支指针指在哪？`HEAD` 现在是指向分支还是直接指向哈希？**

## 动手练习

找一个临时目录，亲自打开 `.git/` 的盖子看一眼真实字节。整个过程不会影响你正在做的任何项目：

1. **初始化一个练习仓库并做第一次提交**：

```bash
mkdir -p /tmp/f06-objects-lab && cd /tmp/f06-objects-lab
git init -b main
echo "hello git objects" > note.txt
git add note.txt
git commit -m "init: add note.txt"
```

2. **检查 `.git/HEAD` 与分支指针文件的真实大小**：

```bash
cat .git/HEAD
cat .git/refs/heads/main
wc -c .git/refs/heads/main
```

观察 `wc -c` 输出的字节数，确认它确实是 `41` 字节（40 位哈希 + 换行符）。

3. **顺着 `commit` → `tree` → `blob` 手工走一遍对象图**：

```bash
COMMIT=$(cat .git/refs/heads/main)
git cat-file -t "$COMMIT"
git cat-file -p "$COMMIT"
```

从输出里复制 `tree` 后面的哈希值，继续执行 `git cat-file -p <tree哈希>`，再对里面的 `blob` 哈希执行 `git cat-file -p <blob哈希>`，你会亲眼看到 `note.txt` 的原始内容。

4. **体验一次分离 `HEAD` 并用新分支接住提交**：

```bash
git checkout --detach HEAD
cat .git/HEAD
echo "draft line" >> note.txt
git add note.txt
git commit -m "draft on detached HEAD"
git switch -c save-draft
cat .git/HEAD
```

对比两次 `cat .git/HEAD` 的输出：一次是裸哈希，一次又变回了 `ref: refs/heads/save-draft`。

5. **验证“相同内容只存一份 `blob`”**：

```bash
cp note.txt note-copy.txt
git add note-copy.txt
git commit -m "add duplicate file"
git ls-tree HEAD
```

你会看到 `note.txt` 和 `note-copy.txt` 虽然名字不同，但它们指向的是**完全相同**的一个 `blob` 哈希。练习完成后，可以直接删掉 `/tmp/f06-objects-lab`。
