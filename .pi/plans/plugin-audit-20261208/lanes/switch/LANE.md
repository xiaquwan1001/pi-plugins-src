# switch lane — pi-subagents 换会话策略（D3 首选路径：worktree 安装 + 本机配置 + 判据）

① 边界：只改 `pi-agent-handoff/extensions/{pi-subagents-support.ts, pi-agent-handoff.ts 的 switchBridgeHint()}`、
`pi-agent-handoff/test/**`、`.pi/plans/plugin-audit-20261208/gate.sh` 的 lane_switch()、`~/.pi/agent/settings.json`
的 packages 一行、`~/.pi/agent/extensions/subagent/config.json`、`~/work/pi-subagents-7db673d4`（新 worktree）。
没碰 handoff 其它函数（split-handoff 照拆）；无 git add/commit/stash；没跑仓级测试（只 `npm test -w pi-agent-handoff`）。
② 改动
- worktree：`git -C ~/work/pi-subagents worktree add ~/work/pi-subagents-7db673d4 7db673d4`（本地提交，不联网）；
  依赖 `npm install --omit=dev --no-audit --no-fund` rc=0「added 6 packages」；peer（@earendil-works/pi-tui 等、
  typebox）用已装 pi 1.8.0 的同名包软链进 `worktree/node_modules`（不软链则 `src/extension/config.ts` 起不来）。
- `~/.pi/agent/settings.json:7`：`"npm:pi-subagents"` → `"/home/xuqianhui/work/pi-subagents-7db673d4"`，顺序/其余键不动。
- `~/.pi/agent/extensions/subagent/config.json`：追加 `"sessionSwitch": {"promptTimeoutMs": 5000, "timeoutAnswer": "take"}`（保留原有 7 键）。
- `pi-subagents-support.ts:81` 新增 settings.packages 解析、`:102` 先探测它钉的那份（原来只看 npm 0.90.0 ⇒ 源检出被误判「不支持」）；
  `:190` `readConfiguredAnswer()` 用上游真实键推导「实际会用的答案」（`promptTimeoutMs>0` + `timeoutAnswer`，`policy` 只作旧 fork 兼容）；文件头/doc 改成真实状态。
- `pi-agent-handoff.ts:260` `switchBridgeHint()` 三段文案：已生效（静默）/ 支持但没配（可粘贴片段）/ 不支持（7db673d4+ 源检出方案）；
  片段只含 `promptTimeoutMs`+`timeoutAnswer`（`policy` 会让上游整份 config 失效）。逻辑/常量/签名未动。
- `test/switch-regression.test.mjs`（新）：导入已装包的 `session-switch(ts|js)` + `session-succession`，假 TUI 只有 guard 自己的
  deadline 能关掉选择框；判 take 带走工作 / leave 留下 / 无 `promptTimeoutMs` 时挂住（0.90.0 形状）；另有一条「片段必须能被
  `loadConfig({strict:true})` 接受」。`test/{support,handoff}.test.mjs` 同步新增/改断言（含「配置生效 ⇒ session_start 静默」）。
③ 验收
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane switch` → **rc=0**：`SUMMARY pass=3 fail=0 skip=0 fast=0 lane=switch`，
  `A:switch 配置生效 ok ../../work/pi-subagents-7db673d4 timeoutAnswer=take promptTimeoutMs=5000`，
  `test:pi-agent-handoff ℹ tests 60 ℹ pass 60 ℹ fail 0`。
- 加载证明（`pi -p` 隐掉扩展错误，单独查）：`DefaultResourceLoader(agentDir=~/.pi/agent).reload()` → `extensions 11 / errors 0 / warnings 0`，
  其中含 `+ /home/xuqianhui/work/pi-subagents-7db673d4/index.ts`。
- 冒烟：`cd /tmp && timeout -k 30 180 pi -p --no-session "只回 OK"` → rc=0、输出 `OK`、无 "Failed to load subagent config"。
- 阴性控制（改坏 → 红 → 还原 → 绿，还原后均 rc=0）：
  1. config `timeoutAnswer=leave` → gate rc=1（`FAIL A:switch 配置生效 sessionSwitch.timeoutAnswer=leave`）→ 还原 rc=0。
  2. settings 回 `npm:pi-subagents`（= 加载 0.90.0）→ gate rc=1（`FAIL A:switch 配置生效 已装 pi-subagents 不读 sessionSwitch` + `FAIL test:pi-agent-handoff`）→ 还原 rc=0。
  3. support.ts 不认 `promptTimeoutMs`+`timeoutAnswer` → `npm test -w pi-agent-handoff` rc=1（✖ quiet、✖ shipped shape；pass 57 fail 2）→ 还原 rc=0（59）。
  4. support.ts 不认 settings 钉的检出 → rc=1（✖ checkout pinned…）→ 还原 rc=0。
  5. 片段里放回 `policy` → rc=1（✖ snippet 用例 + ✖ loadConfig 接受性；上游原文 `config.sessionSwitch.policy is not supported`）→ 还原 rc=0（60）。
④ 跨 lane / 风险
- gate.sh lane_switch 改了两处判据（限本 lane 判据体，A 段未放宽）：① `config.ts`/`config.js` 分开读（原来一次读两个，源检出或打包安装必缺一个 ⇒ 判据永远红）；
  ② roots 先取 settings.packages 钉的那份、删掉 `~/work` 任意检出兜底（否则「配置在、加载的那份不读」会假绿）。
- 事实记录（已核实，未重查）：0.90.0 不读 sessionSwitch；7db673d4(#3383) 才有，且只有 `promptTimeoutMs`/`timeoutAnswer`（policy 合并前删）；
  旧补丁打在 `bundle/chunk-*.js`，而 `index.js` 加载 `src/extension/*` ⇒ 补丁早已不生效（用户看到的「回归」）。
- 生效需要重启 pi：当前进程仍加载 0.90.0，`/reload` 换不掉已加载模块（`index.ts` 的版本校验也这么报）。
- 留给别人：`pi-agent-handoff.ts:35-41` 模块头还有一句「prints … still pending」（split-handoff 区域）；CHANGELOG/文档归 docs lane。
