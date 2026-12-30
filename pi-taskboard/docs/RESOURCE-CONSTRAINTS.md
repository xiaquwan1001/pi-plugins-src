# 任务板资源约束（抽象意图 + 可插拔探针）

## 为什么

任务被 `dispatch`（push 主路径，或手动 `claim` fallback）派发后，worker 在任务体内直接跑 `dev-lease run --wait` / `build-slot take` / `cargo_q` / `capture_q` 时，
资源被别人占用就只能干等（占着租约、占着并发槽）。任务板需要一层**派发前预检**：
把「这个任务需要哪些受限资源」声明成可选项，`dispatch` / `claim` 时检测不通过就**不派发**：

- 自动派发（`dispatch`，以及手动 `claim --cwd/--board`）：跳过约束不满足的任务（留在 `todo` 并记 `queue_reason=resource-blocked`），继续找下一个可派发任务；
- 显式领取（`claim <id>` / `claim <id> --member`）：返回 `resource-blocked`（exit 3）并带探测明细；
- `list --dispatchable` / `check <id>`：只读预检，给调度方/父会话用。

> 资源约束是**外部可用性预检**，不替代真正的占用：任务跑起来后仍应使用 `mem-slot run` / `dev-lease run` /
> `build-slot run` / `tools/cargo_q.sh` 等做实际申请。板内互斥仍用原有 `--lock key[:n]` + `resource set`（持有到任务终态）。

## 跨项目资源阻塞点（调研结论）

| 阻塞点 | 现有真值入口 | 失败语义 | 对应抽象约束 |
|---|---|---|---|
| CPU 构建线程预算 | `build-slot free` / `build-slot auto`（`host-budget`，全局跨项目） | 余量不足 `take` exit 3 | `cpu:N`（内置：调 `build-slot free` 比对） |
| 内存预算 | `mem-slot avail` / `mem-slot list`（全局；swap 不计额度） | 余量不足 exit 3 | `mem:12G`（内置：调 `mem-slot avail` 比对 MB） |
| 安卓真机 | `dev-lease status --json --serial <目标>` | 整机任务等待同机占用、恢复隔离或排队结束 | `device` / `device:<别名或序列号>` |
| 文件/flock 锁 | `runs/.verify.lock`、`runs/.gate.lock*`（lobcorp gate）、`/tmp/vscreen/<profile>.lock`（虚拟屏 profile） | `flock -n` 拿不到 | `lockfile:<path>`（内置：`flock -n <path> true`） |
| 仓内 cargo 全局串行 | lobcorp/pixel-gate `tools/cargo_q.sh`（FIFO + 锁 + build-slot；`status [--json]`） | 排队超时 exit 75；忙 | 注册探针，如 `cargo`（包装 `cargo_q.sh` 的非阻塞判定） |
| 真机采集单实例 | lobcorp `tools/capture_q.sh`（采集锁 + mem-slot + vscreen profile；`status --json`，忙 exit 3） | exit 3 / 75 | 注册探针 `capture` |
| 虚拟屏 profile | `~/bin/vscreen` / `tools/vdisplay.sh`（lobcorp `lob-remake`、limbus `limbus` profile） | 互斥锁占用 | `lockfile:/tmp/vscreen/<profile>.lock` 或注册探针 |

结论：现存脚本的「不可派发」信号高度一致（**exit 3 / 75 = 资源忙**，0 = 可跑），但入口分散（全局槽位工具 /
仓内 `*_q.sh` / 单纯 flock 文件 / 设备在线等待）。所以接口采用「声明式约束 + 统一探针协议」，
内置覆盖全局槽位与 flock，仓内/项目特有逻辑用按 board 注册的 shell 探针接入，不需要把项目脚本写进任务板核心。

## 抽象接口

### 1. 任务侧声明

约束是任务可选字段 `constraints_json`（读模型 `task.constraints`），spec 形式 `<name>[:<arg>]`：

```bash
taskboard create "跑 UI 回归" --cwd . \
  --require cpu:8 --require mem:12G --require device --require lockfile:runs/.verify.lock
taskboard update <id> --require cpu:4          # 替换整组约束
taskboard update <id> --require ""             # 清空约束
```

- 规范化为去重排序后的字符串数组（幂等键/幂等比较包含 constraints）；上限 16 条、arg ≤512 字节。
- 既有 `--lock` 语义不变（板内命名容量互斥，受理时在事务内加锁/释放）。

### 2. 内置适配器（零配置）

| spec | 参数 | 检测 |
|---|---|---|
| `cpu:N`（缺省 N=1） | 需要的并行度 | `build-slot free` 整数 ≥ N |
| `mem:<MB|N\G|N\M>` | 需要的 MB（`12G`=12288） | `mem-slot avail` 整数 ≥ N |
| `device` / `device:<目标>` | 省略时先调 `dev-lease serial`；显式目标可用物理序列号或设备别名 | 只查这台，整机空闲且无人排队；不判断在线 |
| `lockfile:<path>` | 相对任务 cwd 或绝对路径 | `flock -n <path> true` 成功 |

可用环境变量覆盖二进制路径：`PI_TASKBOARD_BUILD_SLOT_BIN`、`PI_TASKBOARD_MEM_SLOT_BIN`、`PI_TASKBOARD_DEV_LEASE_BIN`。
内置工具缺失/输出不可解析/超时一律 **fail-closed**（不派发）。裸 `device` 需要支持 `serial` 的调度器，不退回全局占用。预检不设置 worker 的目标；任务中的 `dev-lease run -s <目标>` 应与约束一致。共享读、UI 等可并行任务不要用整机空闲作为硬前置。

### 3. 项目注册探针（统一协议）

```bash
taskboard probe set cargo --cwd . --timeout 3s \
  --cmd 'tools/cargo_q.sh status --json | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const j=JSON.parse(s);process.exit(j.held?3:0)})"'
taskboard probe list --cwd .
taskboard probe rm cargo --cwd .
```

探针按 board 存储（表 `resource_probes`），同名时覆盖内置适配器。执行：

- shell：`/bin/sh -c <cmd>`，cwd = 任务 cwd，超时默认 3000ms（100ms..60s），捕获 stdout/stderr 至 64KiB。
- 注入环境变量：`TASKBOARD_RESOURCE`（name）、`TASKBOARD_RESOURCE_ARG`、`TASKBOARD_RESOURCE_SPEC`、
  `TASKBOARD_TASK_ID`、`TASKBOARD_BOARD`、`TASKBOARD_TASK_CWD`。
- 判定：
  - exit `0` ⇒ 通过；若 stdout 是 JSON 且 `{"ok":false,"reason":"..."}` ⇒ 不通过（busy）。
  - exit `3` / `75` ⇒ 不通过（busy，reason 取 JSON `reason` 或 stderr/stdout 摘要）。
  - 其他非 0 / 超时 / 启动失败 ⇒ 不通过（error，同样 fail-closed）。
  - stdout JSON 可带 `{"ok":true|false,"reason":"...","detail":...}`。
- 未注册且非内置的名字 ⇒ `unknown resource probe`（fail-closed）。

### 4. 派发/查询语义

- `dispatch`：候选逐个评约束，不通过则跳过并留在 `todo` + `queue_reason=resource-blocked`（不写 lease/lock）；单方任务派发，成员槽任务不自动派发。
- `claim --cwd/--board`（含成员槽自动发现）：逐个候选评约束，不通过的跳过并留在 `todo`（不写 lease/lock）；
  若最终全被资源约束挡住，返回 `resource-blocked` + `blocked[]` 明细（而不是 `no-ready`）。
- `claim <id>` / `claim <id> --member <m>`：约束不满足返回 `resource-blocked`（exit 3）+ `constraints[]` 明细。
- `--force`：显式越权跳过约束预检（与 stale/capacity 的 force 语义一致）。
- `check <id>`：对单任务求值，满足 exit 0，不满足 exit 3 `resource-blocked`。
- `list --dispatchable`：只返回 ready、无活跃 spawn cooldown、锁可用且当前约束全通过的任务（附 `queue_reason` 与 `constraint_check`）。

### 5. 准入一致性、缓存与时钟

- **探针在写事务外求值**：`dispatch` / `claim` / `check` / `list --dispatchable` 先在写事务外完成外部探针；
  每个候选进入 `BEGIN IMMEDIATE` 后重新读取任务行，核对 `version`、`constraints_json`、探针配置指纹（`name/cmd/timeout_ms/updated_at`）、
  当前状态、`expires_at`、依赖、锁与并发槽，再用当前时钟写预留/租约。启动 worker 前后都不持有数据库事务。
- **按当前时刻重算**：核心入口接受可注入时钟 `{ clock: () => epochMs }`（也接受函数形式的 `now`；数值 `now` 仍可用于确定性测试，
  生产默认 `Date.now`）。批量派发在每个候选、每次回收、预留事务和 spawn 收口时重新取当前时刻，计算 `expires_at`、预留 TTL、
  并发槽与锁；时钟推进跨过的到期租约会在下一候选前回收，过期任务/租约不再获派发。
- **启动前剩余时间不足**：预留写入后、真正启动前以及 spawn 返回后都会用当前时刻复核预留与任务期限；若预留已到期/任务已过期，
  释放 lease 与锁并回到 `todo` + 冷却（`queue_reason=spawn:reservation-expired@<until>`；任务过期记 `task-stale`），
  不留下已过期却仍推进中的租约。已启动任务的租约按其各自准入时刻的时钟计算 `heartbeat_at/expires_at`。
- **缓存边界**：注册探针会接收 `TASKBOARD_TASK_ID` 等任务专属环境变量，**不跨任务、也不跨调用复用缓存**；探针配置变化后
  下次求值立即使用新配置。只有可证明与任务身份无关的内置资源查询（`cpu`/`mem`/`device`，以及按解析路径入键的 `lockfile`）
  才在同一批求值内共享观测值；结果携带 `observedAt`（epoch ms）与 `observed_at`（ISO），默认观测新鲜度 5 秒
  （`cacheMaxAgeMs` 可覆盖），时钟推进超过新鲜度后重新探测。
- **失败/截断**：探针非零退出、超时、启动失败或输出超过 64KiB 被截断均 fail-closed，任务保持原状态且不加 lease/lock。
