# REPORT — L-wechat（2026-12-12-npm-selfdesc）

包：`pi-wechat-gateway` / `pi-session-integrity` / `mcp-stdio-server` / `pi-plugin-kit`。
只改文档（4 个 `README.md` + `pi-wechat-gateway/CHANGELOG.md`）；未改源码、未 commit、未改
`allow-undeclared-env.txt`。

## 1. 改动文件

| 文件 | 改动 |
|---|---|
| `pi-wechat-gateway/README.md` | ①`mcp.json` 片段 `PI_WECHAT_STATE` 的 `/home/<you>/.pi/wechat` → `~/.pi/wechat`；②新增「## 环境变量」表（17 行：`_STATE`/`_CREDENTIALS`/`_LEGACY_DIR`/`PI_CODING_AGENT_DIR`/`_BASE_URL`/`_QUIET_FROM`/`_QUIET_TO`/`_THROTTLE_MS`/`_POLL_TIMEOUT_MS`/`_REPLY_TTL_MS`/`_STALE_AFTER_MS`/`_HUB_SLUG`/`_SYSTEMD`/`PI_MAILBOX_DIR`/`PI_AUTO_MAILBOX_DIR`/`PI_WECHAT_MAILBOX`/`_DELIVER`，“默认”列全是代码里的真值），原来那段散文式 env 说明改成指向表的链接；③「## 首次落地 / 切流（一次性，已完成 2026-12-04）」整段移出，换成中性的「## 迁移注意（从别的微信桥接切过来时）」（先停旧桥 → 移出 `packages` → install/login → 验收 → 回滚；并写明本包只**读**旧插件布局、不接管其进程/锁）；④「硬规则 2」删除，改为「不要把凭据写进仓库、提交历史或长期记忆里」 |
| `pi-wechat-gateway/CHANGELOG.md` | ①`/usr/bin/node` 实测句改为「部分发行版打包的 node 没编入 TypeScript 支持，跑起来报 `ERR_NO_TYPESCRIPT`」；②新增「## 未发布（文档）」段：记 2026-12-04 一次性切流史与 `ret=-2 prepare failed` / `context_token` 旧教训（原 README 的历史）+ 本次 README 去本机化摘要 |
| `pi-session-integrity/README.md` | ①`0.5.2` → `0.5.6`（对齐 `package.json:3`），顺带把「本机也可以」改成「不走 npm 的本地检出也可以」；②「## 配置」表补 `PI_SESSION_INTEGRITY_WAIT_MS`（默认 `90000`，见 `src/commands.mjs`）、`PI_SESSION_GUARD_FRESH_MS`（旧前缀别名）、`PI_SESSION_INTEGRITY_DEBUG_LOG`、`PI_CODING_AGENT_DIR`，去掉单独一句「旧前缀仍被接受」（并入表行），第三列改为「作用 / 怎么关」；③新增「平台前提」小表：有 `/proc` = `openWriters` + starttime 双校验；无 `/proc`（macOS/BSD/未挂 `/proc` 的容器）= `openWriters()` 诚实返回空集、`pidAlive()` 退化成 `kill(pid,0)` 且证明不了 starttime，并点名此时**只剩** claim/旧影子 meta 两条硬信号 |
| `mcp-stdio-server/README.md` | ①首段加「**本包不单独启用**」（无 bin、无 pi 安装面，`npm i mcp-stdio-server` 作依赖）+ 一条可复制自检 `node --input-type=module -e 'const m = await import("mcp-stdio-server"); …'`（实测输出 `JSON_RPC_ERROR_CODES, createRequestHandler, serveStdio`）；②新增「## 已知限制 / 排障（失败看哪里）」：**无状态文件**（不写文件/不读 env/不联网 → 没有 `<agentDir>/state/…`）、失败两层、调用方看 `<stateDir>/gateway.log`（默认 `~/.pi/wechat/gateway.log`）、不做鉴权/隔离/超时 |
| `pi-plugin-kit/README.md` | ①新增「## 安装」：`npm i pi-plugin-kit` + 「本包不单独启用」+ 可复制 `import { agentDir, rotateLogUnique } from "pi-plugin-kit"` 示例；②新增「## 环境变量」表 13 行（`PI_CODING_AGENT_DIR`、`PI_MAILBOX_DELIVER`、`PI_SUBAGENT_*` 3 个、`PI_FABRIC_*` 2 个、`PI_ASYNC_NATIVE_RUNNER`、`PI_HUB_BOOT`、`PI_AUTO_SESSION_ID`、`PI_BOOT_SESSION_ID`、`PI_RUN_DIR`、`PI_GUARD_DIR`），并写清「本包自己没有开关，这些是宿主的 marker，只读不写；要关就传 `env`」 |

## 2. 门禁读数

改前（同一命令）：

```
FAIL pi-wechat-gateway：A=PASS B=FAIL C=PASS D=FAIL      （D 命中 CHANGELOG:175 /usr/bin/node；B 缺 7 个 env）
FAIL pi-session-integrity：A=PASS B=FAIL C=PASS D=PASS   （B 缺 FRESH_MS/WAIT_MS，另 PI_VERSION_EXPECTED）
FAIL mcp-stdio-server：A=FAIL B=PASS C=FAIL D=PASS
FAIL pi-plugin-kit：A=FAIL B=FAIL C=PASS D=PASS
== 合计：PASS=0 FAIL=4 SKIP=0     rc=1
```

改后：

```
bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-wechat-gateway pi-session-integrity mcp-stdio-server pi-plugin-kit
PASS pi-wechat-gateway：A=PASS B=PASS C=PASS D=PASS
PASS pi-session-integrity：A=PASS B=PASS C=PASS D=PASS
PASS mcp-stdio-server：A=PASS B=PASS C=PASS D=PASS
PASS pi-plugin-kit：A=PASS B=PASS C=PASS D=PASS
== 合计：PASS=4 FAIL=0 SKIP=0     rc=0
```

## 3. 测试读数（文档改动未动行为断言）

| 包 | 命令 | 读数 |
|---|---|---|
| `pi-wechat-gateway` | `npm test` | tests 88 / pass 87 / fail 0 / skipped 1 |
| `pi-session-integrity` | `npm test` | tests 44 / pass 44 / fail 0 |
| `mcp-stdio-server` | `npm test` | tests 19 / pass 19 / fail 0 |
| `pi-plugin-kit` | `npm test` | tests 41 / pass 41 / fail 0 |

（wechat 的 1 skip 是原有的「真 pi e2e / 依赖环境缺」类跳过，非本次引入；其余包无 skip。）

## 4. E 类人工结论（description / 首段 / prompt 三方）

- `pi-wechat-gateway`：description「Standalone WeChat (iLink) CLI gateway … per-slug file queue … Does not depend on pi-mailbox」
  与 README 首段（一条通道多会话、纯文件队列、不依赖 pi-mailbox）一致；`skills/wechat-gateway/SKILL.md`
  的三工具/默认 `priority=digest`/拉走即已读与 README 工具表同口径。**一致，无需改 description。**
- `pi-session-integrity`：description「single-writer ownership … owner pointer + claim + /proc write-fd …
  followers register read-only … no per-session copies, no input hooks」与 README 首段 + 「诚实边界」一致；
  无 `promptSnippet`/`promptGuidelines`（扩展不注册工具）。版本号已对齐 0.5.6。**一致。**
- `mcp-stdio-server`：description「零宿主 import、零状态」与 README 首段/新增排障段一致；无 pi 提示面。
  **一致。**
- `pi-plugin-kit`：description 列出的能力与 README 首段一致（description 未提 `notifyTag`/`tagMessage`，
  属审计已记的「漏列」而非矛盾；本 lane 不动 description）。**一致。**

## 5. env 豁免（未改 `allow-undeclared-env.txt`）

无需新增豁免：代码里读到的所有 `PI_*` 都写进了对应 README 的表或正文。

- `pi-wechat-gateway`：`PI_CODING_AGENT_DIR`、`PI_AUTO_MAILBOX_DIR`、`PI_WECHAT_MAILBOX` 虽属「跟随宿主/旧名」，
  但读者在别的机器上会被它们影响落盘位置，所以**选择写进表**（而不是登记豁免）。
- `pi-session-integrity`：`PI_CODING_AGENT_DIR` 原有豁免行保留，但本次也写进了表（豁免行可留可删，本 lane 不删）。
- `pi-plugin-kit`：13 个 host marker 全部进表并注明「本包没有自己的开关、只读不写」，不申请豁免。

## 6. 残余 / 需要父会话知道的

1. **`PI_VERSION_EXPECTED` 是门禁 B 的假阳性**：`grep -oE 'PI_[A-Z0-9_]{3,}'` 把
   `CORE_API_VERSION_EXPECTED` / `CORE_API_VERSION` 里的一段当成了变量名（代码里**没有**这个环境变量，
   版本闸是 `src/core-loader.mjs` 里的常量比对）。为了过门禁，表格里给了一行并**明确标注「本包不读这个变量」**，
   而不是伪造一个默认值。若以后想根治，应改 `gate.sh` 的 env 正则（加 `\b`/排除 `..._API_VERSION`），
   属门禁脚本批次，不在本 lane。
2. `pi-wechat-gateway/CHANGELOG.md` 新增了「## 未发布（文档）」标题：迁移史需要去处，现有 CHANGELOG 全是
   版本段。若父会话的发布流程不接受「未发布」段，可在下次发版时并入版本条。
3. 未处理（不在本 lane 要求内、且非门禁项）：`pi-session-integrity/README.md` 另一处「本机与相关机器上不再有
   0.3.0/0.4 的 pi 进程」（:114 附近）仍是弱命中，但它是**退役条件**的描述，改写会动语义，故未动。
4. `pi-wechat-gateway` 的 README「发布顺序」段仍以「本仓工作区内部包」叙述（含 0.5.0/0.6.0 版本沿革事实），
   不属 D 命中、也不影响 A–D 判据，保留。
