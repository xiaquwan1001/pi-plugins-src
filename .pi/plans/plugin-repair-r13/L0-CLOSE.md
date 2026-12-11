# L0 收口清单（r13 批，reviewer 通过后逐条做）

顺序即依赖顺序，每步都留读数。

## 1. 机械改动（只 L0 写，避免双 writer）

1. 消费方 CHANGELOG（A3 未授权写）：
   - `pi-auto/CHANGELOG.md` 3.2.1：`audit()` 轮转改 kit `rotateLogUnique`（唯一名 `<file>.<pid>`，不再覆盖式 `.1`；历史 `.1` 由下一次轮转清掉）；家目录口径改 kit `expandHome`。
   - `pi-reload-queue/CHANGELOG.md` 0.1.5：同上（审计日志）。
   - `pi-agent-handoff/CHANGELOG.md` 0.10.1：`agentDirFromEnv` 的 `~` 展开与默认目录改走 kit（行为不变）。
   - `pi-mailbox/CHANGELOG.md`：确认 A1 的 `## Unreleased` 段（boot 判据单源 + 用例 124）。
2. `pi-mailbox/package.json`：`"pi-plugin-kit": "0.4.0"` → `"0.5.0"`（四包同 pin，A3 未授权改 mailbox）。
3. `package-lock.json`：`npm install` 一次（只此一次，核对 `git diff --stat package-lock.json` 只含 pi-plugin-kit / 四消费方 spec）。
4. `registry.tsv`：用例数 kit 35→41、mailbox 119→124、reload-queue 18→19（auto 140 不变、handoff 122 不变）；`pi-plugin-kit` 行版本 0.5.0、`pi-mailbox` 说明补「boot 判据统一走 kit」。**一行只改一次**。

## 2. 收口闸（机检）

```bash
bash .pi/plans/plugin-repair-r13/gate.sh          # pass>0 skip=0 fail=0
bash tools/verify.sh --tests                       # 6 PASS / 0 FAIL / 0 SKIP（不得少）
node pi-mailbox/bin/contract-check.mjs             # pass=28
node scripts/check-registration-matrix.mjs --check # rc=0 rows=76
```

## 3. 提交

单提交，标题（中文）：`fix(plugins): boot 判据单源 + 注册面兜底 + 多会话日志轮转唯一名`。
提交后：`git status` 干净（`.pi/plans/plugin-repair-r13/` 与 `pi-mailbox/test/boot-marker.test.mjs` 一并入库）。

## 4. 发布（单独一拍，A3 阻塞项台账的一半）

依赖顺序：**先 kit 0.5.0**，再四消费方（mailbox 0.10.1 / handoff 0.10.1 / auto 3.2.1 / reload-queue 0.1.5）。
判据：`npm view <pkg>@<ver> version` 逐包 ALL_LIVE；tag `<pkg>@<ver>` 指向本批提交；`--follow-tags` 推 `origin` 与 `ustc`。
残留检查：`~/.pi/agent/settings.json` 与 `pi-hub-suite` 的装载面是否 pin 了旧版 spec（若 pin 需同步，否则走 workspace 软链不受影响）。

## 5. 不在本拍

- A6 删 `auto_switch({action:"handoff"})` alias：开闸 2026-12-25（`grep -c handoff-deprecated-alias state/auto/audit.log` = 0）。
- mailbox `src/log.mjs` 轮转去重：已改判不做（契约出口零 kit 依赖），口径已写在两边注释。
