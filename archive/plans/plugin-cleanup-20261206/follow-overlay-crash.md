# 只读跟随浮层退出崩溃（done is not defined）
## 根因
pi 的 `ctx.ui.custom` 工厂回调是 `(tui, theme, keybindings, done)`（`docs/extensions.md:3112`；随包 tui 同款）。
拆分前 `pi-session-lock/extensions/session-lock.ts` 内嵌浮层正是 `(tui, theme, _keys, done)` +
`finish(){ stop(); done(); }`（`git show c3ce595^:extensions/session-lock.ts` 825/884 行）。2026-12-06 拆成
`pi-session-follow/lib/overlay.js`（0f768ba）时签名退化为 `(tui, theme)`，`done()` 成了未声明标识符 → 真机 uncaughtException。
## 修复点（lib/overlay.js）
- 签名补回：`async (tui, theme, _keybindings, done) => {`。
- `finish()` 加 `finished` 守卫：Esc/Ctrl+C（`handleInput`）与 `/quit|/q|!q`（`editor.onSubmit`）共用，
  `done()` 恰好一次；`stop()` 保证 `onClose()` 恰好一次；无 try/catch，done 的真异常照常冒泡。
## 测试
- `test/overlay.test.mjs`：真 pi-tui 组件 + 假 tui，三种退出各断言 done 1 次 / onClose 1 次 / 不抛异常 /
  重复按键不再回调；另断言 done 抛错会冒泡。
- 修前红（dfc3fc4）：`AssertionError: 退出方式 Esc 不应抛异常 — Actual: ReferenceError: done is not defined at
  finish (lib/overlay.js:123:7) at Object.handleInput (lib/overlay.js:224:9)`，rc=1。
- 修后绿（1a5573a）：`OVERLAY: OK`。
## 测试数字
- `pi-session-follow`: `npm test` rc=0 — FOLLOW: OK（13 PASS）、OVERLAY: OK。
- `pi-session-lock`: `npm test` rc=0 — 7 ok, 0 skipped(77), 0 failed（含 `/session-lock-follow`；依赖软链
  `node_modules/pi-session-follow -> ../../pi-session-follow`，直吃本模块）。
## commits（仅本地，未 push / 未 publish）
- `dfc3fc4` test(overlay): 复现退出时 done is not defined（红）
- `1a5573a` fix(overlay): 接回 done 参数 + finish 幂等（含 CHANGELOG Unreleased 一条）
