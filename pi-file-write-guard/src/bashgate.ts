/**
 * Bash file-mutation detection — the bypass path around the write/edit gates.
 *
 * A guard on `write`/`edit` does not reduce what the agent can do while `bash` can write the same
 * bytes with a heredoc or `sed -i`: the mutation just moves to a tool where neither the guard nor the
 * reviewable diff applies. This module recognises the mutating shapes in a command string so the
 * extension can at least mark them (warn by default, block when configured) and steer the model back
 * to `edit` / `write`.
 *
 * Pure module: string in, verdict out; no fs access, fully unit-testable. False negatives are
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

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const BASH_MUTATION_KINDS = [
	"redirect",
	"append_redirect",
	"sed_inplace",
	"perl_inplace",
	"tee",
	"dd_of",
	"truncate",
] as const;

export type BashMutationKind = (typeof BASH_MUTATION_KINDS)[number];

export interface BashMutation {
	/** Short machine-ish tag for the matched shape. */
	kind: BashMutationKind;
	/** The fragment of the command that triggered the verdict. */
	snippet: string;
}

/**
 * 多个形状同时命中时的取用顺序：越靠前越危险（`dd of=/dev/sdb; sed -i x f` 必须先报 dd_of，
 * 否则按 kind 配档时 dd 的硬拦会被 sed 的降档盖掉）。
 */
const DANGER_ORDER: readonly BashMutationKind[] = [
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

export interface RedirectTargetOptions {
	/** 相对目标按此目录解析（extension 传 `ctx.cwd`）。 */
	cwd?: string;
	/** 目标是否存在；缺省 `fs.existsSync`，测试可注入。 */
	exists?: (absolutePath: string) => boolean;
	/**
	 * 视为临时目录的前缀。缺省 `[os.tmpdir(), "/tmp", "/var/tmp"]`（去重）：
	 * **不能只认 `os.tmpdir()`** —— pi 的托管会话把 `TMPDIR` 指到 `~/.cache/<私有目录>`，
	 * 那样 `> /tmp/x`（历史上 9k+ 条命令的 scratch 输出）会被当成「非临时目标」，
	 * 一旦 `codes.bash_mutation` 从 warn 翻 block 就是大面积误杀（2026-12-10 普查实测）。
	 */
	tmpDirs?: string[];
}

/**
 * 默认的「临时目录」集合：`os.tmpdir()`（尊重 `TMPDIR`）+ 约定俗成的 `/tmp`、`/var/tmp`。
 * 去重后保持顺序；`os.tmpdir()` 常被指到 `~/.cache/...`，所以三条都要认（见 `tmpDirs` 注释）。
 * 每次都现算，不在模块级缓存（`TMPDIR` 在测试里会变）。
 */
export function defaultTmpDirs(): string[] {
	const dirs = [tmpdir(), "/tmp", "/var/tmp"].filter((dir) => typeof dir === "string" && dir.length > 0);
	return [...new Set(dirs.map((dir) => posixPath(dir).replace(/\/+$/, "")))];
}

/**
 * 重定向/dd 的共同豁免：临时目录下的目标、尚不存在的新文件（写它覆盖不了任何人）、
 * 以及**字面前缀落在临时根下且无 `..`** 的展开写法（`> /tmp/$b.log`）。
 * 判不了落点的（`~`、`$HOME/...`）一律按变异处理（fail-closed）。
 */
function isExemptTarget(
	target: string,
	options: RedirectTargetOptions,
	{ allowDev = true }: { allowDev?: boolean } = {},
): boolean {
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
function posixPath(path: string): string {
	return path.split("\\").join("/");
}

function underDir(absolutePath: string, dir: string): boolean {
	const base = posixPath(dir).replace(/\/+$/, "");
	const target = posixPath(absolutePath);
	return target === base || target.startsWith(`${base}/`);
}

/**
 * 把不可能是 shell 语法的部分抹成等长空格：
 *   - 单引号 / 双引号里的正文（`echo "a > b"` 的 `>` 不是重定向）；
 *   - heredoc 正文（`cat <<'EOF' ... EOF`）。
 * 抹成等长空格是为了让下面的正则命中的偏移能直接回切原文当 snippet。
 */
export function maskQuoted(command: string): string {
	const out: string[] = [];
	let i = 0;
	let quote: "'" | '"' | null = null;
	const heredocs: string[] = [];
	const blank = (ch: string) => (ch === "\n" ? "\n" : " ");

	while (i < command.length) {
		const ch = command[i] as string;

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
			out.push(ch, command[i + 1] as string);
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
				heredocs.push(m[2] as string);
				out.push(" ".repeat(m[0].length));
				i += m[0].length;
				continue;
			}
		}

		if (ch === "\n" && heredocs.length > 0) {
			out.push("\n");
			i += 1;
			// 直接跳到该 heredoc 的终止行（含终止行本身一起抹掉）
			const lines = command.slice(i).split("\n");
			let consumed = 0;
			for (let n = 0; n < lines.length; n++) {
				const line = lines[n] ?? "";
				const isEnd = line.trim() === heredocs[0] || line.trim() === heredocs[0]?.replace(/^-/, "");
				consumed += line.length + 1;
				if (isEnd) break;
				out.push(" ".repeat(line.length), "\n");
			}
			heredocs.shift();
			i += consumed;
			continue;
		}

		out.push(ch);
		i += 1;
	}
	return out.join("");
}

function tokens(command: string): string[] {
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
 * `-i` 前缀只认 in-place 的合法写法：`-i`、`--in-place`、`-i.bak`（GNU 后缀）、`-iE`/`-ni`（短簇），
 * 不认 `-iname`/`-interaction` 这类长选项。
 */
function inPlaceFlag(toks: string[], toolIdx: number): string | undefined {
	for (let i = toolIdx + 1; i < toks.length; i += 1) {
		const t = toks[i] as string;
		if (!t.startsWith("-") || t === "-" || t.startsWith("--")) {
			if (t === "--in-place") return t;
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
export function detectBashMutations(command: string, options: RedirectTargetOptions = {}): BashMutation[] {
	const masked = maskQuoted(command);
	const toks = tokens(masked);
	const hits = new Map<BashMutationKind, BashMutation>();
	const add = (kind: BashMutationKind, snippet: string): void => {
		if (!hits.has(kind)) hits.set(kind, { kind, snippet });
	};

	// In-place editors: `sed -i`, `sed -i.bak`, `perl -i`, `perl -i.bak`, `--in-place`.
	// 按 simple-command 段逐个看：`sed -n … | grep -i` 里的 `-i` 不属于 sed（见 inPlaceFlag）。
	for (const segment of masked.split(/[;|&\n]+/)) {
		const segToks = tokens(segment);
		for (let i = 0; i < segToks.length; i += 1) {
			const base = (segToks[i] as string).split("/").pop();
			if (base !== "sed" && base !== "perl") continue;
			const flag = inPlaceFlag(segToks, i);
			if (flag) {
				add(base === "perl" ? "perl_inplace" : "sed_inplace", `${base} ${flag}`);
			}
			break; // 同一个 sed 只判一次
		}
	}

	// dd of=<file> — block-level overwrite. 与重定向同一套豁免：临时区/尚不存在的新文件放行
	// （`dd if=kernel.img of=/tmp/x.bin` 这类切片取证是 scratch 输出，不是「覆盖别人的既有文件」）。
	const ddIdx = toks.findIndex((t) => t === "dd" || t.endsWith(";dd"));
	if (ddIdx !== -1) {
		const of = toks.find((t) => /^of=\S+/.test(t));
		if (of) {
			// token 里可能粘着命令分隔符（`of=out.bin;`），先剥掉再判豁免。
			const target = of.slice(3).replace(/[;|&]+$/, "");
			// `/dev/*` 对 dd 是**优先**命中的危险目标（覆盖块设备），不吃「不存在/临时区」豁免
			if (target.startsWith("/dev/") || !isExemptTarget(target, options, { allowDev: false })) {
				add("dd_of", of);
			}
		}
	}

	// truncate -s …
	if (toks.some((t) => /(^|[;/|&])truncate$/.test(t))) {
		add("truncate", "truncate");
	}

	// tee [file…] — writes its file arguments. 2026-12-18：文件参数与重定向同一套豁免口径
	// （临时根 / 尚不存在的新文件放行；判不了落点的展开写法 fail-closed），`tee /tmp/*.log` 不再误伤。
	for (const segment of masked.split(/[;|&\n]+/)) {
		const segToks = tokens(segment);
		for (let i = 0; i < segToks.length; i += 1) {
			const base = (segToks[i] as string).split("/").pop();
			if (base !== "tee") continue;
			for (let j = i + 1; j < segToks.length; j += 1) {
				const arg = segToks[j] as string;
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

	// Output redirection: `> file`, `>> file`, `>file`, `&> file`. 豁免口径见 `isExemptTarget()`
	// （fd dup、/dev/*、临时区、尚不存在的新文件；判不了落点的展开写法 fail-closed）。
	for (const match of masked.matchAll(REDIRECT_RE)) {
		const target: string = match[1] ?? "";
		if (isExemptTarget(target, options)) continue;
		const start = match.index ?? 0;
		const snippet = command.slice(start, start + match[0].length).trim();
		const kind = match[0].startsWith(">>") ? "append_redirect" : "redirect";
		add(kind, snippet);
	}

	return [...hits.values()].sort((a, b) => DANGER_ORDER.indexOf(a.kind) - DANGER_ORDER.indexOf(b.kind));
}

/** First (most dangerous) mutating shape in the command, or undefined when nothing recognised matches. */
export function detectBashMutation(command: string, options: RedirectTargetOptions = {}): BashMutation | undefined {
	return detectBashMutations(command, options)[0];
}

export function bashMutationReason(
	command: string,
	mutation: BashMutation,
	mode: "block" | "warn" | "warn_after_block" | "off" = "block",
): string {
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
