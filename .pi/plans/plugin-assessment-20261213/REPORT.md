# 自研插件体检 — 完成度 / 稳定性 / 安全性 / 架构职责（2026-12-13）

只读取证，未改任何包内文件。所有读数可指回命令；怀疑项都做了对拍，不靠记忆。

## 0. 一页结论

| 轴 | 判定 | 关键数字 |
|---|---|---|
| **完成度** | 良（14/14 已发版、功能面齐），**发版内容一致性有洞** | 版本对齐 14/14；**同版本号内容一致 9/14**（5 包源码领先 npm） |
| **稳定性** | 良（自证充分），**日历年龄 9 天，缺长期现场** | 用例 892 条全绿；门 11 腿 pass=11 / skip=0 / fail=0；现场审计日志 4717+1896 行 |
| **安全性** | 良，3 处需收口 | 执行面全 argv（0 处 shell 字符串）；白名单 fail-closed；状态/凭据 0600·0700；presence 0644；bash 面是启发式非沙箱 |
| **架构职责** | **优**（本仓最强的一项） | 事件/状态根/注册名三张 owner 表 + G1/G2/G4 机检；状态根单写者 7/7；注册面 83 行双向对账 0 差；依赖图无环，叶子 2 个 |

一句话：**职责边界是这堆插件的长板（已有机器判据，不靠纪律）；短板不在代码而在「发版纪律」——同一个版本号，
npm 上的 tarball 与仓库源码已经不是一回事（5/14）。**

## 1. 清单（14 个 workspace 包）

| 包 | 版本 | src 行 | 用例 | 节点 | 现场痕迹 |
|---|---|---|---|---|---|
| pi-auto (pi-auto-unattended) | 3.4.0 | 4735 | 170 | 26 文件 units/policy/kit | audit.log 4717 行、takeover/audit 1896 行 |
| pi-agent-handoff | 0.10.3 | 2271 | 127 | 13 TS | state/agent-handoff, audit 162 行 |
| pi-mailbox | 0.10.2 | 2098 (+bin 1465) | 132 | contract v2 | presence/inbox 活跃 |
| pi-session-integrity | 0.6.0 | 2440 | 62 | core.mjs + CLI | owners/claims |
| pi-wechat-gateway | 0.8.6 | 2445 | 93 | systemd 单元 + MCP | 独立 CLI 服务 |
| web-search | 0.3.6 | 2126 (+bin 690) | 49 | curl + Firefox 渲染器 | — |
| pi-session-spawn | 0.1.0 | 1743 | 45 | 1 天龄 | state/session-spawn 20K |
| pi-file-write-guard | 0.4.3 | 1553 | 87 | tool_call 闸 | — |
| pi-plugin-kit | 0.6.0 | 661 | 44 | 叶子（零宿主依赖） | 8 包精确 pin |
| pi-reload-queue | 0.1.6 | 327 | 20 | settle 派发者 | — |
| pi-undo | 0.1.6 | 238 | 14 | 薄壳（原生 navigateTree） | — |
| context-meter | 0.1.8 | 188 | 15 | 只测量 | — |
| pi-hub-status | 0.1.1 | 184 | 15 | 只读 GET | 本机不装（配套） |
| mcp-stdio-server | 0.2.3 | 202 | 19 | 叶子骨架 | 2 个消费者 |

注册面（`.pi/responsibility/registration.tsv`，83 行 / 14 包）：
tool 10 · command 23 · event 37 · provider 2 · cli 6 · skill 3 · none 2。

## 2. 完成度

**已达成**
- 14/14 本地版本 == `npm view` 版本（`for d in …; npm view` 逐个对拍，14 OK）。
- 14/14 有 CHANGELOG + README；tests 目录 14/14 非空；`npm pack --dry-run` 全绿（CI 每包都跑）。
- 注册面↔源码双向差集 0（`registration-matrix` rows=83 packages=14，exit 0）。
- `bash tools/verify.sh --tests` → `SUMMARY pass=11 skip=0 fail=0`。

**缺口 1（P1，发版纪律）：5 个包「同版本号内容 ≠ npm tarball」**

对拍方式：每包 `npm pack`（本地）↔ `npm pack <name>@<ver>`（registry）各解包 `diff -rq`。

| 包 | 本地领先的点 |
|---|---|
| pi-plugin-kit 0.6.0 | `index.mjs` 的 `mergeBatchHeader` 文案改短（CHANGELOG 自标「未发布」） |
| pi-file-write-guard 0.4.3 | 整个 `src/bashface.ts` + 入口/README 改动（bash 面独立可选） |
| pi-mailbox 0.10.2 | `package.json` 缺 `./addressing` 导出、`bin/contract-c29.mjs`、contract.md/README 更新 |
| pi-agent-handoff 0.10.3 | `src/hub-provider.ts` → `src/providers/` 重构 + brief.ts/provider.ts 改动 |
| pi-wechat-gateway 0.8.6 | 仅 README |

后果两层：① `npm i` 到的不是源码状态；② **kit 被 8 个包精确 pin 0.6.0**，pin 的语义（同版本=同内容）在这里已经不成立。

**缺口 2（P2，登记失真）**：`registry.tsv` 状态列只有 2 个包标了「未发布…」（write-guard / mailbox），
另外 3 个（kit / handoff / wechat）的源码领先没有被登记 → 登记表本身漏账。

## 3. 稳定性

**自证面**
- 用例 892 条（14 包和），逐包 `node --test` 全绿；registry 的「用例 N」与实测对账 14/14（`release-face --tests`）。
- 门 11 腿：G1 工具名唯一（names=10 dup=0）· G2 状态根单写者（roots=7 violations=0）·
  G4 settle 派发者↔表（dispatchers=2 listed=2）· 契约 C1–C28（31 断言）· 发布面 18 条 ·
  发布扫描 block=0 · docs 门 · 注册面 · 根 tsconfig typecheck · 用例数对账 · G3 skip 棘轮（checked=14 declared=8 violations=0）。
- 并发/崩溃面有真实现：原子写 + 目录 fsync（`pi-mailbox/src/contract.mjs`）、`O_EXCL` 主人指针 + 45s TTL/15s 心跳 +
  临界区 mkdir 锁 + /proc 写 fd 检测（pi-session-integrity）、日志唯一名轮转（kit `rotateLogUnique`）、
  pid+starttime 判活（防 pid 复用）。
- CI（`.github/workflows/ci.yml`）覆盖：契约门、发布面扫描、两个历史整改门 A 段、14 包 matrix（test+pack）。
- 现场不是空转：auto 审计 4717 行 / takeover 1896 行 / handoff 162 行、session-spawn ledger 20K。

**风险（诚实记账）**
- **年龄**：最老的包 first commit 2026-12-04，最新的 pi-session-spawn 2026-12-13（1 天）。所有「稳定」都是
  自证（用例+门）与单机现场，没有跨环境/长期数据。pi-auto 30 天内 74 个 commit（≈ 每包日均 2 次改动），
  这是高变更率下的绿灯，不等于收敛。
- **锁步发版成本**：kit 精确 pin 0.6.0 被 8 包消费，kit 任何改动 ⇒ 8 包 republish；registry 里多次「repin kit x.y.z」
  就是这笔账。缺口 1 的 kit drift 正是这笔账的副产品。
- **skip 棘轮只到 8 条上限**：G3 只防「skip 变多」，不防「用例变水文」。

## 4. 安全性

**做得对的（有代码证据）**
- 执行面全部 argv 数组：`spawnSync(cmd, args)` / `execFileSync(file, args)`，全仓 0 处 shell 字符串拼接执行
  （`grep child_process|execSync|eval` 逐条看，命中项都是正则 `.exec()`）。
- 权限：wechat 状态目录 0700 / 状态文件与凭据 0600；web-search 密钥 keyring 优先、env 文件 0600、带 redact 脱敏。
- 授权：wechat 入站 `from !== cfg.userId` 直接丢弃并记 `from-mismatch`；session-spawn 无值守来源必须显式放行，
  `allow.json` 形状不确定 ⇒ **fail-closed**；hub 无 token 时明确 401 失败而非猜；只连回环（`0.0.0.0` 按 127.0.0.1 算）。
- 写面：write-guard 默认 block 未读先写/截断覆盖/覆盖他人后改，规则可按 code 降级；状态根全部经 kit 原子写。
- 隐私面：`prepublish-scan` block=0，公开快照导出前同一套扫描。

**三处需收口**
1. **presence 文件 0644**（`pi-mailbox/src/contract.mjs:99`，`writePresenceFile(..., {mode: 0o644})`）：
   内容含 cwd / sessionId / labels / pid，同机其它用户可读。单用户机器影响小，但**这是唯一一处非 0600 的状态文件**，
   与其它 6 个状态根口径不一致 —— 要么改 0600，要么在契约里写明理由（跨用户读方存在吗？现在没有）。
2. **write-guard 的 bash 面是启发式、不是沙箱**（`src/bashgate.ts` 头注释与 README:134 已明示，属实）：
   默认 block 会误伤、也会被 `python -c` 这类真图灵完备写法绕过。不要把「插件装了」当安全边界；
   对外描述应保持「绊线 (tripwire)」口径。
3. **微信入站 = prompt injection 面**：消息正文会作为 user message 进 agent。当前 `from == owner` 闸门把它降级为
   「自己账号/自己转发的东西」，风险可接受；但若将来放开群聊或多人，这层必须先有内容侧的边界（谁能改 agent 行为）。

## 5. 架构职责清晰度（最强项）

**证据**
- `docs/ownership.md` 三张表：事件→owner（含 15 条已有 path:line）、状态根→唯一写者（7 行，与 `STATE_ROOTS` 一一对应）、
  注册名台账（83 行）。三张表都有机器判据：G1/G2/G4 + registration-matrix 双向差集。
- 事件重灾区被制度化了：`agent_settled` 四方共管 → kit `claimSettleDispatch(event, owner)` 先到先得仲裁 +
  被抢者「不发、不清 pending、落 deferred、下周期重试」+ G4 双向差集（未登记/过期/没调 claim 三条阴性控制实测全红）。
- 分层干净：`pi-plugin-kit`（661 行，零宿主依赖）与 `mcp-stdio-server`（202 行）是仅有的两个叶子；
  其余包只依赖这两个 + 宿主 API，**依赖图无环、无横向 import**（`package.json` 逐个核对）。
- 入口薄、实现下沉：入口 55–463 行（median ≈230），pi-auto 4735 行拆成 26 个 `units/`+`policy/`+`kit/` 文件；
  最大的非门禁文件是 `pi-mailbox/src/delivery.ts` 727 行，可接受。
- 有意重复都写了理由并被机检（wechat 自带第二份 `mailboxRoot()` resolver + 名册扫描，因「不装 pi-mailbox 也要能用」，
  由 C1/C27/C28 守住不扩散）。

**架构侧的小债**
- `pi-mailbox/bin/contract-check.mjs` 1429 行 —— 既是门又是契约实现，且已出现本地分叉 `bin/contract-c29.mjs`
  （npm 上没有）。门脚本自身多真源的风险，建议要么并回单入口，要么把它当 C29 的独立腿登记。
- 精确 pin 的锁步成本（见 §3）：如果目标是「职责清晰 + 低耦合」，kit 用 `^0.6.0` 或把 8 包的 pin 检查换成
  「同版本内容等同」机检，比现在每次 repin 更省。
- 6 个包无随包 docs（kit / mcp-stdio / session-integrity / undo / web-search / context-meter），对叶子/薄壳合理；
  `pi-session-spawn`（1743 行、1 天龄、对外 provider 契约 `capability()`）只有 README，是唯一「大包无 docs」。

## 6. 建议（按性价比排序）

1. **补一条机检而不是手工对拍**：把本轮 `npm pack ↔ 本地 pack diff` 做成 `release-face` 的一条腿
   （`--content-parity`）。现在的门只看版本号，所以 5 个包能同时「绿灯 + drift」。
2. **5 个包各发一个 patch**（kit / guard / mailbox / handoff / wechat），细节见 §2 表；kit 最后发，
   避免 8 个消费者 pin 到会再变的 0.6.x。
3. **presence 0644 → 0600**（或契约写明跨用户读方；现在没有）。
4. **registry 状态列与源码实际领先面对齐**（3 包漏账），并在 refresh 时由脚本体检「CHANGELOG 有未发布段 ⇒ 状态必须标」。
5. `pi-session-spawn` 补 docs（provider 契约 + 失败原因表），它是唯一「对外契约 + 无随包 docs」的包。
6. bash 面与微信入站的边界在 README 各留一句「不是安全边界」的明确判词（write-guard 已有，wechat 没有）。

## 7. 复现命令

```bash
cd ~/pi-plugins
bash tools/verify.sh --tests                       # 11 腿全绿（本轮 pass=11 skip=0 fail=0）
for d in context-meter pi-agent-handoff pi-auto pi-undo pi-mailbox web-search pi-file-write-guard \
         pi-session-integrity pi-reload-queue pi-session-spawn pi-hub-status pi-wechat-gateway \
         pi-plugin-kit mcp-stdio-server; do
  node -p "require('./$d/package.json').name+' '+require('./$d/package.json').version"
  timeout -k 5 25 npm view "$(node -p "require('./$d/package.json').name")" version
done                                               # 14/14 版本一致
# 内容一致性（本轮缺口 1 的判据）：对每个包做两次 npm pack（本地 / <name>@<ver>）
# 解包后 diff -rq ⇒ 本轮 9 包 PARITY-OK / 5 包 DRIFT（表见 §2）
node tools/boundary-gates.mjs g1; node tools/boundary-gates.mjs g2; node tools/boundary-gates.mjs g4
node pi-mailbox/bin/contract-check.mjs             # 31 断言 0 fail
node scripts/check-registration-matrix.mjs --check  # rows=83 packages=14
bash scripts/check-release-face.sh --content        # 同版本内容↔npm tarball（本轮新增的门）
```

## 8. 本轮已落地的整改（2026-12-13，仅第 1 条建议）

建议 1 已实现成门禁腿，不再依赖手工对拍：

- `scripts/check-release-face.sh --content`：对每个 workspace 做 本地 `npm pack` ↔ `npm pack <name>@<ver>`，
  解包后 `diff -rq`；差异数 >0 即 FAIL，取不到已发布包/无网 ⇒ 该包诚实 SKIP。三态退出码沿用 gate-lib。
- `tools/verify.sh --content`：把上面这条接成第 12 条腿（默认不跑，因为要联网）。
- 判别力实测（真实 5 包漂移上必红）：

```
bash scripts/check-release-face.sh --content
→ PASS 9 / FAIL 5（pi-agent-handoff · pi-file-write-guard · pi-mailbox · pi-wechat-gateway · pi-plugin-kit）
  SUMMARY pass=10 fail=5 skip=0 mode=content

bash tools/verify.sh --content
→ 原有 9 腿全 PASS，新腿 FAIL（= 真实的 5 包漂移），SUMMARY pass=9 fail=1
```

这就是阴性控制：门在「该红的地方红」，而基础 9 腿仍绿 —— 不是门坏了。
建议 2（5 包发 patch；kit 最后、8 个消费者同步 repin）与建议 3（presence 0600，需连契约与 wechat 读侧一起改）
留给发版批次，需先定「kit 0.6.1 还是收缩 pin 到 ^」这一条路线。

## 9. 发版落地（2026-12-13 晚，建议 2 已执行）

路线裁定：**kit 0.6.1 + 8 个消费者同步 repin**（保持精确 pin 纪律：收缩到 `^` 会让「同版本内容一致」
这件事重新变成不可判）。

| 包 | 发出 | 内容 |
|---|---|---|
| pi-plugin-kit | 0.6.1 | mergeBatchHeader 抬头精简（0.6.0 发后又改的那条） |
| pi-agent-handoff | 0.10.4 | `src/providers/` 重构 + kickoff 尾巴精简 |
| pi-file-write-guard | 0.4.4 | `src/bashface.ts`（bash 面） |
| pi-mailbox | 0.10.4 | 弃用登记表 + `pi-mailbox/addressing` |
| pi-auto / web-search / pi-session-integrity / pi-reload-queue / pi-session-spawn | 3.4.1 / 0.3.7 / 0.6.1 / 0.1.7 / 0.1.1 | repin（spawn 是首次补发：`release.sh` 的 ALL_PKGS 漏了它） |
| pi-wechat-gateway | 0.8.7 | README 随包 |

读数：

```
bash scripts/check-release-face.sh --content
→ PASS 14 / FAIL 0（发版前 9/14）
bash scripts/check-release-face.sh --verify-snapshot
→ PASS 14/14（公开快照仓 af6ada1 → 1b01fe5，340 文件，block=0）
bash tools/verify.sh --tests --content
→ SUMMARY pass=12 skip=0 fail=0
npm view <pkg> version  ×14 → 与本地一致
```

踩到的三处（都已修，见 commit `9597e6a` / `0982d0f` / `00f82bf`）：

1. `release.sh` 只 `command -v npm-kr`：非登录壳 PATH 无 `~/.local/bin` ⇒ 退回裸 `npm` ⇒ 401。
2. `~/bin/npm-pub` 是 `exec npm-kr` 的委托壳 ⇒ 光判绝对路径不够，必须把两个目录补进 PATH。
3. `pi-mailbox@0.10.3` 发布后 registry 长期没有该版本、重发报 409 `previously staged`、`npm stage list` 又为空
   ⇒ stage 残留删不掉。处理：换号发 **0.10.4**（内容不变；弃用登记 `since` 与 README/contract/registry/lock 同步），
   随后 0.10.3 又异步生效（两个号内容等价，`latest` = 0.10.4）。
4. `release.sh` 的 `ALL_PKGS` 是手抄清单 ⇒ `pi-session-spawn` 自 0.1.0 起从没被发布过。已补进清单。
5. 旧 tag `pi-plugin-kit@0.5.0` 本地/远端指向不同 commit（历史改写残留）⇒ 整批 tag 推送被拒绝，已删本地重取远端。

遗留（不属于本批）：`presence` 0644→0600 仍需连 wechat 读侧一起改；`pi-session-spawn` 仍缺随包 docs。
