# REPORT-E1 —— gate-docs 收尾到 rc=0（批次 2026-12-12-closeout3）

范围：只改 3 个文档（`pi-wechat-gateway/skills/wechat-gateway/SKILL.md`、
`pi-auto/docs/error-nudge-scope.md`、`pi-mailbox/contract.md`）。不动源码、不动门禁脚本、不 commit。

## 0. 读数（改前 → 改后）

```
改前：bash .pi/plans/2026-12-12-closeout3/gate-docs.sh
      == 合计：PASS=5 FAIL=3（清单 8）；机检缺口 A=0 B=1 C=3；rc=1
      三个红：pi-auto/docs/error-nudge-scope.md（C）、pi-mailbox/contract.md（B+C）、
              pi-wechat-gateway/skills/wechat-gateway/SKILL.md（C）

改后：== 合计：PASS=8 FAIL=0（清单 8）；机检缺口 A=0 B=0 C=0；rc=0
```

逐条命中数：contract.md 的 C 类（`BARE_SUBDIR` 正则 `grep -c`）28 行 → 0 行；
error-nudge-scope.md 的 `BARE_STATEFILE` 3 行 → 0 行；wechat SKILL 的 `BARE_SUBDIR` 2 行 → 0 行；
contract.md 的 B（`PI_HUB_UPLOAD_DIR` 无默认值）1 条 → 0 条。

## 1. `pi-wechat-gateway/skills/wechat-gateway/SKILL.md`

**口径变更（代码赢，不是任务赢）**：任务 brief 要求锚成 `<root>/outbox/` 并定义 `<root>` 默认
`~/.pi/agent/mailbox`。查 `pi-wechat-gateway/src/config.ts:100`（`stateDir = envStr("PI_WECHAT_STATE",
~/.pi/wechat)`）与 `:137-145`（`gwPaths()` 把 `outbox` / `inbox-queue` / `inbox-queue-read` 全挂在
`stateDir` 下）可知：这三个目录**不在**信箱根下，`.pi/agent/mailbox` 只放 presence 名册
（本包 README 环境变量表 `PI_MAILBOX_DIR` 行：「只影响 `status.online` 与 `wechat_send pid=` 读哪份
presence 名册，**不改投递行为**」）。按 brief 字面写会指向一个不存在的
`~/.pi/agent/mailbox/outbox/`。已上报父会话决策，选定 **A：用 `<stateDir>`**（与本包 README
L80/82/183 用词一致）。

| # | 原文 | 新文 |
|---|---|---|
| 1 | `不直接读 `outbox/`，也不直接改 `inbox-queue/`。` | `不直接读 `<stateDir>/outbox/`，也不直接改 `<stateDir>/inbox-queue/`。` |
| 2 | （新增段落，紧跟一句话之后） | `` `<stateDir>` = 网关的落盘根，由 `PI_WECHAT_STATE` 指定，默认 `~/.pi/wechat`；`<stateDir>/outbox/`（待发）、`<stateDir>/inbox-queue/`（入站）、`<stateDir>/inbox-queue-read/`（已读）、凭据与日志都在它下面。它**不是**信箱根：`pi-mailbox` 的 presence 名册另在 `PI_MAILBOX_DIR`（默认 `~/.pi/agent/mailbox`）下，**只用** `wechat_status.online` 与 `wechat_send pid=` 选人，不改投递行为——入站只有 `<stateDir>/inbox-queue` 一条路。 `` |
| 3 | `**拉走即已读**（原子 rename 到 `inbox-queue-read/`，不会重复投递）` | `**拉走即已读**（原子 rename 到 `<stateDir>/inbox-queue-read/`，不会重复投递）` |
| 4 | `用 `pid` 时网关靠 pi-mailbox 的 presence 名册换算成 slug` | `用 `pid` 时网关靠 pi-mailbox 的 presence 名册（`PI_MAILBOX_DIR`，默认 `~/.pi/agent/mailbox`，与开头说的 `<stateDir>` 不是一个根）换算成 slug` |

父会话附加要求：①presence 名册的根与作用面已按 #2/#4 写清（且声明「不改投递行为」）；
②`PI_WECHAT_DELIVER` 旧语义：本 SKILL **未提**该变量（`grep` 0 命中），无需改；
③口径变更已按本节开头记录并附 `src/config.ts` 行号。

## 2. `pi-auto/docs/error-nudge-scope.md`

| # | 原行 | 原文 → 新文 |
|---|---|---|
| 1 | 28 | `` `session-<pid>.json` 的字段表 `` → `` `<agentDir>/state/auto/session-<pid>.json` 的字段表 `` |
| 2 | 38 | `` 要么双写 `session-<pid>.json` `` → `` 要么双写 `<agentDir>/state/auto/session-<pid>.json` `` |
| 3 | 67（代码块注释） | `` 不写 session-<pid>.json `` → `` 不写 `<agentDir>/state/auto/session-<pid>.json` `` |

首次出现处（L26 的状态表）原本就是 `<agentDir>/state/auto/session-<pid>.json`，未动。

## 3. `pi-mailbox/contract.md`（337 行，协议真源）

### 3.1 新增 `<root>` 定义（§0 首屏，原 L15 之后插 4 行）

原文：`## 0. 信箱根（唯一解析口径）` 直接接代码块。
新文（标题下一段）：

```
**`<root>` = 信箱根**，默认 `~/.pi/agent/mailbox`（下面优先级表最后一行）；可用 `PI_MAILBOX_DIR` 改。
**本文所有路径均相对 `<root>`**，下文一律写成 `<root>/…`（例：`<root>/logs/error.log` 就是
`~/.pi/agent/mailbox/logs/error.log`）。
```

### 3.2 批量机械改（28 行，`perl -i -pe` 一条正则，负向先行断言避免二次锚定）

正则：`s{(?<![A-Za-z0-9_<>$~/.-])(logs|state|presence|inbox)/(?=\S)}{<root>/$1/}g`
——与门禁 `BARE_SUBDIR` 的前置字符集合同口径，所以已锚定的 `<root>/state/…`、`<agentDir>/…`
不会被重复加前缀。

改到的原行号（按 `git diff -U0`）：**9, 10, 32, 36, 37, 39, 78, 110, 119, 120, 139, 156, 160,
182, 187, 189, 209, 215, 232, 234, 244, 246, 255, 301, 310, 321, 330, 335**（28 行，含 2 个章节标题
`## 1. presence/<pid>.json`、`## 2. inbox/<pid>/*.json`、`## 6. 日志字段（logs/*.log）`）。

代表性「原文 → 新文」：

| 原行 | 原文 | 新文 |
|---|---|---|
| 9 | `并写 `logs/error.log`` | `并写 `<root>/logs/error.log`` |
| 36 | `根下四个子目录：`presence/`、`inbox/`、`logs/`、`state/`。` | `根下四个子目录：`<root>/presence/`、`<root>/inbox/`、`<root>/logs/`、`<root>/state/`。` |
| 39 | `## 1. `presence/<pid>.json` —— 在线名册` | `## 1. `<root>/presence/<pid>.json` —— 在线名册` |
| 110 | `## 2. `inbox/<pid>/*.json` —— 收件箱` | `## 2. `<root>/inbox/<pid>/*.json` —— 收件箱` |
| 119 | `记进 `state/delivered-ids.json`` | `记进 `<root>/state/delivered-ids.json`` |
| 187 | ``只记 `logs/error.log` `` | ``只记 `<root>/logs/error.log` `` |
| 232/234 | `` `inbox/<pid>/*.json`：… `` / `` `inbox/<pid>/*.json` 或读 `presence/` `` | `` `<root>/inbox/<pid>/*.json`：… `` / `` `<root>/inbox/<pid>/*.json` 或读 `<root>/presence/` `` |
| 255 | `## 6. 日志字段（`logs/*.log`）` | `## 6. 日志字段（`<root>/logs/*.log`）` |

**协议语义零变更**：字段名、JSON 示例、章节序号（§0–§7 与 §2 的语义 1–10）、`reason` 取值、
证据后缀一律未动；改动只有路径前缀与 §0 的定义段。

### 3.3 B 类（唯一的非 C 缺口）：`PI_HUB_UPLOAD_DIR` 没有默认值

原 L171-172（§2 语义 8 白名单根两个 bullet，未设/设了）：

```
- `PI_HUB_UPLOAD_DIR` 设了 ⇒ 白名单**只有它一个根**（…单源形态）；
- 未设 ⇒ **双根**：`<agentDir>/uploads`（…）与 `~/.cache/pi-hub/uploads`（…**兼容读**）。
```

新文（两条对调，把默认态标出来；**行为描述一字未改**，只是把「默认」这个字面补上，
真值照 `src/attachments.ts:44-56` 抄）：

```
- **默认（`PI_HUB_UPLOAD_DIR` 未设置）⇒ 双根**：`<agentDir>/uploads`（本包自己的默认根，`agentDir()` = `PI_CODING_AGENT_DIR`
  或 `~/.pi/agent`）与 `~/.cache/pi-hub/uploads`（外部 hub 项目的上传根，**兼容读**）。
- `PI_HUB_UPLOAD_DIR` 设了 ⇒ 白名单**只有它一个根**（外部 hub 项目显式 export 后的单源形态）。
```

理由：`D3` 已把它记为「不在 23 条内」的弱判据命中；不改则 gate-docs 不可能 rc=0。
改的只是「默认」措辞与 bullet 顺序，语义仍等价于「设了单根 / 未设双根」。

### 3.4 例外（保留原样 + 就地加锚）

**0 处**。`contract.md` 里唯一的代码块是 §0 的 env 优先级列表（`PI_MAILBOX_DIR` 等 + `~/.pi/agent/mailbox`），
不含裸子目录；表格里的 JSON 字段/示例只用字段名与 `<root>/…` 字符串，加前缀不破坏可读性。
所以「为保住 JSON 示例可读性而不改」的行不存在。

## 4. 阴性对照（NC：证明门禁真在查，不是假绿）

去掉 `contract.md` L9 的一处锚：`并写 `<root>/logs/error.log`` → `并写 `logs/error.log``（只此一处）：

```
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh
FAIL pi-mailbox/contract.md：A=PASS B=PASS C=FAIL
     - C：裸相对路径（子目录名没锚到 `<agentDir>`/`<root>`/`~/`/变量）：
     -      9:…才 `ui.notify` 一次并写 `logs/error.log`；版本漂移…
== 合计：PASS=7 FAIL=1（清单 8）；机检抓到的缺口：A=0 B=0 C=1
rc=1
```

恢复同一处后：

```
== 合计：PASS=8 FAIL=0（清单 8）；机检抓到的缺口：A=0 B=0 C=0
rc=0
```

## 5. 其它门禁 / 测试（确认只动文档、没碰行为）

```
bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh all
  == 合计：PASS=13 FAIL=0 SKIP=0    rc=0

cd pi-mailbox && npm test          ℹ tests 124 / pass 124 / fail 0 / skipped 0
cd pi-auto && npm test             ℹ tests 148 / pass 148 / fail 0 / skipped 0
cd pi-wechat-gateway && npm test   ℹ tests 88  / pass 87  / fail 0 / skipped 1
```

## 6. 残余

1. `contract.md` 的改动是「一次性锚定全文」，若后续新增段落还写裸 `presence/`/`logs/`，
   gate-docs 会再红；本文件 §0 已写明「本文所有路径均相对 `<root>`」，但仍靠写者自觉。
2. `pi-wechat-gateway/README.md` 自身还有若干裸写法（`outbox/`、`inbox-queue` 无斜杠多处，
   L4/5/96/101/115）：它是主 README，不在 `gate-docs` 清单里（manifest 排除主 README），
   本轮按 lane 边界未动。若要一并口径化，需另一条 lane。
3. wechat SKILL 的 `<stateDir>` 与 `<root>` 两个根现在都写清了，但「pi-mailbox presence 名册」
   在 SKILL 里没有给 `presence/<pid>.json` 的具体形状——属可选信息，未加。
