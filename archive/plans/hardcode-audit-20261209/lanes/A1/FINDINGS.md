# A1 FINDINGS —— 12 个 workspace 源码面的硬编码 / 本机数据（第 8 轮，2026-12-09）

只读审计。扫描面 = `git ls-files` 枚举的 12 个包目录内全部跟踪文件（248 个）：`src/*`、`index.ts`、`extensions/`、
`scripts/`（包内无此目录）、`bin/`、`systemd/`、`skills/`、`docs/`、`test/`、包内 `README*/CHANGELOG/LICENSE/package.json`、
`.gitlab-ci.yml`。**不含** `node_modules`、根 `README.md`/`registry.tsv`/`sessions.md`、`.pi/plans`、`archive`（A2/A3 的面）。

复现基线（下面所有条目都是在这份文件集上 grep 出来的）：

```bash
cd /home/xuqianhui/pi-plugins
git ls-files pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto \
  pi-undo web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server > /tmp/a1_files.txt   # 248 个
grep -rn "xuqianhui\|/home/" $(cat /tmp/a1_files.txt)          # H1/H2
grep -rni "PI_HUB\|pi-hub" $(cat /tmp/a1_files.txt)            # H4
grep -rnE '~/[A-Za-z0-9_.-]' $(cat /tmp/a1_files.txt)          # H1/H4 家目录形态
grep -rnoE '\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' $(cat /tmp/a1_files.txt)   # H3（非 localhost 命中 0）
grep -rnoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' $(cat /tmp/a1_files.txt) | grep -v example   # H2
```

**关键补充手段（本轮主要发现来源）**：12 个包里有 6 张 `docs/demo.png` 是**真终端截图**，文字是渲染成像素的，
`grep -I`（二进制跳过）与 `prepublish-scan.mjs`（只扫 tarball 文本、且 `files` 都不含 `docs/`）都扫不到它们。
本轮逐张人读，命中率 4/6。复现：直接看 `/tmp/a1-snap`（我按 `bash scripts/export-public-snapshot.sh /tmp/a1-snap`
真跑了一次，259 文件、闸门 rc=0 —— **即当前扫描闸门对下面 A1-01～A1-05 全部放行**）。

---

## 一页数字

| 项 | 读数 |
|---|---|
| 条目总数 | **19**（P1 **3** / P2 **7** / P3 **9**） |
| 按 H 类（主分类，含跨类重复计入） | H1 家目录/绝对路径 **4** · H2 个人标识 **1** · H3 主机/网络/设备 **6** · H4 本机私活耦合 **6** · 内部流程泄漏（PLAN 未列类）**1** |
| 契约 vs 偶然 vs 纯本机数据 | **契约（保留但登记）3 处局部**（`PI_HUB_BOOT`+`.pi/boot/*`、`PI_HUB_UPLOAD_DIR` 变量名、`PI_WECHAT_HUB_SLUG` 变量名）· **偶然依赖 11 条**（应参数化/改文案） · **纯本机数据 5 条**（应删/重渲染） |
| 影响面分布 | 公开快照 **12** · npm tarball **0**（`files` 字段全部不含 `docs/`、`test/`、`.gitlab-ci.yml`；已用 `npm pack --dry-run --json` 逐包核过） · 仅内部文档 **3** · 测试 fixture **1**（但随快照公开） |
| `/home/<real user>` 文本命中 | **3 处，全在 `.png` 里**（文本文件命中 0：仅 `pi-file-write-guard/test/glob.test.ts` 的 `/home/u` 占位符 + `pi-wechat-gateway/README.md:106` 的 `/home/<you>`） |
| 非 localhost IPv4 / 手机号 / wxid / 真实 UUID | **0 / 0 / 0 / 0**（`pi-mailbox/test/presence.test.mjs:273` 的 `17000000000`、测试里 `01234567-89ab-…` 等均为明显假值，见 NOT-A-FINDING） |
| 第 7 轮已修项的残留 | 2 处「修了一半」：A1-11（`~/.pi/boot-agents/*.sh` 路径删了、**名字还在**）、A1-12（注释仍引用已删跨包符号） |

---

## 表格

| id | 严重度 | 类别 | 文件:行 | 现状（原文 ≤1 行） | 建议 | 影响面 |
|---|---|---|---|---|---|---|
| **A1-01** | **P1** | H1 | `pi-file-write-guard/docs/demo.png`（图内中段） | `[write-guard] warn-only bash_mutation: … (redirect: > /home/xuqianhui/.cache/pi-tmp/write-guard-ypfaba/out.txt)` | 用 `HOME=/tmp/demo` 重跑那组用例重截图；或把该行文本改成 `<tmp>/…` 后再截。根治见 A1-05 的规则建议 | 公开快照（GitHub `pi-plugins-src`）；不在 tarball |
| **A1-02** | **P1** | H1 | `web-search/docs/demo.png`（图内末两行） | `env file: /home/xuqianhui/.pi/agent/web-search.env` / `json: /home/xuqianhui/.pi/agent/web-search.json` | 同上：临时 `HOME` 重截，或改成 `<agent dir>/web-search.env` 再截 | 公开快照 |
| **A1-03** | **P1** | H1 + H4 | `pi-mailbox/docs/demo.png`（图内第 4–5 行） | `为什么需要它：tmux 托管会话（boot-*）走 '~/.pi/boot-agents/nudge.sh' 的 send-keys；… （配合 ~/pi-plugins/pi-mailbox，走 settings.packages 装载）` | 重截：`~/pi-plugins/pi-mailbox` → 用包名 `pi-mailbox`；`~/.pi/boot-agents/nudge.sh` → 「外部 nudge 脚本」。**注意这张图正是 A1-11 那批「删了一半」文案的旧快照**，改完文案必须同步重截 | 公开快照 |
| **A1-04** | P2 | H4 + H3 | `context-meter/docs/demo.png`（图内第 4–6 行、底栏） | `@agentoon/pi-extension-manager, @inobit/pi-undo:src, better-custom-provider, firefox-browser-prompt, inspector.js, … session-lock.ts, sudo-ttl.ts …` / 底栏 `(custom.ustc-pool) ustc-dsf` | 重截前先切到一个只装本包的最小 `PI_CODING_AGENT_DIR`（Extensions 段就只剩本包）；底栏 provider 段改 `<provider>` 或换匿名 provider。判据：重截后图内不得出现未发布的第三方扩展名与私有 pool 名 | 公开快照 |
| **A1-05** | P2 | H4 + H3 | `pi-agent-handoff/docs/demo.png`（图内第 1–2 行、底栏） | 同一份扩展清单 + `(custom.ustc-pool) ustc-dsf`；`/tmp/pi-demo`（后者可留） | 同 A1-04。**根治：给快照闸门加「PNG 白名单 + 手工复核卡」**（见下「需 mailbox 沟通」之外的规则缺口） | 公开快照 |
| **A1-06** | P2 | H2 | `pi-wechat-gateway/test/state.test.mjs:13-17` | `// 2026-12-04 实测的两条 buf（base64 解出来带 bot 账号）` · `const OLD_BOT = "54135d3093a4@im.bot";` · `const NEW_BOT = "12653dfa9556@im.bot";` | 注释自己写明是**线上抓的两条真 buf**：两条 `getUpdates` 游标 + 两个真实 bot accountId + 一段真 message-id 摘要。改成同结构假值（保留 proto 形状、账号换 `deadbeef0001`），用例判据不变（`botOfCursor` 只认 12 hex 前缀） | 公开快照（`files` 不含 `test/`，故不进 npm） |
| **A1-07** | P2 | H3 | `pi-file-write-guard/.gitlab-ci.yml:3,8` | `# Runs on the local USTC shell runner: its default PATH has node but no npm …` · `- export PATH="${HOME}/.local/share/pi-node/current/bin:${PATH}"` | 整文件删（根 `.github/workflows/ci.yml:68` 已用 `{ pkg: pi-file-write-guard, cmd: check }` 覆盖同一 job；仓内无任何其它引用：`grep -rn gitlab $(git ls-files)` 只命中它自己）。若确要留 GitLab 面，把 runner 改成 `tags: [...]` 并去掉 `$HOME/.local/share/pi-node` 路径假设 | 公开快照；不在 tarball |
| **A1-08** | P2 | H4（契约/偶然混合） | `pi-mailbox/src/attachments.ts:44`（+ `contract.md:123`、`attachments.ts:6-7,42`） | `const raw = env.PI_HUB_UPLOAD_DIR?.trim() \|\| path.join(os.homedir(), ".cache", "pi-hub", "uploads");` | **变量名 `PI_HUB_UPLOAD_DIR` = 契约**（写进 `contract.md` §2 的白名单根，pi-hub 侧是唯一生产者，改名要两边同批）→ 保留但登记进契约表。**`~/.cache/pi-hub/uploads` 这个默认值 = 偶然依赖**：pi-mailbox 的默认行为在没有任何环境变量时**指向另一个私有项目的缓存目录**，产品语义里凭空多出一条对 pi-hub 的隐式依赖。建议默认改成 `<agentDir>/uploads`（本包自己的根），`PI_HUB_UPLOAD_DIR` 仍优先生效 ⇒ 老部署零回归、新机器不再"恰好"依赖 pi-hub | 公开快照 + tarball（`src/` 在 `files` 里） |
| **A1-09** | P2 | H4（契约/偶然混合） | `pi-auto/README.md:8`（+ `:52,:56,:62`；`extensions/pi-auto.ts:8-9`；`src/units/boot/index.ts:2,6,8,77-80`） | `（会话清单 boot-sessions.json，配 ~/.config/systemd/user/pi-hub-boot.{service,timer}）。` | 拆两半：`PI_HUB_BOOT=1` + `.pi/boot/INBOX.md` / `.pi/boot/pointers` + 失败分支 `PI_HUB=1`/`no-boot-flag` **= 契约**（pi-auto 是消费方，跨项目稳定接口，须保留并登记）；`~/.config/systemd/user/pi-hub-boot.{service,timer}` 与 `boot-sessions.json` **= 偶然**（pi-hub 自己的部署细节，pi-auto 从不读它们）→ 改成「由启动方（如 `pi-hub boot`）自行配置定时器」 | 公开快照 + tarball（README 在 `files` 里） |
| **A1-10** | P2 | H4（契约/偶然混合） | `pi-wechat-gateway/src/config.ts:124` + `src/router.ts:80,89` + `README.md:134,249,279` | `hubSlug: envStr("PI_WECHAT_HUB_SLUG", "hub"),` · `return { slug: ctx.hubSlug ?? "hub", reason: "hub", … }` | 环境变量名可留（配置面），但**默认值 `"hub"` = 偶然**：无主消息的兜底路由桶直接叫另一个项目名，是本机项目名泄漏进产品语义。建议默认改 `"inbox"` / `"default"`（或用 mailbox 根名），并登记为不兼容默认值变更（写 CHANGELOG `Changed`）。README:279 的 `等 P2b 建一个专属会话` 是内部计划相位号，一并删 | 公开快照 + tarball |
| **A1-11** | P3 | H4（第 7 轮「修了一半」） | `pi-mailbox/contract.md:34,149` · `index.ts:24` · `bin/mailbox-send:14,55,265` · `README.md:33` | `\| 写（外部） \| 任意脚本（boot-agents、watchdog、手工 nudge） \| 同上优先级的目录 \|` · `（那些会话走 nudge.sh 的 tmux 通道，避免同一句话投递两次）` | 上一轮只删了 `~/.pi/boot-agents/*.sh` 的**路径**（见 `CHANGELOG.md:12`），**项目名 `boot-agents` / 脚本名 `nudge.sh` 全留着**。契约字段 `boot`/`bootSession` 该留，但写方示例应中性化为「外部脚本（托管会话的启动器 / watchdog / 手工 nudge）」，`nudge.sh` → 「启动器自己的 tmux 通道」（`bin/mailbox-send:265` 那句是用户可见 stderr，优先级最高） | 公开快照 + tarball（`bin/`、`contract.md` 在 `files` 里） |
| **A1-12** | P3 | H4（死引用）+ 跨包契约可疑 | `pi-agent-handoff/src/config.ts:85-92`（+ `CHANGELOG.md:160-161`；消费点 `extensions/pi-agent-handoff.ts:185`） | `* The boot markers pi-auto's runner injects; same source as pi-auto/src/contract/paths.ts:isBootSession.` · `const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;` | 三个问题叠在一处：① 注释里的仓内路径 `pi-auto/src/contract/paths.ts` **不存在**（现只有 `pi-auto/src/contract.ts` 与 `pi-auto/src/kit/paths.ts`，且两者都无 `isBootSession`——`grep -rn isBootSession pi-auto/` 为空）；② 这 4 个 env 在**本仓与 pi-hub 都无生产者**（前轮 `plugin-cooperation-audit-20261209` F-03 已判「零生产者」，本轮未复核 pi-hub 侧，属引用前轮证据）；③ `PI_RUN_DIR`/`PI_GUARD_DIR` 是 0.x 退役工具的旧名。建议：注释改成陈述本包判据（别再指路假符号），并把「这 4 个 env 是**读侧兼容契约**、无生产者」写进 `pi-mailbox/contract.md` 的 boot 段或本包 README 边界段 | 公开快照 + tarball |
| **A1-13** | P3 | H1 + H3 | `pi-reload-queue/README.md:36-44` | `已核对本机 pi 1.8.0（~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent，与仓内 node_modules 同版本）` | 把「本机安装布局」换成宿主版本口径：`已核对 pi 1.8.0（与仓内 node_modules 同版本）`；紧随其后的 `dist/…:2836 / 2885 / 5614 / 3138` 行号属**版本绑定事实**，保留但加一句「行号对应 1.8.0，换版本需重核」 | 公开快照 + tarball（README 在 `files` 里） |
| **A1-14** | P3 | H3 | `context-meter/README.md:85`（+ `:11`） | `（~/.pi/agent/models.json 里 provider 声明的 model.contextWindow；本机池 dsf/dsf2/glm 声明 1,000,000、qwen 262,144）` | 私有 pool 名（`dsf`/`dsf2`/`glm`，与 A1-04/05 截图里的 `custom.ustc-pool`/`ustc-dsf` 同源）**从公开 README 删掉**，改「以你自己 provider 的 `contextWindow` 为准，例如 262,144 / 1,000,000 两种量级」。同时 `:11` 的「本机实测出现过…实际只用了 10%（另有多例自称 1%、实际 17–27%）」改成不依赖本机样本的表述 | 公开快照 + tarball |
| **A1-15** | P3 | H3 | `pi-session-integrity/README.md:30,41`（+ `CHANGELOG.md:97,104,126`） | `是「给每个会话留一份只增不减的影子副本」（session-history/，本机 4533 个会话 / 2.3 GB），` · `pi-session-integrity legacy           # 只读盘点（本机实测：4561 个目录 / 2.3 GB）` | 「本机会话库规模」是用户私有数据（会话条数 + 磁盘占用）。README 是公开面建议删数（两处数字还互不一致：4533 vs 4561 vs CHANGELOG 的 4564），改「数千个会话 / GB 级」；CHANGELOG 里的历史实测数字可留（变更留痕），但别在 README 复述 | 公开快照 + tarball（README） |
| **A1-16** | P3 | H3 | `pi-auto/src/policy/error-class.ts:37` | `// litellm 的异常类名（本机网关就是 litellm；只列可重试的那几个，BadRequest/Auth 不在此列）` | 括号里那半句删掉（`litellm` 正则本身是公开网关的正常适配）：`// litellm 的异常类名（只列可重试的那几个…）` | 公开快照 + tarball |
| **A1-17** | P3 | H3 | `pi-auto/extensions/pi-auto.ts:108` · `test/pi-auto.test.mjs:1174` · `src/units/session/settle.ts:34` | `（本机 947 → 940 死）` · `须大于第三方 session-switch 的 promptTimeoutMs（本机 5000）` | 三处都是「本机实测数」当注释证据：改成「实测样本」而不带具体数（`947 → 940` 是本机名册快照），或保留一处并在 README 的「常量来源」表登记。`settle.ts:34` 的 `5000` 只是引用第三方默认，改成「第三方默认 5 s 量级」即可 | 公开快照 + tarball |
| **A1-18** | P3 | H3 | `pi-mailbox/src/gc.ts:25`（+ `CHANGELOG.md:219`）· `pi-session-integrity/CHANGELOG.md:97,104` | `按「一个心跳量级」早删，不必陪死件的 1 天保留期一起攒（实测 309 个目录 / 0 文件）。` | `gc.ts` 是产品源码，注释里的本机实测计数（309 个空目录 / 576 个死目录 / 5.4 MB / 2.26 GB）只保留**结论**、删计数（计数是观察证据，属 CHANGELOG 面）。CHANGELOG 的计数可留 | 快照 + tarball（`src/`） |
| **A1-19** | P3 | 内部流程泄漏（PLAN 未列类，登记备用） | `context-meter/README.md:19` · `pi-wechat-gateway/README.md:279` · 另有 ~20 处源码注释 `（审计 §x.y）` / `（第 7 轮决策 7）` | `2026-12-08 审计 §1.3：本包曾经在 40/60/80% 各自动注入一条提示，…` · `hub 会话（无主消息落到 hub slug，等 P2b 建一个专属会话）；` | 源码/测试注释里的「审计 §x.y」「第 N 轮决策」是**本仓私有计划目录**（`.pi/plans`，不在快照里）的指针，公开读者无法解析。建议：README 面一律删（只剩 2 处），源码注释可留但统一成「见 CHANGELOG <版本>」——不建议本轮动（收益低、touch 面大） | 公开快照；README 两处在 tarball |

---

## NOT-A-FINDING（疑似但合法 —— 下一轮别再报）

| 项 | 为什么不是 finding |
|---|---|
| `pi-file-write-guard/LICENSE:3` `Copyright (c) 2026 xuqianhui` | PLAN 白名单（LICENSE 署名刻意公开）。**但登记一条一致性 nit**：其余 11 包的 LICENSE 是 `Qianhui Xu`、`pi-file-write-guard/package.json` 甚至没有 `author` 字段（其余 11 包都有）。这是**元数据不一致**、不是硬编码，归 A4。 |
| `~/.pi/agent/**`（≈60 处，README/contract/源码默认值） | 通用布局默认根（`pi-plugin-kit` 的 `agentDir()` = `PI_CODING_AGENT_DIR` ‖ `<home>/.pi/agent`），跟本机用户名无关；`prepublish-scan.mjs` 已把它定为 **advisory** 级。属「可论证保留」。 |
| `~/.config/systemd/user/pi-wechat-gateway.service`、`pi-auto-morning.{service,timer}`、`%h/.pi/wechat`、`%h/myproj`、`~/myproj`、`~/mbox`、`~/some/repo`、`/home/u`、`/home/me`、`/home/<you>`、`<home>`、`<agent dir>` | 占位符 / XDG 通用路径 / 测试假值。`~/myproj`（`pi-auto/docs/schedules.md:9,11,16,33`）是泛化占位名，不是私有项目名。 |
| `pi-wechat-gateway/systemd/pi-wechat-gateway.service`（全文） | **本轮最干净的一处**：`@NODE@`/`@PKG_ROOT@`/`@BIN@` 占位符 + `%h`，代理口写成 `<端口>`，且 `unit-render.test.mjs:40,56` 有阴性控制（渲染结果不许含 `7890`/`/home/`）。可作其它模板的范式。 |
| `pi-wechat-gateway/src/config.ts:100` / `gateway.ts:95` / `main.ts:418` 的 `~/.pi/agent/wechat-assistant/credentials.json` | `pi-wechat-assistant-plus` 是**已发布的公开上游插件**（README:219 公开写 `npm:pi-wechat-assistant-plus`），该路径是它的迁移来源、不是本机私货。 |
| `pi-agent-handoff/src/switch-bridge.ts:38-43` 的 `7db673d4` / `nicobailon/pi-subagents#3383` | 公开上游仓库的 commit sha 与 PR 号（README:112 也公开引用同一 PR），且 `CHANGELOG.md:6` 记录上一轮已把「本机检出路径」从这段文案里删掉。属合法。 |
| `pi-wechat-gateway/test/state.test.mjs:57` 等 `"u@im.wechat"`、`test/state-mode.test.mjs:87,91` | 空 userId 的占位形态（`@im.wechat` 是域名后缀，不是账号）。与 A1-06 不同：这里没有 12-hex 账号。 |
| 测试里的 UUID / 电话 / 时间戳：`01234567-89ab-cdef-0123-456789abcdef`、`aaaaaaaa-bbbb-…`、`fedcba98-7654-…`、`17000000000`、`1700000000000`、`1759682400000`、`/tmp/pi-run/1`、`/tmp/pi-wx-state-*` | 逐一核过：全是明显假值/自然数序列。**A1-06 是唯一的例外**（它自己注释写着「实测」）。 |
| `pi-plugin-kit/index.mjs:24-25`、`pi-mailbox/src/paths.mjs:22-23`、`pi-wechat-gateway/src/config.ts:41-42` 的 `~` 展开实现 | 三份实现是**刻意同式**（契约 §0 要求两侧展开一致，`contract-check.mjs:229` 有对拍用例 `PI_MAILBOX_DIR=~/mbox`）。不是重复硬编码。 |
| `pi-mailbox/bin/contract-check.mjs:919` 的 `if (/\/home\/|7890/.test(template))` | 这是**闸门**（C19 单元模板不许含家目录/代理口），模式串是判据不是数据。`export-public-snapshot.sh` 的自指白名单同理。 |
| `pi-wechat-gateway/docs/demo.png` | 逐字读过：只有 `--help` 文本，无路径、无账号、无 provider 名。**干净**。 |
| `pi-auto/CHANGELOG.md` 里的 `systemd/pi-auto.service`、`nudge.sh`、`tmux`、`pi-ctl/pi-ops/pi-orch` | `pi-auto` 0.x 服务侧**已删除**的历史变更留痕（`README.md:185` 明写「0.x 服务侧在 1.0 已删」）。CHANGELOG 记历史是它的职责。 |
| `web-search/.env.example`、`web-search/config.ts` 的 keyring/`secret-tool` 说明、`~/.pi/agent/web-search.env` | 通用凭据存放说明 + 公开 provider 名（Firecrawl/Brave/Exa/Tavily/BrightData/AnySearch），无 key、无 zone 值、无代理口。`grep -rn 'sk-\|ghp_\|AKIA'` 0 命中。 |
| `pi-session-integrity/README.md:195`、`CHANGELOG.md:9-12` 的 `escapeMode` / `REQUIRED_CORE_API=3` 段 | pi-hub 硬校验的**冻结面遗留**，第 7 轮已判「明确不做」（REPORT §3 决策 3）。属契约，保留。 |
| `mcp-stdio-server`、`pi-plugin-kit`、`pi-undo`、`pi-session-integrity/src/*` 全部文件 | 逐个 grep 过 `/home`、`~`、`home(`、`127.0.0.1`、`localhost`、email、phone：**0 命中**（`pi-plugin-kit` 只有 `agentDir()` 的 `env.HOME → os.homedir()` 纯函数）。这四个包本轮零发现。 |

---

## 规则缺口（给 A4 / 下一轮 wave B，不是我要改的）

1. **`docs/*.png` 完全不在任何扫描面**：`export-public-snapshot.sh` 的闸门是 `grep -rInE`（`-I` 跳过二进制），
   `prepublish-scan.mjs` 走 `npm pack` 清单而 12 个包的 `files` 都不含 `docs/`。于是「真终端截图」这条泄漏通道
   进快照、无人拦。建议二选一：(a) 闸门加 `docs/**/*.png` 的 **OCR/人审卡**（清单化，每次发版勾一次）；
   (b) 更省事的治本：所有截图统一在 `HOME=/tmp/<空>` + 最小 `PI_CODING_AGENT_DIR` 下重截，并把
   「demo.png 生成脚本 + 重截 checklist」写进 `docs/`（可复现 ⇒ 下一轮可机检 mtime/尺寸哈希）。
2. **快照闸门没有 `im.bot`/真实账号 / 手机号 / email 规则**：`/home/xuqianhui|xuqianhui1001|pi-hub-suite|127.0.0.1:7890|token` 之外
   一概不拦（`phone`/`email` 只在 `prepublish-scan` 里，而那只扫 tarball）。A1-06 正好落在这个缝里。
3. **`~/.cache/pi-hub/uploads` 与 `hubSlug:"hub"` 这类「默认值指向另一个项目」没有判据**：`x-suite`/`work-path` 规则只认
   `~/<x>-suite`、`~/work/` 两种形态；`~/.cache/<project>/…` 与代码里 `?? "hub"` 的字面默认值都逃掉。建议加一条 advisory：
   `~/.cache/<非 .pi 名>/` 与 `?? "<非通用名>"` 需人工复核。

---

## 需 mailbox 沟通（与 pi-hub 侧协调的契约变更）

只有 **1 条**需要跨仓，其余全部在本仓内可闭环。

**A1-08 的默认值变更**：`pi-mailbox/src/attachments.ts:44` 现在 `PI_HUB_UPLOAD_DIR` 未设时**静默**回落到
`~/.cache/pi-hub/uploads`。建议改成回落到 `<agentDir>/uploads`。这**不改契约变量名**（`contract.md` §2 与
`pi-mailbox/CHANGELOG.md:78` 都不用改），但会改变「pi-hub 没设 env 时附件白名单还算不算数」：
- 若 pi-hub 侧**总是**显式设 `PI_HUB_UPLOAD_DIR`（需确认）⇒ 纯本仓变更，甚至不用打招呼，只需 CHANGELOG 记 `Changed` + 一条用例（不设 env 时白名单根 = `<agentDir>/uploads`）。
- 若 pi-hub 侧有路径依赖「没设 env 也能读 `~/.cache/pi-hub/uploads`」的部署 ⇒ 属行为兼容变更，需 mailbox 沟通窗口。

**建议问 pi-hub 的一句话**：`pi-hub` 是否在任何部署形态下依赖「`PI_HUB_UPLOAD_DIR` 未设时 pi-mailbox 白名单仍认 `~/.cache/pi-hub/uploads`」？
另附一条**纯登记、无需回复**的跨仓事项：A1-12 的 4 个 boot env（`PI_AUTO_SESSION_ID`/`PI_BOOT_SESSION_ID`/`PI_RUN_DIR`/`PI_GUARD_DIR`）
本仓零生产者，需 pi-hub 侧确认「谁设 `PI_BOOT_SESSION_ID`」——若无，`pi-mailbox` presence 的 `boot` 字段与
`pi-agent-handoff` 的 `unattended()` boot 分支都是死路（前轮 F-03 已判，本轮未复核 pi-hub 源码，属**未独立验证的引用**）。

---

## 残余不确定

- **pi-hub 侧未被本轮阅读**：A1-08/A1-12 关于「谁生产 env」「pi-hub 是否显式设 `PI_HUB_UPLOAD_DIR`」的判断，
  引用的是前轮 `plugin-cooperation-audit-20261209` 的 lane 结论，**我本人没有复核 pi-hub 源码**（不在 A1 边界内）。
- **A1-06 是否真是线上账号**：依据是它自己的注释「2026-12-04 实测的两条 buf」+ 形状（12-hex `@im.bot` + 40-hex 摘要）；
  我无法从本仓证明这两个账号属于用户而非某测试租户。按「作者自述实测」从严处理。
- **`pi-file-write-guard/test/glob.test.ts:8-10` 的 `/home/u`**：判定为占位符（`u` 单字母 + 上下文是 glob 匹配用例），
  若 A2 的 `A:no-host-literals` 判据按字面 `/home/<user>` 匹配，请把这三行列进测试白名单，否则会假红。
- **npm 已发布的旧版本**：本仓库内已改的部分（如 `pi-mailbox/CHANGELOG.md:12` 记的去本机痕迹）在 npm 上是否
  已随版本落地，我没有下载 tarball 逐字节比对（`npm view` 只能看元数据）。若需要，A4 可补一条
  「已发布 tarball 的 demo.png/README 与 HEAD 是否同源」的核对。
