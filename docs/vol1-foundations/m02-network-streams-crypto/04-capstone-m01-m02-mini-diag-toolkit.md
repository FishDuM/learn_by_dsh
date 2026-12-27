# 2.4 M01–M02 大作业：双栈本地 OS 与网络诊断工具包

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：把前 7 篇学到的安全路径、进程组、管道、原子写、裸 HTTP、UTF-8/SSE 和验签，串成一套跑得通、测得过的双栈体检工具。** 不必一口气全部写完，只要按 `V1 → V2 → V3` 一步步点亮测试绿灯就行。文中的 `进阶深潜` 折叠块（完整源码索引与扩展提示）供随时查表，初学可以先顺着验收清单往前跑。
:::

![M01–M02 双栈本地诊断工具包架构图](/images/m02-diag-toolkit-arch.svg)

学完卷一的前两个模块（**M01 操作系统、进程与文件系统** + **M02 网络、字节流与密码学直觉**），你已经亲手拆解了计算机软件工程最底层的地基：路径安全边界、进程组与信号回收、管道 64KB 死锁、页缓存与崩溃原子写、裸 TCP 字节流与 HTTP/1.1 分块定界、UTF-8 位级跨包增量解码、SSE 状态机、SHA-256 与 HMAC 恒定时间验签。

现在是时候把这 8 个看似分散的底层机制**焊成一个可运行、可测试、双语言（TypeScript + Python）互相印证的工程作品**——**双栈本地 OS 与网络诊断工具包（Mini Diag Toolkit）**。完成这次大作业验收后，你就正式拿到了进入 **Milestone 1B**（Git 底层/调试/TDD + Python/PyTorch 张量与现代 TS Monorepo）以及后续大模型训练与完整 `my-dsh` 开发的入场券。

---

## 一、需求规格与双栈架构设计

这个诊断工具包直接服务于以后每天都会用到的真实工程场景：当你在本地启动大模型推理服务或 Agent 沙箱时，能够用一套经过严格测试的原语**安全地**完成“读/写文件、执行子进程、探测本地 HTTP 流式服务、解码跨分片 UTF-8/SSE、计算内容哈希与验证 Webhook 签名”。

### 1.1 双栈工程目录布局

本大作业横跨仓库的两个主工程骨架，保证 Python（大模型训练主线）和 TypeScript（`my-dsh` Agent 主线）各自沉淀同一套底层契约：

```text
仓库根目录/
├── llm-from-scratch/
│   ├── labs/
│   │   ├── m01_os/
│   │   │   ├── __init__.py
│   │   │   └── os_labs.py          # 安全路径、PGID 进程组、原子写与 JSONL 撕裂尾恢复
│   │   └── m02_net/
│   │       ├── __init__.py
│   │       └── net_labs.py         # 裸 TCP HTTP/1.1、增量 UTF-8、SSE 状态机、SHA-256 & HMAC
│   ├── src/llm_scratch/
│   │   └── env_check.py            # 本机最优设备（MPS/CUDA/CPU）检测与真实矩阵乘基准
│   └── tests/
│       └── test_env_and_vol1.py    # M01–M02 + PyTorch 环境综合 pytest 套件
└── my-dsh/
    └── packages/
        └── util/                   # TypeScript 底层公共工具包（随 Milestone 1 配套搭建）
            ├── src/                # 与 Python 对称的 OS / 网络 / 哈希 / 流式工具模块
            └── starter/            # TDD 红绿练习目录（pnpm test:starter 验证）
```

### 1.2 核心模块契约矩阵

为了让双栈工具包具备清晰的工程边界，我们将所有能力收束为 6 个正交子模块。每个子模块只负责一类底层不变量，绝不把路径校验、子进程执行和 HTTP 解析混写在一坨面条函数里：

| 子模块 | 核心契约（输入 → 输出） | 必须守住的底层不变量 | Python 实现入口 | TypeScript 配套方向 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 路径安全边界** | `(root, target) -> safeAbsPath` | 拦截 `../` 穿越、符号链接逃逸、`app` vs `app-evil` 兄弟前缀碰撞 | `resolve_safe_path` | `resolveSafePath` |
| **2. 进程组与环境清洗** | `(cmd, timeout, env) -> ProcessResult` | 独立 PGID 隔离、超时信号阶梯连杀孙子进程、剥离敏感环境变量、128KB+ 输出不死锁 | `run_in_process_group` | `runWithProcessGroup` |
| **3. 崩溃原子写与日志恢复** | `(path, content) -> void` / `-> (records, dropped)` | 临时文件 + `fsync` + `rename` 原子替换；JSONL 末尾半截撕裂行精确截断恢复 | `write_file_atomic` / `recover_jsonl_torn_tail` | `atomicWriteFile` / `recoverJsonlTail` |
| **4. 裸 TCP HTTP/1.1** | `(host, port, path) -> HttpResponse` | 绑定端口 `0` 测试、大小写无关 Header、完整支持 `Content-Length` 与 `Transfer-Encoding: chunked` | `raw_tcp_http_get` | `rawTcpHttpGet` |
| **5. 增量 UTF-8 & SSE** | `Iterable<bytes> -> str` / `list[SseEvent]` | 单字节极限切分下零 `�` 乱码；支持 `event:`、`id:`、多行 `data:`、`:` 注释、`\r\n\r\n` | `incremental_utf8_decode` / `parse_sse_stream` | `createSseParser` |
| **6. 摘要与抗时序验签** | `(secret, rawBytes, sig) -> bool` | 仅对原始字节做 HMAC-SHA256；支持 `sha256=` 前缀；恒定时间比对防侧信道与长度异常 | `sha256_hex` / `verify_hmac_constant_time` | `sha256Hex` / `verifyHmacSafe` |

### 1.3 端到端数据流架构

在实际执行一次本地诊断任务时，这 6 个子模块并不是孤立的静态函数，而是串成一条严格的**零信任执行流水线**：

1. **输入准入阶段**：所有待读写的文件路径先经过路径安全边界校验，任何企图越界访问工作区外部的输入直接抛错中止。
2. **执行与观测阶段**：通过独立进程组启动子命令，并并发排空 `stdout` 与 `stderr`（彻底消除 64KB 管道死锁风险）；若是探测本地 HTTP/LLM 服务，则通过裸 TCP 套接字发起请求，经由 `Content-Length` 或 `chunked` 解码器还原完整响应体。
3. **流式解码阶段**：对流式响应逐 chunk 喂入增量 UTF-8 解码器与 SSE 状态机，保障跨分片汉字和 Emoji 零损坏、代码缩进空格零丢失。
4. **校验与持久化阶段**：用 SHA-256 计算诊断报告指纹实现内容去重；若需接收外部回调则用 HMAC-SHA256 恒定时间验签原始字节；最后通过原子写（写临时文件 → `fsync` → `rename`）将结果落盘，确保即使中途断电也不产生半截损坏文件。

---

## 二、V1 → V2 → V3 渐进里程碑实现指南

为了避免一口气写完所有代码导致排错困难，本大作业推荐严格按 **V1 → V2 → V3** 三个里程碑推进。每完成一个里程碑就立刻跑通对应的自动化测试，保持“每一步都是绿灯”。

### 里程碑 V1：打通本机 OS 安全基座（对应 M01）

1. **环境与设备基线**：先跑通 `.venv/bin/python llm-from-scratch/src/llm_scratch/env_check.py`，确认本机 Python 虚拟环境、`torch` 设备选择（Apple Silicon 的 `mps` / NVIDIA 的 `cuda` / 兜底 `cpu`）以及真实 `float32` 矩阵乘法吞吐（GFLOPS）全部正常。
2. **路径安全边界**：确认 `resolve_safe_path` 能同时通过正常相对路径、尚未创建的新文件路径、`../` 目录穿越、兄弟前缀碰撞（`/tmp/app` vs `/tmp/app-evil`）和软链接逃逸 5 类测试。
3. **进程组与防死锁**：验证 `run_in_process_group` 在 `0.5s` 超时场景下连带清除子进程派生的孙子进程（不留孤儿进程占着内存或 GPU），且面对 `196608` 字节（192KB）的 stdout 与 `8192` 字节的 stderr 输出时流畅结束、零死锁。
4. **崩溃原子写与 JSONL 恢复**：验证写入后目录里没有残留 `.tmp-*` 文件；人工构造带半截尾行的 JSONL 文件，验证恢复函数返回全部合法记录并精确截断损坏尾字节。

### 里程碑 V2：打通裸网络与流式解码（对应 M02.1 – M02.2）

1. **零硬编码端口本地服务**：在测试中使用 `ThreadingHTTPServer(("127.0.0.1", 0), Handler)` 让内核分配临时端口，杜绝并行运行时的 `EADDRINUSE` 冲突。
2. **裸 TCP HTTP/1.1 解析**：同时打通 `/fixed`（`Content-Length`）和 `/chunked`（`Transfer-Encoding: chunked`）两条路径，并验证中文响应体按 UTF-8 正确还原。
3. **极限切包测试**：把包含 3 字节汉字「你好大模型」的字节流**按 1 字节逐块切分**喂给 `incremental_utf8_decode`，确认零异常、零 `�`；再把含 `: heartbeat`、`id:`、`event:`、多行 `data:` 和混合 CRLF/LF 的 SSE 流**按 2 字节切分**喂给 `parse_sse_stream`，确认精确还原两条完整事件。

### 里程碑 V3：补齐密码学防线与 TypeScript 双栈对齐（对应 M02.3 & Starter TDD）

1. **SHA-256 与 HMAC 恒定时间验签**：在 Python 端验证 `sha256_hex` 与标准库一致，`verify_hmac_constant_time` 同时接受纯 `<hex>` 与 `sha256=<hex>` 格式，对篡改 1 字节和超短非法签名均安全返回 `False` 且不抛异常。
2. **TypeScript TDD 绿灯通关**：在 `my-dsh/packages/util/starter` 目录下完成对应练习函数的填空与实现，并用项目预设命令验证红绿测试：

```bash
# 运行 TypeScript starter 专项 TDD 测试（进入 my-dsh/packages/util/starter 完成练习后执行）
pnpm test:starter my-dsh/packages/util/starter
```

3. **综合体检报告脚本（可选加分项）**：你可以写一个 40 行的 CLI 脚本，串联调用 `env_check`、`resolve_safe_path`、`run_in_process_group`、`raw_tcp_http_get`、`parse_sse_stream` 和 `verify_hmac_constant_time`，把本机 OS 与网络健康快照原子写入一份 JSON 文件，打印其 SHA-256 指纹。

---

## 三、完整项目源码清单

::: details 进阶深潜：完整项目源码索引与回归测试提示（初学可先跳过）

下表列出 M01–M02 大作业直接依赖与验收的全部真实源码和测试文件索引。阅读时建议打开对应文件逐行对照本卷 1.1～2.3 的六步推演，重点关注注释中标注的边界条件：

| 文件路径 | 职责说明 | 对应章节 |
| :--- | :--- | :---: |
| `llm-from-scratch/src/llm_scratch/env_check.py` | 本机计算设备探测（MPS/CUDA/CPU）与真实 `float32` 矩阵乘法基准 | 第 0 篇 / 2.4 |
| `llm-from-scratch/labs/m01_os/__init__.py` | 导出 M01 实验公共接口 | 1.1 – 1.4 |
| `llm-from-scratch/labs/m01_os/os_labs.py` | `resolve_safe_path`、`run_in_process_group`、`write_file_atomic`、`recover_jsonl_torn_tail` 完整实现 | 1.1 – 1.4 |
| `llm-from-scratch/labs/m02_net/__init__.py` | 导出 M02 实验公共接口 | 2.1 – 2.3 |
| `llm-from-scratch/labs/m02_net/net_labs.py` | `raw_tcp_http_get`、`_decode_chunked_body`、`incremental_utf8_decode`、`parse_sse_stream`、`sha256_hex`、`compute_hmac_sha256_hex`、`verify_hmac_constant_time` 完整实现 | 2.1 – 2.3 |
| `llm-from-scratch/tests/test_env_and_vol1.py` | 覆盖设备基准、路径逃逸、进程组连杀孙子进程、192KB 管道防死锁、原子写/JSONL 恢复、裸 TCP HTTP/1.1、单字节 UTF-8/SSE 切包与 HMAC 恒定时间验签的完整 pytest 套件 | 1.1 – 2.4 |
| `package.json` | 统一任务脚本入口（`typecheck`、`test`、`test:starter`、`py:env-check`、`py:test`、`docs:verify-chapter`） | 全局 |
| `vitest.starter.config.ts` | TypeScript TDD Starter 练习专用测试配置 | 2.4 |

> **排错提示**：如果未来你在扩展 `llm-from-scratch/labs/m02_net/net_labs.py` 时新增了 Keep-Alive 复用或截断严格断言，请同步在 `llm-from-scratch/tests/test_env_and_vol1.py` 补一条对应的回归测试——**没被测试锁住的不变量，迟早会在重构中被悄悄破坏。**

:::

---

## 四、验收清单

当你准备进入下一批学习前，请逐条执行以下命令并确认全部通过。**不要跳过任何一条检查**：

```bash
# 1. TypeScript 全仓类型检查（零报错）
pnpm typecheck

# 2. TypeScript 单元测试全绿
pnpm test

# 3. Python 环境与真实设备（MPS / CUDA / CPU）矩阵乘法基准
pnpm py:env-check

# 4. Python M01–M02 综合测试套件全绿
pnpm py:test
```

逐项核对下表中的验收标准：

- [ ] `pnpm typecheck` 退出码为 `0`，无任何 TypeScript 类型错误。
- [ ] `pnpm test` 退出码为 `0`，所有核心工具包测试通过（如已完成 `my-dsh/packages/util/starter` 练习，`pnpm test:starter my-dsh/packages/util/starter` 同样全绿）。
- [ ] `pnpm py:env-check` 输出当前最优设备（Apple Silicon 应显示 `mps`，NVIDIA 主机应显示 `cuda`）以及大于 `0` 的真实 `gflops` 基准值。
- [ ] `pnpm py:test` 中以下 8 条核心测试全部 `PASSED`：
  - `test_device_matmul_benchmark`
  - `test_resolve_safe_path_defeats_traversal_symlink_and_prefix_collision`
  - `test_process_group_timeout_kills_grandchild`
  - `test_process_group_large_stdout_no_deadlock`
  - `test_atomic_write_and_jsonl_torn_tail_recovery`
  - `test_raw_tcp_http_content_length_and_chunked`
  - `test_split_multibyte_utf8_and_sse_stream`
  - `test_sha256_and_hmac_constant_time`
- [ ] **概念自检（脱离文档能口述清楚）**：
  - 为什么 `127.0.0.1` 和 `0.0.0.0` 的安全边界截然不同？
  - 为什么 TCP 粘包/拆包必须靠应用层定界（`Content-Length` / `chunked` / `\n\n`）解决？
  - 为什么把 3 字节中文劈在两个 TCP 包上不能用 `errors="replace"` 蒙混过关？
  - 为什么 Webhook 验签必须针对**原始 `Buffer` / `bytes`** 并使用**恒定时间比较**？

### 4.1 常见故障速查

| 报错现象 | 根本原因 | 标准修复方法 |
| :--- | :--- | :--- |
| `OSError: [Errno 48] Address already in use` | 固定端口被占用或处于 `TIME_WAIT` | 测试统一绑定端口 `0`，由内核分配临时端口 |
| `UnicodeDecodeError` 或输出里出现 `�` | 逐 chunk 无状态调用 `.decode('utf-8')` / `.toString('utf8')` | 改用 `codecs.getincrementaldecoder("utf-8")()` 或 `TextDecoder('utf-8')` + `{ stream: true }` |
| `SSL: CERTIFICATE_VERIFY_FAILED` | macOS 独立安装版 Python 未关联系统根 CA 证书 | 安装/指向 `certifi` 根证书包或设置 `SSL_CERT_FILE`，**严禁 `verify=False`** |
| Webhook 签名校验稳定返回 `False` | 对 `JSON.stringify(JSON.parse(raw))` 重新序列化后验签 | 保存并使用 HTTP 原始字节流 `Buffer` / `bytes` 计算 HMAC |
| `RangeError: Input buffers must have the same byte length` | Node.js `crypto.timingSafeEqual` 收到长度不等的两个 Buffer | 先做长度/格式校验，确认等长后再调用 `timingSafeEqual` |

---

## 五、通往 Milestone 1B：下一步学什么？

![全书学习总路线图（2026）](/images/v2-master-roadmap-2026.svg)

到这里，**Milestone 1A（零软件裸机装机 + 卷一 M01 操作系统底层 + M02 网络、字节流与密码学直觉）** 已全部打通。你不再是只会调高层 SDK 的“黑盒使用者”，而是真正看清了文件描述符、进程树、字节流、字符位模式与密码学防线的工程师。

紧接着，在 **Milestone 1B（卷一 M03～M04）** 中，我们将把工程装备升级到可以同时驾驭**大型大模型训练代码**与**多包 Monorepo** 的状态：

- **M03（Git 底层对象模型、调试排错与 TDD）**：从 `.git/objects` 的 SHA-1/SHA-256 **内容寻址存储**（正是你在 2.3 节刚亲手摸透的原理！）彻底看懂 `blob / tree / commit / ref`、分支与 `worktree` 并发隔离、二分排错 `git bisect`，以及工业级红-绿-重构 TDD 工作流。
- **M04（Python/PyTorch 张量基础 & 现代 TypeScript/Monorepo）**：在 Python 主线真正跑通张量维度广播、显存布局与自动求导前哨；在 TypeScript 主线掌握判别联合类型、`AsyncGenerator` + `AbortSignal` 取消流与 `pnpm` Monorepo 包依赖拓扑——为卷二手写 `MicroGrad` 与 `Mini-DeepSeek`、以及卷五手搭完整 `my-dsh` 铺平最后一块跑道。
