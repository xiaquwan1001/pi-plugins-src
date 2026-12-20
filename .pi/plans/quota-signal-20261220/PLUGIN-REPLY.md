# PLUGIN-REPLY —— plugin 侧对 `ustc-pool signal` 接口草案的回执

- 日期：2026-12-20｜性质：**只读商议回执**（不改代码/配置/不 commit，只写本文件）。
- 回应对象：`~/litellm/.pi/plans/agent-quota-signal-20261220/DRAFT-quota-signal.md`（§4 schema / §6 Q1..Q8）。
- plugin 侧审阅依据（均可复算）：
  - `~/.pi/agent/settings.json`：现有插件全部走 `settings.packages` 的 `npm:pi-*` 条目；无 gateway/quota 相关插件。
  - `~/pi-plugins/pi-taskboard/extensions/pi-taskboard.ts:52`：`exposure: "deferred"` + namespace 的本机样板；`pi-reload-queue/extensions/pi-reload-queue.ts` 同。
  - `~/pi-plugins/pi-auto/src/policy/error-class.ts:18,35,89`：`quota` 优先于 `gateway` 的分类（`out of budget` → `quota`；`429/500/502/...`、`rate limit` → `gateway`）。
  - `~/pi-plugins/pi-auto/src/units/session/idle.ts:84-96`：错误轻推文案现状（gateway 档写死「连续两次仍断就先查网关整池」，未点名工具）。
  - `~/bin/ustc-pool signal --json`：现状 rc=2「未知子命令 `signal`」（litellm 侧尚未落实现，符合草案）。
  - `~/pi-plugins/registry.tsv` / `package.json`：新插件按既有 monorepo workspace + `npm:pi-*` 发布口径落。

---

## 0. 一句话结论

**接受草案主体**（6 态枚举、`retry` 块、只读 deferred 工具、litellm 拥有真源与阈值、plugin 只做薄适配）；
**4 处改条件**：① 取数通道定为 **exec CLI 为主 + 只读契约文件兜底**（不碰内部 state 格式）；
② `upstream_blocked` 的判据需收窄（「任一组 ok=false」会把 15:07 那种 `200=104/502=10` 的可用池误判成阻塞）；
③ schema 增补 `retry.until_in_s` 并把 `cooling_keys[].kind` 等枚举钉死；
④ 自动提示**下一批**再改 pi-auto 文案，本轮先纯拉取 + 工具/namespace 描述指引。

最终工具名：**`ustc_pool_signal`**（包 `pi-pool-signal`，`exposure: "deferred"`，只读）。

---

## Q1（工具名与包归属）

- **结论：接受「新 L2 插件 + deferred 只读工具」，具体落点如下。**
- **包**：`~/pi-plugins/pi-pool-signal`（monorepo 新 workspace；npm 包名 `pi-pool-signal`；装载面 = `settings.packages` 加 `npm:pi-pool-signal@x.y.z`，登记 `registry.tsv`）。不塞进 `pi-auto`（职责是网关信号，不是会话循环）、不塞进 `pi-budget`（那是宿主资源额度 `slots`，语义不同）、不塞进 `~/.pi/agent/extensions`（本机新插件一律走包）。
- **工具名**：**`ustc_pool_signal`**。前缀 `ustc_pool` 显式区分 host-budget 的 `slots`/`brief`；与 `ustc-pool` CLI 同名可搜。
- **namespace**：`{ name: "ustc_pool", description: "只读查询 ustc-pool 网关额度/限流/上游健康信号（quota/rpm/upstream/flaky）" }`。`deferred` 在 codemode 段只列 namespace 一行，不占常驻工具面。
- **exposure**：`exposure: "deferred"`（`pi-taskboard/extensions/pi-taskboard.ts:52` 同款）；`annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`（无副作用、可重复调用、只看本机文件/本机 CLI）。
- **子代理**：与 taskboard 不同，**子代理也注册**（只读、deferred 成本近零，而 429 风暴主要来自子代理并发）；不加 `inChildProcess()` 早退。
- **依据**：`~/.pi/agent/settings.json` 现有 18 个包全部 `npm:pi-*` 且都经 `settings.packages`；`docs/extensions.md` §Tool Exposure（deferred = codemode 可调 + tool_search 可发现，不自动激活）；`pi-taskboard` 已用同形态验证过。
- **最终工具 schema 草案**（TypeBox 口径，实现时落 `extensions/pi-pool-signal.ts`）：

```ts
pi.registerTool({
  name: "ustc_pool_signal",
  label: "USTC Pool Signal",
  exposure: "deferred",
  namespace: { name: "ustc_pool", description: "读 ustc-pool 额度/限流/上游健康只读信号" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Read-only ustc-pool gateway signal: classify current state as healthy|flaky|rpm_throttled|quota_cooldown|upstream_blocked|unknown, " +
    "with retry.meaningful/retry.after_s/retry.until. Call after 429/502/'out of budget' or before a large parallel dispatch; do not call every turn.",
  parameters: Type.Object({
    detail: Type.Optional(Type.Union([Type.Literal("summary"), Type.Literal("full")], {
      description: "summary (default): one-line verdict + key fields; full: complete ustc-pool-signal/1 JSON",
    })),
    group: Type.Optional(Type.String({ description: "Restrict upstream group view to this group name (pool quota/rpm remain pool-wide)" })),
  }),
  async execute(_id, params, _signal, _onUpdate, _ctx) { /* execFile CLI → fallback contract file → render */ },
});
```

- **需 litellm 配合项**：无（仅确认工具名不与 litellm 侧任何命名冲突；CLI 命令仍叫 `ustc-pool signal`）。

---

## Q2（取数通道）

- **结论：改条件 —— 选 A 为主 + B 兜底；C 不做。**
  - 主通道 **A**：`execFile(ustc-poolBin, ["signal", "--json", ...(group? ["--group", group]: [])], { timeout: 1500ms, maxBuffer: 1MB })`，**不经 shell**。二进制定位：`PI_USTC_POOL_BIN` > `$HOME/bin/ustc-pool`（`~/bin/ustc-pool` 实测是 `~/litellm/bin/ustc-pool` 的软链）；不赌 `PATH` 含 `~/bin`。
  - 兜底 **B**：仅当 A 失败（ENOENT/非零/超时/非 JSON）时读**契约发布的** `~/litellm/state/pool-signal.json`（路径允许 `USTC_POOL_SIGNAL_FILE` 覆盖，供夹具）；这属于 litellm 对外契约产物，不是内部 `state/*` 格式（见 Q6）。
  - **不做 C（HTTP）**：多一个端口/鉴权面，收益为零。
- **超时/降级口径（希望 litellm 表现）**：
  1. CLI 正常：**exit 0 + stdout 单个合法 JSON**（即使子读数缺失也 exit 0，在 JSON 里写 `state:"unknown"` / 块 `null` / `confidence:"degraded"`）；stderr 只在真参数错误/致命时写。
  2. 参数错（未知 `--group` 等）：exit 2 + stderr 一行说明，stdout 不吐半截 JSON。
  3. **禁止** stdout 混日志/彩色 ANSI。
  4. 文件 `state/pool-signal.json` 原子写（tmp+rename），带 `ts`；允许最多 5–10 s 旧。
- **plugin 侧降级**：A 与 B 都失败 → 工具**不抛**，返回 `content` 文本 `ustc_pool_signal unavailable (<原因>): treat as unknown; do not assume healthy or out of quota.`，`details` 为 `{ schema:"ustc-pool-signal/1", state:"unknown", confidence:"degraded", error:<msg> }`；**不编造** quota/rpm 字段。B 读到但 `ts` 超过 60 s → 仍展示但标 `confidence:"degraded"` + `stale_s`（或若 litellm JSON 内已标 unknown 则按 JSON 原样）。
- **依据**：实测 `ustc-pool status` 0.2 s、`budget --json` 0.05–0.1 s（EVIDENCE §3），execFile 1.5 s 超时足够；`~/bin/ustc-pool` 软链位置已核实。
- **需 litellm 配合项**：冻结 CLI 退出码/输出契约（如上 4 条）；落盘路径与原子写；给 `ustc-pool signal` 支持 `--group`；文档写清「`state/pool-signal.json` 是公开契约产物」。

---

## Q3（schema / 字段与展示）

- **结论：接受 6 态枚举 + `retry.{meaningful,after_s,until,reason}` + `signal.{quota,rpm,upstream,noise}` 的分块；做下列小幅增补/钉死，plugin 默认只把 summary 级字段喂给模型。**
- **字段批注**：
  1. **接受**顶层 `schema/ts/state/severity/confidence/summary/retry/signal/data_sources`；`state` 六枚举、`severity` info|warn|critical、`confidence` authoritative|cached|degraded 均够机判。
  2. **增补（additive）`retry.until_in_s: number|null`**：与 `retry.until` 成对，避免 agent 用 `ts` 自算剩余秒；`cooling_keys[k].until` 保持 epoch 即可（次要字段）。
  3. **钉死枚举**：`retry.reason` = `none|rpm|quota-reset|upstream|probe-stale`；`signal.quota.binding` = `none|3h|12h|24h`；`cooling_keys[].kind` = `quota|422|error`（草案写了 `kind:"quota"` 但未列全集）；`noise.level` = `normal|elevated`；`rotation.reason` 未知时 `null`。
  4. **扁平化建议（少量）**：`signal.quota.pool_pct` 的 key 用 `3h/12h/24h` 保留（机判方便）；不把 `signal` 打平到顶层（分块保留次要事实符合「多现象并存不抹掉次要事实」）。
  5. **`summary` 文本**：保持单行英文小写固定词开头（`pool healthy: ...` / `quota cooldown: ...`），不塞换行/ANSI；plugin 不重写它，只在其上拼固定 k=v 行。
  6. **精确性**：缺失用 `null` 而非 0/空串的约定**接受**；`signal.quota.keys` 仅 `detail=full` 才吐，避免默认上下文膨胀。
  7. **`group` 语义**：`--group X` 仅过滤 `signal.upstream.groups`（以及相关 degraded/fallback 视图），`quota/rpm/noise` 仍池级；若 X 不存在，CLI 返回 `state:"unknown"` + 错误说明（或 exit 2？建议后者，避免和「池 unknown」混淆——pick：**未知 group → exit 2 + stderr**）。
- **plugin 默认返回（`detail:"summary"`，目标 ≤6 行/≤400 字）**：

```text
state=rpm_throttled severity=warn confidence=cached
retry.meaningful=true retry.after_s=12 retry.until=null retry.reason=rpm
pool: binding=none 4/6 usable; rpm saturated=false; degraded_groups=[ustc-qwen]
summary: per-key rate limit: every key is at the 20 req/60s ceiling
```

  `details` 放完整解析 JSON（机器记录，仅落 session.jsonl）；`detail:"full"` 时 `content[].text` 返回带缩进的完整 JSON（≤约 4 KB，6 key × 3 档很小）。
- **依据**：`docs/extensions.md` §Tool Definition + `pi-extension-dev` §3（`details` 只落 session.jsonl，人与模型只看 `content[].text`）；默认摘要可显著降上下文占用。
- **需 litellm 配合项**：上述枚举全集与 `retry.until_in_s` 写进 §4；`--group` 语义按上；未知 group 的退出码约定。

---

## Q4（是否自动提示）

- **结论：改条件 —— 本轮纯拉取（只改 tool description / namespace description 的指引）；下一批再在 `pi-auto` 错误轻推里加一句软提示。**
  - 本轮：工具的 `description` + namespace `description` 写明「429/502/out of budget 后、或大批量派发前调一次；不要每轮无脑调」。默认 `exposure:"deferred"` 不占常驻工具面，指引随搜索/命名空间可见。
  - 下一批（可选，独立提交）：在 `~/pi-plugins/pi-auto/src/units/session/idle.ts:84-96` 的 gateway 档 `errorNudgeText` 末尾，把「连续两次仍断就先查网关整池」扩成「连续两次仍断先调 `ustc_pool_signal`（未装则 `ustc-pool status`）看是 rpm/quota/upstream」。**只改字符串**：不加依赖、不自动调用工具、不改 `classifyError`（`out of budget` 仍是 `quota` 终态不推，与 EVIDENCE §4 报头措辞对齐）。
  - 不在 `quota` 档自动推：quota 是终态，当前设计「不推、直接落终态」是对的；agent 在同一轮错误文本里能看到 `out of budget` 自行调工具。
- **依据**：`pi-auto/src/policy/error-class.ts:89-94`、`pi-auto/src/units/session/settle.ts`（`kind !== "gateway"` 记 `nudge-skip`）、`idle.ts:94`；跨包硬编码工具名需插件已装，故用「软文案 + CLI 兜底」避免缺装时报错。
- **需 litellm 配合项**：无（仅确认错误文本里保留 `out of budget`/`429`/`502` 这些可分类词不变）。

---

## Q5（阈值与口径）

- **结论：接受「litellm 出原始计数 + 粗分类；plugin 只展示不重算」；但 `upstream_blocked` 判据需改条件（收窄），`flaky` 定义同意由 litellm 定默认值。**
- **问题（必须改）**：草案 §2 把「任一组 `model-health.ok=false`」作为 `upstream_blocked` 条件。EVIDENCE §1 的实测采样里 4 组中 `ustc-dsf`/`ustc-qwen` 已 `ok=false`，同时 §3 的 15 分钟 chat 是 `200=104 429=0 502=10`（大部分请求成功、fallback 在工作）。按原判据会长期报 `upstream_blocked`，agent 会误停派发。
  - **建议判据**：`upstream_blocked` 需满足其一：① 所有启用/候选组 `ok=false`（fallback 链耗尽）；② 当前默认/请求组 `ok=false` 且无健康 fallback；③ 15 min 内 5xx/timeout 占比或次数过阈（阈值 litellm 定并在 `noise` 暴露原始计数）。
  - 只有部分组 degraded 且有健康 fallback → 顶层可 `flaky` 或 `healthy`（`severity:"warn"`），但 **`signal.upstream.degraded_groups` / `active_fallbacks` 必须保留**，agent 可自行降级选组。
- **阈值归属**：litellm 单一真源定默认值（建议 `signal.noise.window_s=900` 保持；5xx 阈值、rpm 近 60 s 窗口、`SHED_TRANSIENT_MAX=180`）；plugin 不复制阈值、不重算 `state`，只透传 + 渲染固定 k=v。
- **建议 additive**：在 `signal.noise` 保留原始计数即可（已有 `http/events/level`）；可再加 `thresholds: {window_s, ...}` 便于事后核对口径（可选，不阻塞）。
- **依据**：EVIDENCE §1 采样 + §3 `ustc-pool status` 读数；DRAFT §2 判据表；`pi-auto` 轻推只依赖 agent 对 `retry` 的消费，不需 plugin 二次判定。
- **需 litellm 配合项**：按上述收窄 `upstream_blocked`；在契约文档写死阈值数字并在 `state` 测试夹具覆盖「部分 degraded 但健康 fallback」样例。

---

## Q6（权限与依赖方向）

- **结论：接受「plugin 只消费 litellm CLI/JSON 契约，不读 `~/litellm` 内部文件格式」；纯 `execFile` + 读契约发布文件即可，不需要 L1 共享库。**
  - 明确边界：plugin **不读** `state/key-budget.json`、`state/model-health.json`、`state/key-rotation.json`、`logs/key-sched.jsonl`；只调 `ustc-pool signal --json`，兜底只读契约文件 `state/pool-signal.json`（路径与 schema 由 litellm 文档化 + 冻结样例；属于公开产物，不是内部格式）。
  - 依赖方向：**plugin → litellm 契约（单向、无 import）**；litellm 不依赖 pi/plugin。无 L1 共享库（pipeline 只是 execFile + JSON.parse + 字段白名单，放包内 `src/signal.mjs`/`.ts` 可单测）。
  - 契约测试：litellm 负责 CLI/JSON 回归与冻结样例（见 Q8），plugin 测试拿样例做字段消费/渲染；schema 版本不符（非 `ustc-pool-signal/1`）→ plugin 返回 degraded unknown + 原文首行摘要，不崩。
- **依据**：`pi-extension-dev` §6 第②条「无隐式依赖（不许出现本机路径硬编码）」——路径集中到 `PI_USTC_POOL_BIN`/`USTC_POOL_SIGNAL_FILE` 单点解析，默认值仅作 fallback；`pi-hub-status` 同款薄只读消费。
- **需 litellm 配合项**：CLI/JSON 契约文档 + 冻结 JSON 样例 + schema 变更只 additive；公开 `home/` 路径口径（`~/bin/ustc-pool`、`~/litellm/state/pool-signal.json`）。

---

## Q7（是否需要事件 / 自动唤醒）

- **结论：v1 只做 pull，不做自动唤醒/侧效应。**
  - 理由：工具声明 `readOnlyHint:true`，不能在调用里偷偷写 `state/auto/timers`（违反只读契约与幂等）；`retry.until`/`retry.until_in_s` 已足够让 agent 自己 `auto_timer({action:"set", after:"<N>s"})` 或 `auto_bg` 定时。
  - 不新增事件推送/长连接；`/ustc-pool-signal` 斜杠命令也不需要（本包只注册工具，保持面最小）。
  - 若将来要「等额度 reset 自动叫醒」，作为**独立可选能力**另议（比如工具不写盘、由 agent 显式调 `auto_timer`），不塞进本只读工具。
- **依据**：`pi-auto-timer` 已有 `auto_timer` 且契约接受相对时长（`parseAfter`，最长 7 天）；草案 §5 明确「`retry.until` 可直接喂 auto_timer」即已闭环。
- **需 litellm 配合项**：保证 `retry.until` 为 epoch 秒（或 null）且 `retry.until_in_s` 可机算；其余无。

---

## Q8（验收与夹具）

- **结论：接受，双方各出一套机检，下一轮纳入各自 gate。**
- **litellm 侧夹具**（建议 `tools/test-pool-signal.py`）：
  - 可注入目录/时间：支持 `--state-dir` + `--log`（或 env `USTC_POOL_STATE_DIR`/`USTC_POOL_LOG`/`USTC_POOL_NOW`）避免碰真状态与时间漂移。
  - 正向 6 态：`healthy`、`flaky`（少量 429/单 key cooldown 低于阈）、`rpm_throttled`（60 s 内 rpm-saturated）、`quota_cooldown`（全池撞墙或 `all-over-limit` + retry_after >180 s）、`upstream_blocked`（全组 degraded 或 5xx 过阈）、`unknown`（budget+health 同时缺失/过期）。
  - 边界/阴控：坏 JSON 的 `key-budget.json`/`model-health.json`、缺失文件、`key-sched.jsonl` 半行/空文件、`model-health` 过期 >150 s、budget 过期 >120 s、**部分组 degraded 但有健康 fallback 不得判 `upstream_blocked`**、未知 `--group` exit 2、空 stdout 不得当成功。
  - 断言：JSON 可 `json.loads`、字段/枚举全集、`ts` 为整数、`summary` 非空单行、耗时 <1 s（无网络）。
- **plugin 侧单测**（建议 `pi-pool-signal/test/signal.test.mjs`，`node --test`）：
  - 夹具 CLI 走 `PI_USTC_POOL_BIN`（假脚本回放冻结样例）与 `USTC_POOL_SIGNAL_FILE`（文件兜底）。
  - 覆盖：6 态 summary 渲染（固定 k=v 行 + 不超 6 行）；`full` 输出与输入 JSON 值等价；CLI 非零/超时(1.5s)/非 JSON → 本地 `unknown/degraded` 不抛；CLI 缺失→文件兜底；文件过期/坏 JSON→`unknown`；schema 非 v1→degraded 不崩；`group` 透传；`details` 含完整对象。
  - 另加 `npm run typecheck` + import smoke。
- **下一轮分工**：
  - litellm：实现 `ustc-pool signal [--json] [--group]` + `state/pool-signal.json` 原子写 + `tools/test-pool-signal.py` + 冻结样例（放 `~/litellm/testdata/pool-signal/*.json` 或文档约定路径），把测试接其 gate。
  - plugin：新建 `~/pi-plugins/pi-pool-signal`（tool + 渲染 + 降级 + 单测），登记 `registry.tsv`/workspace，发布/装 `settings.packages` 后 `pi -p --no-session` 冒烟；单测消费 litellm 冻结样例。
  - 验收命令（各方可复跑）：
    - litellm：`python3 tools/test-pool-signal.py`（rc=0）；`~/bin/ustc-pool signal --json | python3 -m json.tool >/dev/null`（rc=0）。
    - plugin：`cd ~/pi-plugins/pi-pool-signal && npm test && npm run typecheck && npm run check`；`UAL_FIXTURE`…以冻结样例跑跨侧合约（如 `PI_USTC_POOL_BIN=... node --test test/signal.test.mjs`）。
    - 装载冒烟：`pi-plugins doctor`（无孤儿）+ `timeout -k 30 pi -p --no-session 'printf ok'`。
- **需 litellm 配合项**：夹具/冻结样例目录与命令可复跑；schema v1 冻结后再改只 additive。

---

## 附：希望 litellm 侧 `ustc-pool signal --json` 的最终字段清单（基于 §4 批注）

```jsonc
{
  "schema": "ustc-pool-signal/1",
  "ts": 1797750477,                    // epoch 秒（整数）
  "state": "healthy",                  // healthy|flaky|rpm_throttled|quota_cooldown|upstream_blocked|unknown
  "severity": "info",                  // info|warn|critical
  "confidence": "authoritative",       // authoritative|cached|degraded
  "summary": "pool healthy: ...",      // 单行、无 ANSI、可单独读懂
  "retry": {
    "meaningful": true,
    "after_s": 0,                      // 建议等待秒数（0=无需等待）
    "until": null,                     // epoch 秒；未知 null
    "until_in_s": null,                // 新增 additive：剩余秒；未知 null
    "reason": "none"                   // none|rpm|quota-reset|upstream|probe-stale
  },
  "signal": {
    "quota": { "binding": "none", "pool_pct": {"3h": 9.4, "12h": 43.0, "24h": 56.1},
               "exhausted_keys": [], "cooling_keys": {"k5": {"kind": "quota", "until": 1797782400}},
               "next_reset_in_s": 10322, "rotation": {"hot": [], "reason": null},
               "keys": [] },           // keys 仅 detail=full（或始终存在但 plugin 默认不展示）
    "rpm": { "limit": 20, "window_s": 60, "saturated": false, "saturated_keys": [],
             "available_keys": 6, "last_shed": null },
    "upstream": { "groups": {}, "degraded_groups": [], "active_fallbacks": {},
                  "last_group_switch": null, "inflight": 4 },
    "noise": { "window_s": 900, "http": {}, "events": {}, "level": "normal" }
  },
  "data_sources": { "budget_age_s": 1.5, "health_age_s": 1.3, "sched_log_age_s": 0.2 }
}
```

约定：缺失一律 `null`；枚举固定英文小写；新增字段只 additive；未知 `--group` → exit 2 + stderr。

---

## 附：回执摘要（给 litellm 侧 ≤5 行）

1. 工具名 `ustc_pool_signal`，新 L2 包 `pi-pool-signal`，`exposure:"deferred"` + namespace `ustc_pool`，只读无侧效应。
2. 取数通道：exec `ustc-pool signal --json` 为主（1.5 s 超时），失败兜底只读契约文件 `state/pool-signal.json`；不做 HTTP；不读内部 state 格式。
3. schema 主体接受；增补 `retry.until_in_s`、钉死枚举；**关键分歧**：`upstream_blocked` 不能只看「任一组 ok=false」（会把 fallback 可用的池误判），需收窄为全组/无健康 fallback/5xx 过阈。
4. 阈值由 litellm 定并暴露原始计数，plugin 只展示不重算；v1 不自动唤醒/不自动改 pi-auto，下一批再在 error nudge 加一句软提示。
5. 夹具：litellm 出 `tools/test-pool-signal.py` + 冻结样例（含部分 degraded 阴控），plugin 出 `node --test` 渲染/降级单测；全文见 `~/pi-plugins/.pi/plans/quota-signal-20261220/PLUGIN-REPLY.md`。
