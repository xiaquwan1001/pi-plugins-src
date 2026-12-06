# 批 2 独立复核（reviewer，只读）：l10/l11/l12/l9 四条修复

复核对象（显式 hash）：web-search `42fd4bb`、pi-file-write-guard `c455a0d`、pi-agent-handoff `6ddb90b`、
pi-mailbox `4622e30` + pi-auto/pi-session-lock/pi-session-follow/pi-wechat-gateway 的 `ci(l9)` 提交。
机械验证全部在 /tmp 副本上做（rsync 副本 + node_modules 软链），实仓只跑只读 gate，复核后 8 仓 git status 干净
（例外见 l9 备注：pi-session-lock 是**别的 lane** 20:12 留下的未提交改动，不是我改的）。

l10 | verdict=ok | gate exit=0（pass=3；npm test 35/35） | 阴性控制：`dropEndpoint = projectEndpoint && foreignKey` 改回 `= projectEndpoint` ⇒ 2 条红（含「项目 apiKey + 项目 baseUrl：自建网关照旧可用」与匿名端点条），还原后 35/35 绿 | 发现 none（p2-1）
l11 | verdict=ok | gate exit=0（pass=3；tsc+vitest 68/68） | 阴性控制：注释 `SHELL_EXPANDED_TARGET.test(target)` 一行 ⇒ `flags redirect targets the shell must expand` 红（1 failed/67 passed），还原绿 | 发现 none（p2-2、p2-3）
l12 | verdict=ok | gate exit=0（pass=3；npm run validate，29 tests） | 阴性控制：删 `lastHandoffAt = previousLastHandoffAt` ⇒ 2 条红（「取消后立即重试被接受」「失败后重试不受 debounce」），还原绿 | 发现 none
l9 | verdict=ok | gate exit=0（pass=8；target:l9 `SUMMARY pass=13 fail=0` + pi-mailbox npm test） | 阴性控制：/tmp 插件根里把 pi-session-lock 的 `PI_WECHAT_MAILBOX` 提到 `PI_MAILBOX_DIR` 前 ⇒ `FAIL C1 … got=/tmp/mbx-3 want=/tmp/mbx-1`、exit 1；还原 pass=13/13 | 发现 none（p2-4、p2-5）

## 语义审查结论（要点）
- l10：`apiKeySource` 三维度正确 —— keyring/env 记 `external`、JSON 按 global/project 分域，`foreignKey = !!apiKey && apiKeySource!=="project"` 才不会把全局 key 当项目 key（未用 `keySource==="config"`，避开上轮提的陷阱）。实测 `{enabled:false}`/`{priority}` 仍生效且不动全局 apiKey；`{baseUrl}` + 项目自带 key ⇒ 采纳；无 key ⇒ 采纳（requiresKey 的 provider 由 `configured()` 过滤、summary 显 `needs credentials`，非静默）。不构成新泄漏方向（项目 key 只配项目端点，没把用户密钥送出去）。
- l11：fail-closed 面只覆盖「需 shell 展开」的目标，`> out.txt`/`> /tmp/x.log`（新文件）/`2>/dev/null`/`>/dev/*` 全部照旧放行，无正常流程回归；代价见 p2-3。
- l12：成功路径不 rollback（`lastHandoffAt = Date.now()` 后只有 cancelled/throw 走 rollback），新增用例「a completed swap does not roll the debounce clock back」锁住「连续两次成功交接仍吃 15 s 保护」；`previousLastHandoffAt = attempt?.debounceBefore ?? lastHandoffAt` 在 stamp 之前取值，order 正确。
- l9：CI 语义实测（`bash -eo pipefail`，与 Actions 默认 shell 同）：契约 FAIL ⇒ pi-mailbox 自身 step exit 1（红）；写方仓 step 的 `[ -f ../pi-mailbox/bin/contract-check.mjs ]` 只在**文件不存在**时 `exit 0`，存在但 FAIL 时 `node … || [ $? -eq 77 ]` ⇒ 红；仅有 77 会被放过。脚本只写 mkdtemp（C5–C8），无产品代码写入。

## 建议
- 必须修（p0/p1）：none。
- 可选（p2-1）`web-search/config.ts:392`：`mergeProviders` 只救「字段缺失」，仓文件写 `{"apiKey": ""}`/`null` 仍抹掉全局 key 实测（`keySource=none`），与 commit 文里「仓文件不再抹掉全局 apiKey」不符 ⇒ 空白 apiKey 视同未写 + 补一条用例；另 `keyring→external` 无断言。
- 可选（p2-2）`src/bashgate.ts:45`：`> "/etc/passwd"`、`> '/etc/passwd'`（引号包裹的绝对路径，无展开字符）仍判 undefined（实测）——上轮同类漏网的剩余一半，是最小修：先剥成对引号再判。
- 可选（p2-3）`src/bashgate.ts:207`：展开判据排在 tmpdir 豁免之前 ⇒ `> $TMPDIR/x.log`、`> $(mktemp)` 变成 mutation，合法日志写法要走 2 次 block（releaseOrBlock `previous>=2` 才放）——可对 `$TMPDIR`/`$(mktemp)` 保留临时目录豁免，或在 reason 里点明「第 3 次会放」。
- 可选（p2-4）5 份 ci.yml：单仓 checkout 下闸门恒为 SKIP/`exit 0`，即**没有任何 CI 会真跑这 13 条**（文档已如实写明，不是假 PASS）；若要 CI 真跑，需在 workflow 里 `actions/checkout` 父仓或 `path: pi-plugins` 拼出多仓布局。
- 可选（p2-5）协调项：复核期间 pi-session-lock 的 `core.mjs` 有别的 lane 未提交改动 ⇒ 现在重跑 `--lane l9` 会 `FAIL bounds:l9:pi-session-lock`、exit 1（与本批 4 提交无关，20:08 我跑时 5 仓全 clean）。合并前该 lane 落 commit 后再复跑一次 l9 即可。
- 回归侧：l1/l2/l4 的 gate 我另跑一遍均 exit=0（web-search/pi-file-write-guard/pi-agent-handoff 三个仓在改动后仍干净），未见修 1 坏 1。
