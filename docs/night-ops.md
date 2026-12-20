# 夜间工作服务（双机接力 + 无人值守）—— plugin / systemd 运维侧清单

> 适用范围：PC（宿主 `xuqianhui`，relay `--role peer`）与平板 `elden`（`xuqianhui1001`，relay `--role primary`）
> 上的**插件安装面 + systemd user 单元 + RTC 失效硬口径**。
> 机检入口：`node scripts/check-night-ops.mjs [--tablet] [--json] [--selftest]`（只读，不改文件、不启停服务）。
> 设备写操作一律走 `~/y700-elden/scripts/device-ctl`（持 device-lock）并与 y700-elden 会话协调；
> 本脚本只做 `ssh elden` 只读探测，不能代替设备写 lane。**禁止**重启/挂起设备、启停共享服务、碰 boot_b/GPT/内核/刷写。

## 1. 夜间接力依赖的插件矩阵（唯一口径 = `scripts/check-night-ops.mjs` 的 `PKGS`）

| workspace 目录 | 包名（settings 用） | 类型 | 本地版本 | npm/registry 现态（2026-12-20 实测） | 进 `settings.packages`？ |
|---|---|---|---|---|---|
| `pi-auto` | `pi-auto-unattended` | 扩展 | 7.3.0 | npm 7.1.1（本地 7.3.0 未发布） | 是 |
| `pi-auto-core` | `pi-auto-core` | 库 | 0.2.0 | npm 0.1.1（本地 0.2.0 未发布） | 否（扩展的依赖） |
| `pi-auto-boot` | `pi-auto-boot` | 扩展 | 0.1.0 | **未发布** | 是 |
| `pi-auto-timer` | `pi-auto-timer` | 扩展 | 0.2.0 | npm 0.1.1（本地 0.2.0 未发布） | 是 |
| `pi-auto-bg` | `pi-auto-bg` | 扩展 | 0.2.0 | npm 0.1.2（本地 0.2.0 未发布） | 是 |
| `pi-auto-lease` | `pi-auto-lease` | 扩展 | 0.1.0 | **未发布** | 是 |
| `pi-agent-handoff` | `pi-agent-handoff` | 扩展 | 0.13.14 | npm 0.13.14（同版） | 是 |
| `pi-peer-agent` | `pi-peer-agent` | 扩展 | 0.6.10 | npm 0.6.10（同版） | 是 |
| `pi-mailbox` | `pi-mailbox` | 扩展 | 0.13.2 | npm 0.13.2（同版） | 是 |
| `pi-taskboard` | `pi-taskboard` | 扩展 | 0.3.12 | npm 0.3.12（同版） | 是 |
| `pi-session-inject` | `pi-session-inject` | 库 | 0.1.1 | npm 0.1.1（同版） | 否（消息注入库） |
| `pi-session-registry` | `pi-session-registry` | 扩展 | 0.1.7 | npm 0.1.7（同版） | 是 |
| `pi-hub-client` | `pi-hub-client` | 库 | 0.1.7 | npm 0.1.7（同版） | 否（hub 端点/HTTP 库） |

另需 CLI 入口（都在 `~/.pi/agent/bin/`，软链到 npm 安装副本，**不得**指向 workspace）：
`mailbox-send`、`pi-peer-agent`、`taskboard`、`handoff-watch`（`handoff-watch` 是 `~/.pi/agent/bin` 下独立 Python 脚本，不随包发布）。

兼容口径：全部包 `engines.node >=22.19.0`，扩展包 `peerDependencies.@earendil-works/pi-coding-agent >=1.0.0`
（主机/平板现装 pi 1.10.0；12-11 对等档是 1.9.1，本批包测试不依赖 1.9.1 专有 API）。
**库包（core / session-inject / hub-client）不得写进 `settings.packages`**，`check-night-ops` 有阴性判据。

### 1.1 为什么现在装不上：6 个本地版本未发布（凭据门，已上报）

按 `registry.tsv` + `check-night-ops`：`pi-auto-unattended@7.3.0`、`pi-auto-core@0.2.0`、`pi-auto-boot@0.1.0`、
`pi-auto-timer@0.2.0`、`pi-auto-bg@0.2.0`、`pi-auto-lease@0.1.0` 尚未发到 npm。
宿主 settings 仍是拆分前的 `pi-auto-unattended@7.1.1` + `pi-auto-timer@0.1.1` + `pi-auto-bg@0.1.2`，
缺 `pi-auto-boot`/`pi-auto-lease` 两个新扩展条目（7.1.1 内嵌 boot/lease，所以夜间功能还能跑，但**安装面已漂移**）。

发布动作需要 npm 凭据；本机实测（2026-12-20 09:15 CST）：
`PATH="$HOME/bin:$HOME/.local/bin:$PATH" npm-pub whoami` → `npm-kr: secret-tool 取 token 失败或超时（keyring 锁了？）`；
`npm whoami` → `E401 Unauthorized`。**属于凭据/人工门，不绕过、不手改 keyring**；待用户解锁 keyring/提供可用 npm token 后
按 `rules/publish-ci.md` 发版。发版前宿主/平板只能用已发布版本，不应把未发布本地版本写进生产 settings。

### 1.2 安装/升级入口（发版后）

- 宿主（PC）与平板（elden）**同一条入口**：`pi install npm:<包名>@<版本>`（写 settings.packages + 装 npm 副本）；
  再 `pi list` 核对解析到 `~/.pi/agent/npm/node_modules/<包名>`。
- 目标条目（发版后）：
  `npm:pi-auto-unattended@7.3.0`、`npm:pi-auto-timer@0.2.0`、`npm:pi-auto-bg@0.2.0`、
  `npm:pi-auto-boot@0.1.0`、`npm:pi-auto-lease@0.1.0`（替换旧的 7.1.1/0.1.1/0.1.2 条目；库包由依赖自动装入，不手加）。
  其余 7 个夜间接力包维持与 workspace 同版（见上表）。
- **平板出网坑**：平板 WiFi 是 captive portal，直连 HTTPS 不通；`zz-proxy.sh` 只在 `127.0.0.1:7890` 监听时 export（平板不装 mihomo ⇒ no-op）。
  因此平板上装包必须显式用宿主代理：
  `HTTP_PROXY=http://192.168.7.9:7890 HTTPS_PROXY=http://192.168.7.9:7890 npm_config_proxy=http://192.168.7.9:7890 npm_config_https_proxy=http://192.168.7.9:7890`（实际地址按宿主 IP `192.168.7.9` 写）。
  注意 `NO_PROXY=localhost,127.0.0.1` 保留本机回环。
- **禁止**把 `settings.packages` 指向本地 workspace / `file:` / `../../pi-plugins`（`scripts/check-install-surface.mjs` 会红）。
- 升级后验收：`node scripts/check-install-surface.mjs` + `node scripts/check-night-ops.mjs [--tablet]`；`pi list` 无坏条目。

## 2. systemd user 单元矩阵

### 2.1 宿主（PC，relay role=peer，晚上断电）

| 单元 | 触发 | 现态（2026-12-20 实测） | 口径 |
|---|---|---|---|
| `pi-hub.service` | simple / `default.target` | enabled + active | 必须 `After=network-online.target`（已有） |
| `litellm-proxy.service` + `ustc-litellm@<colour>.service`（host blue/green） | simple | proxy enabled+active，green active | 宿主的 blue/green/proxy 是有意不对称，平板上用单实例 |
| `pi-relay-save.timer` → `.service` | `OnCalendar=*:0/10` | enabled + active | PC 断电：`Persistent=true` 是**有意**的开机补跑；`save --auto --publish` |
| `pi-relay-inbox.timer` → `.service` | `OnBootSec=8min` + `OnUnitActiveSec=6h` | enabled + active | `Persistent=false`；`inbox --inject-mustdo` 注入 must-do |
| `pi-handoff-watch.path` → `.service` | `PathChanged=%h/.pi/agent/state/auto/takeover/trigger` | path enabled + active；timer disabled | service oneshot、`After=network-online.target`、`PI_TAKEOVER_ARMED=1`；白名单 `allow.json` 至少 1 个工作区 enabled（现 6 个） |
| `taskboard-pump.timer` / `taskboard-boot-schedule.timer` | 15s / `OnCalendar=*:0/5` | 均 enabled + active | 宿主 `Persistent=true` 对 schedule 是有意的（开机补跑 + 幂等去重） |
| `loginctl enable-linger` | — | `Linger=yes` | 必须 |

宿主**不需要** `pi-relay-night` / `pi-relay-night-take` / `pi-relay-close`（那是 elden primary 的 23:00/23:30/06:00 三班）。

### 2.2 平板（elden，relay role=primary，常开 + RTC 失效）

**硬口径：平板上任何 `OnCalendar` timer 必须 `Persistent=false`，其 service 必须 `After=network-online.target`；**
`loginctl enable-linger xuqianhui1001` 必须 `Linger=yes`。

| 单元 | 触发 | 来源 / 入口 | 口径 |
|---|---|---|---|
| `pi-hub.service` | simple | `pi-hub install`（平板上由 hub 侧/设备侧落位） | enabled + active；`After=network-online.target`；hub 侧只读复核（09:22）：0.68.3 active、listen `0.0.0.0:6768`、`token` 0600、`/v1/health` ok、`/v1/handoff` available；无 `listen.json`（靠 `hub.env`，relay 默认 `127.0.0.1:6768` 当前可用，改端口须补 `listen.json` 或 `PI_HUB_URL`）；无 `settings.json` ⇒ `maxLive=cap=0`（=不限，但见 §3 坑 4） |
| `ustc-litellm.service`（平板单实例；12-11 口径）或 `ustc-litellm@.service` + `litellm-proxy.service` | simple | `~/litellm` + 用户 unit（`ExecStart=%h/litellm/start.sh`，`Restart=always`，`Environment=LITELLM_LOCAL_MODEL_COST_MAP=True`） | enabled + active；`After=network-online.target` |
| `pi-relay-save.timer` → `.service` | `OnCalendar=*:0/10` | `~/pi-relay/bin/pi-relay install --role primary --enable`（`HOME` 内 `PI_RELAY_HOST=elden`） | `Persistent=false`；save `--auto` |
| `pi-relay-night.timer` → `.service` | `OnCalendar=*-*-* 23:00:00` | 同上 | `Persistent=false`；`harvest --publish`；缺失网络排序见 §3 |
| `pi-relay-night-take.timer` → `.service` | `OnCalendar=*-*-* 23:30:00` | 同上 | `Persistent=false`；`take --limit 2`；`PI_RELAY_TAKE_WINDOW=23:00-06:00` |
| `pi-relay-close.timer` → `.service` | `OnCalendar=*-*-* 06:00:00` | 同上 | `Persistent=false`；`close` |
| `pi-handoff-watch.path` → `.service` | PathChanged | 复制宿主 `~/.pi/agent/bin/handoff-watch` + 两个 unit | path enabled（timer 不要 enable）；service `After=network-online.target`、`PI_TAKEOVER_ARMED=1`；`allow.json` 存在（默认全关，要 off+next 接手须显式 enable 工作区） |
| `taskboard-boot.timer` → `.service`（替代旧 `pi-boot-agents`/`pi-hub-boot`） | `OnBootSec=90s` | 本仓 `pi-taskboard/systemd/` | `Persistent=false`；service `Requires/After=pi-hub.service`；补 `After=network-online.target` drop-in |
| `taskboard-boot-schedule.timer` → `.service` | `OnCalendar=*:0/5` | 本仓 `pi-taskboard/systemd/` | **包内模板是 `Persistent=true`（为 PC 断电补跑）**；平板必须加 drop-in 覆盖 `Persistent=false`（见 §3） |
| `taskboard-pump.timer` → `.service` | `OnBootSec=30s` + `OnUnitActiveSec=15s` | 本仓 `pi-taskboard/systemd/` | `Persistent=false`；service 补 `After=network-online.target` drop-in |
| `loginctl enable-linger xuqianhui1001` | — | 用户级 | `Linger=yes` |

## 3. 现有跨仓缺陷与不改包的 drop-in 修法

`check-night-ops --tablet` 的 timer 硬口径会抓出两类问题（都不在本仓能单方面改完）：

1. **`pi-relay install --role primary` 渲染的 4 个 service 都没有 `After=network-online.target`**（实测 dry-run：
   `pi-relay-night.service` 只有 `After=pi-hub.service`，save/close 无 After，take 只有 `After=pi-hub.service pi-relay-night.service`）。
   落位后在平板加 drop-in（不改 pi-relay 源）：
   ```ini
   # ~/.config/systemd/user/pi-relay-save.service.d/10-network-online.conf
   #（night / night-take / close 同理，各一份）
   [Unit]
   After=network-online.target
   Wants=network-online.target
   ```
2. **`pi-taskboard/systemd/taskboard-boot-schedule.timer` 模板是 `Persistent=true`**（PC 断电补跑需要，不能直接把模板改 false 伤 PC）。
   平板用 drop-in 覆盖：
   ```ini
   # ~/.config/systemd/user/taskboard-boot-schedule.timer.d/10-rtc-broken.conf
   [Timer]
   Persistent=false
   ```
   另外 `taskboard-boot.service` / `taskboard-boot-schedule.service` / `taskboard-pump.service` 各加
   `[Unit]` `After=network-online.target` + `Wants=network-online.target` drop-in。
3. `pi-relay-night/service` 的 `WorkingDirectory=%h/pi-relay` 要求 `~/pi-relay` 在平板上存在并可由 `git pull`/`pullself` 更新；
   12-11 对等档的 `~/pi-relay` 在 12-19 重建后**不在**（现仅 `~/repos/pi-hub-suite`）。
4. **`GET /v1/settings` 的 `live.cap=0` = 不限（hub 契约），但 pi-relay `cmd_take` 把 `free=cap-count<=0` 当满槽 skip**
   ⇒ 平板不写 `~/.config/pi-hub/settings.json` 时（`maxLive` 未设、cap=0）`take` 会报「hub live 已满 (0/0)」直接跳过。
   修法二选一：① pi-relay 把 `cap<=0` 当不限（跨仓）；② 平板写 `~/.config/pi-hub/settings.json` `{"maxLive":10}`（runtime 现读，无需重启 hub；宿主值是 30 可参照）。
5. **`pi-relay take` 传 `kind:"relay"`，hub 0.68.3 会静默降级成 `renew`**（血缘/响应 `kind` 丢审计值；不影响建会话与 take 功能）。
   hub 侧已在 `~/pi-hub/pi-hub-server` commit `ca078f7` 修（含 `handoff-lineage` 词表），**未发版/未部署到平板**；等 0.68.4+ 发版后随 hub 更新（若仅要审计 `kind` 正确）。
   hub 侧核对报告：`~/pi-hub/.pi/plans/nightly-relay-hub-r1/REPORT.md`。

跨仓需求（已通过 mailbox 发给对应 peer）：`pi-relay` 侧最好把 `After=network-online.target` 写进 `install --role primary` 模板；
`pi-taskboard` 侧若后续加 `--role`/env 可省掉平板 drop-in；`~/y700-elden/scripts/deploy-tablet-devenv.sh --tier B` 可把本清单纳入其 manifest 判据。

## 4. 平板运维侧补齐清单（按依赖顺序，判据即 `check-night-ops --tablet` 对应行）

0. **前置**：npm 发布（6 包）→ 解锁 keyring 后发版；否则步骤 1+ 会被版本不符卡住。
1. **node/pi**：`node v26.13.1`（`~/.local/share/pi-node/current/bin/node`，PATH 加 `~/.local/share/pi-node/current/bin`）、
   `pi 1.10.0`（`~/.pi/agent/bin/pi`；`~/.local/bin/pi` 软链缺失，登录 shell 的 `command -v pi` 目前 MISS）。
2. **配置对等面**：`~/.pi/agent/{settings.json,models.json,auth.json,mcp.json}`；绝对路径 `/home/xuqianhui/` → `/home/xuqianhui1001/`，
   `deviceId` 重生成；`settings.packages` 写入上表 10 个扩展（同 workspace 版本），不写库包/本地路径；`pi list` 命中。
3. **插件安装**：用宿主代理执行 `pi install npm:<pkg>@<ver>`；`~/.pi/agent/npm/node_modules/<13 包>` 版本与 workspace 一致；
   `~/.pi/agent/bin/{mailbox-send,pi-peer-agent,taskboard,handoff-watch}` 可执行。
4. **relay**：`~/pi-relay` 落位（rsync/git，经 y700 设备 lane）；`PI_RELAY_HOST=elden ~/pi-relay/bin/pi-relay install --role primary --enable`
   （会写 4 组 timer 并 `enable-linger`；**需先协调、不得由本脚本代跑**）；加 §3 的 4 份 network-online drop-in。
5. **hub / litellm**：`pi-hub.service` enabled + active + `After=network-online.target`；`~/litellm` + 平板单实例
   `ustc-litellm.service`（`LITELLM_LOCAL_MODEL_COST_MAP=True`、`Restart=always`、`After=network-online.target`）enabled + active；
   回环端口 `:4000`/`:6768` 监听；`pi-hub` 的 token（`~/.config/pi-hub/token` 0600）能被 relay `take` 与 `pi-peer-agent`/`pi-agent-handoff` 找到；
   无 `listen.json` 时 relay 走默认 `127.0.0.1:6768`（现端口正好 6768）；并处理 §3 坑 4（`maxLive`/cap=0 与 relay take 的兼容）。
6. **handoff-watch**：复制 `~/.pi/agent/bin/handoff-watch`；落 `pi-handoff-watch.{path,service}`（service 带 `Environment=PI_TAKEOVER_ARMED=1`、
   `After=network-online.target`）；只 enable **path**；写 `~/.pi/agent/state/auto/takeover/allow.json`（`defaultEnabled:false` + 要接手的 workspace enable）。
7. **taskboard 调度单元**：复制本仓 `pi-taskboard/systemd/*` 6 个文件；按 §3 加 RTC/network drop-in；enable
   `taskboard-boot.timer` / `taskboard-boot-schedule.timer` / `taskboard-pump.timer`；`~/.pi/agent/bin/taskboard` 可用。
8. **验收**：`node scripts/check-night-ops.mjs --tablet --json` → `fail=0`；`node scripts/check-install-surface.mjs`（宿主）→ `fail=0`；
   `systemctl --user list-timers --all | grep -E 'pi-relay|taskboard'` 与 `loginctl show-user xuqianhui1001 -p Linger` 读数留档。

## 5. 夜间服务语义验收（包测试，2026-12-20 实测）

| 能力 | 包 | 用例读数 |
|---|---|---|
| auto_switch / 交接提醒 / loop / 交接线 / next marker | `pi-auto` | 140 pass / 0 fail |
| 共享运行时/多播槽/判活契约 | `pi-auto-core` | 6 pass |
| 开机简报（PI_HUB_BOOT=1 + startup 认领 INBOX） | `pi-auto-boot` | 20 pass |
| auto_timer 会话内计时器 | `pi-auto-timer` | 27 pass |
| auto_bg 后台命令 + 唤醒 | `pi-auto-bg` | 18 pass |
| hub lease 续活心跳 | `pi-auto-lease` | 8 pass |
| session_handoff / brief / 检查点 | `pi-agent-handoff` | 147 pass / 0 fail（153 含 6 skip） |
| mailbox 路由 / drain / 名册协作 | `pi-mailbox` | 145 pass |
| peer-agent spawn / 复用 / 策略链 | `pi-peer-agent` | 62 pass |
| taskboard / pump / boot 判定 | `pi-taskboard` | 121 pass |
| 消息注入库 | `pi-session-inject` | 18 pass |
| 在线名册/可复用判据 | `pi-session-registry` | 26 pass |
| hub 端点/HTTP 库 | `pi-hub-client` | 21 pass |

合计 **759 pass / 0 fail**（13 包 `node --test '<pkg>'/test/*.test.mjs`）。仓级 `bash tools/verify.sh` 13 PASS / 1 FAIL：
唯一 FAIL = `install-surface`（宿主 `settings.packages` 的 3 个版本漂移：`pi-auto-unattended 7.1.1≠7.3.0`、
`pi-web-search-local 0.5.8≠0.6.0`、`pi-file-write-guard 0.5.9≠0.6.0`），属于 §1.1 未发布包阻塞，不是本批代码回归。

## 6. 盘点入口与读法

```bash
node scripts/check-night-ops.mjs --selftest        # 判据自证：好夹具绿、坏 timer/坏 settings 必红（8/8）
node scripts/check-night-ops.mjs                   # repo + 宿主只读盘点（rc=1 有缺口）
node scripts/check-night-ops.mjs --tablet --json   # 加平板 ssh elden 只读探测，机读
```

输出行 `PASS/FAIL/SKIP <id> <详情>`，末行 `SUMMARY pass=N fail=M skip=K`。
`repo:release:*` FAIL = 未发布包（安装面阻塞）；`host:*` = 宿主；`tablet:*` = 平板。本脚本不写盘、不启停服务、不触碰设备写面。
