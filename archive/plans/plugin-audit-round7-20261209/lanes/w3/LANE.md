# w3 — pi-agent-handoff × pi-session-integrity（第 7 轮整改）

结论：A3-P2-2 / A3-P1-1+P2-2 写侧 / A2-F22 / 决策 3 全部落地；`gate.sh --lane w3` = pass=9 fail=0 skip=0。

## 落地
- 派发审计三条路径各一条 `dispatch`：`via:"tool"`（记 brief）/ `"auto"`（`agent_settled` 自派发的裸命令，`replay:true`）/ `"command"`（打字/pi-auto 派人）；去抖与同会话窗未动。
- 交棒确认写侧：`last-handoff.json` 形状 `{fromPid,fromSessionId,cwd,at}`（`sessionId` → `fromSessionId`，与
  pi-auto `units/session/start.ts:44` 读侧同名）；`/handoff-new` 派发时写、新会话 `session_start` 读到「同 cwd +
  `fromPid` 是本进程 + `fromSessionId` 是别的会话」⇒ `swapped`(fromPid/fromSessionId) + 删文件。读侧分工：别的
  进程留下的记录归 pi-auto（`renew-handoff-done`），两侧各写各的审计、不抢同一份。
- `peerDependencies >=1.0.0 → >=1.8.0`；si README 冻结面表补 `escapeMode` 遗留行（文档-only，代码/版本不动）。

## 阴性控制（改回即红）
- 删 tool 那条 `via:"tool"` ⇒「三条派发路径各一条 dispatch」红；`via` 写死 `"command"` ⇒ 同条红。
- 删 `session_start` 的 `consume` ⇒「新会话…swapped」红；去掉 `fs.rmSync` ⇒「确认过就删」红；去掉
  `fromPid === process.pid` ⇒「fromPid 不是本进程不消费」红；去掉 cwd 判据 / 写回 `sessionId` ⇒ 对应用例红。

## 残留
- `fromSessionId` 是跨包键名（pi-auto 已按同名 dot access 读，实测一致）；旧版读不到只影响确认审计；升级后遗留的
  `sessionId` 旧记录被当「没有记录」⇒ 最多丢一次 15 s/30 min 去抖窗，不挡交接。
