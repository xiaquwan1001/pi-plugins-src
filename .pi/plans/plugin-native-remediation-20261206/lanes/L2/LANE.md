# L2 — pi-review-chain：扩展 → file-backed workflow 脚本 + 原生 skill
## 改了什么
- 新增 `workflows/review-chain.js`（pi-subagents statement body）：读冻结 `args`，有界校验（未知字段/空 task/task>4000 字符/rounds∉{1,2}/reviewer∉{reviewer,oracle}/output>240 → throw）；语义不变（结构化 verdict → findings 拼进 worker task → rounds:2 再复核 → return 只含计数与路径；`output` 给了就 file-only）。用 promise 链 + 同步 helper（顶层 await 会使 gate 的 `new Function("runs","args",body)` 解析失败，嵌套 async 被 pi-subagents 拒绝）。
- 删 `extensions/pi-review-chain.ts`；`package.json` 0.2.0、去 `pi.extensions`、`files`→workflows、scripts 纯 node test、peerDeps 只留 pi-subagents。
- `test/review-chain.test.mjs` 重写（fs 读脚本 + `new Function` + 假 runs，9 组用例，无 pi 进程）；`scripts/e2e.sh` 改用已安装 pi-subagents + workflow 绝对路径；新建 skill `software-development/review-chain`；README/CHANGELOG 同步。
## gate 尾巴（gate.sh --lane L2）
```
  PASS  skill 指向 review-chain.js
  PASS  skill 说明 $HOME 展开（可移植）
  SKIP  真实 e2e（review→fix）：加 --full 跑
== 汇总：PASS 9 / FAIL 0 / SKIP 1 ==
```

## commit
`eb19c37997e0c52e924252c27d412b0c6f2e8214`（pi-review-chain 仓，工作树干净）

## 未决项
1. `--full` e2e 未跑：本仓无 `pi.extensions` 后，settings.json packages 仍含本仓 ⇒ 本机任何 `pi` 启动失败（`Cannot find module`）。L5 删该条目后跑 `ROUNDS=1 bash scripts/e2e.sh`（断言 verdict=fixed + `item?.price`）。已报告 supervisor。
2. 真机 `subagent({action:"validate", workflow:"<abs 路径>"})` 未跑（被 1 挡住）；若上游更严格限制「未 await 的 runs.run」，可改顶层 await（需放宽 gate 解析）。
3. gate 统计到「0 条 ok」：node spec reporter 不输出 `^ok ` 行（仍 PASS，只是计数不准）。

## L0 补充（2026-12-06）：真实 e2e 已跑
- 命令：`ROUNDS=1 bash scripts/e2e.sh`（settings 摘除 pi-review-chain 后，`pi -p` 正常启动）
- 结果：rc=0，5/5 PASS —— 父侧 `verdict=fixed / fixed=3`，worker 真把 `total()` 改成 null-safe，测试被补，reviewer 未改仓库
- 原始日志：`/tmp/L2-e2e.log`；后台任务 `bg-mxbb96or-1858`
- 说明：promise 链 + 顶层 `return runs.run(...)` 被 pi-subagents 运行时接受（不再需要改顶层 await）
