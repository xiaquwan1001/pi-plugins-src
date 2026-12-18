# REPORT — lane L-auto（pi-auto / pi-undo）

日期：2026-12-12 · 包：`pi-auto/`（README + CHANGELOG）、`pi-undo/`（README）
只改文档；未改源码、未改版本号、未 commit、未动 `allow-undeclared-env.txt`。

## 改动文件

| 文件 | 改动 |
|---|---|
| `pi-auto/README.md` | B：env 表补 3 个代码里读、表里没写的变量 —— `PI_AUTO_ACTIVITY_TOUCH_MS`（默认 `30000`）、`PI_AUTO_HANDOFF_COOLDOWN_MS`（默认 `600000`/10 min）、`PI_AUTO_IDLE_NUDGE_MAX`（默认 `3`）；把合写行 `PI_AUTO_IDLE_NUDGE` / `_MAX` 拆成两行完整变量名（门禁按完整名 grep）。D：`PI_ERROR_NUDGE_GATEWAY_DELAY_MS` 行改成「连接类错误（例如 `litellm.APIConnectionError` / 断流 / 5xx / 429）」，不再把自家网关栈当唯一判据 |
| `pi-auto/CHANGELOG.md` | D：2.2.3 段「hub 拉起的 PiliPlus-apk 会话」→「由外部启动器（hub，`--mode rpc`）拉起的一个下游 Flutter 项目会话」；日期、`--mode rpc`、`reason=not-tui`、机时（5 分钟空转）等事实全保留 |
| `pi-undo/README.md` | C：新增「排障（失败看哪里）」段 —— 明确「**无状态文件**：不写任何独立日志/状态文件」，`pi-undo-pin` 哨兵写在会话 JSONL 的 custom entry（`~/.pi/agent/sessions/<按 cwd 派生的目录>/<session>.jsonl`）；表格给「按了没反应 ⇒ 草稿拦截提示 `Editor has draft, clear it first`」「撤过头/找回 ⇒ `/tree`」「`No message to undo` = 栈底」「`rg 'pi-undo-pin' …` 验哨兵」「resume 复活 ⇒ 哨兵没落盘」 |

**3.3.0 段未动**：`pi-auto/README.md` 的 `PI_AUTO_SLEEP_PROBE`（默认 `off`）行、`CHANGELOG.md` 的 3.3.0 段（早收工提示、交接提醒「自动注入、别自估」）一字未改，diff 里看不到这些行（只在其后补行）。

## 门禁读数（`bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-auto pi-undo`）

改前：

```
FAIL pi-auto：A=PASS B=FAIL C=PASS D=FAIL
     - B：表里没覆盖代码里读的 env：PI_AUTO_ACTIVITY_TOUCH_MS PI_AUTO_HANDOFF_COOLDOWN_MS PI_AUTO_IDLE_NUDGE_MAX
     - D：命中本机专有事实：pi-auto/CHANGELOG.md:199 … PiliPlus-apk …
FAIL pi-undo：A=PASS B=PASS C=FAIL D=PASS
     - C：没有「已知限制 / 失败看哪里」段
== 合计：PASS=0 FAIL=2 SKIP=0      rc=1
```

改后：

```
PASS pi-auto：A=PASS B=PASS C=PASS D=PASS
PASS pi-undo：A=PASS B=PASS C=PASS D=PASS
== 合计：PASS=2 FAIL=0 SKIP=0      rc=0
```

## 测试读数（文档改动未碰行为断言）

- `cd pi-auto && npm test` → `tests 148 / pass 148 / fail 0`（与改前 148 pass 一致）。
- `cd pi-undo && npm test` → `tests 14 / pass 14 / fail 0`。

## E 类人工结论（三处一致）

- `pi-auto`：`package.json` description 与 README 首段（「只驱动本会话、不 loop/不拉起/无守护」）、工具口径一致；本次只补 env 真值，默认值全部对着代码核过（`DEFAULT_ACTIVITY_TOUCH_MS = 30_000`、`HANDOFF_COOLDOWN_MS = 10 * 60_000`、`IDLE_NUDGE_MAX_DEFAULT = 3`、`IDLE_NUDGE_DEFAULT_MS = 5 * 60_000`），未改默认行为描述。
- `pi-undo`：description「file side-effects untouched, /tree can recover」与新增排障段（不做 redo、去 `/tree` 找回）一致，无矛盾。

## 残余 / 观察

1. `pi-auto/README.md:59` 仍有一处裸相对路径 `state/auto/audit.log`（AUDIT 的 C 只是备注级，本轮任务范围只给 B/D，未改）。若要统一，改为 `<agentDir>/state/auto/audit.log` 即可。
2. `pi-auto` 的 env 表仍有两行保留「A / B」合写（`PI_AUTO_NUDGE_MAX`/`PI_AUTO_NUDGE_ON_ABORT`、`PI_AUTO_HANDOFF_AT`/`PI_AUTO_HANDOFF`）—— 两侧都是完整变量名，门禁可捞到；如需逐行一条变量可分拆，非本轮必需。
3. `pi-undo` 的会话目录名按 cwd 派生（形如 `--home--`），README 写成 `<按 cwd 派生的目录>` 是刻意的通用写法，不写具体机值。
