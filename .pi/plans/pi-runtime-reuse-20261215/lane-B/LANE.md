# lane B — 外部插件：子会话写保护缺口的代价 + 扩展体积（剔除实验订正）

状态：**量体完成（读数为主）**；B1 的开关实现由 worker 未完成（网关超时），本 lane 只交
「读数 + 设计 + 上游诉求草稿」，**没有改 `work/pi-subagents`**（它现在干净，可直接按 §3 施工）。

## 1. B1 — 前台子会话开 ambient extensions 的真实代价（`probe-ambient-child.mjs`）

背景：`work/pi-subagents/src/runs/shared/child-session.ts:576` 默认 `noExtensions: !launch.ambientExtensions`
⇒ 进程内子会话不装 `pi-session-integrity` ⇒ 子会话不写 claim/不占指针（上一轮实测 claim=0/owner=0）。
本批要量化「打开它」的代价，判断能不能把它做成默认。

探针：`node lane-B/probe-ambient-child.mjs off|on [children=3] [childCwd]`（同一进程先装 12 个扩展当父会话，
再起 N 个同形 loader+session 的「子会话」；PSS 取 `/proc/self/smaps_rollup`）。

| 场景 | 每子会话边际 PSS | 子会话启动 | 装载扩展数 |
|---|---|---|---|
| `off`（现状默认），同 cwd | **0–0.3 MB** | 4–8 ms | 0 |
| `on`，**同 cwd** | **0.2–1 MB** | 22–66 ms（首个子会话 66） | 12 |
| `on`，**子会话 cwd ≠ 父 cwd**（首个） | **+9.6 MB**（loader +11.5） | **5178 ms**（其中 bindExtensions 5042） | 12 |
| `on`，异 cwd 的第二个（同 cwd 复用） | 0 MB | 24 ms | 12 |

读数含义：
1. **同工作区**：打开 ambient extensions 几乎免费（≤1 MB、≤66 ms）⇒ 对「前台子代理 + 同工作区」可以放心 opt-in。
2. **跨工作区首个**：+9.6 MB 与 **~5 s**，来自 pi 的 cwd 单槽扩展缓存重编译（lane A 正在修）+ 12 个扩展的
   `session_start` 钩子（`sessionMs 5042`：`pi-auto`/mailbox 一类启动期扫描）。⇒ 即使 lane A 修了缓存，**5 s** 这条
   也在（它不在编译里，在 `session_start`），必须实测拆开；拆法：把 `bindExtensions` 里每个扩展的 `session_start`
   耗时打点（本探针已有 `loaderMs` / `sessionMs` 两段，缺 per-extension 拆解）。
3. 结论（设计）：**建议默认仍是 `off`**，加 `launch.ambientExtensions` 的显式开关（或按 cwd 命中缓存时自动 on）；
   理由不是内存，是「同进程里多份扩展实例的副作用（mailbox 名册、pi-auto 标记、guard 指针）语义未验」。
   叠上 lane C：开了之后身份已是 `(pid, instance)`，同 pid 第二写者能被看见（`test/instance.test.mjs`）。

## 2. B2 — 扩展体积：**顺序累计口径已被推翻**（`probes/ablate.mjs` 剔除实验）

| 去掉谁（其余 11 个全装） | 边际 PSS | ⇒ 该扩展的实际份额 |
|---|---|---|
| 不去（12 个基准） | 52.2 MB | — |
| `sudo` | 50.8 MB | **≈1.4 MB**（不是 17.4） |
| `pi-subagents` | 30.7 MB | **≈21.5 MB（41%）** |
| `pi-auto` | 52.4 MB | ≈0 |
| `pi-session-integrity` | 52.8 MB | ≈0 |
| `web-search` | 52.9 MB | ≈0 |

独立进程测（`probes/oneext.mjs`，每个扩展单独起进程）：sudo 23.3 / **pi-subagents 50.5** / pi-auto 11.0 /
session-guard 6.9 / web-search 7.1 MB —— 含一次性共享成本，**不可相加**（五个和 98.8 > 十二个一起 52.2）。

⇒ 要瘦身，目标只能是 **`pi-subagents`（≈21.5 MB/进程）**。下一步（需改 `work/pi-subagents`，未做）：
在 `index.ts` 里找出启动期就会拉进来的重依赖（`src/runs/**`、workflow script worker、inspector），
改成在工具/命令真正使用时 `await import(...)`；判据 = `probes/ablate.mjs` 的 `skip=pi-subagents` 与基准差
从 21.5 MB 降到 ≤5 MB，且 `subagent` 工具 / workflow / inspector 三条路径冒烟都通。

## 3. 给上游的诉求（`issue-pi-subagents-ambient.md`，英文草稿）

- 诉求 1（行为）：给 `ambientExtensions` 一个**可配置的默认**（同 cwd 命中缓存时自动 on，跨 cwd 时 off），
  理由：同 cwd 代价 ≤1 MB/≤66 ms（读数表），跨 cwd 首个 +9.6 MB / ~5 s。
- 诉求 2（可观测）：子会话 loader 加 `noExtensions` 的**显式布尔**（现状是 `!ambientExtensions` 的隐式结果，
  下游看不出「到底装没装」）。
- 诉求 3（可选）：把 extension 的启动耗时暴露成 `launch.onExtensionTiming?.(path, ms)`，方便把 5 s 拆开。

## 4. 复跑

```bash
cd ~/pi-plugins/.pi/plans/pi-runtime-reuse-20261215
node lane-B/probe-ambient-child.mjs off 3
node lane-B/probe-ambient-child.mjs on 3
node lane-B/probe-ambient-child.mjs on 2 /home/xuqianhui/pi-hub-suite
for s in "" sudo pi-subagents pi-auto; do node probes/ablate.mjs "$s"; done
for p in .pi/agent/npm/node_modules/@pi-archimedes/sudo/src/index.ts .pi/agent/git/github.com/nicobailon/pi-subagents/index.ts; do node probes/oneext.mjs "$p"; done
```

## 5. 未做 / 未验证（诚实）

- B1 的开关实现与测试：**未做**（worker 因网关超时失败）；`work/pi-subagents` 工作区仍干净。
- 5 s 的构成：只知在 `bindExtensions` 的 `session_start` 阶段（5042 ms），**未**按扩展拆解。
- `on` 模式下扩展副作用（mailbox 名册/pi-auto 标记）是否会与父会话抢资源：**未验证**。

---

## B1 已落地（父会话接手完成，2026-12-14）：本地 commit `06c5c6c6`

Worker 因网关超时失败，父会话按 §3 的诉求把**最小 opt-in 开关**做了（仍**不 push**）：

| 文件 | 改动 |
|---|---|
| `src/runs/shared/child-launch.ts` | `ambientExtensions = (input.host === "runner" \|\| foregroundAmbientOptIn) && !toolPlan.disableAmbientExtensions`；`foregroundAmbientOptIn` 读 `PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS`（`1`/`true`/`on`，逐次 launch 现读） |
| `test/unit/child-tool-plan.test.ts` | 新增 describe「foreground ambient extensions opt-in」：默认 off、`1`/`true` 开、`0` 关、runner 不变、显式 `extensions` 与 `denyExtensions` 仍然赢 |
| `docs/configuration.md` | 新增该环境变量条目（含实测代价：同工作区 ≤1 MB / 20–70 ms；未缓存工作区首个 ≈+10 MB / ≈5 s） |

门：`lane-B/gate-b.sh` → **SUMMARY pass=9 fail=0**（rc=0）；阴性对照：旧代码（`28279088`）上 1 个用例红。
整仓 `npm run test:unit`：**4586 tests / 4566 pass / 4 fail**，这 4 个在**未改的 base** 上也同样失败
（两例是 git 输出被中文本地化、两例是 package-agent 夹具）⇒ 本改动引入 0 个新失败。`tsc --noEmit` 绿。

仍未做（留给下一批）：B2 的 `pi-subagents` 懒加载**实现**（本 lane 只给了 21.5 MB 的剔除实验读数与目标判据）；
`on` 模式下 12 个扩展的 `session_start` 副作用（mailbox 名册/pi-auto 标记）与父会话并发时的行为**未验证**。
