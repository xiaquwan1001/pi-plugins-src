# REVIEW —— capability-converge2-20261218（独立只读复核）

**复核人**：reviewer（产出方之外）｜**日期**：2026-12-18｜**BASE**：`1112981`（工作树未提交）
**结论**：**PASS-WITH-NOTES**（P0=0，P1=0，P2=7）
所有读数均由复核人自己重跑；未修改任何源码/计划正文/测试，仅新增本文件。

---

## 1. 复跑读数（独立实测）

| 命令 | 结果 |
|---|---|
| `bash .pi/plans/capability-converge2-20261218/gate.sh` | **rc=0**，`SUMMARY pass=7 fail=0 skip=0`（E1/E2/A1/B1/B2/C1/C2 全 PASS） |
| `gateplan check .pi/plans/capability-converge2-20261218` | **rc=0**，`SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` |
| `node tools/boundary-gates.mjs g5` | **rc=0**，`G5 capabilities=12 violations=0`（`path-json-io` legacy=[]；`hub-endpoint` legacy 仅 `pi-auto/src/units/lease/index.ts`） |
| `node pi-mailbox/bin/contract-check.mjs` | **rc=0**，`SUMMARY pass=33 fail=0`（C3 输出：registry.mjs 1 处字面量 + mailbox 侧 0 处 + `PI_MAILBOX_DIR`/`registryRoot` 在 paths.mjs） |
| `bash tools/verify.sh` | **rc=0**，`SUMMARY pass=12 skip=0 fail=0 mode=fast` |
| `bash scripts/check-release-face.sh --tests` | **rc=0**，`pass=20 fail=0`（kit 62 / registry 25 / mailbox 141 / hub-client 17 / source-gate 17 / auto 194 / wechat 94 / web-search 49 / ecosystem 21 / taskboard 103，计数与 registry.tsv 一致） |
| `git diff 1112981 -- <5 个 hub HTTP/lease 边界文件>` | **空**（`--stat` 无输出） |
| 改动面 ⊆ `expected-paths.txt` | 35 个变更/未跟踪路径，**outside expected = []** |
| lock ↔ package.json kit pin | 14 个 workspace 消费方逐一对账 **bad=0**（无错配；嵌套旧 pin 保留：handoff/file-write-guard/session-integrity/peer/reload/wechat=0.6.3 或 0.6.1、taskboard=0.6.4，均属预期未 repin 包） |

### G5 `path-json-io` 阴性/阳性控制（复核人自建临时 root，`g5 --root`）

| 注入 | 结果 |
|---|---|
| 旧 `1112981:pi-source-gate/index.mjs` | **FAIL（rc=1）**：`path-json-io` + `source-gate` |
| 旧 `1112981:pi-mailbox/src/paths.mjs` | **FAIL（rc=1）**：`path-json-io` |
| 旧 `1112981:pi-mailbox/src/log.mjs` / `contract.mjs` / `registry.mjs` / `taskboard/src/paths.mjs` / `auto/src/contract.mjs` / `hub-client/index.mjs` / `ecosystem/src/settings.mjs` / `wechat src/{status,main}.ts` | **全部 FAIL（rc=1）**，命中对应 capability（path-json-io / audit-log / log-rotate / atomic-rename / pid-alive / presence-scan 等） |
| 当前薄包装/转出文件单独放进临时 root | 薄包装**不误伤** `path-json-io`（mailbox paths/log/contract、taskboard paths、auto contract、ecosystem settings 均无 path-json-io 命中；source-gate 仅命中自己的 owner capability；registry 仅命中 presence-scan；仅 kit owner 自身命中其拥有的 capability——因临时 root 路径与 owners 路径不同而报 owner 不匹配，属预期） |
| 当前整仓 | `violations=0`（rc=0），说明 owners 路径下不误伤 |

### C3 强度控制（临时整仓副本，不改主树）

| 注入 | 结果 |
|---|---|
| 基线副本跑 C3 | PASS（registry.mjs 字面量 1 处） |
| `pi-mailbox/src/paths.mjs` 追加第二份 `path.join(os.homedir(), ".pi","agent","mailbox")` | **FAIL**：`mailbox 侧仍有默认根字面量 …: pi-mailbox/src/paths.mjs`（SUMMARY 32/1） |
| `pi-session-registry/src/registry.mjs` 追加第二份字面量 | **FAIL**：`默认根字面量在 registry.mjs 出现 2 处（应恰好 1 处）`（SUMMARY 32/1） |
| `pi-mailbox/src/paths.mjs` 追加 `const MAILBOX = mailboxRoot();` | **FAIL**：`仍有模块级目录常量`（SUMMARY 32/1） |

→ C3 保持「恰好 1 处字面量在 registry.mjs、mailbox 侧 0 处、无模块级常量、paths.mjs 有 PI_MAILBOX_DIR + registryRoot」，不假绿。

---

## 2. 行为保持核查（旧树 `git archive 1112981` 到 /tmp 与当前树逐项对拍）

### 2.1 导出面
用 `import()` 对比 BASE 与当前树导出键集合：`pi-plugin-kit`、`pi-session-registry/lib`、`pi-mailbox/contract`、`pi-mailbox/addressing`、`pi-hub-client`、`pi-source-gate`、`pi-auto-unattended/contract` **完全一致（SAME）**；`pi-mailbox/src/log.mjs` 导出（`LOG_MAX_BYTES`/`logPath`/`rotateLog`/`logLine`）与签名未变（`rotateLog(file,maxBytes?,now?)→void`、`logLine(kind,fields?,root?)→void`）。纯 Node 可达性：`pi-auto-unattended/contract` 可被 CJS `require()`（`AUTO_API_VERSION=2`），kit 亦可被 CJS `require()`；各消费方 `pi-plugin-kit` 在 workspace 内均解析到 `pi-plugin-kit@0.6.5`（hoisted workspace 链接）。

### 2.2 kit `writeJsonAtomic` 新选项默认行为
- 不传 opts/不传 compact/fsyncDir：pretty（2 空格）+ 结尾换行、返回 boolean、失败清 tmp、**不** fsync 目录——与旧版一致（kit 自测 62 判据通过；复核脚本验证 pretty/compact/fsync 调用次数/失败无残留 tmp）。
- `compact:true` → 单行 + `\n`；`fsyncDir:true` → rename 后 fsync 父目录且失败静默；新增 3 条用例，旧断言未改（`git diff 1112981 -- '*/test/**'` 仅 `pi-plugin-kit/test/kit.test.mjs` +37 行）。
- **唯一回归**：`const dir = path.dirname(file)` 从 try 内移到了 try 外（见 P2-1），非法入参由「返回 false」变成抛 TypeError。
- `pidAlive`：`/proc/<pid>/stat` `ENOENT` 时统一回退 `killProbe`（旧版仅在无 `/proc` 时回退）。对拍：活 pid/死 pid/负数/0/1.5 口径不变；对隐藏 `/proc`（hidepid）下他用户进程由 false→true，属更保守（只在内核确认 ESRCH 才判死），CHANGELOG/注释已同步；kit/registry/session-integrity/taskboard 现有判活用例全绿。

### 2.3 `pi-session-registry/src/registry.mjs`
- `registryRoot(env)` 12 组 env 对拍与 BASE **完全一致**（`PI_MAILBOX_DIR` 优先、旧别名、空白按未设、`~`/`~/x` 按 env.HOME trim 优先否则 os.homedir、默认不跟 `PI_CODING_AGENT_DIR`）。
- `pidAlive` / `readProcStart`：对拍活/死/非法 pid 与 BASE 一致；薄包装不改签名（`registry.d.mts` 未变仍匹配）。
- `writePresenceFile` 落盘内容/权限：单行 JSON + `\n`、mode 0644、无 tmp 残留、rename+fsync 目录——对拍一致；失败仍 throw（见 P2-2 的 error.code 说明）。
- 旧差异 doc/测试：registry 测试 25 条全绿（EPERM 用例经 kit `killProbe` 仍 true）；`README.md`/`registry.mjs` 文件头口径已改「仅依赖零依赖 kit」（剩余零星旧措辞见 P2-5）。

### 2.4 `pi-mailbox/src/{paths,log,contract}.mjs`
- `paths.mjs#mailboxRoot`：`PI_MAILBOX_DIR`/旧别名/空白/默认根对拍一致；**保留 `warnDeprecated` 副作用**（旧别名命中仍警告一次，实测 stderr 同 BASE）；不再直接 os.homedir/字面量，转出 `registryRoot`。差异见 P2-3（env.HOME 语义）。
- `log.mjs#rotateLog`：void 返回、未超阈值/不存在不抛、清 `.1`、`<file>.<pid>` 唯一名、按 7 天保留期 prune（保留期内保留、超期删）——对拍一致（仅 pid 数字因进程不同）。
- `log.mjs#logLine`：字段序 `ts,pid,...fields`（对拍 `["ts","pid","kind","msg"]`）、单行 pretty 无缩进 + `\n`、建目录递归、失败静默——一致。
- `contract.mjs#atomicWriteJson`：单行 JSON + `\n`、mode 默认 0600（显式 0644 生效）、fsyncDir、失败清 `.tmp`、失败 throw——一致（错误对象见 P2-2）。

### 2.5 lane A/B2 其余点
- `pi-wechat-gateway/src/status.ts`：`readJson(...) ?? null` 保持失败返回 `null`（kit 返回 undefined 被 `?? null` 归一）；`main.ts` 唯一调用点 `readJson(p.context) ?? {}` 同样保持旧 null→{} 语义。
- `web-search/config.ts`：`writeFileAtomic(..., {mode:0o600})` 保持 0600 / 失败清 tmp / 抛错；后续 `chmodSync(path,0o600)` 保留；移除 renameSync/rmSync/writeFileSync 导入且无残留引用。
- `pi-plugins-ecosystem/src/settings.mjs`：`agentDir(env, override)` 保留 `override > PI_CODING_AGENT_DIR` 优先级与 trim；差异见 P2-4。
- `pi-taskboard/src/paths.mjs#expandHome`：转出 kit；8 组输入（含 `~`、`~/x`、`~user`、空串、非字符串、HOME 空白）对拍一致。
- `pi-hub-client/index.mjs`：仅 `readJson` 换 kit（undefined 口径同旧）；其余导出/行为未变。
- `pi-source-gate/index.mjs`：`homeDir/agentDir/expandHome` 删本地副本改 import kit；三函数与 BASE 逐字同口径。
- `pi-auto/src/contract.mjs`：`agentDirOf/autoRoot/readJson/procStartOf(holderMatches)` 委托 kit；对拍 env 组合下路径一致，导出面一致；CJS require 可用。

---

## 3. 问题清单

### P0（阻断合并）
- 无。

### P1（发版前应修）
- 无。

### P2（报告项 / 可后续小修）

**P2-1 `writeJsonAtomic` 对非法入参由「返回 false」变成抛错（kit 默认行为契约的细微回归）**
- 位置：`pi-plugin-kit/index.mjs:90`（`const dir = path.dirname(file);` 在 `try {` 之前）。
- 证据：BASE `writeJsonAtomic(undefined|null|123, {a:1})` → `false`；当前树 → 抛 `ERR_INVALID_ARG_TYPE`（复核脚本对拍）。文件头与 JSDoc 声明「一律不抛 / 任一步失败都返回 false」。
- 影响：仅非字符串 `file`（现有调用方都传字符串），无现实调用受击。
- 最小修：把 `const dir = path.dirname(file);` 移到 `try {` 内第一行（其余不变），并可在 kit.test 补一条非法入参返回 false 的样本。

**P2-2 三处薄包装失败时丢失 errno `code`（错误类型从 fs 原始错误变成通用 `Error`）**
- 位置：`pi-mailbox/src/contract.mjs:61-64`、`pi-session-registry/src/registry.mjs:278-281`、`web-search/config.ts:556-558`。
- 证据：对拍 BASE：`atomicWriteJson` 失败抛 `EEXIST`/`ENOTDIR`（带 `.code`）；当前抛 `Error("atomicWriteJson: 写入失败 …")`（无 `code`）。`writePresenceFile` 同（`ENOTDIR` → 通用 Error）；`setEnvValue` 同。
- 影响：仍 throw、仍清 tmp，无仓内调用方检查 `.code`（已 grep）；仅诊断信息/可判别性下降。
- 最小修：本批不扩大写面即可接受——在 `CHANGELOG.md`（kit/mailbox/registry）或三处注释明示「薄包装失败抛通用 Error，不再携带 errno code」；若坚持保留 code，可让 kit `writeJsonAtomic` 增加可选 `onError`/返回 error 信息（建议另开小批）。

**P2-3 `mailboxRoot(env)` / `expandHomeTilde` 的 `~` 展开改为跟随 `env.HOME`（`expandHomeTilde` 跟随 `process.env.HOME`），旧实现固定用 `os.homedir()`**
- 位置：`pi-mailbox/src/paths.mjs:25-27`、`:39-54`（另 `pi-mailbox/src/attachments.ts:55` 传 `expandHomeTilde(raw)` 未带 env）。
- 证据：对拍 `mailboxRoot({PI_MAILBOX_DIR:"~/mbox", HOME:"/tmp/fake-home"})`：BASE `/home/xuqianhui/mbox` → 当前 `/tmp/fake-home/mbox`；`expandHomeTilde` 在改 `process.env.HOME` 后同变。这是 D2 统一到 `registryRoot` 的必然结果，C1（contract-check）与 mailbox 141 用例全绿；生产进程两者相同。
- 最小修：无需改代码；在 `pi-mailbox/contract.md` 或 README 的根解析段注一句「`~` 展开 = `env.HOME` trim 优先，否则 `os.homedir()`（与 registryRoot 同口径）」。

**P2-4 `pi-plugins-ecosystem` `agentDir(env, override)` 改为跟随 `env.HOME`（旧实现固定 `os.homedir()`）**
- 位置：`pi-plugins-ecosystem/src/settings.mjs:20-23`。
- 证据：对拍 `agentDir({HOME:"/tmp/h2"})`：BASE `/home/xuqianhui/.pi/agent` → 当前 `/tmp/h2/.pi/agent`；`agentDir({HOME:"/tmp/h2"}, "~/x")` 同样切换。计划 lane A A4 明确批准走 kit，21 用例全绿；正常进程 HOME==os.homedir()。
- 最小修：无需改代码；可在该函数注释/README 注明「现在遵循 kit 的 env.HOME 优先口径（此前忽略 env.HOME）」。

**P2-5 仍有未列入设计/legacy 的路径/JSON 重复实现点，而 `docs/capabilities.md` §5 写「路径/家目录/JSON 读取：全部收口到 kit」偏乐观**
- 位置（均为本批未改文件/本批文件里的存量点）：
  - `pi-taskboard/src/pointer.mjs:194`：内联 agentDir（`env?.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "/", ".pi","agent")`，不 trim、无 os.homedir 回退、忽略 env.HOME）。
  - `pi-mailbox/src/attachments.ts:57`：内联 homeDir（`env.HOME?.trim() || os.homedir()`）。
  - `pi-plugins-ecosystem/src/settings.mjs:75`：内联 `~` 展开（`source.startsWith("~") ? path.join(os.homedir(), source.slice(1))`，忽略 env.HOME 且把 `~user` 也当 `~`，与 kit expandHome 不同；此文件本批已改）。
  - `pi-hub-client/index.mjs:43` 内联 home（hubConfigDir 设计内）；`pi-hub-status/extensions/pi-hub-status.ts:20` `configDir` 与 `hubConfigDir` 同形（且忽略 env.HOME）。
  - `web-search/config.ts:288` `readJsonFile`（带 existsSync/空文件语义的独立 helper，与 kit readJson 不等价）。
- 证据：G5 `path-json-io` patterns 只匹配具名 `function/const (expandHome*|agentDir*|homeDir|readJson|mailboxRoot|registryRoot)`，上述内联点均不命中；`g5` 0 violations 不覆盖它们；`docs/capabilities.md` §5 已收口列表写「路径/家目录/JSON 读取：全部收口到 kit」。
- 最小修：不扩大本批写面；在 `docs/capabilities.md` §5 把该句收窄为「本批收口的具名 helper / 转出点」（并把上述 5 点登记为后续清单），或下批逐个迁 kit（pointer.mjs:194 可直用 `agentDir(env)`，attachments.ts:57 可用 `expandHome("~", env)`/kit homeDir 口径）。

**P2-6 文档/台账里遗留「零依赖 / 零运行时依赖」旧口径，与 D1 及 ecosystem 新依赖矛盾；ownership 消费方计数不准**
- 位置：
  - `registry.tsv:63`（registry 描述「零依赖库」）、`:65`（hub-client「唯一零依赖库」）、`:66`（source-gate「零 runtime 依赖」）、`:77`（ecosystem「零运行时依赖（引导件不能依赖尚未安装的 kit）」——同包 `package.json:62-64` 已加 `pi-plugin-kit: "0.6.5"` 依赖，直接矛盾）。
  - 根 `README.md:64,66,67,88` 同上旧措辞（根 README 不在本批写面，未改）。
  - 代码注释：`pi-session-registry/src/registry.mjs:2,11`（「唯一零依赖实现面」「库面零依赖」）、`pi-mailbox/contract.md:45`、`docs/ownership.md:88`、`pi-session-registry/extensions/pi-session-registry.ts:5`、`pi-mailbox/src/presence.mjs:5`。
  - `docs/ownership.md:143`「本仓 15 个包」：实测依赖 kit 的 workspace 为 **14** 个（kit 自身不计入消费方时；20 个 workspace 中 6 个不依赖 kit：context-readout/undo-stack/plugin-kit/hub-status/mcp-stdio-server/session-inject）。
- 证据：`git diff` 未覆盖根 README；脚本对账 14 consumers。
- 最小修：把上述描述/注释统一改成「仅依赖零依赖的 `pi-plugin-kit`」（registry.tsv 三行 + 根 README 四行可下批 doc 小改）；ownership:143 「15 个包」改成「14 个消费包（另 kit 自身）」。

**P2-7 G5 `path-json-io` 的 owner 归 kit，但 D2 名册根合法 owner 是 `pi-session-registry/src/registry.mjs`**
- 位置：`tools/boundary-gates.mjs:532-533`（pattern `/function\s+(?:mailboxRoot|registryRoot)\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?os\.homedir\s*\(/`）+ `owners: ["pi-plugin-kit/index.mjs"]`。
- 证据：当前 `registryRoot` 走 kit `expandHome("~")` 不命中，g5 绿；但若合法 owner 以后把默认根改回 `path.join(os.homedir(), ".pi","agent","mailbox")` 风格（D2 允许），会被 G5 判为「不在 owners」假红。另所有 pattern 用固定窗口 `[\s\S]{0,400/700}` 判实现体，理论上可跨函数边界误命中。
- 最小修：在注释里写明「registryRoot 必须用 kit expandHome 拼默认根（否则 pattern 命中）」；或把 D2 名册根拆成独立 capability（owners=registry.mjs，legacy=[]）若日后需要 reinstantiate。

---

## 4. 一致性与其他确认（无问题项）

- **边界**：`git diff 1112981 -- pi-agent-handoff/src/providers/hub.ts pi-peer-agent/src/transports/hub.mjs pi-taskboard/src/boot.mjs pi-hub-status/src/status.ts pi-auto/src/units/lease/index.ts` 为空；`HUB-HTTP.md` 列齐 `hubSubmit`/`hubSpawn`/`hubRequest` 与触发条件，`docs/capabilities.md` 引用延后口径。
- **G5 legacy 收紧**：`audit-log`/`log-rotate`/`pid-alive`/`atomic-rename`/`path-json-io` legacy 均 `[]`；`hub-endpoint` legacy 仅 `pi-auto/src/units/lease/index.ts`（源码确认）；mailbox log/contract、registry 已移出 legacy（源码确认无残留实现体）。
- **lock/catalog/registry**：lock 与 14 个消费方 pin 全一致；catalog/registration/typecheck/release-face/verify 全绿；registry.tsv 用例数与实测逐包一致（kit 62、registry 25、mailbox 141 等）。
- **未改测试断言**：`git diff 1112981 -- '*/test/**'` 仅 `pi-plugin-kit/test/kit.test.mjs` 新增 37 行（3 条新用例），旧断言零删改；用例数只增不减。
- **预期未 repin（非缺陷）**：`pi-wechat-gateway` 仍 pin kit 0.6.3（新增用到的 `readJson` 在 0.6.3 已存在）、`pi-taskboard` 仍 pin 0.6.4（`expandHome` 在 0.6.4 已存在）；两包 package.json 均不在本批写面，workspace 内实际解析到 hoisted 0.6.5。发版前若统一 pin 0.6.5 可另批处理。

## 5. 合并裁决

**OK with notes（PASS-WITH-NOTES）**：验收 1–4 全绿且复核独立复现；无行为破坏性回归；P2 均为文档口径/错误细节/存量重复点登记类，不阻断本批验收。
