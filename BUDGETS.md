# 资源预算：load.sh / build-slot / mem-slot

这些是与 pi-auto 服务同仓、但**独立运行**的小工具（不参与无人值守循环）。
规则 17/22 的入口是 `~/.pi/boot-agents/BUDGETS.md`（= 本文件）。

## CPU 负载：`load.sh`（`pi-load`）

```bash
~/.pi/boot-agents/load.sh            # 核数/load/CPU%/内存/托管会话/热点进程/建议 -j
~/.pi/boot-agents/load.sh --brief    # 一行结论（agent 用；写 logs/load.last）
~/.pi/boot-agents/load.sh --jobs     # 只打印建议并行度：make -j$(pi-load --jobs)
~/.pi/boot-agents/load.sh --json     # 给脚本/子代理解析
~/.pi/boot-agents/load.sh --wait --timeout 900   # 负载 ≤ 26 才返回 0；超时返回 1
```

- 状态：`OK`（<50% 核负载）/ `BUSY`（50–85%）/ `SATURATED`（>85%，别开构建）。
- 建议 -j = `核数 - 2(交互保留) - 占用`，上限 26；占用 = `max(ceil(load1), 已预约)`，
  但预约比实测多出 `SLOT_SLACK`(6) 以上只按 `load1+6` 扣。
- 建议 -j 有下限：`OK` ≥ NPROC/2、`BUSY` ≥ NPROC/4、`SATURATED` 才降到 1。
- 预算/预约余量 = 0 不等于不能干活：单线程编辑、读文档、派子代理都不受限。

## 构建槽位：`build-slot`

`load.sh` 只看此刻负载，`build-slot` 补「即将开编」的预约语义；预算 = `nproc - 2`。

```bash
build-slot list                                   # 公示板：在跑槽位 + 剩余预算
build-slot brief                                  # 一行（agent 用；写 logs/slots.last）
build-slot free                                   # 只剩整数：make -j$(build-slot free)
build-slot take y700-elden:kbuild-wifi --jobs 16   # 申请；余量不足只批余量，占满退 3
build-slot drop <id>                              # 收工必须释放
build-slot drop --owner y700-elden:kbuild-wifi    # 按 owner 批量释放
build-slot run ncm:release -- cargo build --release   # 申请+注入并行度+退出即释放
build-slot renew <id> --ttl 7200                  # 长构建续租（默认 TTL 2h）
```

- 未验证槽位（`take` 不传 `--pid`）TTL 强制 ≤ 1800s；`run` 自动用自身 pid。
- 预约满了但机器很闲时不硬拒：`take` 现读 `load1`，`BUDGET − load1 ≥ 8` 按实测放行。
- 状态目录 `${XDG_RUNTIME_DIR}/build-slots/`（重启自清），带 TTL + pid 探活。
- `run` 注入：`MAKEFLAGS`、`CARGO_BUILD_JOBS`、`CMAKE_BUILD_PARALLEL_LEVEL`、`NUM_JOBS`、`SLOT_JOBS`/`SLOT_ID`。

## 内存槽位：`mem-slot`

预算 = `MemTotal − 保留量`（默认总内存 20%，下限 3G；`MEM_SLOT_RESERVE_MB` / `MEM_SLOT_BUDGET` 可覆盖）。
**swap 不计入额度**。

```bash
mem-slot list                                       # 槽位 + 实时可用/swap/PSI + 结论
mem-slot brief                                      # 一行（写 logs/mem-slots.last）
mem-slot avail                                      # 现在还能安全申请多少 MB
mem-slot avail --mb 8G                              # 够就 "OK <余量>"，不够 "NO <余量>" + 退 3
mem-slot take lobcorp:ui-tests --mb 12G --ttl 1800  # 申请；余量不足只批余量
mem-slot drop <id>                                  # 收工必须释放
mem-slot run lobcorp:ui-tests --mb 12G -- cargo test --tests   # 注入 MEM_SLOT_MB + 退出即释放
mem-slot run lobcorp:ui-tests --mb 6G --enforce -- cargo test  # cgroup 关住，超额只杀自己
mem-slot pressure                                   # PSI + 按进程名聚合 RSS + VmSwap
mem-slot watch --interval 10                        # 前台采样
mem-slot timeline --since 15:00 --spikes            # 回溯压力上升段
```

- 双闸：预算余量 + `MemAvailable − 申请量 ≥ 1536MB`。
- 未验证槽位 TTL 强制 ≤ 3600s；`list` 会标实测 RSS 超额 / 存续 >30m / pid 不在 / 未验证。
- `--enforce` 用 `systemd-run --user --scope -p MemoryMax=<N>M -p MemorySwapMax=0`，cgroup 内 OOM 只杀命令本身。
- `pi-load --brief/--json` 已合并「内存可申请 / 已预约 / PSI_full10」字段。
