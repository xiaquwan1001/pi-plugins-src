# LANE 记录 —— split-units-20261219

- wave1 并行：lane A（契约外置） / lane C（包内模块拆分）
- wave2：lane B（pi-auto 拆 L1 core + L2 timer/bg 独立包）
- wave3：lane D（臃肿注释清理）
- 复核：reviewer（每波产出后）
- 收口：lane E（父会话：版本/回填/门/commit/tag/双推/publish/--content/快照）

## 现状
- 计划已建，wave1 A+C 待派
- 2026-12-19 收口（lane E）：A/C/B/D 已合入 0401a1d；reviewer PASS-WITH-NOTES（4 条 P2 已处理：expected-paths 补齐 17 项、P2-4 文档残留修正）；版本 bump + CHANGELOG + catalog/registry/lock/README 回填；测试夹具同步（ecosystem libs 含 pi-auto-core、版本断言）；全门重跑绿。待父会话 commit/tag/push/publish/settings.json。
