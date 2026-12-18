# C-write-guard —— pi-file-write-guard 30d 拦截热点复核（审计 P1）

> 结论先行：**0.4.5（612a412）已把 `sed_inplace` 的历史误报修净；当前版本剩余拦截都是真拦截，不改代码。**
> 本 lane 只新增本报告；`pi-file-write-guard/**` 未改（src / test / README / CHANGELOG 均保持 0.4.5 现状，不改版本号/registry）。
>
> 关键数字：0.4.5 之后快照窗口（13:06:35–14:02:00）`sed_inplace` **3 次 / 误报 0 次**；近 30d 的 384 次 `sed_inplace` 用 0.4.5 检测器回放：**141 条是旧版误报（已修）**，剩余 **243 条全部是真 `sed -i` / `perl -i`**，0 条真 in-place 被漏放。

## 1. 口径与时间边界

- **0.4.5 提交**：`git show -s --format='%h %ad %s' --date=iso 612a412` →
  `612a412 2026-12-18 13:06:35 +0800 fix(write-guard): sed -i 误报——\`-i*\` 只在 sed/perl 自己的 option 段里找（0.4.5）`
  - `pi-file-write-guard/src/bashgate.ts` 工作树 mtime = `2026-12-18 13:03:08 +0800`（edit 时间）。
  - `~/.pi/agent/settings.json` 的 packages 直接指向 `../../pi-plugins/pi-file-write-guard`（工作区源码，无独立安装副本）。保守以**提交时间 2026-12-18 13:06:35 +0800（05:06:35Z）**作为 0.4.5 分界。
- **基线报告时间**：`~/.local/state/plugin-review/latest.md` 生成于 `2026-12-18T05:57:25.000Z`（13:57:25 +0800）。30d 窗口快照取 **2026-12-18 14:02:00 +0800**；把统计截到报告生成时刻（13:57:25）后与 latest.md **逐项对上**：总数 1331，`sed_inplace` 382、`not_read` 280、`redirect` 243（见 §2）。
- **数据源与判定**：`~/.pi/agent/sessions/**/*.jsonl`，排除任意名为 `subagent-artifacts` 的目录；取文件 mtime ≥ 2026-11-10；只统计 `message.role === "toolResult"` 且 `content` 文本拼接后**以** `write blocked by write-guard` 或 `write-guard: this bash command` **开头**的记录；code 分类与 `scripts/plugin-review.mjs#classifyGuardBlock` 同口径；按 Asia/Shanghai 自然日切窗口：30d = 2026-11-19..2026-12-18，7d = 2026-12-12..2026-12-18。
- 为核验误报，按同一会话文件的 `toolCallId` 回连 `toolCall.arguments.command`（30d 内 384 条 `sed_inplace` 全部关联到原始命令；缺失 0）。

## 2. 窗口数字表

| 窗口 | 总拦截 | `sed_inplace` | `not_read` | `redirect` | `append_redirect` | `tee` | `modified_since_read` | `perl_inplace` | `dd_of` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **30d，截到报告生成时刻**（2026-11-19..12-18 13:57:25） | **1331** | 382 | 280 | 243 | 199 | 144 | 80 | 2 | 1 |
| 30d，快照 14:02:00 | **1334** | 384 | 280 | 244 | 199 | 144 | 80 | 2 | 1 |
| 7d（12-12..12-18 14:02:00） | **842** | 277 | 90 | 206 | 140 | 113 | 13 | 2 | 1 |
| **0.4.5 前**（30d，< 12-18 13:06:35） | **1314** | 381 | 277 | 237 | 198 | 138 | 80 | 2 | 1 |
| **0.4.5 后**（12-18 13:06:35–14:02:00，约 55 min） | **20** | **3** | 3 | 7 | 1 | 6 | 0 | 0 | 0 |

说明：
- 第一行与 `latest.md` 的 P1 完全对账（1331 / 382 / 280 / 243）；14:02 快照多出的 3 条是报告生成后 13:57:27、13:59:06、14:00:32 的新拦截（其中 `sed_inplace` 2 条、`tee` 1 条）。
- 0.4.5 后 20 条明细：`redirect` 7、`tee` 6、`not_read` 3、`sed_inplace` 3、`append_redirect` 1。其中 1 条 `not_read`（05:51:27Z）是**遥测口径假命中**（下面 §4），不是真守卫拦截 ⇒ 实际真拦截 19 条。
- 报告 `latest.md` 的 30d 数字反映历史（含旧版误报）不全代表 0.4.5 现状：0.4.5 提交于 13:06:35，而报告生成于 13:57:25，30d 窗口里 98.5% 的拦截发生在 0.4.5 之前。

## 3. `sed_inplace` 误报核验

### 3.1 用 0.4.5 检测器回放 30d 的 384 条 `sed_inplace`

| 回放结果 | 条数 | 占 30d sed_inplace | 说明 |
|---|---:|---:|---|
| 仍判 `sed_inplace`/`perl_inplace`（真 in-place） | **243** | 63.3% | 全部是真 `sed -i` / `perl -i`（含 2 条 `sed -i.bak`） |
| 旧版误报、0.4.5 不再判（FP） | **141** | 36.7% | 占 30d 全部 1331 次拦截的 10.6% |

141 条旧误报的**触发 token**（按旧 `hasFlag` 命中的 `-i*` token 归因）：

| 触发 token | 条数 | 实际来源（示例） |
|---|---:|---|
| `-i` | 99 | `grep -i`（93）、`git rebase -i`（1）、`ffmpeg -i`（1）等其它工具 |
| `-iE` | 28 | `grep -iE` / `rg` 的 `-iE` |
| `-iname` | 8 | `find ... -iname`（含 1 条前面有 grep 的混合） |
| `-iv` | 3 | `grep -iv` |
| `-in` | 2 | `grep -in` |
| `-interaction=nonstopmode` | 1 | `xelatex -interaction=nonstopmode` |

代表样本（均已在 0.4.5 下不再命中）：

1. `2026-12-18T02:32:45Z`：`sed -n '1,80p' /tmp/elden-font-test.sh; grep -n -iE "xvfb|GDK|..." ...`（触发 `-iE`，来自 grep）
2. `2026-12-17T11:58:09Z`：`for d in ...; do ... ffmpeg -hide_banner -i "$d/out.mp4" ... | grep mean_volume | sed 's/...' ...`（触发 `-i`，来自 ffmpeg 输入参数）
3. `2026-12-16T07:47:06Z`：`xelatex -interaction=nonstopmode hw8.tex ...`（触发 `-interaction=nonstopmode`）
4. `2026-12-12T15:22:06Z`：`sed -n 1,120p ...; find ~/.config -maxdepth 2 -iname "*boot*"`（触发 `-iname`）
5. `2026-12-12T06:26:05Z`：`... GIT_SEQUENCE_EDITOR="sed -i '1s/^pick/edit/'" ... git rebase -i HEAD~2`（旧版触发 `rebase -i`；引号里的 `sed -i` 已先被 maskQuoted 抹掉，不是可执行的文件改写）
6. `2026-12-12T04:48:47Z`：`find ... | xargs -0 rg -l -i "piliplus|pili\+\+" ... | sed 's|^\./||' ...`（触发 `-i`，来自 rg）

**无真 in-place 被 0.4.5 漏放**：对 141 条 gone 命令再扫「命令位置上的 `sed/perl ... -i*`」得 0；也在 gone 命令里检查了 `sed --in-place=.bak` 等 0.4.5 不识别写法，0 命中。

### 3.2 剩余 243 条确认是真拦截

- 243 条全部在当前检测器下命中；snippet 分布：`sed -i` ×241、`sed -i.bak` ×2。另 `perl_inplace` 2 条均为 `perl -i -pe ... pi-mailbox/contract.md`（真实改写）。
- 非命令位置专项检查：按 token 前驱找出 7 条「`sed` 前不是命令行首/wrapper」的候选，逐条人工看全是真改写——6 条是 `for ...; do sed -i ...`（`do` 前驱）、1 条是 heredoc 之后紧接 `sed -i 's/r574/r575/g' ...`（真改 `gate.sh`/legs）。**30d 内没有 `echo sed -i`、注释行或仅 `grep -i` 的残留误报。**
- 243 条目标粗略分布（按命令串是否含 `/tmp`、`.pi/`、仓库名粗分）：`/tmp` 87、`.pi/` 或 `~/.pi` 97、项目仓库 43、其它 16。它们都是真实 in-place 改写，只是其中约 87 条改在 `/tmp` 临时区、97 条改在 `.pi` 记忆/计划/日志——属于「是否值得 block」的语义取舍，不是检测误报（见 §6 可选建议）。
- **0.4.5 后（13:06:35–14:02:00）3 条 `sed_inplace` 全部为真**：
  1. `2026-12-18T05:19:10Z`：`... sed -i 's/npm:pi-mailbox@0\.11\.3/npm:pi-mailbox@0.12.0/g; ...' pi-plugins-ecosystem/test/catalog.test.mjs ...`
  2. `2026-12-18T05:57:27Z`：`... sed -i 's#/usr/bin/node /home#/usr/bin/node --no-warnings /home#' ~/.config/systemd/user/plugin-review.service ...`
  3. `2026-12-18T06:00:32Z`：`... sed -i 's/A1-docs.sh/a1-docs.sh/; ...' gate.sh ...`
  ⇒ **0.4.5 之后 `sed_inplace` 误报数 = 0**。

## 4. `not_read` / `redirect` / `tee` 观察

### 4.1 `not_read`（30d 280）

- 模板拆分：`was never read in this session ... keeps almost none of it` 175 条；`has not been read in this session ... full overwrite` 105 条。
- `toolName`：`write` 182、`edit` 97、`bash` 1。**`bash` 那 1 条是遥测口径假命中**：`2026-12-18T05:51:27.055Z` 命令 `cd ~/.pi/agent/sessions; ... grep -h -o 'write blocked by write-guard[^"]\{0,160\}' ...`，是**检查日志的 grep 输出**恰好以拦截文案开头，不是守卫拦截（该条落在 0.4.5 后窗口，所以 0.4.5 后实际真拦截 = 19 条；30d 严格 `not_read` = 279）。
  - 这是 `scripts/plugin-review.mjs` 分类器只看文本前缀、未校验 `toolName` 的口径问题，属 lane B 范围，本 lane 未改。
- 其余 279 条均为守卫设计内的「覆盖未读既有文件」：如 `docs/INDEX.md`、`.pi/boot-agents/*`、`.pi/plans/...`、`tools/*.py` 等，未见误报模式。

### 4.2 `redirect`（244）+ `append_redirect`（199）= 443

- 目标分布（按 snippet 粗分）：shell 展开/fail-closed 124、相对 `.pi/` 114、相对仓库 docs/tests/src 79、相对其它 59、绝对路径 27、`~` 17、未解析 23。
- 高频目标：`>> docs/PLAN.md` 23、`>> tests/ui_modules/ui_deploy.rs` 10、`>> .pi/memory/MEMORY.md` 8、`>> tests/ui_modules/ui_flow.rs` 8、`>> tests/ui_modules/ui_scene.rs` 7、`> $out` 5。
- 口径核对：0.4.0/0.4.5 已豁免临时目录（`$TMPDIR`/`/tmp`/`/var/tmp`）以及目标不存在的新文件；剩余都是既有文件或无法静态解析的展开目标。124 条「shell 展开/fail-closed」（`$out`、`$A/symlinks.txt`、`$R/logs/...`）是 2026-12-06 审计后的有意 fail-closed（防 `> $HOME/.bashrc` 类绕过），不是回归。整体是守卫本意命中。

### 4.3 `tee`（144）/ 其它

- `tee` 检测对任何 `tee` token 都命中（没有路径豁免），样本多为 `| tee /tmp/*.log`、`| tee .pi/plans/*/logs/*`；属已知较宽的绊线，是"值不值得拦"的默认语义取舍，不是实现 bug。
- `modified_since_read` 80（write 66 / edit 14）、`dd_of` 1，均为真实命中。

## 5. 取数命令与复现脚本

```bash
# 1) 0.4.5 提交时间
cd /home/xuqianhui/pi-plugins
git show -s --format='%h %ad %s' --date=iso 612a412
stat -c '%y %n' pi-file-write-guard/src/bashgate.ts

# 2) 扫描会话并打印窗口表 / sed 回放（脚本见下）
node /tmp/wg-repro.mjs
```

`/tmp/wg-repro.mjs`：

```js
import fs from "node:fs";
import path from "node:path";
import { detectBashMutation, maskQuoted } from "/home/xuqianhui/pi-plugins/pi-file-write-guard/src/bashgate.ts";

const ROOT = process.env.HOME + "/.pi/agent/sessions";
const DAY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const NOW = Date.parse("2026-12-18T14:02:00+08:00");
const REPORT_TS = Date.parse("2026-12-18T13:57:25+08:00");
const FIX = Date.parse("2026-12-18T13:06:35+08:00"); // commit 612a412
const dayOf = (ts) => DAY_FMT.format(new Date(ts));
const days = (n) => new Set(Array.from({ length: n }, (_, i) => dayOf(NOW - i * 86400000)));
const d30 = days(30), d7 = days(7);
const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
const count = (arr, fn = (r) => r.code) => sortObj(arr.reduce((o, r) => ((o[fn(r)] = (o[fn(r)] || 0) + 1), o), {}));

function classify(text) {
	if (/was never read in this session|has not been read in this session/.test(text)) return "not_read";
	if (/changed after you read it|has changed since it was read|changed since/.test(text)) return "modified_since_read";
	const m = text.match(/mutates a file outside the gated tools \(([a-z_]+):/);
	if (m) return `bash_mutation:${m[1]}`;
	if (/truncat/i.test(text)) return "truncated_write";
	if (text.startsWith("write blocked by write-guard")) return "write_other";
	if (text.startsWith("write-guard: this bash command")) return "bash_other";
	return null;
}

const files = [];
(function walk(dir) {
	let entries;
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const e of entries) {
		if (e.isDirectory()) { if (e.name !== "subagent-artifacts") walk(path.join(dir, e.name)); }
		else if (e.isFile() && e.name.endsWith(".jsonl")) {
			const p = path.join(dir, e.name);
			let st; try { st = fs.statSync(p); } catch { continue; }
			if (st.mtimeMs >= Date.parse("2026-11-10T00:00:00Z")) files.push(p);
		}
	}
})(ROOT);

const recs = [];
for (const p of files) {
	let text; try { text = fs.readFileSync(p, "utf8"); } catch { continue; }
	if (!text.includes("write blocked by write-guard") && !text.includes("write-guard: this bash command")) continue;
	const lines = text.split("\n"), blocks = [], ids = new Set();
	for (const raw of lines) {
		if (!raw || raw.length < 20 || !raw.includes('"role":"toolResult"')) continue;
		if (!raw.includes("write blocked by write-guard") && !raw.includes("write-guard: this bash command")) continue;
		let o; try { o = JSON.parse(raw); } catch { continue; }
		const msg = o.message || o;
		if (msg.role !== "toolResult") continue;
		const t = (msg.content || []).map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
		if (!(t.startsWith("write blocked by write-guard") || t.startsWith("write-guard: this bash command"))) continue;
		const code = classify(t);
		if (!code) continue;
		const ts = o.timestamp || new Date(msg.timestamp).toISOString();
		blocks.push({ file: p, ts, day: dayOf(Date.parse(ts)), code, text: t, toolCallId: msg.toolCallId || null, toolName: msg.toolName || null });
		if (msg.toolCallId) ids.add(msg.toolCallId);
	}
	if (!blocks.length) continue;
	const cmds = new Map();
	for (const raw of lines) {
		if (!raw.includes('"type":"toolCall"')) continue;
		let hit = false; for (const id of ids) if (raw.includes(id)) { hit = true; break; }
		if (!hit) continue;
		let o; try { o = JSON.parse(raw); } catch { continue; }
		const msg = o.message || o;
		for (const c of Array.isArray(msg.content) ? msg.content : []) {
			if (c && c.type === "toolCall" && ids.has(c.id)) cmds.set(c.id, c);
		}
	}
	for (const b of blocks) {
		const c = b.toolCallId ? cmds.get(b.toolCallId) : null;
		b.command = c && c.name === "bash" ? c.arguments?.command ?? null : null;
		recs.push(b);
	}
}

const w30 = recs.filter((r) => d30.has(r.day));
const w7 = recs.filter((r) => d7.has(r.day));
const pre = w30.filter((r) => Date.parse(r.ts) < FIX);
const post = w30.filter((r) => Date.parse(r.ts) >= FIX);
const w30AtReport = w30.filter((r) => Date.parse(r.ts) <= REPORT_TS);
console.log("30d@report:", w30AtReport.length, count(w30AtReport));
console.log("30d:", w30.length, count(w30));
console.log("7d:", w7.length, count(w7));
console.log("pre-0.4.5:", pre.length, count(pre));
console.log("post-0.4.5:", post.length, count(post));

const sed = w30.filter((r) => r.code === "bash_mutation:sed_inplace");
let still = 0, gone = 0;
const trig = {};
for (const r of sed) {
	if (!r.command) continue;
	const v = detectBashMutation(r.command);
	if (v && (v.kind === "sed_inplace" || v.kind === "perl_inplace")) still++;
	else {
		gone++;
		const toks = maskQuoted(r.command).split(/\s+/).filter(Boolean);
		const hit = toks.find((t) => t === "-i" || t === "--in-place" || (t.startsWith("-i") && t.length > 2)) ?? "?";
		trig[hit] = (trig[hit] || 0) + 1;
	}
}
console.log("sed_inplace 30d:", sed.length, "still-true:", still, "gone-fp:", gone, "fp-trigger:", sortObj(trig));
console.log("post sed_inplace:", post.filter((r) => r.code === "bash_mutation:sed_inplace").length);
const nr = w30.filter((r) => r.code === "not_read");
console.log("not_read toolName:", count(nr, (r) => r.toolName), "templates:", {
	neverRead: nr.filter((r) => /was never read in this session/.test(r.text)).length,
	hasNotBeenRead: nr.filter((r) => /has not been read in this session/.test(r.text)).length,
});
console.log("redirect:", w30.filter((r) => r.code === "bash_mutation:redirect").length,
	"append:", w30.filter((r) => r.code === "bash_mutation:append_redirect").length,
	"tee:", w30.filter((r) => r.code === "bash_mutation:tee").length);
```

实际输出（2026-12-18 14:02 CST 快照）：

```text
30d@report: 1331 { 'bash_mutation:sed_inplace': 382, not_read: 280, 'bash_mutation:redirect': 243, 'bash_mutation:append_redirect': 199, 'bash_mutation:tee': 144, modified_since_read: 80, 'bash_mutation:perl_inplace': 2, 'bash_mutation:dd_of': 1 }
30d: 1334 { 'bash_mutation:sed_inplace': 384, not_read: 280, 'bash_mutation:redirect': 244, 'bash_mutation:append_redirect': 199, 'bash_mutation:tee': 144, modified_since_read: 80, 'bash_mutation:perl_inplace': 2, 'bash_mutation:dd_of': 1 }
7d: 842 { 'bash_mutation:sed_inplace': 277, 'bash_mutation:redirect': 206, 'bash_mutation:append_redirect': 140, 'bash_mutation:tee': 113, not_read: 90, modified_since_read: 13, 'bash_mutation:perl_inplace': 2, 'bash_mutation:dd_of': 1 }
pre-0.4.5: 1314 { 'bash_mutation:sed_inplace': 381, not_read: 277, 'bash_mutation:redirect': 237, 'bash_mutation:append_redirect': 198, 'bash_mutation:tee': 138, modified_since_read: 80, 'bash_mutation:perl_inplace': 2, 'bash_mutation:dd_of': 1 }
post-0.4.5: 20 { 'bash_mutation:redirect': 7, 'bash_mutation:tee': 6, not_read: 3, 'bash_mutation:sed_inplace': 3, 'bash_mutation:append_redirect': 1 }
sed_inplace 30d: 384 still-true: 243 gone-fp: 141 fp-trigger: { '-i': 99, '-iE': 28, '-iname': 8, '-iv': 3, '-in': 2, '-interaction=nonstopmode': 1 }
post sed_inplace: 3
not_read toolName: { write: 182, edit: 97, bash: 1 } templates: { neverRead: 175, hasNotBeenRead: 105 }
redirect: 244 append: 199 tee: 144
```

## 6. 结论 / 决定

**决定：不改代码。** 本轮不修改 `pi-file-write-guard/**`（无 src/test/README/CHANGELOG 改动，不改版本号、不动 registry/catalog）。

理由：

1. **0.4.5 已修掉数据中全部可复现的 `sed_inplace` 误报**：30d 的 384 条 `sed_inplace` 里 141 条是旧版把其它工具的 `-i*`（`grep -iE`/`find -iname`/`xelatex -interaction`/`ffmpeg -i`/`git rebase -i`）当成 `sed -i` 的误报，0.4.5 的「按 simple-command 段、只在 sed/perl 自己 option 段找 `-i`」修法在回放中把它们全部消除；同时 141 条里没有真 `sed -i` 被漏掉。
2. **剩余拦截都是真命中**：243 条剩余 `sed_inplace` 全部对应可执行的 `sed -i`/`sed -i.bak`（含 `for ...; do sed -i` 循环与 `find -exec sed -i` 等），0 条残留误报；0.4.5 后窗口 3 条 `sed_inplace` 均为真 `sed -i`（误报 0）。
3. **`not_read` / `redirect` / `tee` 属守卫设计语义，不是 bug**：`not_read` 279 条是覆盖未读既有文件；`redirect`/`append_redirect` 剩余目标均为既有文件或 fail-closed 的 shell 展开（临时区/新文件已豁免）；`tee` 是较宽的绊线但同样是有意设计。改动这些默认语义会扩大本轮范围，且 PLAN §4 明确「不在本轮扩大默认 block/warn 语义」。
4. **证据不足/风险收益不成立**：唯一可称"低价值"的是 `/tmp` 上 87 条 `sed -i` 与部分 `tee`，但要让它们豁免需要从任意 shell 命令解析目标路径并复用临时区/存在性判据（`sed -i` 可多目标、brace/引号/变量），不是低风险小修；且会改变默认行为语义，需另批裁定。

可选建议（未实施）：

- **项目/全局配置降级 bash 面**（无需改码）：在 `<cwd>/.pi/write-guard.json` 或 `~/.pi/agent/extensions/write-guard.json` 写 `{ "codes": { "bash_mutation": "warn" } }`，或临时用 `PI_WRITE_GUARD_BASH=warn`。只影响 bash 绊线，`not_read` 等三个门仍保持 block（参见 `README.md` 配置/开关表）。
- **后续另批（若确实要降 tmp 噪声）**：把 `isExemptTarget` 的「临时区 / 新文件」豁免扩展到 `sed -i`、`tee` 的目标（同样要求静态可解析，fail-closed）；可覆盖约 87/243 条 sed 与多数 tee-to-/tmp。需单独评审默认语义。
- **plugin-review（lane B）口径收紧**：拦截计数校验 `toolName`（`write blocked by write-guard` 只认 write/edit；`write-guard: this bash command` 只认 bash），可消掉本报告发现的 1 条 bash grep 输出假命中；另外 30d 窗口含 0.4.5 前历史，下次周报会看到 `sed_inplace` 明显下降。

## 7. 验收

- `cd /home/xuqianhui/pi-plugins/pi-file-write-guard && timeout -k 10 600 npm test` → **88 tests / 88 pass / 0 fail**（suites 19）。
- `pi-file-write-guard/**` 无改动（本 lane 仅新增本报告 `.pi/plans/plugin-review-fixes-20261218/C-write-guard.md`）；无 commit / push / publish / 版本号 / registry 改动。
