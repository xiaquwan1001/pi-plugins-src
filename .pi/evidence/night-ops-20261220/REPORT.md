# 夜间工作服务 plugin 运维侧盘点报告（2026-12-20）

> 会话：plugin/运维侧 peer（cwd `/home/xuqianhui/pi-plugins`）
> 范围：夜间接力/无人值守依赖的插件安装面 + 宿主/平板 systemd user 单元 + 平板只读盘点 + 运维侧补齐清单/口径。
> 边界：只读设备（`ssh elden`）；未启停共享服务、未重启/挂起设备、未碰 boot_b/GPT/内核/刷写/传感器；设备写 lane 仍归 y700-elden。
> 同期并发现象：平板在 09:13–09:3x 期间有 home/y700 侧在推配置（node/pi/linger/hub unit/settings 陆续出现），
> 本报告数字是各命令当刻快照；原始输出见同目录 `host.txt` / `tablet.json`。

## 0. 一页结论

| 项 | 读数（命令 / 文件可回查） |
|---|---|
| 新增盘点门自证 | `node scripts/check-night-ops.mjs --selftest` → **8/8 pass / 0 fail**（坏 timer/坏 settings 必红） |
| 宿主盘点 | `node scripts/check-night-ops.mjs` → **pass=45 fail=17 skip=0**（17 = 6 未发布 + 5 settings 漂移/缺条目 + 6 npm 副本漂移/缺） |
| 平板盘点（只读） | `node scripts/check-night-ops.mjs --tablet --json` → **pass=56 fail=59 skip=0**（插件/settings 版本、npm 副本、bin、relay/litellm/handoff-watch/taskboard 全缺；hub unit/linger/pi/node 已就位） |
| 仓级门 | `bash tools/verify.sh` → **13 PASS / 1 FAIL**；唯一 FAIL = `install-surface`（宿主 3 包版本漂移：auto-unattended 7.1.1≠7.3.0、web-search 0.5.8≠0.6.0、file-write-guard 0.5.9≠0.6.0） |
| 夜间语义包测试 | 13 包合计 **759 pass / 0 fail / 6 skip**（`package-tests.txt`） |
| 核心阻塞（凭据/人工门） | 6 个本地版本未发布；`npm-pub whoami` → `secret-tool 取 token 失败或超时（keyring 锁了？）`；`npm whoami` → `E401`。已上报、不绕过 |
| 跨仓缺口 | pi-relay primary 4 service 缺 `After=network-online.target`；pi-taskboard schedule timer 模板 `Persistent=true` 在平板需 drop-in 覆盖；`~/pi-relay`/`~/litellm`/handoff-watch/taskboard 单元在平板全缺 |

## 1. 本轮改动（仅本仓）

| 文件 | 作用 |
|---|---|
| `scripts/check-night-ops.mjs`（新，只读） | 夜间工作服务 plugin/systemd 运维面盘点门：repo 13 包元数据+registry 发布状态；宿主 settings/npm/CLI/linger/unit；`--tablet` 经 `ssh elden` 只读查 pi/settings/npm/bin/linger/relay/hub/litellm/handoff-watch/taskboard 单元与 RTC 硬口径（OnCalendar + Persistent=false + service After=network-online.target）；`--json`；`--selftest` 8 条阴性控制 |
| `docs/night-ops.md`（新） | 运维侧唯一清单：13 包矩阵与未发布阻塞、安装/升级入口（含平板宿主代理 env）、宿主/平板 systemd 单元矩阵、RTC 硬口径与 drop-in 修法、平板补齐顺序+判据、夜间语义测试读数 |
| `scripts/README.md` | 增 `check-night-ops.mjs` 索引行 |
| `.pi/evidence/night-ops-20261220/` | 本报告 + 原始输出：`selftest.txt`、`host.txt`、`tablet.json`、`install-surface.txt`、`verify.txt`、`package-tests.txt`、`mailbox-log.txt` |

未改任何包代码/package.json/registry.tsv/catalog；未发版（npm 凭据门）。

## 2. 插件安装面现状

### 2.1 宿主（PC）

- `settings.packages` 16 条；本仓相关实测：
  - `pi-auto-unattended@7.1.1`（workspace 7.3.0） ← 漂移
  - `pi-auto-timer@0.1.1`（workspace 0.2.0） ← 漂移
  - `pi-auto-bg@0.1.2`（workspace 0.2.0） ← 漂移
  - **缺** `pi-auto-boot@0.1.0`、`pi-auto-lease@0.1.0`（7.1.1 内嵌二者；拆分后目标面需要单独条目）
  - 已同版：`pi-agent-handoff@0.13.14`、`pi-peer-agent@0.6.10`、`pi-mailbox@0.13.2`、`pi-taskboard@0.3.12`、`pi-session-registry@0.1.7`
- npm 副本（`~/.pi/agent/npm/node_modules`）：`pi-auto-core@0.1.1`（workspace 0.2.0），`pi-auto-boot`/`pi-auto-lease` 缺副本；
  其余夜间接力包同版（`pi-session-inject@0.1.1`、`pi-hub-client@0.1.7` 等）。
- CLI 软链：`~/.pi/agent/bin/{mailbox-send,pi-peer-agent,taskboard,handoff-watch}` 全部可执行。
- `pi 1.10.0`；`pi list` 16 条可解析；`node v26.13.1`。
- **发布阻塞**：6 包未发布（`pi-auto-unattended 7.3.0`、`pi-auto-core 0.2.0`、`pi-auto-boot 0.1.0`、`pi-auto-timer 0.2.0`、`pi-auto-bg 0.2.0`、`pi-auto-lease 0.1.0`）；
  npm 凭据门实测失败（keyring 锁，见 §0）。故宿主 settings 无法升到 workspace 同版；`check-install-surface` 现红。
  另：`pi-web-search-local 0.5.8≠0.6.0`、`pi-file-write-guard 0.5.9≠0.6.0` 也是同一门的红项（非夜间 13 包核心面，但同属未发布漂移）。

### 2.2 平板（elden，只读快照）

- 已就位：`node v26.13.1`（`~/.local/share/pi-node/current/bin/node`，软链到 fnm v26.13.1）、`pi 1.10.0`（`~/.pi/agent/bin/pi`，`~/.local/bin/pi` 软链当时仍缺）、`Linger=yes`、`pi-hub.service` 文件在且 enabled（After network-online PASS）。
- 当时仍缺/红（59 FAIL，详见 `tablet.json`）：
  - `settings.json` 刚开始出现（home 侧 sync 落地中），其中插件条目还是宿主的旧版本（auto 7.1.1/timer 0.1.1/bg 0.1.2，缺 boot/lease）；
  - `~/.pi/agent/npm/node_modules` 13 包副本全缺；CLI 4 个 bin 全缺；
  - `~/pi-relay` 缺、`~/litellm` + `ustc-litellm.service` 缺；
  - `pi-handoff-watch.path/.service` 缺、`allow.json` 缺；
  - relay primary 4 组 timer/service 全缺；taskboard 6 个 unit 全缺。
  - `~/repos` 在（当前只有 `pi-hub-suite`，无工作项目仓——属 D5/device lane）。
- 与 12-19 报告对照：tier A 的 32 项仍成立；tier B/C 原先在 manifest 只是 `note` 行（不计 MISS），本仓 `docs/night-ops.md` 给出运维侧可执行清单与机检入口。

## 3. systemd 单元与硬口径现状

宿主（relay `--role peer`）实测全过：
- `Linger=yes`；`pi-hub.service` enabled+active；`litellm-proxy.service` active + `ustc-litellm@green.service` active（模板已 enable）；
- `pi-relay-save.timer`、`pi-relay-inbox.timer`、`pi-handoff-watch.path`、`taskboard-pump.timer`、`taskboard-boot-schedule.timer` 均 enabled+active（`pi-handoff-watch.timer` disabled，符合 path 事件驱动口径）；
- `handoff-watch --list`：allow.json 6 个工作区 enabled（defaultEnabled=false）；
- 宿主**没有** `pi-relay-night/night-take/close`（peer 角色不需要；primary 角色才装）。

平板（relay `--role primary`）要求与缺口：
- 硬口径：`OnCalendar` timer 必须 `Persistent=false`，其 service 必须 `After=network-online.target`；`Linger=yes`。
- 跨仓缺陷（只读 dry-run 实测）：
  1. `pi-relay install --role primary --dry-run` 生成的 4 个 service 均无 `After=network-online.target`（night 只有 `After=pi-hub.service`，save/close 无 After，take 只有 `After=pi-hub.service pi-relay-night.service`）⇒ 平板需用 drop-in 补（`docs/night-ops.md §3`）。
  2. `pi-taskboard/systemd/taskboard-boot-schedule.timer` 模板 `Persistent=true`（PC 断电补跑需要）⇒ 平板需 drop-in 覆盖 `Persistent=false`；boot/schedule/pump service 需 `After=network-online.target` drop-in。
- 平板现缺：`~/pi-relay` 落位与 `install --role primary --enable`、`~/litellm` + 单实例 `ustc-litellm.service`、handoff-watch 两 unit + allow.json、taskboard 6 unit、以及所有相关 drop-in。

### 3.1 平板 hub 侧只读复核（hub 侧 09:22 +08 读数，引用 `~/pi-hub/.pi/plans/nightly-relay-hub-r1/REPORT.md`）

- 平板 `pi-hub-server@0.68.3` 已装且 `pi-hub.service` active；`Linger=yes`；监听 `0.0.0.0:6768`；
  `~/.config/pi-hub/token` 0600（与主令牌一致）、`hub.env` 生效 `PI_HUB_HOST=0.0.0.0`/`PI_HUB_PORT=6768`；无 `listen.json`、无 `settings.json`。
- HTTP：`/v1/health` `ok:true protocolVersion:1 piVersion:1.10.0 liveSessions:0`（无令牌 401）；
  `GET /v1/handoff` `available:true`；`GET /v1/settings` `live:{count:0,cap:0}`（maxLive 未设 = 0/不限）。
- relay 侧两个跨仓坑（已纳入 `docs/night-ops.md §3`）：
  4. relay `cmd_take` 把 `live.cap=0` 当 0 槽位 ⇒ 平板默认会报 hub live 已满 (0/0) 跳过；修 pi-relay `cap<=0` 视为不限，或平板写
     `~/.config/pi-hub/settings.json` `{"maxLive":10}`（runtime 现读，无需重启 hub；宿主为 30）。
  5. relay take 传 `kind:"relay"` 被 hub 0.68.3 降级 `renew`（仅血缘/响应 kind 审计字段；不阻建会话）；
     pi-hub-server 已 commit `ca078f7` 修但未发版/未部署平板（待 0.68.4+）。
- 端口口径：relay `hub_base()` 不读 hub.env，只认 `PI_HUB_URL` > `listen.json` > 默认 `127.0.0.1:6768`；现端口 6768 所以可达；改端口/监听地址须补 `listen.json` 或设 `PI_HUB_URL`。

## 4. 夜间服务语义验证（本仓实测）

13 个包 `node --test '<pkg>'/test/*.test.mjs`（`package-tests.txt`）：

| 包 | tests / pass / fail / skip |
|---|---|
| pi-auto | 140 / 140 / 0 / 0 |
| pi-auto-core | 6 / 6 / 0 / 0 |
| pi-auto-boot | 20 / 20 / 0 / 0 |
| pi-auto-timer | 27 / 27 / 0 / 0 |
| pi-auto-bg | 18 / 18 / 0 / 0 |
| pi-auto-lease | 8 / 8 / 0 / 0 |
| pi-agent-handoff | 153 / 147 / 0 / 6 |
| pi-mailbox | 145 / 145 / 0 / 0 |
| pi-peer-agent | 62 / 62 / 0 / 0 |
| pi-taskboard | 121 / 121 / 0 / 0 |
| pi-session-inject | 18 / 18 / 0 / 0 |
| pi-session-registry | 26 / 26 / 0 / 0 |
| pi-hub-client | 21 / 21 / 0 / 0 |
| **合计** | **765 / 759 / 0 / 6** |

`bash tools/verify.sh`：G1/G2/G4/G5、contract 34、release-face 31、install-surface-selftest、prepublish-scan、docs-gate、
registration-matrix 114 rows、catalog 27 包、portability 27、typecheck 全 PASS；仅 `install-surface` FAIL（宿主 3 版本漂移，见 §0/§2.1）。
`scripts/check-install-surface.mjs --selftest`（verify 内）阴性控制 PASS。

## 5. 跨仓需求与 mailbox 回执

队列/回执：
- home 侧（pid 284739 / session `1c585acc-40c5-473b-8931-3d7d971657df` / `~/.pi/agent`）：
  - `night-ops-home-20261220`：宿主 settings 漂移 + 6 包未发布/npm 凭据门 + 平板配置/代理 env 需求；
  - `night-ops-home-reply-20261220`：回复其 MCP wechat 路径口径（唯一合法插件面 = `pi install npm:<pkg>@<ver>` → `~/.pi/agent/npm/node_modules`；host gateway 在 `~/.local/share/pi-node/current/lib/node_modules/pi-wechat-gateway`，平板该路径缺 `lib`）；
  - `night-ops-home-reply2-20261220`：补充实测平板全局 prefix 可写、宿主 gateway 目录 737M 勿整树 rsync；建议 npm -g + 在 pi-node/current/lib/node_modules 建软链（或先关 mcp wechat）。
- hub 侧（pid 284738 / session `c2e44837-7d4e-4fde-83a2-05850671c6db` / `~/pi-hub`）：
  - `night-ops-hub-20261220`：平板 `pi-hub.service` 已 enabled+After 网络；请核对 listen.json/hub.env token 能被 relay take/peer/handoff 找到、验证平板 `/v1/health` 与 `/v1/handoff`、确认 hub unit PATH 含 `~/.pi/agent/bin` 与 pi-node bin。
- y700/设备协调会话（`5558a770-4467-4a11-ae97-e66666bd1beb`）：09:2x `mailbox-send --list --json` 仅 5 个活 peer，无 `/home/xuqianhui/y700-elden` 或 `/home/xuqianhui/pi-relay` cwd ⇒ **未投出**；设备侧清单已落 `docs/night-ops.md §4` 与本报，待 y700 会话/设备 lane 接手（或由 home 侧转达）。
- 需用户/人工门：
  1. **npm 凭据**：解锁 keyring 或提供可用 npm token，按 `rules/publish-ci.md` 发布 6 包（pi-auto 7.3.0 / core 0.2.0 / boot 0.1.0 / timer 0.2.0 / bg 0.2.0 / lease 0.1.0；如需同批还有 file-write-guard 0.6.0 / web-search 0.6.0）；之后 home 侧用 `pi install` 回填宿主+平板 settings，跑 `check-install-surface` 转绿。
  2. **设备写 lane**：平板 relay/litellm/handoff-watch/taskboard 单元落位（协调后经 device-ctl）；不要求用户点按键的自动化可继续，但涉及启停共享服务需按边界协调。
- 跨仓技术债建议：
  0. `~/pi-relay`：`cmd_take` 把 `GET /v1/settings` 的 `live.cap<=0` 视为不限（否则平板默认 maxLive=0 会让 take 全跳过）；
  1. `~/pi-relay`：`install --role primary` 的 service 模板加 `After=network-online.target`（现靠平板 drop-in）；
     另 `kind:"relay"` 降级已在 `pi-hub-server ca078f7` 修，等 0.68.4+ 发版+平板更新；
  2. `~/y700-elden/scripts/deploy-tablet-devenv.sh --tier B`：把本清单的机检项纳入 manifest（tier B 目前仍是 note 行）；
  3. `pi-taskboard/systemd/taskboard-boot-schedule.timer`：PC 保留 `Persistent=true` 的前提下，可给平板加变体或文档化 drop-in（本报告已给命令）。

## 6. 复现命令

```bash
cd ~/pi-plugins
node scripts/check-night-ops.mjs --selftest
node scripts/check-night-ops.mjs
node scripts/check-night-ops.mjs --tablet --json
node scripts/check-install-surface.mjs
bash tools/verify.sh
```
