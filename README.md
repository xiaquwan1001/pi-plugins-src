# 本机 pi 插件 / 扩展 统一入口

> 本机生成物（由 `build.py` 按 `registry.tsv` + 会话库拼出）——改内容请改 registry，别改本文件；公开面由 `scripts/export-public-snapshot.sh` 重新生成（它不沿用本文件）。

```bash
pi-plugins            # 总表（含安装方式 / 版本 / 相关会话数）
pi-plugins path loop  # 模糊匹配名字 -> 打印绝对路径（cd 过去）
pi-plugins sessions   # 每个项目哪些会话做过它
pi-plugins doctor     # 路径 / git 状态 / settings.json 接线体检
pi-plugins refresh    # 改完 registry.tsv 重建本文件，并把新会话实体搬进来
pi-plugins resume     # 在入口目录里 pi --resume（下面这些会话已在列表里）

```bash
bash tools/verify.sh                         # 仓根单入口：契约 + 发布面 + 发布扫描 + 可移植性 + typecheck（--tests 再加逐包实测测试）
npm install                                  # 一次装全部 workspace（含 workspace 互相链接）
npm run test -w pi-mailbox                   # 单包验证（-w 用目录名或包名）
node tests/contracts/contract-check.mjs       # 跨仓契约 gate（monorepo 里能真跑）
bash scripts/check-release-face.sh --offline                # 发布面自检（registry↔package.json）
```
```

- 注册表 SSOT：`/home/xuqianhui/pi-plugins/registry.tsv`（一行一个项目，改这里而不是改本文件）
- 目录即入口：`ls ~/pi-plugins` 就是全部项目（**monorepo**：一个 git 仓 `xiaquwan1001/pi-plugins`，每个子目录仍是独立 npm 包）
- `registry.tsv` 的 `legacy` 列记着原位软链，核对：`pi-plugins legacy`

## 仓库文档

- [`docs/contract-mailbox.md`](./docs/contract-mailbox.md) — mailbox 跨仓契约

## 按来源分类（原创 / fork / 附属 / 仅参考）

计数：原创 27、fork 0、附属 0、仅参考 1。
口径：**原创** = 自己写的独立实现；**fork** = 已有上游仓的分支；**附属** = 缺父插件就没意义；**仅参考** = 留档/已被别处取代，不再单独生效。

## 加载顺序（谁在真正生效，refresh 时现读）

1. `settings.json` 的 `packages`（19）：`npm:@pi-archimedes/sudo@2.16.0`、`git:github.com/nicobailon/pi-subagents`、`npm:pi-context-readout@0.7.1`、`npm:pi-agent-handoff@0.14.2`、`npm:pi-auto-unattended@7.4.2`、`npm:pi-undo-stack@0.1.9`、`npm:pi-mailbox@0.14.2`、`npm:pi-web-search-local@0.6.0`、`npm:pi-file-write-guard@0.6.1`、`npm:pi-session-integrity@0.10.11`、`npm:pi-peer-agent@0.7.2`、`npm:pi-taskboard@0.4.2`、`npm:pi-session-registry@0.1.9`、`npm:pi-auto-timer@0.2.1`、`npm:pi-auto-bg@0.2.1`、`npm:pi-reload-queue@0.3.6`、`npm:pi-auto-boot@0.1.1`、`npm:pi-auto-lease@0.2.1`、`npm:pi-pool-signal@0.1.0`
2. `~/.pi/agent/extensions/` 自动加载（3）：`upstream-gate.ts` -> `~/cross-project-gate/extensions/upstream-gate.ts`、`upstream-gate.ts.bak-20261218` -> `~/cross-project-gate/extensions/upstream-gate.ts.bak-20261218`
   目录内的非软链件（本地件/补丁/备份，不来自本仓）：`subagent`
3. `~/.pi/agent/local-packages/`：（目录不存在；只有 pi install 装本地包时才创建）
4. 不在这三处的（`pi-archimedes` 分支）只做源码维护，运行时装的是 npm 版或打过补丁的 dist

## 在入口目录里看/续这些会话

`cd ~/pi-plugins && pi --resume`（= `pi-plugins resume`）看到的就是这些会话。
相关会话的**实体文件**都在 pi 为这个目录生成的会话库 `~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/`（清单：同目录 `.pi-plugins-sessions.json`）。

**原目录不留软链**（本仓有 `.no-backlinks` 哨兵）：这些会话只在本目录的 `pi --resume` 里出现，外部同名软链已在 refresh 时清掉，还原清单 `.pi-plugins-outside-links.json`。

- 注意：会话文件里的 cwd 仍是原目录（多半是 `~`），续跑时工具上下文按原路径走
- 只想看清单不切会话：`pi-plugins sessions <项目> [-p]`
- 搬不动的例外：子代理 run 目录内的 `session.jsonl` 不动（父会话要靠它续跑）

## 相关会话

- 相关性判定：会话正文里出现该项目的**入口路径**或 registry `legacy` 列的原位路径（含 `/home/xuqianhui1001/` 旧家目录变体）≥2 次
- 换新机/搬迁前的老会话靠 legacy 路径才认得出来：新增项目时 `legacy` 列旧路径要填准
- 全库检索：`pi --resume` 的 picker（标题/项目，ctrl+s 排序）、`sess <关键词>`（正文，慢）
