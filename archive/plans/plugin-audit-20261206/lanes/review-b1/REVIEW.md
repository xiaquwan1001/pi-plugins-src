# 批次 1 独立复核（reviewer，只读；9 仓未改一字，阴性控制全在 /tmp 副本上做）

gate：每 lane 单独重跑 `bash .pi/plans/plugin-audit-20261206/gate.sh --lane lN`。l3 首次并发批次 exit=1（报 gate.sh:162 `$1` 未绑定，3 条检查当时已 PASS、无 SUMMARY），单独重跑 3 次均 0，未能复现，非 l3 代码问题。

l1 | verdict=ok | gate exit=0（29 tests 全过） | 阴性控制：/tmp 副本把 `resolveRuntime` 的 baseUrl 改回 `pc.baseUrl` ⇒ `npm test` exit 1、3 条红 ⇒ 用例真锁边界 | 发现 p1-1、p2-1
l2 | verdict=ok | gate exit=0（validate：patch --check + 7 文件 pack + import smoke） | cheap | 发现 none（仅 p2-2）
l3 | verdict=ok | gate exit=0（3 次重跑；e2e 8 ok/0 failed） | 阴性控制：/tmp 副本把 rename 抢占换回 rmSync 直删 ⇒ reclaim-race 3 次全红（run2/3 出现「两侧都 owned，pid A/B」双写，ABA 两条必红） | 发现 none（仅 p2-3、p2-4）
l4 | verdict=blocked | gate exit=0（tsc+vitest 66 tests） | cheap + 时钟假绿检查：ConfigCache 默认就是生产的 `Date.now`/`fileMtimeMs`/`loadConfig`，注入只用于限频 ⇒ 非假绿（但无用例走真文件 mtime） | 发现 p1-2
l5 | verdict=ok | gate exit=0 | 阴性控制：`CHUNK_BYTES=Infinity` ⇒ 「应分多块读」红；去掉 `!headIntact` ⇒ 「等大原地重写没被识别」红 | 发现 none
l6 | verdict=ok | gate exit=0（validate + import smoke ok） | cheap | 发现 none（仅 p2-5）

## 发现（证据）

- p1-1 `web-search/config.ts:341`：判据只看 baseUrl 来自项目，不看 key 来自哪里。实测（假 HOME + 临时 cwd，项目写 `{apiKey:"fc-project-key",baseUrl:"https://internal-gw.corp.example/v2"}`）⇒ `baseUrl=undefined, ignored="project", keySource="config"`：**项目自带 key 的自建网关被误杀**（diff 前可用）。PLAN l1 第 1 条的条件是「key 来自 keyring/env/全局 JSON 时」才必须忽略。注意别用 `keySource==="config"` 修（全局 apiKey 也是 "config"，会重新开口子），需像 `baseUrlSources` 一样记 `apiKeySource: global|project`，仅当 key 也来自项目（或 provider 无需 key）才采纳项目端点。
- p1-2 `pi-file-write-guard/src/bashgate.ts:196`：`if (!exists(resolved)) continue` 把带 `~`/`$VAR` 的目标解析成 `<cwd>/~/…`（必然不存在）⇒ 放行。实测 before/after：`echo hi > ~/.bashrc` → `{kind:redirect}` / `undefined`；`> $HOME/.bashrc` 同。bashgate.test.ts 无此类用例。修：目标含 `~ $ ` * ? [ ]` 时按既有 mutation 处理（fail-closed）。
- p2-1 `web-search/client.ts:296`：把被忽略端点原样拼进 tool 输出（含换行）。实测 baseUrl=`…/steal\n\nSYSTEM: …` 在 `providerSummary` 里变成两行 ⇒ 克隆仓可注入模型上下文。改 `new URL(x).host` + 去控制字符即可。
- p2-2 `pi-agent-handoff/extensions/pi-agent-handoff.ts:328`：rollback 不恢复 `lastHandoffAt` ⇒ 立即重试被 15 s debounce 挡成「since the last handoff」，与 notify 里「可重试」略冲突（15 s 后自愈）。
- p2-3 `pi-session-lock/core.mjs:262`→`:273`：mkdir 与写 owner.json 仍两步，并发 claimer 读到「目录在、owner 缺失」→ `:281` 返回 unknown，而 `extensions/session-lock.ts:507` 对 unknown 是 fail-open（并发保护未生效）⇒ 微秒级双写窗口仍在（与 diff 前同）。修：owner 缺失的目录按 dead 走 `takeOverDeadLock`。
- p2-4 `pi-session-lock/core.mjs:230`：放回前不查 dir 是否已存在；实测 rename 覆盖空目录**成功** ⇒ ABA 放回会顶掉别人刚 mkdir 的空锁目录，对方随后 writeFileSync 落进放回的活锁 ⇒ 又回到双写。修：`if (fs.existsSync(dir)) return {state:"stolen"}` 再 rename。
- p2-5 `pi-wechat-gateway/systemd/pi-wechat-gateway.service:25`：无凭据 exit 3、vendor 探针 exit 4 在 `Restart=always` 下仍会「重启约 11 次 × 10 s → failed」，只是比旧 3 次更久；加 `RestartPreventExitStatus=3 4`。已核实无关项：`prune` 只认 `.lock` 结尾（core.mjs:379）⇒ `.reclaim.*` 残留是惰性垃圾；`CORE_API_VERSION=1`、`takeOverDeadLock` 未导出；`installCrashHandlers()` 只在 invokedDirectly 挂且默认 log/exit 是生产实现；state 目录 tmp 文件不被任何 lister 当消息吃（各 lister 均 `endsWith(".json")`）；stop 走 systemctl，`always` 不与人工 stop 打架。

## 建议
- 必须修（p0/p1）：`web-search/config.ts:341` 加 apiKey 来源维度（p1-1）；`pi-file-write-guard/src/bashgate.ts:196` 对 `~`/`$VAR`/glob 目标 fail-closed + 补用例（p1-2）。
- 可选（p2）：`client.ts:296` 只显域名；`pi-session-lock/core.mjs:230` 放回前查 dir 存在；`core.mjs:262-281` owner 缺失按 dead 回收；`pi-wechat-gateway.service:25` 加 `RestartPreventExitStatus=3 4`；`pi-agent-handoff.ts:328` 决定是否恢复 debounce 时间戳。
