# 并行开发不打架：Worktree、Rebase/Merge 与 Reflog 抢救

上一篇我们把 Git 的底层摊开看清楚了：对象库里全是不可变的对象，分支只是 41 字节的指针，`HEAD` 决定你当前站在哪里。

一旦开始做真实的工程——尤其是同时让多个编程 Agent 并行改不同功能，或者做到一半突然要切回去修一个线上紧急问题——单工作区就会变得很别扭。你不得不频繁 `git stash`、`git switch`、重装依赖，甚至一不小心把不同任务的改动混在同一个暂存区里。

这一篇解决日常协作里最容易踩坑的三件事：怎么用 `git worktree` 安全地开多个平行工作区、怎么选 `merge` 还是 `rebase` 才不会把团队历史搅乱，以及万一操作失误以为“提交没了”，怎么用 `git reflog` 把它稳稳捞回来。

![Git Worktree 共享对象库与隔离工作区](/images/f06-git-worktree-shared-git.svg)

## 1. 用 `git worktree` 给并行 Agent 各开一间独立工位

遇到“想同时推进两个分支”的需求时，很多人第一反应是把仓库再 `git clone` 一份到旁边目录。对于小仓库这也能凑合，但在真实项目里，重复克隆很快就会暴露三个毛病：

- **浪费磁盘与网络**：`.git/objects/` 的历史对象被完整复制了两份甚至三份。
- **信息彼此隔绝**：你在 A 克隆目录里刚提交了一个修复分支，切到 B 克隆目录里根本看不到它，还得绕远路推拉或者配本地 remote。
- **容易改错目录**：时间一长，你自己都记不清哪份拷贝是临时实验、哪份才是主仓库。

`git worktree` 给出的方案非常干净：**整个项目只保留一份 `.git/` 对象库，但在磁盘上挂出多个彼此隔离的工作目录**。

新建一个 worktree 时，Git 在目标目录里放的不是 `.git/` 文件夹，而是一个只有一行字的 `.git` **文本文件**，内容类似：

```text
gitdir: /path/to/main-repo/.git/worktrees/feat-parser
```

在主仓库的 `.git/worktrees/feat-parser/` 下面，Git 单独维护这个工作区专属的 `HEAD` 和暂存区 `index`（还有各自的 `logs/HEAD`），同时让它**直接共享**主仓库的 `.git/objects/` 和 `.git/refs/`。

这带来的体验非常实在：

- 你可以让一个 Agent 在 `../wt-parser` 目录里专心改解析器，另一个 Agent 在 `../wt-tests` 目录里补测试用例，自己继续留在主目录审代码。
- 三个目录的文件互不干扰，暂存区互不覆盖，测试产物不会撞车。
- 只要其中一个 worktree 提交了新 commit，另外两个目录里立刻就能在同一个对象库里看到那个提交哈希，不需要推拉远程。

不过 `git worktree` 有一条很重要的保护规则：**同一个本地分支不能同时被两个 worktree 检出**。如果你试着在两个目录里都切到 `main`，Git 会直接拒绝。这不是限制，而是为了防止两个不同的暂存区和工作目录同时去推进同一个分支指针，避免历史互相覆盖。

常用的四个命令就够覆盖绝大多数场景：

```bash
# 从当前 main 新建一个分支 feat/parser，并挂到同级目录 ../wt-parser
git worktree add -b feat/parser ../wt-parser main

# 查看当前挂载了哪些 worktree、各自停在哪个分支和提交上
git worktree list

# 任务合并完后，干净地卸载工作区目录（会保留分支历史，只移除工作目录和元数据）
git worktree remove ../wt-parser

# 如果有人直接用 rm -rf 手删了某个工作区目录，用这条清理残留元数据
git worktree prune
```

顺便提醒一个小细节：工作目录虽然隔离开了，但像 `.env` 这类被 `.gitignore` 忽略的本地配置、或者 `node_modules` 这类构建缓存，不会自动跟过去。在启动并行 Agent 前，按项目需要把 `.env` 软链或复制过去，或者跑一次依赖安装，能省掉很多莫名其妙的“为什么在我这跑不通”。

![Git Rebase 与 Merge 的提交图对比](/images/f06-git-rebase-vs-merge.svg)

## 2. `git merge` 与 `git rebase`：保留真相还是整理故事

两条分支各自往前走了几步，最后总要合到一起。Git 提供了两种主要策略：`merge` 和 `rebase`。从上一篇的对象图视角来看，它们的区别非常直观。

### `git merge`：忠实记录分叉与汇合

如果目标分支（比如 `main`）在你分叉之后**没有新提交**，`git merge` 会直接做一次快进合并（fast-forward）——它甚至不创建新提交，只是把 `main` 这个 41 字节的指针往前挪到你的分支末尾。

如果 `main` 和你的 `feature` **各自都有新提交**，Git 会做一次三方合并（3-way merge）：以它们共同的最近祖先（merge base）为基准，同时比对两边各自的改动，然后生成一个新的**合并提交（merge commit）**。这个提交有两个 `parent`：一个是原来的 `main`，一个是你的 `feature`。

`merge` 的优点是**不改写任何历史**：原有的每个提交哈希原封不动，谁在什么时候分叉、什么时候合并，全都如实留在 DAG 里。

### `git rebase`：把你的提交“重新播放”到新基底上

`rebase` 做的事情则完全不同。当你站在 `feature` 分支上执行 `git rebase main` 时，Git 会：

1. 找到 `feature` 和 `main` 的共同祖先；
2. 把 `feature` 上独有的每一个提交暂时摘下来；
3. 把 `feature` 的起点挪到 `main` 的最新提交上；
4. 把摘下来的提交**按顺序一个一个重新应用**上去。

因为上一篇我们讲过，**父提交的哈希值写进了子提交的内容里**。父提交变了，重新应用出来的提交哪怕改动内容一字不差，算出来的 SHA-1 哈希也**全部都是全新的**。

这就是 `rebase` 最需要敬畏的一条黄金法则：**永远不要对已经推送到共享分支、可能被别人拉取过的历史执行 `rebase`**。

道理很简单：假设你和小张都拉下了提交 `A -> B -> C`。你本地把 `B`、`C` rebase 成了内容相同但哈希全新的 `B'`、`C'`，然后强推覆盖了远程分支。此时小张本地的 `main` 还指着旧的 `C`，等他下次 `git pull` 时，Git 会发现两个宇宙分叉了，于是不得不把 `B`/`C` 和 `B'`/`C'` 又混在一起合出重复提交，越解越乱。

相反，**在你自己的私有功能分支上**，在提 PR 或合并回 `main` 之前，用 `git rebase main` 把自己这一串小提交整整齐齐接到最新 `main` 后面，是非常舒服的工作流。如果这个私有分支之前已经推过远程（只有你一个人在用），强推时也要养成用 `git push --force-with-lease` 而不是裸 `--force` 的习惯——前者会先检查远程分支是不是还停在你上次看到的哈希上，防止意外覆盖别人刚推上来的改动。

## 3. 看懂冲突标记，冷静地解一次冲突

不管是 `merge` 还是 `rebase`，只要两边的改动碰到了同一文件的相邻行，Git 没法替你猜哪边才是业务逻辑上正确的，就会停下来并把文件标上冲突标记：

```text
<<<<<<< HEAD
const timeoutMs = 5000
=======
const timeoutMs = 10000
>>>>>>> feat/long-timeout
```

很多人看到这几行尖括号就想删库重来，其实它只是给你摆出了两个候选答案：`<<<<<<< HEAD` 到 `=======` 之间是你当前 `HEAD` 的版本；`=======` 到 `>>>>>>>` 之间是准备合进来的版本。

这里有一个特别容易把人绕晕的细节，值得单独记住：

- **在 `git merge` 时**：`HEAD`（ours）是你要合并进去的目标分支（比如 `main`），`theirs` 是你拉进来的那条分支。
- **在 `git rebase` 时**：方向正好相反！因为 Git 在 rebase 的第一步把 `HEAD` 挪到了上游分支（`main`）上，所以此时 `HEAD`（ours）反而是上游的新代码，`theirs` 才是**你自己的那个提交**。

如果你发现只有“两边版本”还是很难判断到底该保留哪个（比如你记不清原本那行长什么样），强烈建议在全局配置里打开 `diff3` 风格：

```bash
git config --global merge.conflictStyle zdiff3
```

开启之后，冲突块中间会多出一段 `||||||| merged common ancestors`，把**共同祖先原本的写法**也贴在眼前。有了“改前 / 左边怎么改 / 右边怎么改”这三份对照，绝大多数冲突一眼就能看明白。

解冲突的步骤永远只有三步：编辑文件保留正确的最终代码（并删干净所有 `<<<<<<<`、`|||||||`、`=======`、`>>>>>>>` 标记）→ `git add <已解决的文件>` → 继续完成流程（`git merge --continue` 或 `git rebase --continue`）。如果解到一半发现思路全乱了，随时可以执行 `git merge --abort` 或 `git rebase --abort`，仓库会毫发无损地退回到冲突发生前的那一刻。

## 4. 以为“提交丢了”？用 `git reflog` 找回来

在真实工作里，总有那么几次让人心跳漏拍的瞬间：

- 不小心执行了 `git reset --hard HEAD~3`，刚写完的三次提交全不见了；
- `rebase` 途中手抖敲错，分支好像被重置到了很早的地方；
- 在分离 `HEAD` 下提交了半小时，直接切回了 `main`，回头发现 `git log` 里找不到刚才的记录。

这时候千万别慌，也**不要急着重新写代码，更不要随手跑 `git gc`**。只要那些改动曾经**被 `commit` 过**，它们就几乎不可能立刻丢掉。

原因还是第一篇讲过的那件事：`git log` 只会顺着当前分支指针往回找“可达的提交”。你只是把分支指针挪走了，对象本身还好好地躺在 `.git/objects/` 里。而 Git 还在 `.git/logs/HEAD` 里悄悄记了一本流水账——记录你每一次移动 `HEAD` 的足迹。查看这本流水账的命令就是 `git reflog`：

```bash
git reflog -n 10
```

你会看到类似这样的输出（从最新到最旧）：

```text
a1b2c3d HEAD@{0}: reset: moving to HEAD~3
f9e8d7c HEAD@{1}: commit: feat: handle empty tool output
c4b5a6d HEAD@{2}: commit: fix: preserve exit code on timeout
9876543 HEAD@{3}: checkout: moving from main to feat/tool-runner
```

看清 `HEAD@{1}` 对应的那个哈希 `f9e8d7c` 了吗？它就是 `reset --hard` 之前那次提交！抢救它只需要一句命令：

```bash
# 最稳妥的做法：先用新分支把它固定下来，确认内容无误后再合并或重置回去
git branch rescue/tool-runner f9e8d7c
```

或者如果你非常确定要直接恢复当前分支：

```bash
git reset --hard f9e8d7c
```

默认情况下，reflog 会把这些“不再被分支指向”的记录保留至少 30 天（被当前分支历史引用过的记录保留 90 天）。也就是说，只要你在出事后的一个月内想起来，几乎都能从这本流水账里找回曾经提交过的任何版本。

当然，也有一类东西 `git reflog` **救不了**：从来没有 `git add`、也没有 `git commit` 过的纯工作区修改，如果被 `git checkout -- <file>` 或 `git reset --hard` 覆盖了，它从未进过对象库，Git 就真的无能为力了。养成小步提交的习惯，本质上就是在给自己多上几层保险。

## 动手练习

同样在 `/tmp` 下建一个独立练习仓库，把这三件事亲手走一遍：

1. **体验并行 worktree**：

```bash
mkdir -p /tmp/f06-wt-lab && cd /tmp/f06-wt-lab
git init -b main
echo "v1" > app.txt
git add app.txt && git commit -m "init: v1"

git worktree add -b feat/alpha ../f06-wt-alpha main
git worktree list
cat ../f06-wt-alpha/.git
```

注意看 `cat ../f06-wt-alpha/.git` 的输出——它确实不是一个目录，而是一行指向主仓库 `.git/worktrees/` 的文本指针。

2. **制造并解决一次冲突（对比 `zdiff3` 视角）**：

```bash
# 在主仓库改 main
echo "main-change" > app.txt
git commit -am "main: update app.txt"

# 在 worktree 改 feat/alpha
cd ../f06-wt-alpha
echo "alpha-change" > app.txt
git commit -am "alpha: update app.txt"

# 在 feat/alpha 上尝试 rebase 到 main（会预期触发冲突）
git -c merge.conflictStyle=zdiff3 rebase main
cat app.txt
```

看到冲突标记后，手工把 `app.txt` 改成你想要的最终内容，执行 `git add app.txt && git rebase --continue`。

3. **模拟误操作 `reset --hard` 并用 `reflog` 抢救**：

```bash
git reset --hard HEAD~1
cat app.txt
git reflog -n 5
```

从 `reflog` 输出里找到被重置掉的那次 `commit` 哈希，用 `git branch rescue-alpha <hash>` 把它救回来，确认 `git show rescue-alpha:app.txt` 里能看到你刚才解决冲突后的内容。

4. **清理练习目录**：

```bash
cd /tmp/f06-wt-lab
git worktree remove ../f06-wt-alpha
cd /tmp && rm -rf f06-wt-lab f06-wt-alpha
```
