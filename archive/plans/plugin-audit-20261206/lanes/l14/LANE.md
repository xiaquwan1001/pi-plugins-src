# l14 — pi-wechat-gateway 配置类失败不重启（REVIEW p2-5）
## 改了什么 / 为什么
- `systemd/pi-wechat-gateway.service` 加 `RestartPreventExitStatus=3 4`，`Restart=always` 保留给异常崩溃。
  单通道网关下无凭据（exit 3）/ vendor 探针缺符号（exit 4）在 always 时要空转约 11 次 × 10s 才进 failed：
  这 110s 全仓收不到微信、收益为零，只是把同一句原因刷进 journal。现在直接 failed 等人跑
  `pi-wechat-gateway login` / `npm install`；注释写清 3 = 没凭据/没配对、4 = 探针缺符号。
- 退出码与现状核对（**未改 main.ts**）：`run` 分支 `!cfg.token || !cfg.userId` ⇒ 3；`reportVendorProbe()` 失败 ⇒ 4。
## 用例（`test/crash.test.mjs`，5→7）
- 抽 `assertRestartPolicy(unit)`：要求 `Restart=always` + `StartLimitBurst=10` + `RestartPreventExitStatus=3 4`
  + 注释含「exit 3…凭据」「exit 4…探针」。
- 阴性（测试内构造 fixture）：删该行 ⇒ 红；`3 4` 改宽成 `3`（漏 4）⇒ 红；原文件必须过。
- 新增一致性用例：子进程 `run` 无凭据 ⇒ 必须 exit 3（否则 unit 认的数字与实际脱钩）。
## 改坏实测（均已还原）
- 删 unit 的 `RestartPreventExitStatus=3 4` ⇒ 2 红（policy + 阴性自检）；`main.ts` 的 3 改 1 ⇒ 一致性用例红。
## gate：`npm run validate` = 0（87 tests / check ok / import smoke ok）；`gate.sh --lane l14` = **0**（pass=3 fail=0）
## commit
`903c760 fix(l14): unit 加 RestartPreventExitStatus=3 4（无凭据/探针失败直接 failed，不空转重启 11 次）`（工作区干净）
## 未决项
- 只改仓内 unit，未 daemon-reload／未重装到 `~/.config/systemd/user`（禁动线上服务）；生效需人 `pi-wechat-gateway install`。
- `start` 仍先 `reset-failed`，人工复位路径不变；`login` 期间的 stop/start 与本改动无关。
