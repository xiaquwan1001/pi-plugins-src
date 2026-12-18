# REPORT —— session-registry-20261218（2026-12-18）

## 结果
- **新包 `pi-session-registry@0.1.0`**（未发布）：`src/registry.mjs` + `src/registry.d.mts`（零 runtime 依赖库，22 个导出）+ `extensions/pi-session-registry.ts`（writer 状态服务）+ `test/{registry,extension}.test.mjs`（25 tests / 25 pass）+ README/CHANGELOG/LICENSE/tsconfig/package.json。
- **writer 服务行为**：仅 `hasUI && (tui|rpc)` 写名册；`session_start` 写、15s 心跳、`session_info_changed`/`agent_start`/`agent_settled` 刷新（不发消息）、`session_shutdown` **token 校验后**删；启动自愈 + 60s 节流 GC；stale ctx 只 teardown；原子写；不注册 tool/command。
- **兼容性**：磁盘路径/优先级/`contractVersion:2`/字段表保持不变（仍 `<mailboxRoot>/presence/<pid>.json`）；新增可选 `token` 字段；`delivered` 不再由名册计算（contract 标可选）。
- **消费方迁移**：`pi-mailbox` 去写方化（删 writePresence/心跳/labels/presence GC；`presence.mjs`/`contract.writePresenceFile` 转出 registry）；`pi-peer-agent/src/state.mjs` 的 presence 判活/同项目枚举转出 registry lib；`pi-wechat-gateway` presence.ts 薄包装调 registry、config.ts 转出 registryRoot；`pi-mailbox/contract.md` §1 写方/清扫方改口；contract-check C20/C28 更新（C1/C27 保持绿）。
- **接入元数据**：根 workspaces/tsconfig/lock、三消费包 dependencies、catalog（新条目 + requires）、`registry.tsv`（用例 25）、`registration.tsv`（96 行）、`scripts/ci-matrix.json`（+1 行，supervisor 裁定）、docs/ownership §1/§2/§4、docs/capabilities、`README.md`/`sessions.md`（`pi-plugins refresh`）、`~/.pi/agent/settings.json` 加 `../../pi-plugins/pi-session-registry`。
- **G2/G5**：G2 `mailbox 根` writers = mailbox（inbox/logs）+ registry（presence/），显式 `allowMultipleWriters: true`（其它根仍强制单写方）；G5 `presence-scan` owner = `pi-session-registry/src/registry.mjs`，pattern 改为实现体（体内 `readdirSync`）且 **legacy 已清空**。

## 验证数字
- `bash .pi/plans/session-registry-20261218/gate.sh` → **pass=7 fail=0 skip=0**（rc=0）
- `bash tools/verify.sh` → pass=12 fail=0
- `node pi-mailbox/bin/contract-check.mjs` → pass=33 fail=0
- 测试：pi-session-registry 25/25；pi-mailbox 141/141；pi-peer-agent 61/61；pi-wechat-gateway 93/93
- `node tools/boundary-gates.mjs g5` → capabilities=11 violations=0
- `node scripts/check-catalog.mjs` 0（17 workspace）；`registration-matrix --check` 0（rows 96）；`npm run typecheck` 0；`pi-plugins check` 无漂移；`pi-plugins doctor` 仅剩 1 处既有反向孤儿（`git:git@github.com:nicobailon/pi-subagents`，与本轮无关）

## 异常退出加固（测试样本）
死 pid / 过期心跳 / `procStart` 与现读不符 / 半截或坏 JSON / token 不符时不删文件 / 坏文件名 GC / ownPid 不删 / 清理宽限期。

## reviewer 结论与处置（5d21bb20，PASS-WITH-NOTES：P0=0 P1=0 P2=5）
- P2 `registryRoot`/`expandHomeTilde` 只用 `os.homedir()`、不读传入 `env.HOME` → **已修**：`expandHomeTilde(p, env)` 与默认根均优先 `env.HOME`（trim 非空），后再回落 `os.homedir()`，与 kit `expandHome(..., env)` 同式；重跑 25/25 绿。
- P2 writer 心跳 timer 闭包捕获首次 `root` → **已修**：tick 内改读 `state.root ?? registryRoot()`（GC 与错误日志同一取法）。
- P2 ownership 行号/措辞陈旧（`session_info_changed` 还写“pi-mailbox 旧写方保留”，registration 行号漂移）→ **已修**：ownership §1 五行行号/措辞同步，`registration-matrix --write` 重生成。
- P2 C1/C27 已降级为出口连通性校验未在注释说明 → **已修**：两处注释补「已共享同一实现 ⇒ 降级为出口连通性/夹具一致性校验」。
- P2 C28 对 registry 扩展的注释与实现不符（实际经 `presenceDir()` 算路径）→ **已修**：注释改为“经库的 presenceDir() 算路径并原子写，不另造口径”。
- 待裁定已记录：`scripts/ci-matrix.json` 追加项为 supervisor 裁定；新包 `0.1.0` 未发布，发依赖包前先发它。

## 待裁定 / 后续
- `pi-session-registry` 尚未 npm 发布（registry 记 `npm:pi-session-registry（未发布）`）；消费方精确 pin `0.1.0`，发布时先发 registry。
- `pi-plugins doctor` 的既有 settings 反向孤儿（`git:.../pi-subagents`）未动。
- 后续批次：`pi-session-inject`、`pi-hub-client`、`pi-source-gate`、`mutex/atomic` 存量迁移。
