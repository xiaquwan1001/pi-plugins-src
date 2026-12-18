# lane C2 — hub 阶段 0：把空闲回收从 10 min 收紧（提案，未执行）

状态：**提案 + 精确 diff 文本**；没有改 `~/pi-hub-suite/pi-hub`、没有重启服务（PLAN.md「本批不做」）。
决策点：要不要在生产 hub 上执行，由用户点。执行后收益按 `~/tools/agent-mem-probe` 读。

## 1. 事实（全部实测/读码）

| # | 事实 | 证据 |
|---|---|---|
| F1 | 空闲判据就是 `lastActivity`，`reap(IDLE_MS)` 每 60 s 跑一次 | `pi-hub/src/config.mjs:46`（`IDLE_MS = env PI_HUB_IDLE_MS \|\| 10*60*1000`）、`src/server.mjs:1452`、`src/registry.mjs:170-186` |
| F2 | 现网生效值是 **600000（10 min）**，写在本机装好的 unit 里，**不在**仓里的模板 | `~/.config/systemd/user/pi-hub.service:71` = `Environment=PI_HUB_IDLE_MS=600000`；仓模板 `systemd/pi-hub.service` 该行是注释 ⇒ 已漂移 |
| F3 | `lastActivity` 只被 5 处 `touch()` 刷新：3 处在 attached-session、1 处在 pi-session 的命令入口、1 处是 `/lease` | `src/pi-session.mjs:310`、`src/attached-session.mjs:385,485,530`、`src/server.mjs:2513` |
| F4 | **SSE 不 touch**：手机连着事件流看会话、但不发消息 ⇒ 3 min 后照样被回收（SSE 断开、要重连） | `src/server.mjs:2285-2293`（`GET /events` 直接 `sse(...)`）、`:1264-1268` 心跳只写帧 |
| F5 | 手机端只在 **SSE 断开期间**每 30 s 打一次 `/lease`；连着时不打 | `pi-hub-android/.../ViewModel.kt:3424-3438`（`startLeaseLoop` 的注释与调用点） |
| F6 | 回收是 `stop("idle")`：**不删会话文件**，下次打开重新 spawn（冷启动 5–6 s） | `src/registry.mjs:176-183`；`src/cli/shared.mjs:262`（spawn 实测 5–6 s） |

⇒ **只改环境变量不安全**：F4+F5 会让「在看但没打字」的会话被回收。阶段 0 必须与「SSE 期间也算在用」一起做。

## 2. 提案（两段，可分开合入）

### 2.1 hub 代码：SSE 订阅与心跳期间 `touch()`

```diff
--- a/src/server.mjs
+++ b/src/server.mjs
@@ (sse 函数入口，~:1227)
 function sse(req, res, session, since, newSessionClients) {
+  // 有人在看这条事件流 = 这个会话正在被使用：空闲回收（IDLE_MS）不该把「盯着屏幕读」算成空闲。
+  // 与 /lease 同一个 touch 入口（src/server.mjs:2513），不引入第二个活动口径。
+  session.touch();
   ...
@@ (heartbeat，~:1264)
   const heartbeat = setInterval(() => {
+    session.touch();
     ...write heartbeat frame...
   }, HEARTBEAT_MS);
```

- `HEARTBEAT_MS` 现值见 `src/config.mjs`（默认 25 s 档），小于任何合理的 `IDLE_MS` ⇒ 观看期间不会掉。
- 语义代价：一条**永远挂着 SSE** 的手机/网页会把会话钉住不回收。这是正确的（它确实在用），但要想清楚
  「手机后台挂着的 SSE」是否算在用 —— 若不希望，就把 touch 放在 `:2513` 的 `/lease` 与**前台**心跳之间
  （客户端区分前后台，属 lane 外的安卓改动）。
- 测试：现有 `test/events-passthrough.mjs` / `test/smoke.mjs` 之外新增一条「SSE 连接 3 min 不被打字 ⇒ 会话仍 live」。

### 2.2 部署值：10 min → 3 min（本机 unit，改完重启一次）

```bash
# 现网（已装 unit 第 71 行）：
#   Environment=PI_HUB_IDLE_MS=600000
sed -i 's/^Environment=PI_HUB_IDLE_MS=600000$/Environment=PI_HUB_IDLE_MS=180000/' \
  ~/.config/systemd/user/pi-hub.service
systemctl --user daemon-reload && systemctl --user restart pi-hub
```

- 仓模板 `systemd/pi-hub.service` 那行仍是注释 ⇒ **别只改仓模板**（改了也不生效）；反过来，建议把本机这行
  收进 `~/.config/pi-hub/hub.env`（unit 已 `EnvironmentFile=-` 它），让「仓模板 / 本机 unit / hub.env」不再三处漂移。
- 3 min 的取值依据：手机 lease 间隔 30 s（F5）× 6 拍；桌面 TUI 不经 hub，不受影响。

## 3. 验收（改前 / 改后各跑一次，数字直接对比）

```bash
~/tools/agent-mem-probe                # 整机舰队 PSS；关注 harness 行数与合计
curl -sS -H "Authorization: Bearer $(pi-hub token)" http://127.0.0.1:6768/v1/sessions?live=1 | head -c 400
journalctl --user -u pi-hub -n 200 | grep -c "reap"      # 回收频次（改后应上升）
```

判据：①挂着 SSE 的会话在 3 min 上不被 reap（F4 的洞补上）；②没人看的会话 3–4 min 内消失（`reap` 日志：
`idle 18x-24xs`）；③整机 harness 合计 PSS 下降 ≥ 400 MB（约 3 个闲置会话）；④手机端「点开会话」首字延迟
≤ 现网 +1 s（冷启动 5–6 s 只发生在被回收的会话上）。

## 4. 回滚（一条）

```bash
sed -i 's/^Environment=PI_HUB_IDLE_MS=180000$/Environment=PI_HUB_IDLE_MS=600000/' \
  ~/.config/systemd/user/pi-hub.service && systemctl --user daemon-reload && systemctl --user restart pi-hub
```

代码侧回滚 = revert 2.1 的两行（`git -C ~/pi-hub-suite/pi-hub checkout src/server.mjs`）。

## 5. 不做的事

- 不改 `MAX_LIVE`（`~/.config/pi-hub/settings.json` 现为 20）；阶段 0 只动空闲口径，两者独立。
- 不动 `EVICT_IDLE_MS`（30 s，只在撞 MAX_LIVE 时兜底淘汰）。
- 不在本批重启服务。
