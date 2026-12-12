# REPORT C3 — docs-health 死路径（`~/litellm/README.md:381`）

日期：2026-12-12 · lane C3 · 未 commit

## 结论

`docs-health --brief` 从 **0 FAIL / 1 WARN** 变为 **0 FAIL / 0 WARN**（exit 0）。
采用 PLAN 的做法 1（改文档措辞），**未**创建豁免行 —— 理由见下。

## 先看工具口径（决定用哪种做法）

`~/.pi/agent/bin/docs-health`：

- `README_EXEMPT_FILE = "memory/.root-readme-exempt"`（`docs-health:49`）；
- `check_root_readme()`（`:301`）只遍历 `project_roots()` 的 `<root>/README.md`，即「项目仓根 README」，
  `~/litellm` 有 `.pi/` ⇒ 属于项目根，**确实**会被扫，豁免文件对它是生效的（不是建了没用）；
- 豁免行的定位方式是 `fnmatch(repo_rel, relp)` + `frag in path`（`:376`），合法行形如
  `litellm/README.md\t~/litellm/next-venv\t<理由>`；
- 但工具文档（`:305-308`）把豁免限定为**「本机 Linux 上看是死链、但在原文语境里是对的」**（典型：macOS 路径）。
  本条的 `~/litellm/next-venv` 不是跨机差异，而是**本机真删掉的目录**，属于「正文措辞让读者以为路径还在」，
  该修文本而不是登记债务。故选做法 1。

另注：`PATH_RX = r"`(~/[^`\s]+)`"`（`:154`）只匹配**反引号包裹的 `~/...`**，所以把路径的 `~/litellm/` 前缀去掉、
只留同级目录名 `next-venv`，既保住历史事实，也不再被当成活路径。

## 改动（1 文件 1 行）

`~/litellm/README.md:381`（2026-11-14 升级历史段，节标题 `### 升级 litellm 1.104.2 → 1.109.1`）：

- 改前：`- 先在隔离 venv（` + 反引号 `~/litellm/next-venv` + `，已删）里用同一份 config 冒烟通过，再`
- 改后：`- 先在隔离 venv（与本 README 同级的 ` + 反引号 `next-venv` + ` 目录，冒烟后已删）里用同一份 config 冒烟通过，再`

保留的事实：版本对 `1.104.2 → 1.109.1`、隔离 venv 与生产同一份 config、冒烟通过后即弃用；同一段落的
`uv tool install --force ...`、prisma/补丁重打、冒烟读数（`/health` 200 等）与后续小节**一字未动**，行数不变（仍是 1 行，行号 381）。
`rg -n 'next-venv' ~/litellm` 现只剩这 1 处，无其他文件依赖该路径。

## 验收读数

```
$ ~/.pi/agent/bin/docs-health --brief          # 改前
docs-health: 0 FAIL / 1 WARN / 0 NOTE · 159 个文档 · 16 个项目 · root-readme exempt=2
$ ~/.pi/agent/bin/docs-health --brief          # 改后
docs-health: 0 FAIL / 0 WARN / 0 NOTE · 159 个文档 · 16 个项目 · root-readme exempt=2   (exit=0)
```

`--json` 改前唯一 finding：`{"level":"warn","code":"readme-path-missing","where":"litellm/README.md:381","msg":"~/litellm/next-venv"}`；
改后 `findings` 为空数组。文档数 159 / 项目 16 / 既有豁免命中 2 均未变 ⇒ 只清掉了这一条，没有掩盖别的项。

## 豁免文件

`~/.pi/agent/memory/.root-readme-exempt` **未改**（仍 3 行注释 + 2 条有效行：`coolapk-desktop-dev` 的 macOS 缓存路径、`pi-plugins` 的
`~/.pi/agent/local-packages/`）。虽未改，仍跑了负控自测证明这道检查不是恒绿、且我这条是「改文本」而非「关一格」：

```
$ ~/.pi/agent/bin/docs-health --selftest root-readme-exempt
selftest root-readme-exempt: 有豁免行 ⇒ WARN 不报，exempt=1
selftest root-readme-exempt: 移除豁免行 ⇒ WARN 回升：~/Library/Caches/com.demo.app
selftest root-readme-exempt: 理由为空 ⇒ FAIL（豁免必须可复核）
selftest root-readme-exempt: PASS（3/3 负控）   (exit=0)
```

## 残余

- 无 docs-health 侧残余：0 FAIL / 0 WARN，无「与本条无关的 WARN」需要解释。
- 未 commit（`git -C ~/litellm status` = ` M README.md`，暂存区空），留给父会话提交；
  建议 message：`docs(litellm): 升级历史里的 next-venv 改成同级目录名（已删，不再指向活路径）`。
- 无行为/配置变更：只动 `README.md` 正文。
