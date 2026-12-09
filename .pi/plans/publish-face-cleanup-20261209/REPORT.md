# REPORT — 发布面清理批（2026-12-09）

用户授权范围：审计是否干净发包 → 去本机数据/硬编码路径 → 推发版改动 → 同步 GitHub README 与 npm 描述。
本批未派子代理（改动集中在一个仓、互斥面很小；机械替换用带断言的脚本，判据用现成门）。

## 0. 一页数字

| 项 | 读数 | 命令 |
|---|---|---|
| 洁净扫描（修前） | **block=4**（`pi-file-write-guard/src/glob.ts` 的 `/home/u/…`；`pi-undo` README×2 + CHANGELOG 的 `~/pi-plugins`） | `node scripts/prepublish-scan.mjs <12 包>` |
| 洁净扫描（修后） | **block=0 / advisory=51**（advisory 全是 pi 通用 `~/.pi/agent` 布局） | `node scripts/prepublish-scan.mjs`（默认面 = 根 `workspaces`，12 包） |
| 新规则判别力（负控） | 注入 `~/work/x` / `/home/someone/x` / `~/foo-suite` ⇒ **block=3，三条规则各命中一次**；tarball README 注入同类 ⇒ `rc=1` | 见「4. 判据自证」 |
| npm 发版 | **12 包**：kit 0.2.1 · handoff 0.4.3 · context-readout 0.1.6 · write-guard 0.3.6 · session-integrity 0.5.3 · mailbox 0.7.3 · pi-auto 2.1.4→**2.2.0** · undo-stack 0.1.5 · mcp-stdio-server 0.2.1 · web-search 0.3.4 · wechat 0.6.3（reload-queue 0.1.2 仍未发） | `npm view <pkg> version`（全部可见） |
| 发布面门 | offline 16/0 · `--tests` 12/0 · `--verify-snapshot` 13/0 | `bash scripts/check-release-face.sh --tests` 等 |
| 契约 / monorepo 门 | 27/0 · 26/0 skip=5 | `node pi-mailbox/bin/contract-check.mjs`、`monorepo-20261206/gate.sh --fast` |
| 包测试 | handoff 90 · context 15 · write-guard 72 · si 43 · mailbox 66 · **auto 111**（108+3）· undo 14 · web-search 49 · wechat 87 · reload 18 · kit 23 · mcp 19 | `check-release-face.sh --tests` |
| 双推送 | `a5b6b12..c035b73`（origin + ustc），12 个 `<pkg>@<ver>` tag 同步 | `git push origin|ustc main --tags` |
| 公开快照 | `pi-plugins-src` `4d517c9 → 347fc71`（3.3 MB / 259 文件，扫描 0 命中） | `scripts/export-public-snapshot.sh` |
| CI | 私有仓 **success** · 公开快照仓 **success**（此前连续 3 条 snapshot 提交全红） | `gh run list` |

## 1. 发布面去本机痕迹（tarball 内）

| 类别 | 落点 |
|---|---|
| 本机绝对路径 | `pi-file-write-guard/src/glob.ts`（`/home/u/…` → `~/.cache/…`）、`pi-agent-handoff/src/switch-bridge.ts`（提示文案不再带 `~/work/pi-subagents-7db673d4`，改为「pin 一份含 #3383 的检出 + `npm install --omit=dev`」，并补断言：面向用户的提示不许出现 `/home/`、`~/work/`） |
| 本机 monorepo 相对路径 | `pi-undo` / `pi-auto` / `pi-reload-queue` / `context-meter` 的 README 安装段 → `pi install npm:<pkg>` 或「指向本目录的绝对路径」 |
| 私有项目名 | README/CHANGELOG/注释：`pi-mailbox`（合并理由、`index.ts`、`bin/mailbox-send`）、`pi-auto`（README + 4 处注释 + 6 条 CHANGELOG）、`pi-reload-queue`、`pi-wechat-gateway`、`pi-session-integrity`；wechat 测试夹具的样例 slug 改中性名（断言同步） |
| 本机产品名 | `pi-auto/src/units/session/idle.ts` 的网关断流文案：`ustc-pool status` → 「确认模型网关是否整池不可用」 |
| 元数据 | `repository` 早已指公开快照，但 **`homepage`/`bugs` 仍指私有仓**（npm 上对读者是 404）⇒ 12 包统一改指 `pi-plugins-src`；`pi-agent-handoff` README 的 CI 徽章指向不存在的独立仓 ⇒ 改指快照仓 |

## 2. 描述与 GitHub README 同步

- `web-search`：`description` 重写（补本地 Firefox 兜底、keyring/`.env` 凭据来源、扩展/CLI/MCP 共实现），补 `keywords`（原为空）与 `author`。
- `pi-plugin-kit` / `pi-file-write-guard`：`description` 补上已发布能力（`mergeBatch`/原子写、bash 变异告警）；kit 的 npm README 从 0.2.0 的旧文案换成含 `mergeBatch`/`DEFAULT_LOG_MAX_BYTES` 的版本。
- 过期陈述：`pi-session-integrity` README 版本 0.5.0→0.5.2；`mcp-stdio-server` README 消费者 pin 0.1.0→0.2.0；`web-search` 发布顺序段去掉写死的 kit 版本。
- 公开快照 README 生成器（`scripts/export-public-snapshot.sh`）重写：
  - 行按 registry 第 3 列路径 basename 索引 —— 按第 1 列（插件名）查表会让 `pi-undo` / `context-meter` / `web-search` 三行**空单元格**（实测原 README 就是空的）；
  - npm 列取 `package.json.name`（`pi-auto` → `pi-auto-unattended`），一句话取首个整句、超长在分句标点处截断（不再切半个词）；
  - 本机路径统一替换为 `<agent dir>` / `a pinned local checkout`；新增 `README.public` 空文件即 FAIL（生成器少一个括号时留过 0 字节 README 并当成功）。

## 3. 发版（版本、pin、基线、生成物）

- 依赖 pin：8 个 kit 消费方 `0.2.0 → 0.2.1`；wechat/web-search 的 `mcp-stdio-server 0.2.0 → 0.2.1`。
- `pkgjson-expected` 基线同步并写理由；同时**更正** 2026-12-08 那行（当次只改了 `repository`，`homepage`/`bugs` 仍是私有仓）。
- `registry.tsv` 版本/状态/摘要、`README.md` + `sessions.md`（`build.py`）、`package-lock.json` 同步；`build.py --check` 无漂移。

## 4. 判据自证

| 判据 | 阴性控制（注入坏值必红） | 正样本（应读出数） |
|---|---|---|
| `scripts/prepublish-scan.mjs` 新规则 `work-path` / `x-suite` / `home-abs` | 三个模式各注入一处 ⇒ `block=3`，逐条打印命中行 | 12 包真实 tarball ⇒ `block=0`，逐包打印文件数 |
| 同上（CI 接线） | 快照里往 `pi-plugin-kit/README.md` 注入 `~/work/foo` + `/home/u/x` ⇒ `rc=1` | 干净快照 ⇒ `rc=0`、`block=0 advisory=51` |
| `pi-auto` 超时保底（详见 `../pi-auto-bg-timeout-20261209/REPORT.md`） | `Date.now() < deadline` 改恒真 ⇒ 两条新用例红 | 未过线任务不误杀、过线必杀必叫醒 |
| 公开仓 CI 的两条假红 | 快照形态跑 `contract-check`：修前整门 77；`check-release-face --offline` 修前 `exit 77` 判红 | 修后 26 pass + C25 SKIP、CI step 把 77 记为跳过 |

## 5. 残留（如实登记）

1. ~~`pi-reload-queue` 0.1.2 仍不发 npm~~ —— **2026-12-09 用户拍板后已首发**：`npm:pi-reload-queue@0.1.2` 可见、
   tag 已推、registry 的 npm 段从「（未发布）」换成 `@0.1.2`；round7 门里「显式未发布」那条判据同步改成
   「npm 段必须与 `package.json` 的 version 一致」（`1766b3b`，改回「未发布」仍会红）。
2. ~~`auto_bg` 的 `description` 只写 action 面~~ —— **已补**（pi-auto **2.2.1**，纯文案）：超时线缺省 6 h、
   `timeout` 参数 / `PI_AUTO_BG_TIMEOUT_MS`、SIGTERM+SIGKILL 进程组 + 超时结单。行为仍在 2.2.0 里。
3. 公开快照仓的 `ci.yml` 里 `.pi/plans` 门是导出时按块删掉的（快照里没有那些计划目录）；新增的「洁净扫描」step 不受影响，但**以后往 CI 里加 `.pi/plans` step 必须仍保持两处相邻**（注释里写着，导出脚本按块匹配）。
4. 本批没有新增 `.pi/plans/*/gate.sh`：新不变量都接了 CI（洁净扫描）或进了既有门（发布面门），不另造一套。
