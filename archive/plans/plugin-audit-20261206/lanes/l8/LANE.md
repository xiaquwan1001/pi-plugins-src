# l8 — 打包元数据（8 仓的 package.json，不含 pi-auto）

## 改动
- engines.node 统一 `>=22.19.0`：pi-session-lock `>=22.19`→`>=22.19.0`、pi-session-follow `>=20`→`>=22.19.0`、web-search `>=22`→`>=22.18.0`（直发 .ts，保留 22.18 下限）。
- pi-file-write-guard 补 `homepage` + `bugs.url`（由 `repository.url` `git+https://github.com/xiaquwan1001/pi-file-write-guard.git` 归一推导）。
- 未做（按工单）：不加 `exports`、不加 `repository.directory`、不动版本号。

## commit
- pi-file-write-guard `86c8276` chore(l8): 补 homepage 与 bugs.url
- pi-session-lock `f3a9811` chore(l8): engines.node 统一 >=22.19.0
- pi-session-follow `656c996` chore(l8): engines.node >=20 → >=22.19.0
- web-search `8178a39` chore(l8): engines.node >=22 → >=22.18.0
- 未改（现网已合规：engines>=22.19.0 + homepage + bugs.url 齐）：pi-agent-handoff / context-meter / pi-mailbox / pi-wechat-gateway

## 测试尾巴
- `gate.sh --lane l8` → SUMMARY pass=5 fail=0 skip=5，rc=0（4 未改仓 SKIP 属 partial 语义）。
- 8/8 `npm pack --dry-run` rc=0；node -e 断言 engines/homepage/bugs.url 齐（8/8 一致，无 repository.directory）。
- `pi-plugins check` →「无漂移」rc=0（未跑 refresh）；`pi-mailbox/bin/contract-check.mjs` 不存在（属 l9），跳过。

## 未决项
- 无（l0 收口改版本号时保留本 lane 的 engines/homepage/bugs 形态）。