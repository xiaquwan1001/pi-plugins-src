# REPORT · upstream-handoff（2026-12-08）

4 lane 全部完成，`gate.sh` 25 项检查 PASS。**本目录只含草案，未执行任何对外写操作。**

| lane | 结论（一句） | 产物 |
|---|---|---|
| A · wechat 上游 | 先发 issue 不发 PR：上游贡献指南要求大改动先讨论，近 90 天外部 PR 合并率 50%，0 open issue。9 项能力已分三批。 | `LANE-A.md` |
| B · fabric 上游 | 定位"半实现+显式排除"：`--no-session` 只对 explicit `pi` child；同型能力已给 `pi-durable`。先对齐方向，最小切片 4 步。上游 main 0.149.3 vs overlay 锁 0.139.0 → 包已对新版 no-op。 | `LANE-B.md` |
| C1 · 双语介绍 | 16 在售包 description **全英文单语**；首屏有英文段仅 4 个；`pi-web-search-local` keywords 为空。 | `LANE-C1.md` |
| C2 · 发布卫生 | 14 干净 / 2 需修：`pi-hub-server` 泄露真实 Tailscale Funnel 入口 + 真内网 IP（6 行）；`pi-sessions-index` 硬编码家目录（已退役）。 | `LANE-C2.md` |

## 待用户决定

1. A 的 issue 是否发布（`gh issue create` 草案在 LANE-A.md 结论段）。
2. B 的 `{N}`（0.139.0 实测 run 数）填真实值或删该分句；B 的 issue 是否发布。
3. `pi-hub-server` 6 行隐私占位化（本地 0.17.5 未发，发版需用户）。
4. `pi-fabric-resume` 是否立即 deprecate（文案见 LANE-B.md 结论段），或等上游 30 天回应。

## 已核实事实（父会话独立复核）

- `pi-nightly`：`time.unpublished = 2026-12-08T09:40:40.802Z`，覆盖 0.0.0-stage + 0.1.0。
- `pi-fabric-agent-echo` / `pi-fabric-hardening`：registry 404（用户网页删除）。
- 在售包 = **16**（`registry: maintainer:xuqianhui` total=16）。
- `pi-hub-server` tarball 复测：`tail7a2807` ×4、`192.168.42.97` ×2（6 行）。C2 原报"13 处"为出现次数口径，已以复测为准。

## 复跑

```bash
bash /home/xuqianhui/pi-plugins/.pi/plans/upstream-handoff/gate.sh
```
