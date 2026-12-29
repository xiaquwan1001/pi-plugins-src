/**
 * pi-bash-guard —— bash 变异面判据的唯一实现面（L1 库）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `index.d.mts`：发布出口 `pi-bash-guard` 要从 node_modules
 * 被纯 Node 直接 import，所以零 runtime 依赖（只用 node: 内置）、不 import 宿主 pi，也不 import 其他
 * workspace 包。类型真源是 `index.d.mts`，改签名两侧一起改。
 *
 * 两个面都在这里（原 `pi-file-write-guard/src/bashgate.ts` + `src/bashface.ts` 全量迁入，逻辑逐字保持）：
 *   1. 检测：`BASH_MUTATION_KINDS` / `DANGER_ORDER` / `defaultTmpDirs` / `maskQuoted` /
 *      `detectBashMutations` / `detectBashMutation` / `bashMutationReason`。
 *   2. 开关与档位：`BASH_FACE_ENV` / `bashFaceModeFromEnv` / `resolveBashFaceMode` /
 *      `resolveBashKindMode` / `evaluateBashFace` / `DEFAULT_BASH_KINDS`。
 *
 * 边界：本库只做「命令字符串 → 变异命中 + 档位」的纯判定；读配置、缓存、拦截/放行、工具事件接线
 * 留在 `pi-file-write-guard`（它是唯一的 `tool_call` / `tool_result` 守门链）。本库不碰文件系统写入、
 * 不写盘、不注册 tool/command/事件。
 */

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/**
 * Bash file-mutation detection — the bypass path around the write/edit gates.
 *
 * A guard on `write`/`edit` does not reduce what the agent can do while `bash` can write the same
 * bytes with a heredoc or `sed -i`: the mutation just moves to a tool where neither the guard nor the
 * reviewable diff applies. This module recognises the mutating shapes in a command string so the
 * extension can at least mark them (warn by default, block when configured) and steer the model back
 * to `edit` / `write`.
 *
 * Pure module: string in, verdict out; no fs writes, fully unit-testable. False negatives are
 * expected (arbitrary shell is Turing-complete); the goal is to catch the common accidental shapes,
 * not to sandbox bash.
 *
 * 2026-12-05：匹配前先把「引号内容」和 heredoc 正文抹成空格（保留偏移），否则
 * `git commit -m "fix: a > b"`、`rg "foo>bar" src/` 都会被当成文件重定向（审计实测）。
 *
 * 2026-12-06（审计 §2.6）：重定向目标只在「可能覆盖别人的既有文件」时才算变异——
 * 落在 `os.tmpdir()`/`$TMPDIR` 下（日志、临时输出）或目标本来就不存在（新建文件）都放行，
 * 与 `not_read`「新文件不可能覆盖别人」同口径。已存在的非临时文件照旧检出。
 *
 * 2026-12-06（复核 p1-2，修 §2.6 引入的回归）：上面两条放行都要求目标**能静态解析**。
 * 带 `~`/`$VAR`/反引号/glob 的目标要由 shell 展开，静态拼出来的 `<cwd>/~/…` 不是 shell 真正写的
 * 那个文件，`exists()` 必然为假 ⇒ `echo hi > ~/.bashrc`、`> $HOME/.bashrc` 被整条放过。
 * 现在先判「能否静态解析」，判不了就按变异处理（fail-closed：展开后可能落在一个既有文件上）。
 */

export const BASH_MUTATION_KINDS = [
	"redirect",
	"append_redirect",
	"sed_inplace",
	"perl_inplace",
	"tee",
	"dd_of",
	"truncate",
];

/**
 * 多个形状同时命中时的取用顺序：越靠前越危险（`dd of=/dev/sdb; sed -i x f` 必须先报 dd_of，
 * 否则按 kind 配档时 dd 的硬拦会被 sed 的降档盖掉）。
 */
export const DANGER_ORDER = [
	"dd_of",
	"truncate",
	"redirect",
	"append_redirect",
	"tee",
	"sed_inplace",
	"perl_inplace",
];

const REDIRECT_RE = /(?:>>?|&>>?)\s*([^\s;&|<>]+)/g;
/** Targets that are conventionally not file mutations. */
const REDIRECT_SKIP = new Set(["&1", "&2", "&-", "/dev/null", "/dev/zero", "/dev/full"]);
/**
 * 需要 shell 展开的目标写法：`~`（家目录）、`$VAR`/`$(…)`、反引号、glob 元字符（`*?[`）。
 * 命中即无法静态判定落点，`exists()` / 临时目录两条豁免都不再可信。
 */
const SHELL_EXPANDED_TARGET = /[~$`*?[]/;
/** 同一组里只需要 fail-closed 的那几个：glob（`*?[`）可能匹配到临时目录里的符号链接，落点真的不可知。 */
const GLOB_TARGET = /[*?[]/;

/**
 * 默认的「临时目录」集合：`os.tmpdir()`（尊重 `TMPDIR`）+ 约定俗成的 `/tmp`、`/var/tmp`。
 * 去重后保持顺序；`os.tmpdir()` 常被指到 `~/.cache/...`，所以三条都要认（见 `isExemptTarget` 注释）。
 * 每次都现算，不在模块级缓存（`TMPDIR` 在测试里会变）。
 */
export function defaultTmpDirs() {
	const dirs = [tmpdir(), "/tmp", "/var/tmp"].filter((dir) => typeof dir === "string" && dir.length > 0);
	return [...new Set(dirs.map((dir) => posixPath(dir).replace(/\/+$/, "")))];
}

/**
 * 重定向/dd 的共同豁免：临时目录下的目标、尚不存在的新文件（写它覆盖不了任何人）、
 * 以及**字面前缀落在临时根下且无 `..`** 的展开写法（`> /tmp/$b.log`）。
 * 判不了落点的（`~`、`$HOME/...`）一律按变异处理（fail-closed）。
 */
function isExemptTarget(target, options, { allowDev = true } = {}) {
	if (target.length === 0 || REDIRECT_SKIP.has(target)) return true;
	// `dd of=/dev/sdb` 是**最**该拦的那种（覆盖块设备），所以 dd 不接受 /dev/* 豁免。
	if (allowDev && target.startsWith("/dev/")) return true;
	const cwd = options.cwd ?? process.cwd();
	const tmpDirs = options.tmpDirs ?? defaultTmpDirs();
	const literal = posixPath(target);
	const inTmpRoot = tmpDirs.some((dir) => {
		const base = posixPath(dir).replace(/\/+$/, "");
		return literal === base || literal.startsWith(`${base}/`);
	});
	// `..` 一出现，路径就不再是「这个目录下面的东西」（`/tmp/../etc/passwd` 是 /etc/passwd）：
	// 任何豁免都不成立，fail-closed。
	if (literal.split("/").includes("..")) return false;
	if (SHELL_EXPANDED_TARGET.test(target)) {
		// 字面前缀已在临时根下、且没有 glob ⇒ 展开后仍只可能落在临时区（`$var` 不能重定根）。
		return inTmpRoot && !GLOB_TARGET.test(target);
	}
	if (inTmpRoot) return true;
	const resolved = isAbsolute(target) ? target : resolve(cwd, target);
	const exists = options.exists ?? existsSync;
	return !exists(resolved);
}

/** win32 与 posix 的路径分隔符都归一成 `/` 再比前缀。 */
function posixPath(path) {
	return path.split("\\").join("/");
}

/**
 * 把不可能是 shell 语法的部分抹成等长空格：
 *   - 单引号 / 双引号里的正文（`echo "a > b"` 的 `>` 不是重定向）；
 *   - heredoc 正文（`cat <<'EOF' ... EOF`）。
 * 抹成等长空格是为了让下面的正则命中的偏移能直接回切原文当 snippet。
 */
export function maskQuoted(command) {
	const out = [];
	let i = 0;
	let quote = null;
	const heredocs = [];
	const blank = (ch) => (ch === "\n" ? "\n" : " ");

	while (i < command.length) {
		const ch = command[i];

		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				out.push(" ", " ");
				i += 2;
				continue;
			}
			if (ch === quote) {
				quote = null;
				out.push(blank(ch));
				i += 1;
				continue;
			}
			out.push(blank(ch));
			i += 1;
			continue;
		}

		if (ch === "\\" && i + 1 < command.length) {
			out.push(ch, command[i + 1]);
			i += 2;
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			out.push(" ");
			i += 1;
			continue;
		}

		// heredoc 起始：<<[-]?['"]?WORD['"]?  → 记下终止词，正文整段抹掉
		if (ch === "<" && command[i + 1] === "<") {
			const rest = command.slice(i);
			const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(rest);
			if (m) {
				heredocs.push(m[2]);
				out.push(" ".repeat(m[0].length));
				i += m[0].length;
				continue;
			}
		}

		if (ch === "\n" && heredocs.length > 0) {
			out.push("\n");
			i += 1;
			// 直接跳到该 heredoc 的终止行（含终止行本身一起抹掉）。
			// 遮蔽必须与原串**等长**（保留换行、终止行也补齐空格），否则 mask 后的
			// 匹配偏移与原文偏移错位，下面按 command 原串回切 snippet 会切错。
			const endWord = heredocs.shift();
			while (i < command.length) {
				const nl = command.indexOf("\n", i);
				const lineEnd = nl === -1 ? command.length : nl;
				const line = command.slice(i, lineEnd);
				const trimmed = line.trim();
				const isEnd = trimmed === endWord || trimmed === endWord?.replace(/^-/, "");
				out.push(" ".repeat(line.length));
				i = lineEnd;
				if (i < command.length) {
					out.push("\n");
					i += 1;
				}
				if (isEnd) break;
			}
			continue;
		}

		out.push(ch);
		i += 1;
	}
	return out.join("");
}

function tokens(command) {
	return command.split(/\s+/).filter((t) => t.length > 0);
}

/**
 * 在「sed/perl 自己的 option 段」里找 in-place 开关。
 *
 * 只看同一个 simple-command 段、且 **遇第一个非 `-` 参数即停**（那是 sed 的 script / perl 的脚本名）。
 * 2026-12-18 修：旧实现在整条命令的全部 token 里找 `-i*`，于是
 * `sed -n 1,80p f | grep -iE x`、`find . -iname '*.rs'`、`xelatex -interaction=nonstopmode` 都被
 * 判成 `sed -i`（近 30 天 141/380 次 sed_inplace 是误报；近 7 天占全部拦截 14%）。
 *
 * `-i` 前缀只认 in-place 的合法写法：`-i`、`--in-place`（含 `--in-place=SUFFIX`）、`-i.bak`（GNU 后缀）、`-iE`/`-ni`（短簇），
 * 不认 `-iname`/`-interaction` 这类长选项。
 */
function inPlaceFlag(toks, toolIdx) {
	for (let i = toolIdx + 1; i < toks.length; i += 1) {
		const t = toks[i];
		if (!t.startsWith("-") || t === "-" || t.startsWith("--")) {
			if (t === "--in-place" || /^--in-place=/.test(t)) return t;
			if (!t.startsWith("-") || t === "-") break; // script / 文件名：option 段结束
			continue;
		}
		if (t === "-i") return t;
		if (/^-i\.[^\s]+$/.test(t)) return t; // -i.bak
		if (/^-i[A-Za-z0-9]{1,2}$/.test(t)) return t; // -iE / -ibk
		if (/^-[A-Za-z]{1,4}$/.test(t) && t.includes("i")) return t; // -ni / -pi / -Ei
		// 带参数的选项：下一个 token 是它的值，不是新的 option。
		if (t === "-e" || t === "-f" || t === "--expression" || t === "--file") i += 1;
	}
	return undefined;
}

/**
 * All recognised mutating shapes in the command, most dangerous first.
 *
 * 2026-12-18 档位 B：`detectBashMutation` 以前只返回第一个命中且 sed 优先于 dd，
 * `dd of=/dev/sdb; sed -i x f` 会因 sed 被降档而漏掉 dd 的硬拦；现在收齐全部命中再按危险度排序。
 */
export function detectBashMutations(command, options = {}) {
	const masked = maskQuoted(command);
	const toks = tokens(masked);
	const segments = masked.split(/[;|&\n]+/);
	const hits = new Map();
	const add = (kind, snippet) => {
		if (!hits.has(kind)) hits.set(kind, { kind, snippet });
	};

	collectInPlaceHits(segments, add);
	collectDdHit(toks, options, add);
	collectTruncateHit(toks, add);
	collectTeeHits(segments, options, add);
	collectRedirectHits(command, masked, options, add);

	return [...hits.values()].sort((a, b) => DANGER_ORDER.indexOf(a.kind) - DANGER_ORDER.indexOf(b.kind));
}

/**
 * In-place editors: `sed -i`, `sed -i.bak`, `perl -i`, `perl -i.bak`, `--in-place`.
 * 按 simple-command 段逐个看：`sed -n … | grep -i` 里的 `-i` 不属于 sed（见 inPlaceFlag）。
 */
function collectInPlaceHits(segments, add) {
	for (const segment of segments) {
		const segToks = tokens(segment);
		for (let i = 0; i < segToks.length; i += 1) {
			const base = segToks[i].split("/").pop();
			if (base !== "sed" && base !== "perl") continue;
			const flag = inPlaceFlag(segToks, i);
			if (flag) {
				add(base === "perl" ? "perl_inplace" : "sed_inplace", `${base} ${flag}`);
			}
			break; // 同一个 sed 只判一次
		}
	}
}

/**
 * `dd of=<file>` — block-level overwrite. 与重定向同一套豁免：临时区/尚不存在的新文件放行
 * （`dd if=kernel.img of=/tmp/x.bin` 这类切片取证是 scratch 输出，不是「覆盖别人的既有文件」）。
 */
function collectDdHit(toks, options, add) {
	const ddIdx = toks.findIndex((t) => t === "dd" || t.endsWith(";dd"));
	if (ddIdx === -1) return;
	const of = toks.find((t) => /^of=\S+/.test(t));
	if (!of) return;
	// token 里可能粘着命令分隔符（`of=out.bin;`），先剥掉再判豁免。
	const target = of.slice(3).replace(/[;|&]+$/, "");
	// `/dev/*` 对 dd 是**优先**命中的危险目标（覆盖块设备），不吃「不存在/临时区」豁免
	if (target.startsWith("/dev/") || !isExemptTarget(target, options, { allowDev: false })) {
		add("dd_of", of);
	}
}

/** `truncate -s …` */
function collectTruncateHit(toks, add) {
	if (toks.some((t) => /(^|[;/|&])truncate$/.test(t))) {
		add("truncate", "truncate");
	}
}

/**
 * `tee [file…]` — writes its file arguments. 2026-12-18：文件参数与重定向同一套豁免口径
 * （临时根 / 尚不存在的新文件放行；判不了落点的展开写法 fail-closed），`tee /tmp/*.log` 不再误伤。
 */
function collectTeeHits(segments, options, add) {
	for (const segment of segments) {
		const segToks = tokens(segment);
		for (let i = 0; i < segToks.length; i += 1) {
			const base = segToks[i].split("/").pop();
			if (base !== "tee") continue;
			for (let j = i + 1; j < segToks.length; j += 1) {
				const arg = segToks[j];
				if (arg.startsWith("-")) continue;
				if (arg.includes(">") || arg.includes("<")) break; // 后面的重定向交给重定向判据
				if (!isExemptTarget(arg, options)) {
					add("tee", `tee ${arg}`);
					break;
				}
			}
			break;
		}
	}
}

/**
 * Output redirection: `> file`, `>> file`, `>file`, `&> file`. 豁免口径见 `isExemptTarget()`
 * （fd dup、/dev/*、临时区、尚不存在的新文件；判不了落点的展开写法 fail-closed）。
 */
function collectRedirectHits(command, masked, options, add) {
	for (const match of masked.matchAll(REDIRECT_RE)) {
		const target = match[1] ?? "";
		if (isExemptTarget(target, options)) continue;
		const start = match.index ?? 0;
		const snippet = command.slice(start, start + match[0].length).trim();
		const kind = match[0].startsWith(">>") ? "append_redirect" : "redirect";
		add(kind, snippet);
	}
}

/** First (most dangerous) mutating shape in the command, or undefined when nothing recognised matches. */
export function detectBashMutation(command, options = {}) {
	return detectBashMutations(command, options)[0];
}

export function bashMutationReason(command, mutation, mode = "block") {
	// The escape hint must match the resolved severity: `warn_after_block` releases the next identical
	// attempt with a warning, while `block` keeps the third-identical-attempt escape.
	const escape =
		mode === "block"
			? "a third identical attempt is released."
			: mode === "warn_after_block"
				? "the next identical attempt is released with a warning."
				: "re-running it is allowed with a warning.";
	return [
		`write-guard: this bash command mutates a file outside the gated tools (${mutation.kind}: \`${mutation.snippet}\`).`,
		"File changes through bash bypass the reviewable diff and the write/edit gates, and the model's copy is never checked against what was on disk.",
		"Prefer:",
		"  1. targeted change: edit (oldText/newText);",
		"  2. create/replace a file: write;",
		`  3. the bash form is genuinely the right tool (piping, permissions, huge files): re-run the same command; ${escape}`,
		`(write-guard: bash_mutation)`,
	].join("\n");
}

// ───────────────────────────── bash 面：开关与档位 ─────────────────────────────
/**
 * bash 变异面（**可选面**）：write/edit 的守门之外，唯一还能把同样字节写进磁盘的路径就是 bash。
 *
 * 开关有三层，都只影响本面（不碰 write/edit 的另外三个门）：
 *   1. 进程级：环境变量 `PI_WRITE_GUARD_BASH=off|warn|block`（临时试、CI、或某台机器不想要）；
 *   2. 配置级按 kind：`bashKinds.<kind>`（`write-guard.json`，默认表：dd_of/truncate=block，
 *      sed_inplace/perl_inplace/redirect/append_redirect/tee=warn_after_block）；
 *   3. 配置级兜底：`codes.bash_mutation`（kind 没配时用它；显式写它会清掉默认按 kind 表，
 *      由调用方 `pi-file-write-guard/src/config.ts` 的解析器负责）；
 *   env 优先（它更像「这次运行」而不是「这个仓的规矩」）。env `off` 直接跳过（连检测都不跑）；
 *   配置级 `off` 仍会跑一次检测，但所有 kind 都判为不拦/不报（结果等价于关）。
 */

/** 进程级开关的名字（写进 README/诊断文案）。 */
export const BASH_FACE_ENV = "PI_WRITE_GUARD_BASH";

/** 档位 B（0.5.0）：bash 面里高频低危的 kind 默认「首次阻断、之后警告」；dd/truncate 保持硬拦。 */
export const DEFAULT_BASH_KINDS = {
	sed_inplace: "warn_after_block",
	perl_inplace: "warn_after_block",
	redirect: "warn_after_block",
	append_redirect: "warn_after_block",
	tee: "warn_after_block",
};

/** 从 env 读本面档位：只认三个合法值；空/未设/写错一律 `undefined`（不覆盖配置，也不报错）。 */
export function bashFaceModeFromEnv(env = process.env) {
	const raw = (env[BASH_FACE_ENV] ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "warn" || raw === "block") return raw;
	return undefined;
}

/** 本面的兜底档位（不区分 kind）：env 优先，其次 `codes.bash_mutation`。 */
export function resolveBashFaceMode(config, env = process.env) {
	const envMode = bashFaceModeFromEnv(env);
	if (envMode) return envMode;
	if (config.mode === "warn") return "warn";
	return config.codes.bash_mutation;
}

/**
 * 某一种 bash 变异形状的实际档位：env（整面覆盖）> legacy `mode: "warn"` > `bashKinds[kind]` >
 * `codes.bash_mutation` 兜底。
 */
export function resolveBashKindMode(config, kind, env = process.env) {
	const envMode = bashFaceModeFromEnv(env);
	if (envMode) return envMode;
	if (config.mode === "warn") return "warn";
	return config.bashKinds[kind] ?? config.codes.bash_mutation;
}

/**
 * 判定一次 bash 调用要不要进本面。
 *
 * 返回 `null` = 与本面无关（不是变异的命令 / 整包关了 / 每个命中 kind 的档位都是 `off`）。
 * 返回 verdict = 最危险的那个**非 off** 命中（`detectBashMutations` 已按危险度排序，dd_of 在
 * sed_inplace 之前），档位随 verdict.mode 返回（调用方的 `releaseOrBlock` 已有「第三次放行」的逃生门）。
 */
export function evaluateBashFace({ command, config, cwd, env = process.env }) {
	if (!config.enabled) return null;
	if (bashFaceModeFromEnv(env) === "off") return null;
	if (typeof command !== "string" || !command.trim()) return null;
	for (const mutation of detectBashMutations(command, { cwd })) {
		const mode = resolveBashKindMode(config, mutation.kind, env);
		if (mode === "off") continue;
		return { mutation, mode, reason: bashMutationReason(command, mutation, mode) };
	}
	return null;
}
