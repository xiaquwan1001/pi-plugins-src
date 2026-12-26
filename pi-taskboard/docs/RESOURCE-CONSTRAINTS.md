# 任务板资源约束（抽象意图 + 可插拔探针）

## 为什么

任务被 `dispatch`（push 主路径，或手动 `claim` fallback）派发后，worker 在任务体内直接跑 `dev-lease run --wait` / `build-slot take` / `cargo_q` / `capture_q` 时，
资源被别人占用就只能干等（占着租约、占着并发槽）。任务板需要一层**派发前预检**：
把「这个任务需要哪些受限资源」声明成可选项，`dispatch` / `claim` 时检测不通过就**不派发**：

- 自动派发（`dispatch`，以及手动 `claim --cwd/--board`）：跳过约束不满足的任务（留在 `todo` 并记 `queue_reason=resource-blocked`），继续找下一个可派发任务；
- 显式领取（`claim <id>` / `claim <id> --member`）：返回 `resource-blocked`（exit 3）并带探测明细；
- `list --dispatchable` / `check <id>`：只读预检，给调度方/父会话用。

> 资源约束是**外部可用性预检**，不替代真正的占用：任务跑起来后仍应使用 `slots run` / `dev-lease run` /
> `build-slot run` / `tools/cargo_q.sh` 等做实际申请。板内互斥仍用原有 `--lock key[:n]` + `resource set`（持有到任务终态）。

## 跨项目资源阻塞点（调研结论）

| 阻塞点 | 现有真值入口 | 失败语义 | 对应抽象约束 |
|---|---|---|---|
| CPU 构建线程预算 | `build-slot free` / `build-slot auto`（`host-budget`，全局跨项目） | 余量不足 `take` exit 3 | `cpu:N`（内置：调 `build-slot free` 比对） |
| 内存预算 | `mem-slot avail` / `mem-slot list`（全局；swap 不计额度） | 余量不足 exit 3 | `mem:12G`（内置：调 `mem-slot avail` 比对 MB） |
| 安卓真机 serial | `dev-lease status --json`（按次使用，每 serial 同时 1 次） | 被占 exit 3 / `--wait` 排队 | `device` / `device:<serial>`（内置：解析 `leased`/`leases`） |
| 文件/flock 锁 | `runs/.verify.lock`、`runs/.gate.lock*`（lobcorp gate）、`/tmp/vscreen/<profile>.lock`（虚拟屏 profile） | `flock -n` 拿不到 | `lockfile:<path>`（内置：`flock -n <path> true`） |
| 仓内 cargo 全局串行 | lobcorp/pixel-gate `tools/cargo_q.sh`（FIFO + 锁 + build-slot；`status [--json]`） | 排队超时 exit 75；忙 | 注册探针，如 `cargo`（包装 `cargo_q.sh` 的非阻塞判定） |
| 真机采集单实例 | lobcorp `tools/capture_q.sh`（采集锁 + mem-slot + vscreen profile；`status --json`，忙 exit 3） | exit 3 / 75 | 注册探针 `capture` |
| 虚拟屏 profile | `~/bin/vscreen` / `tools/vdisplay.sh`（lobcorp `lob-remake`、limbus `limbus` profile） | 互斥锁占用 | `lockfile:/tmp/vscreen/<profile>.lock` 或注册探针 |
| 聚合预算检查 | `slots check [--jobs N] [--mb M] [--dev]`（0=可开跑，3=不足，不占资源） | exit 3 | 可直接注册为一个探针命令（协议天然对齐） |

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
| `device` / `device:<serial>` | 可空（缺省 serial 由 `PI_ADB_SERIAL` 或 dev-lease 默认） | `dev-lease status --json` 该 serial 无 lease |
| `lockfile:<path>` | 相对任务 cwd 或绝对路径 | `flock -n <path> true` 成功 |

可用环境变量覆盖二进制路径：`PI_TASKBOARD_BUILD_SLOT_BIN`、`PI_TASKBOARD_MEM_SLOT_BIN`、`PI_TASKBOARD_DEV_LEASE_BIN`。
内置工具缺失/输出不可解析/超时一律 **fail-closed**（不派发）。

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

- `dispatch`：候选逐个评约束（同一 dispatch 内按 `(board, cwd, spec)` 缓存），不通过则跳过并留在 `todo` + `queue_reason=resource-blocked`（不写 lease/lock）；单方任务派发，成员槽任务不自动派发。
- `claim --cwd/--board`（含成员槽自动发现）：逐个候选评约束，不通过的跳过并留在 `todo`（不写 lease/lock）；
  若最终全被资源约束挡住，返回 `resource-blocked` + `blocked[]` 明细（而不是 `no-ready`）。
- `claim <id>` / `claim <id> --member <m>`：约束不满足返回 `resource-blocked`（exit 3）+ `constraints[]` 明细。
- `--force`：显式越权跳过约束预检（与 stale/capacity 的 force 语义一致）。
- `check <id>`：对单任务求值，满足 exit 0，不满足 exit 3 `resource-blocked`。
- `list --dispatchable`：只返回 ready、无活跃 spawn cooldown、锁可用且当前约束全通过的任务（附 `queue_reason` 与 `constraint_check`）。
- 单次 claim 内按 `(board, task.cwd, spec)` 缓存同一条约束的探测结果，避免多候选重复调用。
