# L3 — subview-retire（pi-sub-view 退役）
改动（仅 `~/pi-plugins/pi-sub-view/**`）：tag `legacy-subview-1.1.0`（annotated，指向退役基线 `e304c54`）；
README 顶部 8 行退役横幅（不再加载 / 原生 `/subagents-fleet` + FleetView / `↑↓` 选、`x` 展开工具、
`s` steer、`D` 停止、`Esc` 关闭 / 只读参考 / 指向 `docs/observability.md`）；CHANGELOG 顶部 `1.2.0 — 退役`
（写明「不再加载」）；`package.json` 1.1.0 → 1.2.0。未删 `lib/ extensions/ test/`，未改依赖。
commit `7ad087f` ｜ tag `legacy-subview-1.1.0` → `e304c54`（基线）
gate `gate.sh --lane L3` 原始尾巴（rc=0）：
```
  PASS  tag legacy-subview-1.1.0 存在
  PASS  README 有退役横幅
  PASS  README 指向 /subagents-fleet
  PASS  CHANGELOG 记退役
  PASS  已安装 pi-subagents 注册了 /subagents-fleet
  PASS  无其它仓 import pi-sub-view
  SKIP  TUI 冒烟：/subagents-fleet 选中子代理并 steer（需交互会话人工验）
== 汇总：PASS 6 / FAIL 0 / SKIP 1 ==
```
未决：① L5 从 `settings.json` 删 `../../pi-plugins/pi-sub-view` 后「不再加载」才真实生效。
② 人工 TUI 冒烟：`/subagents-fleet` → `↑↓` 选 → `x` 看 bash → `s` steer → `D` 停止 → `Esc`。
③ gate.sh:124 rg 原缺 `--no-ignore`（被 `~/.pi/agent/.gitignore` 的 `/*` 屏蔽），L0 已修，L3 未改 gate。
