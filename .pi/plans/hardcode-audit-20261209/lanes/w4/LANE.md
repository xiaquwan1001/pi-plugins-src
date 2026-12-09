# w4 LANE —— demo 截图重渲染 + 生成器去本机数据（2026-12-09）

范围（只改这些）：6 张 `*/docs/demo.png`、`build.py`、`.pi/bin/demo-shots.sh`（新）、`.pi/bin/README.md`、
`.pi/memory/MEMORY.md`、根 `README.md`（由 build.py 重新生成）。**未改**任何包源码/测试/文档、`scripts/`、`.pi/plans/*/gate.sh`。

## 数字

| 项 | 读数 |
|---|---|
| 重渲染图 | **6/6**（context-meter · pi-agent-handoff · pi-file-write-guard · pi-mailbox · pi-wechat-gateway · web-search） |
| 新图 OCR 命中「本机数据 / 私有池名 / 未发布第三方扩展」 | **0/6**（逐张实测，见下表） |
| HEAD 旧图同判据命中（阴性控制） | **5/6**（context-meter 3 行 · pi-agent-handoff 3 行 · pi-file-write-guard 1 行 · pi-mailbox 3 行 · web-search 2 行；pi-wechat-gateway 本来就干净 0） |
| `A:png-ocr`（`gate.sh --lane all`） | **PASS**（`6 张 demo.png OCR 后无本机路径/私有 pool 名（阴性控制已自证）`；该门的阴性控制在 L0 修字号前对本机恒 FAIL，见下「门侧」） |
| 本批门整跑 | `pass=8 fail=1 skip=3`（唯一 FAIL = `A:scan-worktree block=1`，**不是本 lane 的文件**，见下） |
| `python3 build.py --check` | **rc=0 无漂移**（改前 rc=1 `drift README.md`） |
| 快照 `scripts/export-public-snapshot.sh /tmp/…`（HEAD 形态） | **rc=1**，4 条 FAIL 全是 HEAD 里的 w1/w3 未提交改动（LICENSE 署名 ×2、`scripts/*` 内部计划引用 ×1 + 汇总），与 w4 无关 |
| 新增可复现脚本 | `.pi/bin/demo-shots.sh`（240 行，6 张图 + OCR 自检，单一入口） |

## 一、6 张图怎么来的（全部 `.pi/bin/term-shot.py`，环境消毒）

共同前置（脚本 `setup_env()` / `write_models()` / `write_settings()`）：

- `HOME=/tmp/pi-demo-home`、`TMPDIR=/tmp/pi-demo-home/tmp`、`cwd=/tmp/pi-demo`（**固定路径** ⇒ 图里出现的 tmp 路径可复现）；
- 子进程一律经 `$DEMO_HOME/run.sh`，里面是 `exec env -i PATH=… HOME=… TMPDIR=… LANG=C.UTF-8 TERM=xterm-256color NODE_OPTIONS=--disable-warning=ExperimentalWarning …`
  —— 本机的 `PI_*`（`PI_MODEL`/`PI_PROVIDER`/`PI_SESSION_FILE`/`PI_PACKAGE_DIR`…）、代理、keyring 环境一个都不带进去；
  这是第一版脚本图里仍出现 `custom.ustc-pool` 的根因（`tmux` 继承本 shell 环境），必须 `env -i`；
- `PI_CODING_AGENT_DIR=/tmp/pi-demo-home/.pi/agent`，里面只有：`settings.json`（`packages` 只指本包一个绝对路径）、
  `models.json`（provider id `demo` / 模型 `demo-model` / `contextWindow 200000` / `apiKey "demo"`）；
- TUI 两张图里"模型真的回了一句"用的是本地假模型：`127.0.0.1:<随机池口>` 上的最小 OpenAI 兼容 SSE 服务（40 行 python，
  固定回 `ready`），不联网、无凭据。

| 图 | 命令（消毒环境内） | `--title` | cols×rows / 像素 |
|---|---|---|---|
| context-meter | `pi --no-session -n shot` → 键 `/context` | `pi-context-readout — /context` | 110×24 / 1014×512（与原图同尺寸） |
| pi-agent-handoff | `pi -n shot "<buildKickoff(brief)>"`（首条消息 = 包自己的 `buildKickoff`） | `pi-agent-handoff — 交接后的新会话（brief 即首条消息）` | 104×28 / 961×587 |
| pi-file-write-guard | `PI_WRITE_GUARD_LOG=… npm test` + 打印该日志里 `warn-only|blocked` 最后 6 行（去掉时间戳/pid） | `pi-file-write-guard — 用例输出（npm test）` | 104×30 / 961×606 |
| pi-mailbox | `node pi-mailbox/bin/mailbox-send --help` | `mailbox-send — 名册与投递（--help）` | 116×20 / 1067×323 |
| pi-wechat-gateway | `node pi-wechat-gateway/bin/pi-wechat-gateway.mjs --help` | `pi-wechat-gateway --help` | 116×16 / 1067×286 |
| web-search | `node web-search/bin/websearch.mjs providers` | `websearch providers` | 118×14 / 1085×267 |

尺寸变化的两个原因（都是内容真的变了，不是风格漂移）：CLI 三张的输出变长（`mailbox-send --help` 加了 `--attach/--attach-mime`、
`websearch providers` 无 key 时每行更长），所以 cols 加宽；`--title` 保持原意（pi-wechat-gateway / websearch 原样，
其余三张沿用原来的中文说明）。主题/字号/圆角/暗色完全沿用 `term-shot.py` 默认。

三处内容取舍（有意为之，不是漏）：

1. **web-search 不塞假 API key**：原图是「本机配了 5 个 key」的形态（`[ready] key=env:FIRECRAWL_API_KEY`）。新版是**新装机的真形态**
   （`[needs FIRECRAWL_API_KEY (or providers.firecrawl.apiKey)] key=no key`）——不伪造"已配置"，
   同时仍把「key 从哪来 / 支持什么能力」讲清楚。README 文案「every configured backend with its key source」仍成立（`key source` = 这里）。
2. **pi-file-write-guard 的告警来自日志文件而不是 stderr**：包在 0.3.x 已把 `diag()` 改成「默认不写 stderr，只写 `PI_WRITE_GUARD_LOG`」，
   并有一条用例专门断言「不写裸 stderr」。所以开 `PI_WRITE_GUARD_DEBUG=1` 去复刻老图的 stderr 告警会**让那条用例红**（实测 71 pass / 1 fail）。
   现在的图 = `npm test` 全绿（72）+ 该次运行落盘的诊断日志里 `warn-only`/`blocked` 的最后 6 行（`sed` 去掉时间戳与 pid）。
3. **pi-agent-handoff 用 B 口径（L0 裁定）**：真跑 `/handoff-new` 在 pi 1.8 会附带一段红字
   `Extension "command:handoff-new" error: This extension ctx is stale after session replacement…`
   （根因：`extensions/pi-agent-handoff.ts` 的 `log()` 闭包在 `await ctx.newSession()` 之后又读 `ctx.cwd`；**既有 bug，已由 L0 立案给 w5**，
   不是截图造成的）。公开 README 不展示已知 bug 的报错文本 ⇒ 图改成「新会话首条消息 = `buildKickoff(brief)`」：
   brief 蓝块 + `(This session was created by a handoff …)` 尾巴 + `ready`，缺的只有 `Handoff done: the new session is starting` 一行（README 没承诺这一行）。
   本脚本用包的 `buildKickoff()` 现算这段文本（不是手抄），w5 修好后把 `shot_agent_handoff` 换回真流程即可。

## 二、OCR 自检（逐张，判据 = 门里同一组正则）

判据正则（`gate.sh` 的 `A:png-ocr`）：
`/home/|xuqianhui|pi-plugins|boot-agents|nudge\.sh|ustc-pool|ustc-dsf|@agentoon|@inobit|better-custom-provider|session-lock|sudo-ttl|firefox-browser-prompt|wxid_[A-Za-z0-9]{6,}`
（本地还额外扫了裸 `dsf` / `glm`：同样 0）。

```bash
cd ~/pi-plugins
RE='/home/|xuqianhui|pi-plugins|boot-agents|nudge\.sh|ustc-pool|ustc-dsf|@agentoon|@inobit|better-custom-provider|session-lock|sudo-ttl|firefox-browser-prompt|wxid_[A-Za-z0-9]{6,}'
for p in context-meter pi-agent-handoff pi-file-write-guard pi-mailbox pi-wechat-gateway web-search; do
  printf '%-22s hits=%s\n' "$p" "$(tesseract $p/docs/demo.png - 2>/dev/null | grep -cE "$RE")"
done
```

| 图 | hits | OCR 关键读数（原样摘录） |
|---|---|---|
| context-meter | **0** | `pi-context-readout — /context` · `[Extensions]` → `pi-context-readout.ts`（只剩本包）· `模型 demo/demo-model` · 底栏 `0.0%/200k (auto) … demo-model` · `/tmp/pi-demo • shot` |
| pi-agent-handoff | **0** | `pi-agent-handoff — …（brief 即首条消息）` · `[Skills] agent-handoff` · `[Extensions] pi-agent-handoff.ts` · brief 蓝块（`目标：验证交接。…`）· `(This session was created by a handoff from the previous session; …)` · `ready` · 底栏 `demo-model` |
| pi-file-write-guard | **0** | `pi-file-write-guard — 用例输出（npm test）` · `tests 72` / `pass 72` / `fail 0` · `warn-only bash mutation: write-guard: this bash conmand mutates a file outside the gated tools (redirect: > /tmp/pi-deno-hone/tnp/write-guard-ofaq3/out txt)`（OCR 把 `/tmp/pi-demo-home` 读成 `pi-deno-hone`，仍是 tmp 路径）· `blocked bash_mutation` / `blocked not_read` |
| pi-mailbox | **0** | `mailbox-send — 名册与投递（--help）` · 用法段 `--list` / `--all` / `-C ~/some/repo` / `--pid 12345` / `--include-boot` / `-n` · 选项段 `--from NAME` / `--stale SEC` / `--json` / `--follow-up` / `--attach PATH` · 退出码段 |
| pi-wechat-gateway | **0** | `pi-wechat-gateway --help` + 11 条子命令（status/start/stop/restart/install/login/logout/send/drain-once/login-status/run） |
| web-search | **0** | `websearch providers` · 7 个后端两列（`firecrawl … caps=search+fetch` …）· `default: auto` · `env file: /tmp/pi-demo-hone/.pi/agent/web-search.env`（OCR 把 `home` 读成 `hone`）· `json: /tmp/pi-demo-home/.pi/agent/web-search.json` |

**阴性控制**（旧图从 `git show HEAD:<path>` 落到 `/tmp/w4-old/`，没留在仓里，同一正则）：

```bash
mkdir -p /tmp/w4-old && for p in context-meter pi-agent-handoff pi-file-write-guard pi-mailbox pi-wechat-gateway web-search; do
  git show HEAD:$p/docs/demo.png > /tmp/w4-old/$p.png; done
```

| 旧图 | hits | 命中行（摘） |
|---|---|---|
| context-meter | 3 | `Gagentoon/pi-extension-manager, @inobit/pi-undo:src, better-custon-provider…` / `…session-lock.ts, sudo-ttl.ts…` / `#8 custom.ustc-pool/ustc-dsf` |
| pi-agent-handoff | 3 | 同扩展清单 / 底栏 `(custon.ustc-pool) uste-dsf` |
| pi-file-write-guard | 1 | `(redirect: "> /hone/xuqianhui /.cache/pi-tmp/write-guard-ypEaba/out.txt")` |
| pi-mailbox | 3 | `(BCA ~/pi-plugins/pi-mailbox, # settings. packages` / `~/.pi/boot-agents/nudge.sh'` / `… nudge.sh BSH` |
| web-search | 2 | `nome /xuqianhui /.pi /agent/web-search.env` / `home /xuqianhui /.pi /agent/web-search.json` |
| pi-wechat-gateway | 0 | 旧图本来就干净（与 A1 的 NOT-A-FINDING 一致） |

⇒ 判据**有判别力**（同一正则读出旧图的泄漏、读不出新图的），不是"永远绿"。

## 三、可复现清单

单一入口：**`.pi/bin/demo-shots.sh`**（`.pi/bin/README.md` 里新增一节指向它）。

```bash
bash .pi/bin/demo-shots.sh                    # 6 张全重生 + 生成完立刻 OCR 自检（命中即 rc=1）
bash .pi/bin/demo-shots.sh pi-mailbox         # 只重生一张
```

脚本自证的部分：node 版本自解析（需 ≥24：`pi-file-write-guard/test/*.ts` 与 `pi-wechat-gateway` 的 `.ts` 入口要 node 的 TS 直跑；
本机 PATH 上的 `node` 已是 v24.22.0，退化路径是 `~/.local/share/pi-node/node24/bin/node`）、假模型端口自选、
`/tmp/pi-demo-home` 与 `/tmp/pi-demo` 每次重建（固定路径 ⇒ 换机器/换次跑图里的 tmp 路径一致）、跑完 `trap kill` 假模型。
**未做**：图里两处 timestamp（`真实读数 2026-12-09T…Z`、日志时间戳被 sed 去掉了但 `/context` 那行没有）与
`write-guard-<rand>` 临时目录名，这四处每次跑不同 —— 属"真终端输出"的天然抖动，不是泄漏；要完全逐字节一致需另存快照哈希，本轮没做。

## 四、`build.py`（A2-11 + A3-03）

1. **家目录变体提为常量**（A2-11①）：`path_patterns()` 里原来的 `if b.startswith("/home/xuqianhui/")` +
   `pats.add("/home/xuqianhui1001/" + …)` 两句字面量，改成
   `LEGACY_HOMES = [ … os.environ.get("PI_LEGACY_HOMES") or "/home/xuqianhui1001" … ]`（注释「历史家目录变体」）+
   `legacy_variants(path)`（用 `HOME` 的前三段做前缀，不再写死用户名）。行为等价：本机 `HOME=/home/xuqianhui` ⇒ 仍生成 `…/xuqianhui1001/…` 变体。
2. **`:590` 模板文案改用常量插值**（A2-11①后半）：README 的「相关性判定」一行的 `` `/home/xuqianhui1001/` `` 改成
   `{LEGACY_HOME_LABEL}`（由 `LEGACY_HOMES` 拼出），生成物与实际 `path_patterns()` 同源，不再两处各写一遍。
3. **README 头加「本机生成物」标注**（A2-11②）：
   `> 本机生成物（由 build.py 按 registry.tsv + 会话库拼出）——改内容请改 registry，别改本文件；公开面由 scripts/export-public-snapshot.sh 重新生成（它不沿用本文件）。`
4. **裸 `pi-hub` → `the hub project`**（A3-03）：新增 `PRIVATE_PROJECT_NAMES = [(re.compile(r"\bpi-hub\b(?![_\w.-])"), "the hub project")]`
   + `neutralize()`，在 `md_cell()`（README 表格里所有 registry 派生文本的唯一漏斗）里套用。
   负向断言（不误伤）已核：生成后的 README 里 `PI_HUB_BOOT=1`、`PI_HUB_UPLOAD_DIR` 等 `PI_HUB_*` 变量名**一字未改**；
   而 `启动面 = \`pi-hub boot\`` → `` `the hub project boot` ``。`pi-hub-suite`（带 `-suite`）不吃这条规则（后面跟 `-`），
   公开面里它由 `scripts/private-patterns.mjs` 的 generalize 表覆盖（w1 面），本轮不改。

漂移：改前 `python3 build.py --check` → `drift README.md` rc=1；重新生成 README 后 **rc=0「无漂移」**，diff 只含上面预期的
4 类行（头 2 行 + pi-auto 一行 + 其它 lane 已改的 registry 文案随动：pi-mailbox 用例 66→69、pi-wechat-gateway 87→88）。
生成方式：只用 `build.build_readme(rows)` 写 `README.md`（**没有**跑 `build.py` 的写模式）——写模式会顺带
`build_sessions()`/`adopt_sessions()`/`prune_backlinks()` 去动本机会话库与软链，超出本 lane 的边界。

## 五、`.pi/memory/MEMORY.md`（A3-04/05）

文件末尾加 3 行「本机 SSOT 边界」：根 `README.md`/`sessions.md`/`registry.tsv` 与 `.pi/memory`、`.pi/plans`、`archive/`
**只进私有仓**（公开面由快照脚本剔除或重生成）⇒ **不得手改生成物做「脱敏」**（会破坏 `build.py --check` 与 SSOT），
`docs/demo.png` 同样只走 `demo-shots.sh` 重渲染。未动该文件其它 11 行。

## 六、门与验收（本节全部本机实测）

```bash
# ① 本批门（--fast 会跳过 A:png-ocr / A:snapshot，所以跑了全量）
timeout -k 10 900 bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all
#   PASS A:scan / A:no-home-literal / A:no-lan-ip / A:foreign-home / A:gate-no-host-literal
#   PASS A:scripts-no-private / **A:png-ocr** / S:scanner-self-test
#   SKIP A:snapshot（工作树有未提交改动）· SKIP A:snapshot-no-ssot · SKIP A:snapshot-clean-tree
#   FAIL A:scan-worktree  SUMMARY scan-dir files=236 block=1 advisory=42
#   SUMMARY pass=8 fail=1 skip=3 ；rc=1

# ② 那条唯一的 block 是谁的（用门自己的排除集复刻 rsync）
#   pi-agent-handoff/test/audit-log.test.mjs: 70: uuid (真实 UUID / session id)
#   ⇒ w3 的未提交测试文件，**不是本 lane**；.pi/、README.md、build.py 被门明确排除，本 lane 的产物不在该判据里。

# ③ 生成物与快照
timeout -k 5 300 python3 build.py --check            # rc=0 无漂移
timeout -k 10 600 bash scripts/export-public-snapshot.sh /tmp/w4-snap2-XXXX/out
#   rc=1：SUMMARY files=257 block=7 …；4 条 FAIL 全是 HEAD 里的既有项（未含 w1/w3 未提交的改动）：
#   ./pi-file-write-guard/LICENSE 第 3 行 xuqianhui；./web-search/LICENSE 第 3 行 Qinghuan Xia；
#   快照里仍有内部计划目录引用（scripts/prepublish-scan.mjs 自身注释）；+ 汇总行。
#   ⇒ 本 lane 交付后 w3/w1 提交即消；w4 侧无待修项。
```

**门侧已知项（L0 已修，登记备查）**：`A:png-ocr` 的阴性控制原本用 PIL 默认位图字体（≈11px）渲染
`path: /home/xuqianhui/.pi/agent/x.env`，tesseract 5.5 读成 `path: home ugianhu piagentixeny`（斜杠与用户名都失形）
⇒ 该门在修之前对本机**恒 FAIL**（与图无关）。L0 已改 DejaVuSansMono 22px + 判据只断 `xuqianhui`；本轮最后一次跑已 PASS。

## 七、未做 / 风险

1. `pi-agent-handoff` 的 stale-ctx bug（`log()` 在 `ctx.newSession()` 之后读 `ctx.cwd`）**没有修**（包源码冻结，L0 已立案给 w5）。
   w5 修完后建议把 `shot_agent_handoff` 换回真 `/handoff-new` 流程（脚本里那段现在是 buildKickoff 直出）。
2. 图里 timestamp / 临时目录名逐次不同（见 §三末）；要"逐字节可复现"需另做快照比对，本轮没做。
3. `web-search` 图现在展示"未配 key"形态；若哪天想回"已配置"形态，diff 只是给 6 个 `*_API_KEY` 塞假值（脚本里加 env 即可），
   但当前版本更能证明"没有记录任何真 key"。
4. 旧图（HEAD 版）里另外两处本轮没跟进的差异：context-meter / pi-agent-handoff 的旧图 header 有
   `Warning: tmux extended-keys is off …` 一行（pi 1.5 时代产物），pi 1.8 不再打印 ⇒ 新图没这行，属版本差异不是遗漏。
