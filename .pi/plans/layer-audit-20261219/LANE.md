# LANE 记录 —— layer-audit-20261219

> 无 lane-lead（父会话直派 worker/researcher）。本文件只记两 lane 的边界与当前状态；详情由各 lane 产物/汇报承载。

## lane A（worker：文档漂移修复 + 形态收敛）

- 边界：`expected-paths.txt`（`docs/ownership.md`、`docs/capabilities.md`、`web-search/**`、`pi-project-rules/**`、3 个包的 package.json/CHANGELOG.md、`pi-plugins-ecosystem/{catalog.json,test/**}`、根 `package-lock.json`、`.pi/responsibility/registration.tsv`、`registry.tsv`、`tsconfig.json`、`scripts/plugin-review.mjs`）
- gate：`bash .pi/plans/layer-audit-20261219/gate.sh --lane a`
- 经裁定 A：lane a 已回填 5 包的 `pi-plugins-ecosystem/catalog.json` version 字段与 `registry.tsv` install 列 npm 版本号，并刷新根 `package-lock.json` 的 5 个 workspace 版本；registry summary/活跃列、`README.md`/`sessions.md`、发布由父会话（lane E）收口；不 commit/tag/publish
- 状态：待派

## lane B（researcher：L2 代码体量构成 + 发展史）

- 边界：只读全仓；唯一可写 `.pi/plans/layer-audit-20261219/evidence/l2-volume-report.md`
- gate：`bash .pi/plans/layer-audit-20261219/gate.sh --lane b`
- 状态：待派
