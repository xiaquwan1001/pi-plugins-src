# public-plan：pi-plugins private→public 的隐私过滤方案（只读研究，未执行）

## 结论
- **没有任何凭据进过仓**：全 315 commit（`git rev-list --all --count`）内容面扫描 `ghp_|gho_|npm_[A-Za-z0-9]{20,}|sk-…|BEGIN … PRIVATE KEY|AKIA…` = 0 命中（全量、非抽样）；文件名面只有 `web-search/.env.example`（模板，值全空，实测 cat）。`~/.npmrc` 的 `_authToken` **从未进仓**：`git ls-files | grep -i npmrc` = 空，历史文件名扫描也无 `*npmrc*`。
- **真正的隐私面是工作流产物，不是密钥**：`.pi/plans` 169 个跟踪文件 / 1,006,406 B，其中 **88 个含 `/home/xuqianhui` 或 `~/pi-plugins`**、13 个含 `~/pi-hub-suite/pi-hub`（还有 `/home/xuqianhui/y700-elden`、`/home/xuqianhui/work/pi-subagents-7db673d4`）；`sessions.md` 258 行 / 41,772 B 含私有会话标题与真实 session 文件名；`registry.tsv` 69 行 / 15,521 B 是本机 SSOT（13 条 path=`~/pi-plugins/*`）。
- **历史面比 HEAD 更大，且改写代价高**：历史共 840 条路径 vs HEAD 427 条，**459 条已从 HEAD 删除但仍在历史**（150 条旧 `plugins/` 布局、3 张已删 `docs/demo.png` 截图）；48 个 commit 动过 `.pi/plans` ⇒ 任何 `filter-repo` 都会改动**全部 315 个 hash 与 20 个 tag**。
- **CI 与 `.pi/plans` 硬耦合**：`ci.yml:31`、`ci.yml:34` 直接跑 `.pi/plans/*/gate.sh`，而这些 gate 的 `HUB="$HOME/pi-hub-suite/pi-hub"`（6 个 gate.sh 引用 `$HOME`/`pi-hub-suite`）——把 `.pi/plans` 剔掉后公开 CI 的 contract job 必红，A 方案必须同时改 CI 和发布流程。
- **npm 面已经没有"指向活源码"的需求可救**：12 个 workspace、9 个已发；已发元数据 8 个指向 per-package 旧仓、1 个（`pi-session-integrity@0.3.0`）指向 private monorepo。`gh api` 实测：`pi-agent-handoff/pi-mailbox/pi-file-write-guard/pi-wechat-gateway` 公开+archived，`pi-auto/pi-context-readout/pi-web-search-local` **private+archived**（不可读），`pi-undo-stack` 公开未归档。
- **推荐 B（保持 private + 导出干净公开仓）**：理由见下"推荐"四条；A 的唯一优势（单一真源、npm repository 天然可用）在 12 包已各有发布面、且 CI 依赖私有 gate 的前提下不成立。仓当前仍 private：`gh api repos/xiaquwan1001/pi-plugins --jq .private` → `true`（未执行）。

## 扫描读数
| 面 | 命令 | 读数 |
|---|---|---|
| 仓状态 | `gh api repos/xiaquwan1001/pi-plugins --jq '{private,archived,size}'` | `private:true, archived:false, size:4699`(KB) |
| 规模 | `git rev-list --all --count` / `git count-objects -vH` | 315 commit；`.git` 14M，objects 10.08 MiB + pack 2.49 MiB |
| 凭据-文件名 | `git log --all --name-only --pretty=format: \| sort -u \| grep -iE '\.env\|token\|secret\|credential\|\.pem\|\.key\|id_rsa\|\.npmrc'` | 仅 `.env.example`、`plugins/pi-web-search-local/.env.example` |
| 凭据-内容 | `git rev-list --all \| while read c; do git grep -Il -E '<patterns>' $c --; done` | **全 315 commit，0 命中**（未抽样） |
| 本机路径 | `git grep -IlE '/home/xuqianhui\|~/pi-plugins\|~/.pi/agent'` | 127 文件 / 1,161,627 B；.pi/plans 88、archive 2、.pi/memory+bin 1、产品面 36 |
| 作者身份 | `git log --format='%ae' \| sort \| uniq -c` | 278/315 署名 `Qianhui Xu`；`xiaqinghuan@mail.ustc.edu.cn` 257、`xuqianhui1001@outlook.com` 18、`xuqianhui@mail.ustc.edu.cn` 14、`@ustc.edu.cn` 2、`@ustc.edu` 1，noreply 仅 7 |
| secrets 面 | `grep -rn 'secrets\.' .github/` | 0 命中（ci.yml 无 secret 引用，仅 checkout/setup-node） |
| 脚本凭据 | `grep -rniE 'token\|secret\|passw\|auth\|key' scripts/ bin/ build.py` | 仅 `RETIRED_KEYWORDS`/`sort(key=…)` 等误命中，无凭据 |
| memory 进仓 | `git log --all --oneline -- '**/memory/**'` | 6 commit；`.pi/memory/MEMORY.md` 3,216 B，含本机迁移与 systemd/session 细节 |
| 图片面 | `strings */docs/demo.png \| grep -c 'xuqianhui\|/home/'` | 6 张均 0（PNG 压缩，字符串法**未核实**内容；须目检） |

## 剔除/改写清单
**必须剔除（不进 public）**：`.pi/`（169 文件 / 1,006,406 B；含 `memory/MEMORY.md`、`bin/term-shot.py`、24 个 plan 目录）· `sessions.md`（258 行 / 41,772 B）· `registry.tsv`（15,521 B）· `archive/`（15 跟踪文件 / 44,616 B；`archive/systemd/*` 含 `http_proxy=127.0.0.1:7890`、`%h/.pi/agent/bin/pi`、`ExecStart=%h/pi-orch-lab/...`；另有 5.2M 未跟踪的退役仓）· `build.py` / `bin/pi-plugins` / `scripts/gate-lib.sh`（本机生成器与 gate 库，非发布面）。
**可保留**：12 个包目录（代码/测试/README/CHANGELOG）· 6 张 `*/docs/demo.png`（**须目检**）· `.github/workflows/ci.yml` 的 `packages` matrix 段（contract 段需改）· 根 `package.json`/`package-lock.json`/`tsconfig.json`/`.gitignore`/`LICENSE` 风格元数据。
**需改写（本机路径→通用）**：36 个非 `.pi` 文件 —— `README.md`(21 处) `context-meter/*`(3) `pi-agent-handoff/*`(2) `pi-auto/*`(3) `pi-file-write-guard/*`(3) `pi-mailbox/*`(7，含 `src/paths.mjs`/`paths.d.mts`/`bin/mailbox-send`/`test/presence.test.mjs`) `pi-reload-queue/README.md` `pi-session-integrity/*`(2) `pi-undo/*`(2) `pi-wechat-gateway/*`(2，含 `src/config.ts`) `web-search/*`(6，含 `config.ts`/`tools.ts`/`.env.example` 的 `~/.pi/agent/web-search.env`)；另有 39 个跟踪文件正文含 `xuqianhui` 字样。

## 执行方案（不执行）
**A. `git filter-repo` 重写本仓（未执行）**
```bash
git clone --mirror git@github.com:xiaquwan1001/pi-plugins.git /tmp/pp-rewrite.git && cd /tmp/pp-rewrite.git
git filter-repo --invert-paths --path .pi --path sessions.md --path registry.tsv --path archive --path build.py --path bin --path scripts \
  --mailmap /tmp/mailmap.txt --replace-text /tmp/priv-paths.txt   # mailmap 归并 5 个个人邮箱→noreply；replace-text 抹 /home/xuqianhui
sed -i '/\.pi\/plans/d' .github/workflows/ci.yml                   # 必须同改，否则 contract job 必红
git remote add origin git@github.com:xiaquwan1001/pi-plugins.git && git push --force --all && git push --force --tags
git push --force git@git.ustc.edu.cn:xqh/pi-plugins.git --all --tags   # 第二个 remote 也要同步，否则旧历史留在 ustc
```
代价/风险：315 个 commit hash 全变、20 个 tag 需重建（旧 tag 对象消失）；npm 已发版本的 provenance/`repository` 指向的 commit 在新历史里不存在；本地 `refactor/pi-auto-minimal` 分支与 2 个未跟踪 plan 目录需重建工作流；`.pi/plans` 本体得搬去另一个私有仓，否则本仓自己的 gate（`gate.sh --lane all`）与 `prepublish-scan` 链路失效。
验证：`git rev-list --objects --all -- .pi/plans | wc -l` → 期望 0；`git rev-list --all --count` → 315；`git tag | wc -l` → 20；`gh api repos/xiaquwan1001/pi-plugins --jq .private` → `false`。

**B. 保持 private + 导出干净公开仓（推荐，未执行）**
```bash
git archive --format=tar main README.md package.json package-lock.json tsconfig.json .gitignore .github \
  pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo \
  web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server | tar -x -C /tmp/pub-export
cd /tmp/pub-export && git init -b main && git add -A \
  && git -c user.name=xiaquwan1001 -c user.email=xiaquwan1001@users.noreply.github.com commit -m "chore: public snapshot (history withheld)"
grep -rlE '/home/xuqianhui|pi-hub-suite' . | xargs -r sed -i -E 's#/home/xuqianhui#~#g'   # 再人工过一遍 36 个文件
npm install --no-audit --no-fund && npm run typecheck     # 冒烟
gh repo create xiaquwan1001/pi-plugins-public --public --source=. --push   # 历史面 = 1 个 commit
```
代价/风险：历史面=0（459 条已删路径、3 张旧截图、5 个个人邮箱一概不外泄）；但 `package.json` 的 `repository` 仍指 monorepo（公开后 404/私有），需改成 `.../pi-plugins-public/tree/main/<pkg>` 并抬版本重发；公开仓无 CI 历史，`ci.yml` 的 contract job 依赖 `.pi/plans` ⇒ 导出时只保留 `packages` matrix；每次发版需重跑快照（否则 drift）。
验证：`gh api repos/xiaquwan1001/pi-plugins-public --jq '.private, (.size)'`；`git -C /tmp/pub-export log --oneline | wc -l` → 1；`grep -rIl '/home/xuqianhui' /tmp/pub-export | wc -l` → 0；`gh api repos/xiaquwan1001/pi-plugins --jq .private` 仍 `true`。

**推荐 B**：① 12 个包 / 9 个已发行早已是"发布单位"，per-package 元数据已存在（只是指向旧仓），A 的"单一真源"收益不落地；② `.pi/plans`（1.0 MB、88 文件带家目录、13 文件带 hub 内部路径）与 CI、gate、registry、memory 是**互相咬合的工作流**，A 方案要同时拆 CI+搬 gate 到第二仓，动作面远大于收益；③ 历史面 459 条已删路径 + 6 张终端截图需逐块审，A 的"审干净"成本高于 B 的"零历史"；④ A 的 force-push 要同步 GitHub + ustc 两个 remote，任何遗漏都会让旧历史从另一侧泄漏。<br>**待用户裁定**：(i) 公开形态 = 单 monorepo 公开仓，还是 12 个 per-package 仓（匹配现有 `repository` 字段）；(ii) 6 张 `docs/demo.png` 是否公开（本次**未核实**其像素内容）；(iii) `pi-undo-stack` 是唯一"公开且未归档"的旧仓，是否顺势改为指向新公开仓。
