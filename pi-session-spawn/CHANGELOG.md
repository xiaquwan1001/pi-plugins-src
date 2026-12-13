# CHANGELOG

## 0.1.1 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin，代码与行为无变化）。

## 0.1.0 — 2026-12-13

首个版本：把「拉起一个平级会话」收敛成一个共享调用点（PLAN `peer-session-spawn-20261213` lane A）。

- **进程内 provider** `globalThis[Symbol.for("pi.session.spawn.provider")]`（version 1）：
  `capability()`（无副作用、含 `envInjection:false`）与 `spawn()`；与 `pi.handoff.provider` 同形，
  调用方不需要硬依赖本包。
- **CLI** `pi-session-spawn`（纯 node，无 TS strip loader）：`--json` 时 stdout 只有一行 `SpawnResult`；
  退出码 0/2/3/4 沿用 `mailbox-send` 的分层；`--capability` / `--list` / `--dry-run` 只读。
  provenance 参数 `--depth` / `--parent-goal` / `--parent-session` / `--from` 给进程外调用方用。
- **扩展**：tool `spawn_peer_session`、命令 `/spawn`；子进程里只注册 provider、不注册 tool。
- **判定链**（纯函数，`src/policy.mjs`）：入参闸 → 来源闸（handoff-watch 的 `allow.json` 只读，
  fail-closed）→ 复用（`reuseLive`，投递只经 `mailbox-send` CLI：mailbox 根的唯一写者是 pi-mailbox）→ 配额（同 cwd 2 / 每小时 4）→ 传输闸。
  所有阈值 env 可覆盖，非法值回落默认。
- **传输**：v1 只有 hub 的 **`POST /v1/handoff`**（hub owner 2026-12-13 定稿：不新开 `/v1/spawn`）。
  一次调用 `{cwd, brief, goal?, kind, stopOld:false, from?}`：`201` 新建、`200` 命中 hub 幂等；
  `429 too_many_live` ⇒ 可重试、`409 session_locked` ⇒ 不重试、`400 brief_too_short` ⇒ `invalid_input`、
  `404 from_not_found` ⇒ 不带 `from` 重试一次、`404/405` 端点 ⇒ `hub_too_old`、连不上/`401`/坏 JSON ⇒
  `hub_unreachable`。hub 不可达 ⇒ 明确失败且**零写盘**。没有两步回退、没有回滚 `DELETE`。
- **幂等归 hub**（`(from, sha256(brief))` 10 min）：本包不建第二张表，也没有 `--dedupe-key` /
  `--accept-dedupe`；本地 ledger 命中不能当成功凭证（hub 不可达时照样失败）。
- **kickoff = brief 原文**：`【pi:handoff:kickoff】 # <goal>` 头由 hub 拼，本包不拼标签、不拼工作域；
  hub 的 40 字符下限在传输层先查（不满足 ⇒ `invalid_input`，指回 hub 契约）。
- **v1 不支持的输入显式拒收**：`name`/`model`/`boot`/`role`/`labels`/`workScope` ⇒ `invalid_input`
  / CLI exit 2，文案「v1 不支持（hub handoff 无此通道），见 PLAN §10 P2」。
- **不注入子进程 env**：hub 拉起的进程不接受调用方 env，`PI_SESSION_SPAWN_*` / `PI_MAILBOX_LABELS`
  只保留在 `src/env.mjs:buildChildEnv()`（P2 用，v1 不调用）；provenance 只进审计与 ledger。
  本地传输是 P2 占位（`capability()` 报 `not-implemented`），v1 不 spawn 裸 `pi --mode rpc`。
- **落账**：`state/session-spawn/spawns/<sessionId>.json` + `audit.log`（JSONL），只在成功路径写。
- **测试**：40 条（假 hub 只实现 `GET/POST /v1/handoff`），含 4 条阴性控制：hub 不可达零写盘、
  `cwd_missing` 零请求、allow fail-closed、depth 超限不触发传输。

P2（等 hub 契约只增字段，见 PLAN §10）：本地传输、`reuseLive` 上 hub、`boot-sessions.json` 的
`labels`/`role`、`name`/`model`/`prefix`、子进程 env 注入。
