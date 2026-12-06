# 2026-12-05 早上 · limbus-auto 真机跑批（pi-auto 明早条目）

> 这份 = 明早会话的「今日补充」（由 `pi-limbus-morning.timer` 在 07:40 写入 `plan.json` 的 `today.prompt`，
> 随会话首条消息投递）。背景：2026-12-04 23:1x 离线轮已把所有离线可做的漏清空
> （A15 收口 = `HARMLESS_FROZEN`、`gate.sh -j4` = GATE OK 25 项 FAIL 0/WARN 0、CI 双 job 绿、LALC 三条 PR 已合）。
> 剩下的全是**必须真机**的样本与验收，见 `docs/TODO.md` §一 与「当前未关闭项总账」。

## 0. 前置环境（不满足就先修，别硬起批）

```bash
cd /home/xuqianhui/limbus-auto
bash tools/limbus-boot.sh --status          # 第 8 步要 lobby/in_run
# 不绿就整链拉起（幂等，≥ dirty 页缓存自动洗）：
timeout -k 60 900 bash tools/limbus-boot.sh
```
- 退出码 **2 = 需要人工**（`need_update` / 服务器维护 / 某步 die）⇒ **停手**，报备一句话，不要空转跑批。
- **周四 09:00–11:00 维护期**不跑批；今天（周六）不受限。
- 起批前 `pgrep -af 'run-aalc-mirror'` 确认没有半截批。

## 1. 主任务：150 min 样本长批（唯一必须真机的）

```bash
python3 tools/run-manifest.py                    # I7④ 三证基线（manifests/ 新基线）
LIMBUS_PROGRESS_STALL=1 LIMBUS_REWARD_GATE=1 LIMBUS_PENDING_CLAIM=1 LIMBUS_FRAME_TAP=1 \
timeout -k 60 9600 bash tools/aalc-run.sh tools/run-aalc-mirror.py --minutes 150 \
  2>&1 | tee logs/realtime-$(date +%Y%m%d-%H%M).out
```
判「批在动」看 `perf-stats-inner.json` 的 `actions/ocr` 计数，**不看日志行数**。
样本要**自然撞**，不许为撞样本改跑法。

## 2. 批中/批尾要收的样本（7 条，全是「代码在、样本缺」）

| 项 | 要看什么（权威面） | 命中长什么样 |
|---|---|---|
| **#48** 事件页 `SKIP` | `perf-stats-inner.json` 的 `mirror_text_fallback.hits["event/skip_assets.png"]` | 首次 `hits>0`（至今恒 0，`misses` 有 0–20） |
| **#13** 首页轮播箭头 | `mirror_text_fallback.carousel_clicks` | 需 `LIMBUS_TF_HOME_DRIVE_PATH=0` 才走箭头腿；`clicks=1` + 日志「轮播兜底：连续 3 次 miss」 |
| **#27** `confirm_button_enabled` disabled 帧 | 落帧（`.pi/evidence/`） | 领奖/奖励卡页出现**灰掉**的确认键，存图 + 记像素 |
| **#45** 领奖双驱动真冲突 | `claim_done_guard.{swallowed,skipped_entry}` | `swallowed>0`（内层异常被吞）/ 同秒双方都尝试点 |
| **#95** `dungeon_modal` veto | `[dungeon_modal] veto:` 日志行 + `dungeon_modal.vetoed` | 局内出现 `Dungeon Progress` 且上游正要点 `home/window_assets.png` |
| **#98** abort 语境点出一次 `Confirm` | `modal_exit.{confirm_clicks,confirm_attempts}` | `confirm_clicks=1`（至今 0）+ `[modal_exit] pause: 点「Confirm」` |
| **#107** 入口页迟到决策首验 | `[supervisor] 入口页迟到决策` 行 | 需要「spawn 那一帧是大厅、之后才出现入口页」的现场 |
| **#94/A15** 零命中冻结复验 | `tools/check-zero-hit-stats.py --strict` | 期望 **rc=0 / 0 条 WARN**（新 `HARMLESS_FROZEN` 已把 `battle/view_status_assets.png` 判为无害） |

## 3. 批尾收口（按顺序）

```bash
.venv-aalc/bin/python tools/run-report.py --ts <ts>   # 顶行三态（可信/部分可信/不采信）+ §6
python3 tools/check-zero-hit-stats.py --strict        # 期望 rc=0
bash tools/gate.sh -j4                                # 期望 FAIL 0（A15 应保持 PASS）
python3 tools/repoint-logs.py --write                 # 裸 logs/*.out 指针两天后必死
```
- `run-report` 顶行出现**「不采信」⇒ 验收表顶行照写「不采信」**，不许挑选性引用数字。
- 结果写 `docs/03b`（当期流水）+ `docs/TODO.md` 改状态；**只写数字，不写 summary**。

## 4. 可选：边界条件主动触发（规则 28）

`LIMBUS_RAILWAY_RECOVER=1 tools/scenario-railway.py` 已两次 `rc=0`（S1–S4 真机通过）；
本轮只在 S1 前置（lobby）满足时顺手复跑一次，**S5 仍不实现**（轨道线子页出口链已用
`railway_disembark` 走通，进队页仍无确定性出口）。

## 5. 收工

- 数字落盘 → `git add docs && commit && git push origin master`（远端一律 SSH）；
- `auto_switch({action:"off", note:"..."})`（唯一收工信号）；
- 若中途撞到需要人看的（维护/客户端更新/登录弹窗），**停手 + 一句话报备**，不要反复试。
