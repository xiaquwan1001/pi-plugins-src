# PLAN —— capability-converge3-20261218（下一轮：hub HTTP 合并 + 5 处内联存量）

**最后核实**：2026-12-18｜**状态**：lane I 已收口；lane H 已实施并通过 reviewer 复核（待最终收口提交）
**BASE** = `33e29d8`（capability-converge2 收口 + 发版后）｜**扁平**：2 条互斥 lane（H 触发门已开并实施；I 已收口）

## 背景

capability-converge2 已把非 hub 的具名 helper / 转出点收口到 `pi-plugin-kit`（G5 `path-json-io` legacy=[]），并发布 kit 0.6.5 + 14 包。
剩余两类由用户 2026-12-18 明确「立项为下一轮」：

1. **lane H｜hub HTTP 层合并**（用户口径：hub 服务端与内部都在变动，**现在不动**，等触发条件）。
   详细现状盘点/独有失败语义/合并方向见 `HUB-HTTP.md`（由 capability-converge2 立项记录迁入本计划）。
   触发条件（满足其一才启动）：① hub 服务端 `/v1/*` 协议冻结（至少一个大版本无破坏性变更）；② 用户显式点名合并。
2. **lane I｜5 处内联存量收口**（G5 `path-json-io` pattern 不覆盖内联写法，已登记在 `docs/capabilities.md §5`）：
   - `pi-taskboard/src/pointer.mjs:194` 内联 agentDir（应改 `agentDir(env)`，保持不 trim / 无 os.homedir 回退的既有行为或显式对齐）
   - `pi-mailbox/src/attachments.ts:57` 内联 homeDir（`env.HOME?.trim() || os.homedir()`）
   - `pi-plugins-ecosystem/src/settings.mjs:75` 内联 `~` 展开（`source.startsWith("~")` 把 `~user` 也当 `~`，与 kit expandHome 不同）
   - `pi-hub-status/extensions/pi-hub-status.ts:20` configDir 与 `hubConfigDir` 同形（仅参考包，不装；可迁 `pi-hub-client` 或登记不改理由）
   - `web-search/config.ts:288` `readJsonFile`（带 existsSync / 空文件语义，与 kit `readJson` 不等价；评估迁 kit 或薄封装）

## lane 表

| lane | 文件边界（只许改这些） | 做什么 | gate 命令 | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| **H** | `pi-hub-client/**`、`pi-agent-handoff/src/providers/hub.ts`、`pi-peer-agent/src/transports/hub.mjs`、`pi-taskboard/src/boot.mjs`、`pi-hub-status/**`、`pi-mailbox/bin/contract-check.mjs`、`tools/boundary-gates.mjs` | 按 `HUB-HTTP.md`：在 `pi-hub-client` 增可选 HTTP 传输面（只抽同形搬运：URL/鉴权头/fetch/超时/文本→JSON/通用错误分类），失败语义（timeout/重试谓词/401 词表/响应解析器）由调用方注入；3 份实现收为 1；G5 新增 `hub-http` capability 清零 legacy（`pi-auto/lease` 仍在 `hub-endpoint` legacy）；contract-check C33/C34 对拍夹具；三包 test/** 补阴控 | `bash .pi/plans/capability-converge3-20261218/gate.sh --lane H` | 已触发（2026-12-18 用户点名；协议商议 peer 结论） | 无 |
| **I** | `pi-taskboard/src/pointer.mjs`、`pi-taskboard/test/**`、`pi-mailbox/src/attachments.ts`、`pi-mailbox/test/**`、`pi-plugins-ecosystem/src/settings.mjs`、`pi-plugins-ecosystem/test/**`、`pi-hub-status/extensions/pi-hub-status.ts`、`pi-hub-status/test/**`、`web-search/config.ts`、`web-search/test/**`、`tools/boundary-gates.mjs`、`docs/capabilities.md`、`registry.tsv`、`package-lock.json`、`pi-plugins-ecosystem/catalog.json` | 逐项把 5 处内联迁 kit / L1 owner，或对确实不等价且不宜改的（如 hub-status 仅参考包）在 `docs/capabilities.md §5` 写清理由登记例外；G5 `path-json-io` 扩 pattern 覆盖内联写法（`const X = env.PI_CODING_AGENT_DIR ...` / `.startsWith("~")` 字面等），薄包装不误伤，做阴/阳性控制；行为保持（既有用例数不减）；同步 lock/catalog/registry 用例数与文档 | `bash .pi/plans/capability-converge3-20261218/gate.sh --lane I` | 无 | 无 |

## 硬约束

- lane H 在触发门前**禁止启动**（不改 hub HTTP 实现文件）；lane I 可单独启动。
- 行为保持：导出名/签名/失败语义/权限不变；既有测试用例数只增不减；每项改动补/保阴控。
- 多 lane 收口前父会话不跑全量回归；验收下沉产出方之外的 `reviewer`；门绿后按 release 流程收口（不自动发布除非用户点名）。

## 验收

1. lane I：`gate.sh --lane I` rc=0；`g5 violations=0` 且 `path-json-io` 新增内联 pattern 有阴/阳性控制实测；`verify.sh` 全绿。
2. lane H（触发后）：`HUB-HTTP.md` 验收项全满足（contract-check 新增/扩展对拍夹具、三包测试不减、阴控注入错重试/超时必红、G5 `hub-http` legacy=0）。
3. 收口后 `bash .pi/plans/capability-converge3-20261218/gate.sh` 全绿、`gateplan check` FAIL=0、reviewer PASS。
