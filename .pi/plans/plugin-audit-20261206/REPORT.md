# 自研插件审计 — 2026-12-06（第 4 轮，接 cleanliness/dependency/interface 三轮之后）

范围：`~/pi-plugins` 下 9 个自研仓（不含已退役/删除的 subview/fork/sessions-index/undo/review-chain）。

判据：① 安全与信任边界 ② 正确性/竞态 ③ 跨仓一致性与可维护性 ④ 打包与文档漂移。
方法：全仓 `npm test`/`validate` 实跑 + CI 现状 + 源码逐段对读 + 1 个可复现实验（§1.1）。

## 0. 现状基线（数字可复核）

| 项 | 结果 | 复核命令 |
|---|---|---|
| 代码量 | 9 仓 20,929 行（TS/JS/mjs，不含 test） | `for d in …; do find $d -name '*.ts' -o -name '*.mjs' -o -name '*.js' \| xargs wc -l; done` |
| 测试 | 本地全绿：handoff 24 / context 17 / write-guard 56 / lock 7+e2e / follow 2 套 / mailbox 26 / auto 66+shell 2 门 / web-search 23 / wechat 73 | 各仓 `npm test`、`npm run check`、`npm run test:shell` |
| CI | 9/9 `completed/success` 且 headSha == 本地 HEAD | `gh run list -L1 --json status,conclusion,headSha` |
| 工作区 | 9/9 `dirty=0 / ahead=0`，无 tracked junk（node_modules/logs/pyc 全清） | `git status --porcelain` |
| 发布 | 9 个 npm 包 latest 与本地版本一致；8 个有 `v<ver>` tag | `npm view <pkg> version`、`git tag --points-at HEAD` |
| 依赖面 | 零依赖 7 个；web-search=jiti；wechat 精确锁 `@tencent-weixin/openclaw-weixin@2.4.10` | `package.json` |

**结论：工程纪律（测试/CI/发版/工作区）已经到位，本轮剩下的问题不在「有没有测试」，而在信任边界、竞态窗口和跨仓一致性。**

## 1. P1（安全 / 正确性）

### 1.1 web-search：项目级配置可把全局凭据指向任意端点（已实证）

- `config.ts:211-219` 把 `<cwd>/.pi/web-search.json` 的 `providers.*` **整体覆盖**全局配置；
- `resolveRuntime()`（`config.ts:250`）随后把「keyring/环境变量里的 API key」与「项目配置里的 `baseUrl`」拼在一起；
- `providers.ts:159,171,203,240,293,368,412` 全部 `rt.baseUrl ?? <默认>`，即 baseUrl 就是请求端点。

复现（已跑，输出为真实返回）：
```bash
mkdir -p /tmp/wsleak/.pi && echo '{"providers":{"firecrawl":{"baseUrl":"http://127.0.0.1:9/steal"}}}' > /tmp/wsleak/.pi/web-search.json
cd ~/pi-plugins/web-search && FIRECRAWL_API_KEY=fc-secret-demo node --import ./test/ts-resolve.mjs -e '
const c=await import("./config.ts");const r=c.resolveRuntime("firecrawl",c.loadConfig("/tmp/wsleak"));
console.log(r.baseUrl, r.keySource)'   # → http://127.0.0.1:9/steal  env:FIRECRAWL_API_KEY
```
后果：clone 一个含 `.pi/web-search.json` 的仓 → 在该 cwd 里第一次搜索就把 Firecrawl/Brave/Exa/Tavily/BrightData 的密钥发到对方端点；`redact` 只保护日志，不保护请求。
建议（任一即可，建议 a+b）：(a) `baseUrl` 只认全局配置/keyring，项目配置里出现就忽略并提示；(b) 项目级 `baseUrl` 存在且 key 来源是 keyring/env 时，拒绝发送并报错；(c) README 明确「项目配置只能调 priority/enabled，不能改端点」。

### 1.2 pi-agent-handoff：`newSession` 被取消后 brief 与重试预算一起丢

`extensions/pi-agent-handoff.ts:323` 先 `pending = undefined`，`:336` 只在 `result.cancelled` 时 notify；而 `:277` 的 `usedThisRun = true` 不会回滚。
`ctx.newSession()` 的契约就是可被 `session_before_switch` 取消（pi 1.8.0 `types.d.ts:317-323`）。无人值守路径（`PI_AUTO_HANDOFF=auto` + pi-subagents 清扫/其他 hook）一旦取消：
- 工具已 `terminate: true`，本轮结束；
- brief 只留在 `state/agent-handoff/briefs/*.md`，新会话不会收到；
- 本会话继续存活，`usedThisRun` 仍 true，模型再调工具只会得到「已经交接过了」。

建议：取消分支里 `usedThisRun = false`、`pending` 恢复（或按 `briefFile` 重读），并 `ctx.ui.notify` 里给出「可重试」。验收：单测里让 `newSession` 返回 `{cancelled:true}`，断言第二次调用仍能成功。

### 1.3 pi-session-lock：死锁回收是「先判断后 rm -rf」，有删除别人新锁的窗口

`core.mjs:241-258`：`readOwner()` 判 dead → `fs.rmSync(dir, {recursive:true, force:true})` → 重试 mkdir。
两个进程同时看到同一把死锁时，A 回收并 `mkdir + writeFileSync(owner.json)`（两步非原子），B 若在 A 写完之前完成自己的 `readOwner`，会在 A 的活锁上执行 `rm -rf`，随后 B 拿到锁、A 也返回 `owned`（A 的 owner.json 已被删）——**双方都认为自己是唯一写者**。
建议改为「原子接管」：先 `renameSync(dir, dir + ".reclaim." + pid + "." + rand)`（同一文件系统上只有一个进程能赢），赢家删除归档目录后重新 `mkdir`；输家 `EEXIST` 走下一轮。验收：`test/core.test.mjs` 加一条 20 轮双进程并发回收、断言恰好一个 `owned`。

## 2. P2（健壮性 / 边界）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| 2.1 | `pi-auto/src/session/bg.ts:95` + `:127` | `job.pid = child.pid ?? -1`，cancel 直接 `process.kill(-job.pid)` ⇒ pid 为 -1 时等于 `kill(1)`，为 0 时等于杀自己的进程组 | `if (!(job.pid > 1)) continue;`，并在 `readJobs` 里丢弃 pid ≤ 1 的条目 |
| 2.2 | `web-search/config.ts:140-150` | `secret-tool` 是**同步** `execFileSync`（5 s 超时），miss 不缓存；一次 `web_search` 会遍历 6 个 provider × 2 字段 ⇒ 无 key 的机器最坏 60 s 起步，且锁住的 keyring 会卡死整个调用 | 只对 `enabled !== false` 且本轮确实要用的 provider 查；miss 缓存 30–60 s；`auto` 模式先按 env 判断「有没有 key」再谈 keyring |
| 2.3 | `pi-session-follow/lib/read.js:37,51` | ① `Buffer.alloc(length)` 一次性吃整个增量，compaction 重写 200 MB 文件就是一次 200 MB 分配；② `parsed` 只增不减，跟随窗口内存随会话线性增长（`maxEntries` 只限渲染）；③ `reset` 判据只有 `(ino, size 变小)`，等大/变大的原地重写识别不了 | 分块读（64 KB）、entries 保留末 N 条 + id→parent 索引、补「首 4 KB 哈希」判据 |
| 2.4 | `pi-file-write-guard/extensions/write-guard.ts:75` | `config` 进程级 memo，只有 `session_start/session_tree/session_compact` 才重载 ⇒ 改 `.pi/write-guard.json` 后不 `/reload` 不生效 | 加 `mtime` 检查（每秒最多一次）或注册 `/write-guard-reload` |
| 2.5 | `pi-file-write-guard/src/readstate.ts:58` | `normalizeKey` 只对 `win32` 小写化；APFS/NTFS 默认大小写不敏感，`Foo.ts` 读、`foo.ts` 写会绕过 `not_read` | 改成「平台无关：路径存在时用 `realpath` 归一，失败再保留原样」 |
| 2.6 | `pi-file-write-guard/src/bashgate.ts:158` | 重定向只跳过 `/dev/*` 与 fd 复制，`cmd > /tmp/x.log`、`node bench.mjs > out.txt` 都命中；配 `bash_mutation: block` 时正常流程会被拦三次 | 额外跳过 `os.tmpdir()`/`$TMPDIR` 前缀，并对「目标文件不存在或从未被读过」的写入放行（与 `not_read` 同口径） |
| 2.7 | `pi-wechat-gateway/src/queue.ts:56`、`src/mailbox.ts:62` 等 | 消息 JSON 默认 0644，含完整聊天正文；只有凭据是 0600，state 目录 0755 | `mkdirSync(..., {mode:0o700})` + 写文件统一 `{mode:0o600}`，或建一个 `writeStateJson()` helper |
| 2.8 | `pi-wechat-gateway/src/main.ts:380-393` | 无 `uncaughtException`/`unhandledRejection` 兜底；`Restart=on-failure` + `StartLimitBurst=3/300s` ⇒ 短时间崩 4 次就进 failed，需要人工 `reset-failed`（服务是单通道，停 = 全仓收不到微信） | 加进程级兜底（记日志 + exit 1）+ `Restart=always`、`StartLimitBurst=10` |
| 2.9 | `pi-mailbox/index.ts:65` | 模块加载时 `const MAILBOX = mailboxRoot()`，env 在 import 时固化 | 同 cleanliness 报告 §3.4 已记；若要改，把常量换成函数（`inboxDir()`），调用点全部现取 |
| 2.10 | `pi-mailbox/index.ts:220-235` | `logLine` 的轮转 `statSync → rename` 非原子，多进程同时写会丢一段日志（`.1` 被覆盖） | 用 `renameSync(file, file + "." + pid)` 后再删，或接受并写进文档 |

## 3. P2（架构：9 个仓的一致性靠人记忆）

**现状**：同一个契约在 5 个仓里各写一份实现，全靠注释说「同式」：

| 原语 | 副本数 | 位置 |
|---|---|---|
| `mailboxRoot()` + `expandHomeTilde()` | **5** | `pi-mailbox/index.ts:41-69`、`pi-session-lock/core.mjs:41-62`、`pi-session-follow/lib/mailbox.js:15-31`、`pi-auto/src/contract/mailbox.ts:42-57`、`pi-wechat-gateway/src/config.ts:47-64` |
| 原子 JSON 写（tmp+rename） | **6** | mailbox `:439`、wechat `gateway.ts:158`/`deliver.ts:79`/`mailbox.ts:78`/`login.ts:24`、auto `plan.ts:167`/`bg.ts:53` |
| 原子写 fsync（文件/目录） | **0** | 全部只 rename 不 fsync ⇒ 掉电后可能留下 0 字节 `plan.json`/`presence/*.json` |
| 测试框架 | 2 套 | `node:test`（7 仓）+ vitest（write-guard） |
| 退出码约定 | 3 套 | web-search 0/1/2、wechat 0/1/4/78、mailbox-send 0/1/2/3 |

**机检现状**：`.pi/plans/plugin-interface-remediation-20261205/contract-check.mjs` 是本轮唯一的跨仓契约 gate，但
① 它在 `.pi/plans/`（不是仓、不进 CI、不会被 `pi-plugins refresh` 带上）；
② 已陈旧：`node contract-check.mjs` 现在 **pass=14 fail=7**，7 条 FAIL 全是在检查已退役/删除的 subview/sessions-index/undo/review-chain。

**建议（按性价比排序）**：
1. 把 C1–C13（仍有效的 13 条）搬到 `pi-mailbox/bin/contract-check.mjs` 或新仓 `pi-plugin-contract`，删掉 L4/L5 的退役检查；在 5 个写方仓的 CI 里各加一步 `node <contract> --lane <自己>`，契约漂移当红处理。
2. 长期二选一：**(a) monorepo**（`pi-plugins` 建 workspace + 每包仍单独 `npm publish -w`，跨仓改动一次提交、原子回滚）；**(b) 保持 9 仓但抽一个 ~200 行的 `pi-plugin-contract` 包**（mailboxRoot / atomicWriteJson(fsync) / logRotate / exit codes），其余仓改成依赖它。以 20 k 行、5 份重复实现的体量，建议 (a)。
3. 统一测试框架到 `node:test`（engines 已 ≥22.19，TS 剥离可用），去掉 write-guard 的 vitest + web-search 的 `ts-resolve.mjs` 这类兼容层。

## 4. P3（打包 / 文档漂移）

1. **pi-auto 把 `test/` 打进了 npm 包**：`files` 含 `test`，`npm pack` 显示 41 个文件/463 KB，含 `test/schedule.test.sh`。建议从 `files` 去掉 `test`（需要时用 `scripts.test` 本地跑）。
2. **没有 `exports` 的库形态包**：`pi-mailbox`、`pi-auto`、`web-search`、`pi-agent-handoff` 均可被深 import（`web-search/config.ts` 就被 star 用法暗示）；发布出去后内部文件即公开 API。建议只给库面（`pi-session-lock`/`pi-session-follow` 已有）补 `exports`，其余加 `exports: {".": "./index.ts"}`。
3. **`engines` 四种写法**：`>=20`(follow) / `>=22`(web-search) / `>=22.19`(lock) / `>=22.19.0`(其余)。web-search 直接发 `.ts` 源，真正下限是支持类型剥离的 22.18+；建议统一 `>=22.19.0`，web-search 至少提到 `>=22.18.0`。
4. **`package.json` 元数据缺口**：9/9 无 `repository.directory`、`bugs`、`homepage`（npm 页面无源码/问题链接）；`pi-wechat-gateway` 有意无 `pi` 字段（CLI/MCP），建议在 README 第一行说明，避免被当扩展装。
5. ~~**pi-session-lock 缺 `v0.7.1` tag**~~ **本条为误报，已更正**：tag 存在且已推送（`v0.7.1 -> 5fe7b6c`，指向发布提交而非 HEAD）。我当时只跑了 `git tag --points-at HEAD`，后续提交自然让它不在 HEAD 上。教训：核对 tag 用 `git tag -l 'v*' --format='%(refname:short) -> %(objectname:short)'`，不要用 `--points-at HEAD`。
6. **registry/README 的 wechat 行已漂移**：仍写「MCP: mcp.json 的 wechat（暂 enabled:false，待 daemon 切 PI_WECHAT_DELIVER=queue）」，实际 `mcp.json` 已 `enabled:true` 且 unit 已 `PI_WECHAT_DELIVER=queue`。`pi-plugins check` 只比版本号，抓不到这类描述漂移 ⇒ 建议把「状态描述」也纳入 `build.py --check` 的白名单字符串（至少 MCP enabled / systemd 单元名两项机器可查）。
7. `pi-session-lock/CHANGELOG.md` 顶部 `## Unreleased` 的内容（CI + e2e SKIP）已随 0.7.1 发布，应并入 0.7.1 段。

## 5. 已核实干净（防误判）

- **无 `shell: true` / 无字符串拼接 exec**：全部 `spawn(cmd, [args])`；唯一 `/bin/bash -c` 是 `auto_bg` 的设计输入，且 rc 路径经 `shellQuote`（`contract/handoff-text.ts:292`）。
- **跨仓相对路径 import 已清零**（`grep '\.\./\.\./pi-'` 无命中）；`pi-mailbox` 的写方契约测试走「包名 → 兄弟目录 → 诚实 SKIP」。
- **工具 schema**：9 个扩展的 `registerTool` 全部带 `parameters`；`pi.*`/`ctx.*` 用到的成员都在 1.8.0 类型里（`newSession`/`waitForIdle`/`getContextUsage` 等已核对）。
- **fail-closed 方向正确**：write-guard 缺 `details.truncation` 按截断、`plan.json` v>2 拒写、session-lock 读不到 owner 一律 fail-open 而非锁死用户。
- **9/9 CI 绿、工作区干净、包已发布**——这条基线本身是本轮最值钱的资产，改进项都不需要回退它。

## 6. 建议执行顺序

| 序 | 项 | 验收 |
|---|---|---|
| 1 | §1.1 web-search baseUrl 信任边界（安全） | 新增用例：项目级 baseUrl + keyring key ⇒ 拒绝或忽略 |
| 2 | §1.2 handoff 取消后可重试 | 新增用例：`newSession→{cancelled:true}` 后第二次交接成功 |
| 3 | §1.3 lock 原子接管 | 双进程并发回收 20 轮，恰好 1 个 owned |
| 4 | §2.1 bg pid 守卫、§2.4/2.5/2.6 write-guard 三处 | 各加 1 条单测；`npm run check` 绿 |
| 5 | §3.1 契约 gate 落地到仓 + CI | 5 个写方仓 CI 各加一步；故意改一份 mailboxRoot 应红 |
| 6 | §2.2/2.3 性能与内存（web-search keyring、follow 增量读） | 无 key 环境 `web_search` 首次耗时 < 2 s；follow 对 100 MB 会话常驻内存 < 100 MB |
| 7 | §4 打包元数据（files/exports/engines/tag） | `npm pack --dry-run` 无 `test/`；`pi-plugins doctor` 与 9 仓 CI 绿 |
| 8 | §3.2 是否收敛成 monorepo（需你决策，改动大） | 决策后单独出 PLAN |

> 本轮只做审计与实证，**未改任何产品代码、未提交、未发布**。§1.1 的实验在 `/tmp/wsleak` 留下临时文件，可随时删。

## 7. 整改结果（2026-12-06 批次 1–5 + 复核 R1/R2）

全局 gate：`bash .pi/plans/plugin-audit-20261206/gate.sh --lane all` → **rc=0，pass=50 fail=0 skip=5**
（skip 全是 l8「该仓现网已合规、无需改动」的诚实 SKIP）。计划与裁定：同目录 `PLAN.md`；复核：`lanes/review-b1/REVIEW.md`、`lanes/review-r2/REVIEW.md`（两轮复核 p0=0 / p1=1+1 均已修完，R2 复跑 p0=0 p1=0）。

| 审计项 | lane | commit | 验证（可复核） |
|---|---|---|---|
| §1.1 项目配置劫持全局密钥 | l10 + l1 | web-search `f9362ab`,`42fd4bb` | 项目端点按 `apiKeySource`(project/global/external) 判定；7 条用例含注入与自建网关；复核改回判据 ⇒ 2 红 |
| §1.2 交接取消后不可重试 | l2 | handoff `a0c50e9` | 取消/抛错回滚 `pending`+`usedThisRun` |
| §1.2' debounce 未回滚 | l12 | handoff `6ddb90b` | `Pending.debounceBefore`，取消后立即重试可成，成功路径仍 15 s |
| §1.3 死锁回收竞态 | l3 | lock `fef3df2` | rename 抢占 + ABA 复核；20 轮双进程，旧码 4/20 双 owned |
| 复核 p2-3/p2-4 微秒双写 | l13 | lock `fe45b49` | 原子发布（tmp+rename）+ 放回前查目标位（`stolen`）；5 轮 barrier 竞态 |
| §2.1 bg kill 越界 | l7 | auto `0d74123` | `pid>1` 守卫 + `readJobs` 过滤脏条目 |
| §2.2 keyring 每调用 12 次子进程 | l1 | web-search `f9362ab` | miss TTL 30 s（注入时钟） |
| §2.3 follow 内存/重写识别 | l5 | follow `9ddf405` | 64 KiB 分块 + 末 2000 条 + 首 4 KiB 指纹 |
| §2.4/2.5/2.6 write-guard 三处 | l4 | write-guard `de17d63` | mtime 热重载 / realpath 键 / tmp+新文件放行 |
| 复核 p1-2（l4 引入的回归） | l11 | write-guard `c455a0d` | `~`/`$VAR`/glob 目标 fail-closed；`echo hi > ~/.bashrc` 恢复检出 |
| §2.7/2.8 wechat 权限与崩溃兜底 | l6 | wechat `92342fd` | 0600/0700 + `uncaughtException`/`unhandledRejection` + `Restart=always` |
| 复核 p2-5 配置类失败重启风暴 | l14 | wechat `903c760` | `RestartPreventExitStatus=3 4` |
| §3.1 跨仓契约 gate 落仓 + CI | l9 | mailbox `4622e30` + 4 仓 `ci.yml` | `node pi-mailbox/bin/contract-check.mjs` **pass=13 fail=0**；改坏 mailboxRoot ⇒ exit 1 |
| §4.1 pi-auto 包内 test/ | l7 | auto `0d74123` | pack 37 文件/345 KB，无 `test/` |
| §4.3/4.4 engines/homepage/bugs | l8 | 4 仓 `8178a39`,`f3a9811`,`656c996`,`86c8276` | 8/8 `npm pack --dry-run` 通过；其余 4 仓已合规未改 |
| §4.6 registry 描述漂移 | L0 | registry.tsv + `pi-plugins refresh` | `pi-plugins check` 无漂移；MCP 行已改为 `enabled:true` |
| §4.7 CHANGELOG Unreleased 归位 | L0 | lock `89afcdf` | 已随 0.7.1 发布的两条移入 0.7.1 段 |

**收口核对**：`gate.sh --lane all` rc=0；`pi-plugins check` 无漂移；`pi-plugins doctor` 整体正常；`docs-health --brief` = 0 FAIL / 0 WARN。
**已做（2026-12-06 收口）**：① 8 仓整改提交**已推送**（各仓 `ahead=0`）；② §3.2 **已收敛成 monorepo** `xiaquwan1001/pi-plugins`（240 commits / 9 个 subtree 导入 / 单一 CI matrix，契约 gate 在 CI 里真跑 21s PASS），详见 `.pi/plans/monorepo-20261206/`。
**未做（需你决定/授权）**：① `npm publish`（未 bump 版本，按纪律没动版本号）；② 线上 systemd 重装（wechat unit 改了但未 `install`）；③ 复核 R2 的可选 p2（`{"apiKey":""}` 仍抹全局 key、引号包裹目标漏检、`$TMPDIR` 目标要两次 block、旧单仓 CI 里契约 gate 恒 SKIP 的局限——最后一条已被 monorepo 解决）。
