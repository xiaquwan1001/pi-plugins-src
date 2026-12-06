# 已装插件复检：隐式功能依赖 / 可拆分点 / 清单格式（2026-12-06）

范围：settings.json 实际加载的 9 个本地包 + `pi-archimedes`（fork，源码维护）。
方法：逐个读 `package.json` 的 `pi` 清单与 `files`/`deps`/`peerDeps`；跨包 grep 源码里的协议引用；`npm test` 全部实跑；`npm pack --dry-run` 核对真实发布面。所有数字可指回命令或 file:line。

## 0. 结论（数字）

- 测试 8/8 绿（`npm test` rc=0；write-guard 走 vitest，同样 rc=0）。上一份审计里 `pi-mailbox` 的跨包契约用例已修好，当前不是红的。
- **隐式功能依赖 7 条，只有 1 条有声明**（`pi-session-lock` → `pi-session-follow`），其余 6 条靠注释和人工纪律。
- 其中 **4 条都指向 `pi-mailbox`**：它事实上是「基线设施」，不是可选插件，但没有任何包把它写进 deps。
- 同一份 mailbox 文件协议有 **5 份独立实现**（TS×3 + Python + JS），只有 1 份在写 `contractVersion`。
- 清单格式不符 6 项（其中 2 项会让单独安装/升级的行为与本地不一致）。

## 1. 隐式功能依赖

### 1.1 指向 pi-mailbox（4 条，全部无声明）

| 消费方 | 依赖载体 | 失效表现 |
|---|---|---|
| **pi-auto** | bash 侧 `lib.sh:627` 调 `$HOME/.pi/agent/bin/mailbox-send`；扩展侧 `src/state.ts:383-410` 直接写 `inbox/<pid>/` | bash 侧缺件会 `pi_alert ALERT`（`lib.sh:628`）；**扩展侧无检测**——文件写进去没人注入，表现为「轻推静默丢失」 |
| **pi-session-follow** | `lib/mailbox.js:27 mailboxRoot()`、`:34 readPresence()`、`:99-113` 写 inbox | 跟随窗口输入只拿到 `{ok:false, reason:"pid 没有 mailbox 名册"}`，UI 只是一条 warn，用户以为发出去了 |
| **pi-session-lock** | `extensions/session-lock.ts:58-60` import `pi-session-follow/mailbox` 的 `sendToMailbox`，`:295-317` 拦下输入转发 | 只读跟随态输入全部丢失（同一个 reason 路径） |
| **pi-wechat-gateway** | `src/mailbox.ts:1-8` 复用 presence 名册 + inbox；`src/config.ts:49-58` 自己实现 `mailboxRoot()` | 没有 pi-mailbox 时网关照常收微信消息，但**没有任何会话能被投递**，消息落 pending 无人消费 |

共同点：`pi-mailbox` 的「文件协议」是跨进程接口，不是 import 面，所以依赖在 package.json 里根本表达不出来。协议真源是 `pi-mailbox/contract.md`（contractVersion: 1）。

### 1.2 其他 3 条

| 依赖 | 载体 | 说明 |
|---|---|---|
| **pi-auto → pi-agent-handoff** | `extensions/pi-auto.ts:195-199` 用正则读 `~/.pi/agent/settings.json` 判断「handoff 装没装」 | 依赖的是**安装字符串**（`/pi-agent-handoff/`）。改成 `npm:pi-agent-handoff` 或换目录名就误判为「没装」，auto 模式静默降级成 remind |
| **pi-agent-handoff → pi-subagents** | `extensions/pi-agent-handoff.ts:44` `AGENT_DIR/npm/node_modules/pi-subagents/bundle`；`bin/pi-agent-handoff-patch:155` 改其 bundle | 无声明；`pi install`/升级会覆盖补丁（脚本自己写了这句），只在启动时 `subagentPatchState()` warn。这是**改别人安装物**的耦合，最脆 |
| **pi-hub（仓外）→ pi-session-lock** | `~/pi-hub-suite/pi-hub/src/session-lock.mjs` 直接引 `pi-session-lock/core.mjs`（靠 `exports: {".":"./core.mjs"}`） | 反向依赖：session-lock 改 core 会静默破坏 pi-hub，两边都没有版本校验 |

### 1.3 协议实现的重复（依赖的另一种形态）

`mailboxRoot()` 的 env 优先级链（`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`）存在 5 份：
`pi-mailbox/index.ts`、`pi-mailbox/bin/mailbox-send:46`、`pi-auto/src/state.ts:388`、`pi-session-follow/lib/mailbox.js:27`、`pi-wechat-gateway/src/config.ts:54`。

同类常量：`PRESENCE_STALE_MS = 90_000` 出现 3 处（mailbox/follow/wechat）；inbox TTL 三处不同（wechat 12h、follow 1h、auto 1h）——**目前是有意的语义差异，但没有任何机器判据把它们锁住**。

`pi-mailbox` 只在扩展里读写 presence 时写 `contractVersion`；4 个写方都不写。读方 `index.ts:291-294` 对缺失只记 note、不报错，所以协议漂移只能是「事后发现」。

## 2. 可拆分点（按收益排序）

| 包 | 体量 | 建议 |
|---|---|---|
| **pi-auto** | 4759 行：`lib.sh` 898 + `pi-auto` 686 + `pi-auto-daemon` 46 + `extensions/pi-auto.ts` 1601 + `src/state.ts` 1302 | 已经做过一半（state 层 12-05 拆出、bash↔TS 有 `test/parity.test.mjs` 逐字对拍）。**剩下真正该拆的是两半**：① 扩展（5 个 auto_* 工具，纯会话面）② 宿主 daemon/CLI（tmux/systemd/launcher）。现在它们靠「同一个 package 版本号 + 同源对拍」绑在一起，任一改动都要一起发版 |
| **pi-auto 兼容 shim** | `pi-orch`/`pi-run`/`pi-ctl`/`pi-ops`/`nudge.sh`/`run.sh`/`residual.sh` 共 ~194 行 | 全部只是 `exec pi-auto`。既不在 `files` 里也无测试，README 还要专门解释「唯一公开 CLI 是 pi-auto」。建议移 `archive/` 或删，只留一条迁移说明 |
| **pi-mailbox 协议** | 读方 663 + 写方 5 份 | 抽 `pi-mailbox-protocol`（root 解析、presence schema、inbox 命名、payload 校验、TTL 常量）。读方和 4 个写方都依赖它，`contractVersion` 只在里面维护 → 协议漂移从「事后」变「编译期」 |
| **pi-session-lock** | 1422 行：`core.mjs` 510 + `extensions/session-lock.ts` 853 + `lib/fork.mjs` 59 | `fork.mjs`（fork+重放，可选功能）+ `core.mjs`（被 pi-hub 共用）与扩展面职责不同。`core.mjs` 已经通过 `exports` 对外，等于事实上的公共库，建议单独发版（否则 pi-hub 跟着 session-lock 的 UI 版本走） |
| **web-search** | 2170 行 + `bin/browserfetch.mjs` 346 | 三个 tool + 6 provider + Firefox 渲染兜底塞在一个包。`browserfetch.mjs` 已是独立可执行件但未声明为 bin。拆分收益小（同一工具面），可先只补 bin 声明 |

不建议拆：`pi-context-readout`(290)、`pi-file-write-guard`(1203，已是分层)、`pi-session-follow`（刚从 lock 拆出来，边界正确）。

## 3. 清单/格式不符合 pi 包约定的地方

依据 `pi-coding-agent/docs/packages.md`（`pi` 清单、host-provided peerDependencies 约定、`files` 发布面）。

| # | 包 | 问题 | 影响 |
|---|---|---|---|
| 1 | **pi-wechat-gateway** | 没有 `pi` 清单、没有 `pi-package` 关键字，`bin` 指向 `src/main.ts`（依赖 Node 类型剥离跑 TS），深引第三方 `@tencent-weixin/openclaw-weixin/dist/**` | 它本质是 systemd 常驻服务，不是插件。以 npm 包发布属于借用包装机制；`bin` 走 TS 也要求 Node≥22.18 |
| 2 | **pi-archimedes（仓库根）** | `private: true` 的 monorepo 根写了 `pi.extensions: ["meta/src/index.ts"]`，无 `version` | 这份根清单永远不会被加载（实际装的是 `npm:@pi-archimedes/sudo`），只是让「这个仓是不是可安装包」产生歧义 |
| 3 | **pi-session-follow** | 值导入 `SessionManager`(@earendil-works/pi-coding-agent) 与 `pi-tui`，但 `peerDependenciesMeta` 两个都标 `optional: true` | 声明允许缺，实际缺了直接崩。要么改必选，要么延迟到运行时 require 并降级 |
| 4 | **pi-session-lock** | 同 #3：optional peer + 值导入 `SessionManager`/`pi-tui`；且缺 `pi-package` 关键字 | 同上 |
| 5 | **web-search** | `peerDependenciesMeta` 把 `@earendil-works/pi-ai` 标 optional，但 `index.ts:16` `import { StringEnum }` 是值导入；`bin/websearch.mjs` 权限 664（另两个包 775）；无 `pi-package` 关键字 | 前两项是「声明与事实不符」，装到没有 pi-ai 的环境会崩 |
| 6 | **pi-agent-handoff** | `peerDependencies` 没写 `@earendil-works/pi-coding-agent`，但目录里有物理 `node_modules/@earendil-works/*` 7 个包 | docs 明确警告物理副本会绕过 module mapping；这里只是本地包（无 COPY），且只有 type 导入，所以当前无害，但属于「不该出现的副本」 |

补充（文档/生成物漂移，不算清单格式）：

- `registry.tsv` 里 `pi-session-lock` 的 install 列还写 `CLI: ~/.pi/agent/extensions/session-lock.ts (软链本目录)`，实际已在 `settings.json` 的 `packages` 里，且该软链已不存在。后果：`pi-plugins doctor` 的「安装接线」只检查了 7 个包，漏掉 session-lock；生成的 README 自研表也写错安装方式。
- `registry.tsv` 里 `pi-auto` 写 npm `0.11.4`，仓内 `package.json` 是 `0.11.5`，tag 停在 `v0.11.4`（版本/tag/发布三者不一致）。
- `pi-auto` 的 `files` 含 `test/`，但不含 `projects.conf`（`lib.sh:25` 默认读它）。npm 安装后走的是「plan.json 缺失 → 建默认 plan」路径，所以不炸，但迁移来源在发布件里缺失。

## 4. 已核实干净（避免误判）

- 所有注册工具的 `parameters` 都是 TypeBox；`pi.*`/`ctx.*` 只用了 1.8.0 公开类型，无 `dist/**` 深引（wechat 的第三方 vendor 除外，已锁 2.24.10 并有启动探针）。
- 唯一写在 `dependencies` 里的 pi 插件依赖是 `pi-session-lock → pi-session-follow`，且有本地 `node_modules` 软链，方向正确。
- `pi-auto` 的「bash 一份 + TS 一份」不是失控重复：有 `test/parity.test.mjs` 逐字对拍（slug / 工单指纹 / 今日补充 hash / 状态根）。
- 9 个包的 `pi.extensions` 路径全部存在；`npm pack` 的 24 个文件里扩展入口与 `src/state.ts` 都在。

## 5. 建议处置顺序

1. **先把 4 条 → pi-mailbox 的依赖显式化**：至少在各包 README/SCOPE 写清「硬依赖 pi-mailbox 扩展已加载」，并在运行时检测名册目录（缺就一次 warn，不要静默）。成本低，消除当前最隐蔽的失效。
2. **抽 `pi-mailbox-protocol`**，把 5 份 `mailboxRoot()` 与 90s/12h 常量收成一份，写方也写 `contractVersion`。
3. **修 3 处清单不符**（#3/#4/#5 的 optional peer；wechat/archimedes 的 `pi` 清单歧义）。
4. **pi-auto 拆两半**（扩展 / daemon），shim 移 archive；顺手修 registry 的 install 列与 npm 版本。
5. `session-lock/core.mjs` 单独发版，给 pi-hub 一个稳定接口。
