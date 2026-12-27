# 04. 文件系统持久性、`fsync` 与崩溃原子性：绝不让一次断电毁掉全部状态

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：怎么确保程序写到一半突然断电或被强杀时，文件不会变成 0 字节空壳或坏掉的半截数据。** 核心秘诀就四步：先写临时文件、强制刷盘、瞬间换名、目录刷盘——就像写完草稿校验无误再正式盖章替换。文末的 `进阶深潜` 折叠块（面试追问与万卡 Checkpoint 保存）是选读内容，初学时可以直接跳过。
:::

写代码时你调用了一句 `fs.writeFileSync("state.json", data)` 或者 `open("state.json", "w").write(data)`，函数正常返回了，你以为数据已经安安全全躺在了硬盘上。**错！** 在操作系统和存储硬件之间，横亘着多层缓存与重排机制——**数据很可能还只是躺在随时会蒸发的内存（OS Page Cache）和磁盘自带的易失缓存里**。如果这一毫秒机器断电、内核崩溃，或者进程被 `SIGKILL (137)` 强行杀掉，你会得到一个 **0 字节的空文件**，或者一个**写了一半、JSON 解析直接爆炸的残破文件（Torn Write，撕裂写）**。

对个人脚本来说，坏一个 JSON 只是重跑一遍；对 AI Agent 来说，坏掉 `session.jsonl` 意味着丢失全部对话与工具调用状态；对千亿参数大模型预训练来说，如果第 10,000 步保存 Checkpoint 时发生撕裂写，损失的是数千张 GPU 跑了几天几夜的真金白银。

这一章我们彻底掀开 OS Page Cache 与物理磁盘之间的黑盒，亲手演示撕裂写故障，一步步实现工业级的**原子文件写入（`temp → fsync → atomic rename → dir fsync`）**、**Append-Only JSONL 的撕裂尾行恢复（Torn-Tail Recovery）**、**`O_EXCL` 互斥锁文件**、**`node:zlib` 流式 gzip 压缩**，最后映射到万卡大模型训练的 Checkpoint 原子保存实战。

![软链接解析与原子写入流程示意图](/images/m01-symlink-and-atomic-write.svg)

---

## 一、生活直觉与第一性原理

### 1.1 OS Page Cache vs 物理磁盘耐久性

把操作系统读写磁盘的过程想象成一家忙得飞起的银行柜台：

- **你的程序**每次 `write()`，其实并没有直接冲进金库（物理 SSD / HDD 盘片），而是把钞票随手递进了柜台桌面上的临时托盘——这就是 **OS Page Cache（页缓存，位于易失内存 RAM 中）**。
- 操作系统非常聪明：为了极致的吞吐量，它会立刻笑着对你说“写入成功（返回字节数）”，然后在后台攒够一大批脏页（Dirty Pages），挑个它觉得合适的时间慢慢刷回真正的磁盘。
- **代价就是耐久性（Durability）丧失**：只要还没刷盘，哪怕 `write()` 已经返回甚至 `close(fd)` 已经结束，一旦突然断电，桌面上（内存里）的脏页瞬间蒸发！

而 **`fsync(fd)`** 就是你拍着柜台大喊一声：“**别跟我打太极！现在立刻把这个文件所有的数据和元数据锁进金库，真正落到非易失存储介质上之前不许返回！**”

### 1.2 天真原地覆盖为什么会导致“撕裂写（Torn Write）”

假设你原来有一个完好的 `config.json`（内容为 `{"version": 1, "model": "v1"}`），现在你想更新成 `{"version": 2, "model": "v2-ultra"}`。如果你直接用 `"w"` 模式（`O_TRUNC | O_CREAT | O_WRONLY`）打开原文件：

1. 内核**第一步**就把原文件长度**截断成 0 字节**（原来的旧数据瞬间没了！）；
2. **第二步**把新内容分段写入磁盘数据块；
3. 如果进程在这两步之间被 `SIGKILL` 杀掉，或者写到一半断电，磁盘上剩下的要么是**空文件**，要么是 `{"version": 2, "mo` 这种**既不是旧版本也不是新版本的怪物**！

### 1.3 原子替换的黄金公式：`temp file → fsync → rename → dir fsync`

怎么才能让任何读者在任何时刻打开 `config.json`，看到的**要么是 100% 完整的旧版本，要么是 100% 完整的新版本，绝不存在中间态**？

POSIX 文件系统给了我们一个无比珍贵的原子原语——**`rename(2)`**（Python 里是 `os.replace`，Node.js 里是 `fs.rename`）。当源文件和目标文件**位于同一个文件系统挂载点**时，`rename` 在内核里只是**原子地修改父目录项里的 `<文件名, inode>` 指针**，一步完成，绝不撕裂！

因此，完整、无懈可击的原子写入协议永远包含严格有序的 **4 个步骤**：

1. **在目标文件的同一个目录下创建临时文件**（如 `.tmp-abc123.atomic`）。切记：**绝对不能**把临时文件建在 `/tmp` 而目标在 `/data`！因为跨分区/跨挂载点时，`rename` 会直接失败并报 `EXDEV`（Invalid cross-device link），迫使你退化成非原子的拷贝。
2. **写入全部内容并 `fsync(tmp_fd)`**：确保临时文件的数据块和文件大小元数据已经真正落盘，再关闭它。
3. **原子 `rename(tmp_path, target_path)`**：瞬间切换目录指针。从此所有新打开 `target_path` 的进程看到的都是完整的最新版；而之前已经打开旧版本的读者，因为旧 inode 引用计数还没归零，依然能安安静静把旧版读完！
4. **`fsync(dir_fd)`（目录刷盘）**：很多工程师会漏掉这最后一步！虽然 `rename` 在内存目录缓存里已经原子生效了，但如果刚 `rename` 完就断电，新的目录项变更可能还没落盘——重启后文件名依然指向旧 inode 甚至丢失！打开父目录并执行一次 `fsync` 才能让这次 `rename` 本身也获得断电耐久性。

### 1.4 追加式日志（Append-Only JSONL）与撕裂尾行（Torn Tail）

配置文件适合“整份原子替换”，但 AI Agent 的会话历史、工具调用轨迹或数据库的 WAL（Write-Ahead Log）每天都在增长，不能每多一条消息就把几百 MB 文件重写一遍。因此我们采用 **Append-Only JSONL（每行一条独立 JSON 对象，以 `\n` 结尾）**。

![JSONL 追加日志撕裂尾行与精确字节截断恢复图](/images/m01-jsonl-torn-tail.svg)

它的崩溃模式非常干净：只要历史行已经 `fsync` 落盘，断电或强杀最多只会损坏**文件最末尾正在追加的那半行**（例如 `{"id": 42, "text": "hel`）——这就是 **Torn Tail（撕裂尾行）**。启动恢复时，只要从头扫描到最后一个合法的 `\n` 边界，把末尾不完整的残余字节原地 `truncate` 截断并 `fsync`，整份日志就瞬间恢复成 100% 严格自洽的状态。

### 1.5 `O_EXCL` 原子锁文件

当两个 Agent 进程同时想操作同一个资源（比如同时压缩同一份日志或同时写锁定的工作区文件）时，先 `if (!exists(lock)) write(lock)` 是典型的竞态条件——两个进程会同时看到“锁不存在”，然后同时抢占成功！

正确做法是利用内核的 **`O_CREAT | O_EXCL` 标志**（Node.js 里是 `'wx'` 模式，Python 里是 `os.O_CREAT | os.O_EXCL | os.O_WRONLY`）：内核保证**“检查文件不存在 + 创建该文件”是一个不可分割的原子操作**。两个进程同时竞争，必然有且仅有一个成功拿到 `fd`，另一个立刻收到 `EEXIST` 错误并乖乖等待或放弃。

---

## 二、先写“天真版”并亲手跑崩

下面这段脚本模拟两件极其真实的事：
1. **天真原地覆盖写入**：写到一半模拟崩溃，把 `state.json` 变成无法解析的残破文件；
2. **追加式 JSONL 尾行撕裂**：前两条记录完好，第三条记录在写入途中被强杀，直接用 `json.loads` 逐行读取整份文件当场崩盘。

```python
import json, os, tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as tmp:
    state_file = Path(tmp) / "state.json"
    # 先写入一份完好的旧状态
    state_file.write_text('{"step": 100, "status": "healthy"}', encoding="utf-8")

    # 模拟“天真版”原地覆盖写到一半崩溃（O_TRUNC 已经清空了旧数据！）
    with open(state_file, "w", encoding="utf-8") as f:
        f.write('{"step": 101, "stat')
        f.flush()
        # 此处进程被 SIGKILL 杀掉或断电，没有写完后续字节

    print("💥 灾难现场 state.json 内容:", repr(state_file.read_text(encoding="utf-8")))
    try:
        json.loads(state_file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        print("💥 解析直接崩溃:", e)

    # 模拟 JSONL 追加时遭遇撕裂尾行
    log_file = Path(tmp) / "session.jsonl"
    log_file.write_bytes(
        b'{"seq": 1, "msg": "hi"}\n'
        b'{"seq": 2, "msg": "running tool"}\n'
        b'{"seq": 3, "msg": "half writ'  # 崩溃残留！
    )
    try:
        records = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
        print("读出记录:", records)
    except json.JSONDecodeError as e:
        print("💥 整份 session.jsonl 无法加载:", e)
```

运行输出：

```text
💥 灾难现场 state.json 内容: '{"step": 101, "stat'
💥 解析直接崩溃: Unterminated string starting at: line 1 column 16 (char 15)
💥 整份 session.jsonl 无法加载: Unterminated string starting at: line 3 column 19 (char 18)
```

最扎心的地方在于：明明前两条记录完好无损，旧的 `step: 100` 状态也本来好好的，却因为没有原子写入和撕裂尾行恢复，**整个应用启动直接瘫痪**！

---

## 三、从 V1 → V2 → V3 分步手敲修复

### 3.1 V1：实现完整 4 步原子写入（`temp → fsync → rename → dir fsync`）

先看 Python 版实现（与 `llm-from-scratch/labs/m01_os/os_labs.py` 的 `write_file_atomic` 完全一致）：

```python
import os, tempfile

def _fsync_directory(dir_path: str) -> None:
    dir_fd = None
    try:
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
        dir_fd = os.open(dir_path, flags)
        os.fsync(dir_fd)
    except OSError:
        # 部分虚拟文件系统或跨平台环境不支持对目录执行 fsync，安全降级
        pass
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass

def write_file_atomic(target_path: str | os.PathLike[str], content: str | bytes) -> str:
    target = os.fspath(target_path)
    parent_dir = os.path.dirname(os.path.abspath(target))
    os.makedirs(parent_dir, exist_ok=True)
    payload = content.encode("utf-8") if isinstance(content, str) else content

    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", suffix=".atomic", dir=parent_dir)
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
        tmp_path = None
        _fsync_directory(parent_dir)
        return target
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
```

再看与 `my-dsh` 语义完全对齐的 TypeScript / Node.js 版原子写入 + `O_EXCL` 锁文件 + `node:zlib` gzip 流式压缩：

```typescript
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream/promises'

function fsyncDirBestEffort(dirPath: string): void {
  let fd: number | undefined
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY)
    fs.fsyncSync(fd)
  } catch {
    // 部分文件系统不支持目录 fsync，降级跳过
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd)
    }
  }
}

export function writeFileAtomic(targetPath: string, data: string | Buffer): void {
  const absTarget = path.resolve(targetPath)
  const dir = path.dirname(absTarget)
  fs.mkdirSync(dir, { recursive: true })

  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}.atomic`)
  let fd: number | undefined
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o644)
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined

    fs.renameSync(tmpPath, absTarget)
    fsyncDirBestEffort(dir)
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd)
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // 忽略清理失败
    }
    throw err
  }
}

export function acquireExclusiveLock(lockPath: string): () => void {
  const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
  fs.writeFileSync(fd, `${process.pid}\n`)
  fs.fsyncSync(fd)
  fs.closeSync(fd)

  return () => {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // 已被外部清理则忽略
    }
  }
}

export async function gzipFileAtomic(sourcePath: string, destGzPath: string): Promise<void> {
  const absDest = path.resolve(destGzPath)
  const dir = path.dirname(absDest)
  fs.mkdirSync(dir, { recursive: true })
  const tmpGz = path.join(dir, `.tmp-${crypto.randomUUID()}.gz`)

  try {
    // 流式压缩避免将大日志文件整份加载进内存，自动处理背压
    await pipeline(
      fs.createReadStream(sourcePath),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(tmpGz, { flags: 'wx' }),
    )
    const fd = fs.openSync(tmpGz, 'r+')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmpGz, absDest)
    fsyncDirBestEffort(dir)
  } catch (err) {
    try {
      fs.unlinkSync(tmpGz)
    } catch {
      // 忽略
    }
    throw err
  }
}
```

### 3.2 V2：`recover_jsonl_torn_tail` 撕裂尾行精确字节截断

为什么必须用**二进制模式**（`'rb'` / `bytes`）而不是按文本行读取？因为如果崩溃恰好发生在**一个 3 字节 UTF-8 中文字符的第 2 个字节**，文本模式解码会在文件末尾直接炸裂，且字符数与真实文件偏移字节数不相等。用字节偏移 `valid_end_offset` 精确记录每一条完整解析记录的结束位置，遇到第一个损坏字节序列或残缺 JSON 时立刻停下，原地 `truncate(valid_end_offset)` 并 `fsync`。

```python
import json, os
from pathlib import Path

def recover_jsonl_torn_tail(jsonl_path: str | os.PathLike[str]) -> tuple[list, int]:
    path = Path(jsonl_path)
    if not path.exists():
        return [], 0
    raw = path.read_bytes()
    if not raw:
        return [], 0

    valid_records = []
    valid_end_offset = 0
    cursor = 0
    total_len = len(raw)

    while cursor < total_len:
        nl = raw.find(b"\n", cursor)
        if nl == -1:
            line_bytes = raw[cursor:]
            line_end = total_len
        else:
            line_bytes = raw[cursor:nl]
            line_end = nl + 1

        stripped = line_bytes.strip()
        if not stripped:
            cursor = line_end
            valid_end_offset = line_end
            continue

        try:
            record = json.loads(stripped.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            break

        valid_records.append(record)
        valid_end_offset = line_end
        cursor = line_end

    dropped = total_len - valid_end_offset
    if dropped > 0:
        with open(path, "r+b") as handle:
            handle.truncate(valid_end_offset)
            handle.flush()
            os.fsync(handle.fileno())
    return valid_records, dropped
```

### 3.3 V3：把锁、压缩、原子写与恢复串成一个健壮的持久化闭环

在实际生产服务里，这四块拼图严丝合缝地配合：
- **单实例防重入**：启动写入或压缩任务前调用 `acquireExclusiveLock`（`O_EXCL`）；
- **快照状态落盘**：全量状态文件走 `writeFileAtomic`；
- **增量事件日志**：追加走 `Append-Only JSONL`，重启加载前先跑一遍 `recover_jsonl_torn_tail`；
- **历史冷归档**：大日志归档走 `gzipFileAtomic`，流式压缩 + 背压控制 + 落盘后原子替换，杜绝半截 `.gz` 文件。

---

## 四、真实 OS / 进程 / 磁盘观测

用 `ls -li` 与 `hexdump` 亲眼验证原子替换真的是“换了一个 inode”，以及撕裂尾行是如何被精确截断的：

```bash
python3 -c '
import os, sys, tempfile
from pathlib import Path
sys.path.insert(0, "llm-from-scratch")
from labs.m01_os.os_labs import write_file_atomic, recover_jsonl_torn_tail

with tempfile.TemporaryDirectory() as tmp:
    target = Path(tmp) / "state.json"
    write_file_atomic(target, "{\"v\": 1}\n")
    inode_v1 = os.stat(target).st_ino

    write_file_atomic(target, "{\"v\": 2}\n")
    inode_v2 = os.stat(target).st_ino

    print(f"原子替换前 inode={inode_v1} -> 原子替换后 inode={inode_v2}（是否切换新 inode: {inode_v1 != inode_v2}）")

    # 模拟包含半截 UTF-8 中文字节的撕裂尾行
    log = Path(tmp) / "events.jsonl"
    log.write_bytes(b"{\"id\":1}\n{\"id\":2}\n{\"id\":3,\"txt\":\"\xe4\xb8")
    print("恢复前文件字节数:", log.stat().st_size)
    records, dropped = recover_jsonl_torn_tail(log)
    print(f"恢复后记录={records}, 丢弃残余字节数={dropped}, 恢复后文件字节数={log.stat().st_size}")
'
```

你还可以在终端里直接用 `hexdump -C` 检查任何可疑的二进制或 JSONL 文件末尾字节（比如是不是少了 `0x0a` 换行符，或者残留了多字节 UTF-8 的半截前导字节）。

---

## 五、动手实验与思考题

### 实验 1：实测 `O_EXCL` 互斥锁在多进程并发下的唯一胜出性

用 Python 或 Node.js 同时启动 8 个并发子进程，在同一瞬间竞争创建 `/tmp/m01-race.lock`：
- 先写一版 `if not os.path.exists(lock): open(lock, 'w').write(...)`，你会看到多个进程同时宣布“我抢到锁了！”；
- 再换成 `os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)`，验证 8 个进程里**每次都严格只有 1 个胜出**，其余 7 个全部收到 `FileExistsError` (`EEXIST`)。

### 实验 2：排错挑战

1. **残留的临时文件**：假如进程在 `writeFileAtomic` 的步骤 2（写完临时文件后、`rename` 之前）被 `SIGKILL` 杀掉，磁盘上会多出一个 `.tmp-xxx.atomic` 垃圾文件。虽然 `state.json` 本身 100% 完好，但长期运行可能会慢慢填满磁盘。你该如何设计启动时的 GC（垃圾回收）策略，确保只清理真正“已死进程”留下的临时文件，而不会误删另一个活跃进程正在写的临时文件？
2. **Mac 的 `fsync` 彩蛋**：在 macOS APFS 上，普通 `fsync(fd)` 有时只保证数据刷入硬盘易失写缓存，要穿透到物理闪存颗粒需要 `fcntl(fd, F_FULLFSYNC)`。为什么数据库（如 SQLite / PostgreSQL）和分布式存储引擎高度重视这个差异，而普通脚本很少开启它？（提示：耐久性 vs 延迟吞吐权衡。）
3. **思考题**：为什么 `recover_jsonl_torn_tail` 遇到**中间**某一行损坏时，选择“停在该行并截断其后所有字节”，而不是“跳过坏行继续读后面”？什么场景下应该截断前缀保持因果一致性，什么场景下应该隔离坏行（Dead-Letter）继续消费？

---

## 六、大厂高频面试追问与前沿拓展

::: details 进阶深潜：大厂底层原理与面试追问（初学可先跳过）

### 面试追问 1：为什么只调用 `write()` 甚至 `close()` 不够，原子写必须 `fsync(tmp)` + `rename` + `fsync(dir)`？
**回答要点**：
1. 没有 `fsync(tmp)`：Linux 文件系统允许把“目录项更新（`rename`）”比“数据块落盘”先刷到磁盘。如果刚 `rename` 就断电，重启后可能看到新文件是 **0 字节全空**（经典的 ext4/xfs `zero-length file` 事故）；
2. 没有 `rename`（原地覆写）：一旦中途断电就会触发撕裂写，新旧数据全毁；
3. 没有 `fsync(dir)`：数据虽然落到了临时文件 inode 里，但“文件名指向这个新 inode”的目录项变更还在内存缓存里，断电重启后可能回滚到旧版本或丢失整个文件。

### 面试追问 2：临时文件为什么要和目标文件放在同一目录，不能放 `/tmp`？
**回答要点**：POSIX 的 `rename(2)` 只有在**源与目标位于同一文件系统挂载点**时才是原子操作。`/tmp` 经常是独立的 `tmpfs`（内存文件系统）或单独分区，跨挂载点 `rename` 会直接失败并报 `EXDEV`。同目录创建既保证同一分区，也保证了 `rename` 只需修改同一个目录的元数据。

### 前沿拓展：从单机 `writeFileAtomic` 到大模型训练万卡 Checkpoint 原子保存

当你理解了这一章，你就瞬间看透了顶尖 AI 实验室（如 DeepSeek、OpenAI、Meta）在万卡 GPU 集群上最怕的一件事——**训练白跑**。

在千亿参数预训练中，一份包含模型权重 + 优化器状态（Adam `m` / `v`）的 Checkpoint 动辄数 TB，由几百甚至上千个 Rank（GPU 进程）并行写入分布式文件系统（如 `3FS` 或 Lustre）。只要任意 1 个 Rank 在写入途中发生硬件 ECC 报错、网络闪断或被调度器抢占：
- **天真做法**：直接覆盖 `checkpoint_latest/` 目录 → 整个 TB 级 Checkpoint 当场作废，训练可能直接回滚几小时甚至崩溃；
- **工业级原子协议**（与本章 `writeFileAtomic` 100% 同构！）：
  1. 所有 Rank 并行写入全新的隔离临时目录 `checkpoints/step-10000.tmp/`；
  2. 每个 Rank 各自完成数据落盘并做 `fsync`；
  3. 通过全局分布式 Barrier（例如 NCCL / Coordinator）确认 **100% 所有 Rank 全部成功落盘**；
  4. 由主节点（Rank 0）原子地将目录 `rename` 为 `checkpoints/step-10000/`，最后再**原子写入**一个几十字节的指针文件 `latest_checkpoint`（`temp → fsync → rename → dir fsync`）。

你看，哪怕 scale 到万卡集群和 TB 级权重，底层依然是今天你亲手写下的那四行操作系统原语。

:::

---

至此，**M01 操作系统、进程与文件系统** 四章全部贯通：我们从路径与权限守住边界（第 01 章），用进程组与信号阶梯管住生命体（第 02 章），用并发排空与背压打通通信动脉（第 03 章），再用 `fsync` 与原子替换守住断电不丢数据的底线（第 04 章）。你已经具备了构建任何生产级 AI Agent 运行时和理解大模型底层基础设施的硬核操作系统地基。
