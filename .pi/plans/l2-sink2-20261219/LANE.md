# LANE a —— l2-sink2-20261219（R1..R4 下沉 + G5 登记 + 阴控）

## 现状

### 改动（未提交，工作树）
- **R1 可复用会话判据 → L1 `pi-session-registry`**：`pi-session-registry/src/registry.mjs` 新增并导出 `pickReusablePeer(peers, { cwd, excludeSessionIds, env })`（内部 `isSubagentRunSessionFile` + `canonPath`；判据逐条：`self===true` / `busy!==false` / `boot===true` / `bootSession` 非空 / 非法 pid / `sessionId` 空 / 子代理 run 归档 / `excludeSessionIds` / cwd realpath 不等；返回 `{ pid, sessionId, cwd, labels }`，labels 数组化）。`registry.d.mts` 同步（新增 `ReusablePeer` 类型与声明）。
- `pi-peer-agent/src/state.mjs`：删本地 `pickReusablePeer`，改为从 `pi-session-registry/lib` import + re-export（保留导出名；spawn-api 调用点零改动，形状兼容）。
- `pi-taskboard/src/mailbox.mjs`：删本地 `isSubagentRunSessionFile` 与判据循环，`reusableSessionFor` 保留参数位次 + 空 cwd 拒绝，主体调 registry `pickReusablePeer`；`pi-taskboard/package.json` 新增依赖 `"pi-session-registry": "^0.1.4"`（当前 registry 版本 0.1.4）。
- **R2 tokenizer → kit**：`pi-plugin-kit/index.mjs` 新增导出 `tokenizeCommandArgs(args)`（quote-aware，正则 `/"([^"]*)"|'([^']*)'|(\S+)/g`）；`pi-taskboard/extensions/pi-taskboard.ts`、`pi-peer-agent/extensions/pi-peer-agent.ts` 删本地分词循环，改 import kit（flag 解析留原处）。
- **R3 clampText → kit**：`pi-plugin-kit/index.mjs` 新增导出 `clampText(value, max)`（trim 后非空截到 max，否则 undefined）；`pi-agent-handoff/src/audit-log.ts#clampGoal`（保留 `AUDIT_GOAL_MAX_CHARS`=200）与 `pi-peer-agent/src/env.mjs#clampGoal`（保留 `DEFAULTS.maxGoalChars`）改委托 kit，导出名保留（`export const`）。
- **R4 env ms → kit**：`pi-plugin-kit/index.mjs` 新增导出 `parseEnvPositiveMs(env, key, fallbackMs)`；`pi-agent-handoff/src/wait.ts#waitTimeoutMs`（`process.env` + `PI_AGENT_HANDOFF_WAIT_MS` + 90s）与 `pi-session-integrity/src/commands.mjs#waitTimeoutMs`（传入 env + `PI_SESSION_INTEGRITY_WAIT_MS` + 90s）改调 kit，默认值/来源保留。
- **G5 / 文档**：`tools/boundary-gates.mjs` 的 `CAPABILITIES` 新增 4 条：`reusable-peer`（owner `pi-session-registry/src/registry.mjs`）/ `cli-tokenize` / `clamp-goal` / `env-positive-ms`（owner `pi-plugin-kit/index.mjs`），`legacy: []`，pattern 按实现体；`docs/capabilities.md` 能力表加 4 行 id 对应，并补阴性控制说明。
- **阴控**：新建 `.pi/plans/l2-sink2-20261219/legs/a2-negative.sh`（`git show HEAD:<file>` 注入 8 个旧实现文件到临时 root，断言 rc=1 且逐条命中 4 个 capability；正常仓必绿）。
- **测试**：新建 `pi-plugin-kit/test/helpers-sink.test.mjs`（3 个新函数各 1 个真实用例集）；`pi-session-registry/test/registry.test.mjs` 追加 `pickReusablePeer` 判据用例（覆盖全部跳过条件/realpath/`~`+env/返回形状/labels 数组化）。

### 测试数字（6 包 `npm test -w <p>`）
| 包 | tests | pass | fail | skipped |
|---|---|---|---|---|
| pi-plugin-kit | 72 | 72 | 0 | 0 |
| pi-session-registry | 26 | 26 | 0 | 0 |
| pi-taskboard | 120 | 120 | 0 | 0 |
| pi-peer-agent | 62 | 62 | 0 | 0 |
| pi-agent-handoff | 140 | 134 | 0 | 6 |
| pi-session-integrity | 72 | 72 | 0 | 0 |

合计 492 tests / 486 pass / 0 fail / 6 skipped。另 `npm run typecheck` 跑了 pi-session-registry / pi-taskboard / pi-peer-agent / pi-agent-handoff，均 rc=0。

### gate 退出码
`bash .pi/plans/l2-sink2-20261219/gate.sh` → `SUMMARY pass=2 fail=0 skip=0`，**退出码 0**（a1 sink PASS / a2 negative PASS）。
`node tools/boundary-gates.mjs g5` → `G5 capabilities=21 violations=0`，rc=0。

### 阴控命令与结果
- 命令：`bash .pi/plans/l2-sink2-20261219/legs/a2-negative.sh`
- 结果：rc=0（9 行 PASS）：`g5-repo` 正常仓 `violations=0`；临时 root 注入旧实现后 `g5-negative-rc` rc=1 且命中全部 8 个 `FAIL G5:<id> legacy/<file>`（reusable-peer×2、cli-tokenize×2、clamp-goal×2、env-positive-ms×2）。

### 形状兼容说明（行为保持差异）
1. `pickReusablePeer` 返回形状统一为 `{ pid, sessionId, cwd, labels }`：不再透传 peer 原始对象上的其它字段（`busy`/`sessionFile`/`heartbeatAt` 等）。`pi-peer-agent` 的调用方只用 `pid`/`sessionId`（`spawn-api.mjs`、`deliverViaMailboxSend`），已跑测试确认兼容；`labels` 总是数组（非数组输入→`[]`，元素 `String()`）。
2. 判据合并后 `sessionId` **必须非空**：这是 taskboard 旧口径，peer-agent 旧实现允许 `sessionId` 为空（只跳过 exclude 命中）。合并后 peer-agent 对无 `sessionId` 的 peer 不再复用（无法用 `--session-id` 钉投递，且与 taskboard 口径统一）。现有 pi-peer-agent 用例未依赖空 sessionId 复用，62 tests 全过。
3. `cwd` 为空时的口径保留差异：peer-agent 旧实现「不按 cwd 过滤」由 registry `pickReusablePeer` 保留（不给 `opts.cwd` 即不比 cwd）；taskboard 旧实现「空 cwd ⇒ null」由其薄包装 `reusableSessionFor` 先做 `if (!target) return null` 保留。`env` 为新增可选参数，taskboard 透传（`~` 展开认传入 env 的既有测试通过）。
