# lane C — 自研插件：`(pid, instance)` 写者身份（已落地，未发版）

状态：**代码 + 测试 + 门已绿**；`pi-hub` 只出提案（`hub-stage0.md`）。未 push 之外的动作见 §5。

## 1. 改了什么（`~/pi-plugins/pi-session-integrity`，commit `475fe52` + 版本/文档 commit）

| 文件 | 改动 | 锚点 |
|---|---|---|
| `src/paths.mjs` | `claimPath` 加实例后缀 `…-<pid>-<instance>.json`；新增 `claimInstance()`（规范化：`[A-Za-z0-9_.-]`，≤32）与 `sameInstance()`（两个旧口径 fail-open 回 pid） | `claimPath` / `claimInstance` / `sameInstance` |
| `src/claim.mjs` | claim 加 `instance` 字段；`claimAlive`/`pruneStaleClaims` 的 self 识别改 `(pid, instance)`；`readClaim`/`clearClaim` 无实例时退回「本 pid 心跳最新的那份」；`listClaims` 的 key 去掉 `-<pid>(-<instance>)?` | `writeClaim` / `readClaim` / `clearClaim` / `claimAlive` / `listClaims` |
| `src/owner.mjs` | 指针加 `instance`；`ownerAlive` 同 pid 同实例=自己、同 pid 异实例按心跳 TTL 判活；`ensureViewerPointer` 只在同实例时沿用 token/mode（旧指针不补字段）；`detectConflicts` 自排除改两维、`others` 带 `instance`、`describeOthers` 显示实例前缀 | 同名函数 |
| `src/guard.mjs` | `INSTANCE` 一次生成（`PI_SESSION_INTEGRITY_INSTANCE` → `PI_SESSION_INSTANCE` → `p<pid>-<8hex>`）；`writeClaim`/`tryClaimOwner`/`ensureViewerPointer`/`detectConflicts`/`pruneStaleClaims`/`clearClaim` 全传实例；`state()` 暴露 `instance` | `createGuard` 顶部 |
| `test/instance.test.mjs` | 新增 8 例（见 §2） | — |
| `CHANGELOG.md` / `README.md` / `package.json` / `registry.tsv` | 0.8.0 条目；README 新增「0.8.0：(pid, instance) 身份」节并把旧「未实现」边界改成现状 + 三条限制；版本 0.7.1 → 0.8.0 | — |

**没有改**：`core.mjs` 的导出面（`CORE_API_VERSION` 仍 = 3，见 §2 第 4 条）、`extensions/session-guard.ts`、
`src/commands.mjs`（CLI 保持「只看 pid」的兼容路径）。

## 2. 验收读数（`lane-C/gate-c.sh`，三态）

```
PASS  新用例 8/8（新代码）
PASS  阴性对照：旧代码（614ab24 = 0.7.1）上 4 个用例红（rc=1）
PASS  整套 70/0（>=70）            # 基线 62 + 新增 8
PASS  CORE_API_VERSION = 3（不升版）
PASS  typecheck 绿
PASS  扩展 import ok
PASS  pi-mailbox contract-check：SUMMARY pass=31 fail=0
SUMMARY pass=7 fail=0 skip=0
```

复跑：`bash .pi/plans/pi-runtime-reuse-20261215/lane-C/gate-c.sh`（rc 0/1/2 = 绿/红/无法判定）。

阴性对照怎么做的（第一版门在这里假绿过，记录）：不能 `git stash`（改动已提交 ⇒ stash 拿不到东西），
改成 `git archive HEAD~1 pi-session-integrity` 抽到临时目录、链**仓根** `node_modules`（workspaces 的
`pi-plugin-kit` 在根上，包目录自己的 `node_modules` 是空的），再把新测试放进去跑 —— 必须红。

## 3. 8 个用例（判据清单）

1. 同 pid 两实例的 claim 不互相覆盖（两个文件都在）——0.7.1 上同名覆盖；
2. **阴性对照**：同 pid 异实例写同一份文件 ⇒ `detectConflicts risk=true`、`others[0].instance=B`，双向对称 —— 0.7.1 上 `risk=false`；
3. 同实例不把自己算成别人（自己一份 claim ⇒ `risk=false`）；
4. 主人指针：同 pid 异实例抢不到（`owned-by-live-process`），同实例 `ensureViewerPointer` 刷新不换 token、不把 owner 降成 viewer；
5. 正向：同 pid 两实例各写**不同**文件 ⇒ 各自 owner；
6. 旧指针（无 `instance`）⇒ 按 pid 当自己；刷新时**不**擅自补 `instance` 字段；
7. 旧 claim（无 `instance`）⇒ 同 pid 不算冲突（升级瞬间不误报）；
8. 无实例的读路径（状态面板/CLI）能看见带实例后缀的 claim，`clearClaim` 也能删掉它。

## 4. 已知边界（写进 README 的版本）

- 宿主托管多会话时必须**每会话一个 `ResourceLoader`**（≈3 MB 边际）；复用同一个 loader 时扩展工厂只实例化一次
  （实测 `factoryStarts=2`），两个会话会共用一个 `sessionFile`/`token`。这条是 pi 的扩展缓存语义，不是本包能修的。
- 宿主若把 `PI_SESSION_INTEGRITY_INSTANCE` 设成**进程级常量**，同进程两个会话又退化成一个身份 —— 必须每会话不同值
  或不设（守卫自己生成）。
- `/proc` 写 fd 扫描按 pid 跳过自己 ⇒ 同 pid 异实例只能靠 claim 发现；不带本插件的同进程 writer 仍看不见。
- `readClaim`/`clearClaim` 的「无实例退回最新一份」在**同 pid 多会话**场景是启发式（按心跳时间挑），
  CLI 展示可能挑到另一个会话的 claim；判据面（`detectConflicts`）不受影响。

## 5. 待批（不擅自做）

- **npm 发布**：本地 0.7.1 从未发布（npm latest = 0.5.7），直接发 0.8.0 会把 0.6/0.7/0.8 三条语义一起推上公网。
  影响面：只有本机（settings 加载本地检出），发版是「对外承诺」而不是本机需要 —— 要发请明确点头。
- **hub 阶段 0**：见 `hub-stage0.md`（含 SSE touch 的必要性）；重启服务属生产动作，留给用户。
