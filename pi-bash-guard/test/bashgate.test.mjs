import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { defaultTmpDirs, detectBashMutation, detectBashMutations, maskQuoted } from "../index.mjs";

// 重定向的放行判据要看真实路径（审计 §2.6：临时目录 / 新文件），所以每个用例在自己的临时 cwd 里跑。
let cwd = "";
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "bash-guard-bash-"));
});

// 工作区本身就在 os.tmpdir() 下，默认判据会把它当临时目录；这里把「临时目录」挪到一个不会用到的子目录，
// 好让被测目标算「非临时目录里的已存在文件」。真正验默认值的那两条用例会显式不传 tmpDirs。
const NOT_TMP = join(tmpdir(), "bash-guard-not-a-tmpdir");

/** 造一个「已存在、非临时目录」的目标文件，并返回它相对 cwd 的路径。 */
function existing(name) {
	const path = join(cwd, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "");
	return name;
}

const detect = (command) => detectBashMutation(command, { cwd, tmpDirs: [NOT_TMP] });
const detectWithDefaults = (command) => detectBashMutation(command, { cwd });

describe("bash mutation detection", () => {
	it("flags in-place editors", () => {
		assert.equal(detect("sed -i 's/a/b/' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("sed -i.bak 's/a/b/' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("sed --in-place=.bak 's/a/b/' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("perl -i -pe 's/a/b/' f.txt")?.kind, "perl_inplace");
		assert.equal(detect("cd /tmp && sed --in-place s/1/2/ x.conf")?.kind, "sed_inplace");
	});

	it("flags redirections but not fd dups or /dev targets", () => {
		assert.equal(detect(`echo hi > ${existing("out.txt")}`)?.kind, "redirect");
		assert.equal(detect(`grep x f >> ${existing("log")}`)?.kind, "append_redirect");
		assert.equal(detect(`cat <<'EOF' > ${existing("conf.ini")}`)?.kind, "redirect");
		assert.equal(detect(`python3 gen.py > ${existing("out")} 2>&1`)?.kind, "redirect");
		assert.equal(detect("cmd > /dev/null 2>&1"), undefined);
		assert.equal(detect("ls; cat f 2>&1"), undefined);
	});

	it("flags tee, dd and truncate", () => {
		assert.equal(detect(`make | tee ${existing("build.log")}`)?.kind, "tee");
		assert.equal(detect("dd if=img of=/dev/sdb")?.kind, "dd_of");
		assert.equal(detect("truncate -s 0 huge.log")?.kind, "truncate");
	});

	// 2026-12-18（档位 B）：tee 的文件参数与重定向同一豁免口径（临时根 / 尚不存在的新文件放行）。
	it("applies the redirect exemption to tee file arguments", () => {
		const real = existing("build.log");
		assert.equal(detect(`make | tee ${real}`)?.kind, "tee");
		assert.equal(detect(`make | tee -a ${real}`)?.kind, "tee");
		// 新文件：与 `>` 同口径，不构成覆盖既有文件。
		assert.equal(detect("make | tee fresh.log"), undefined);
		// 临时根下的既有文件同样放行。
		const scratch = join(tmpdir(), "bg-tee-scratch.log");
		writeFileSync(scratch, "seed\n");
		assert.equal(detectWithDefaults(`make | tee ${scratch}`), undefined);
		assert.equal(detectWithDefaults("make | tee /tmp/bg-tee-scratch.log"), undefined);
		// fail-closed：要 shell 展开的目标照旧命中。
		assert.equal(detectWithDefaults("make | tee ~/.bashrc")?.kind, "tee");
	});

	// 2026-12-18（档位 B）：多形状同时命中时按危险度排序，dd_of 先于 sed_inplace（否则按 kind 降档会漏掉 dd）。
	it("returns every hit ordered by danger, so dd wins over sed in one command", () => {
		const command = "dd if=/dev/zero of=/dev/sdb; sed -i 's/a/b/' existing.txt";
		assert.equal(detect(command)?.kind, "dd_of");
		const kinds = detectBashMutations(command, { cwd, tmpDirs: [NOT_TMP] }).map((m) => m.kind);
		assert.equal(kinds[0], "dd_of");
		assert.ok(kinds.includes("sed_inplace"), `应同时报出 sed_inplace，实际：${JSON.stringify(kinds)}`);
		// 重定向 + sed 同现时两条都在，且 redirect 排在 sed 前面。
		const both = detectBashMutations(`sed -i 's/a/b/' f.txt > ${existing("out.txt")}`, { cwd, tmpDirs: [NOT_TMP] });
		assert.deepEqual(
			both.map((m) => m.kind),
			["redirect", "sed_inplace"],
		);
	});

	it("leaves read-only and unrelated commands alone", () => {
		assert.equal(detect("sed -n '10,20p' big.txt"), undefined);
		assert.equal(detect("grep -rn foo src/"), undefined);
		assert.equal(detect("npm test"), undefined);
		assert.equal(detect("wc -l notes.md"), undefined);
		// Legitimate writers invoked as programs are out of scope: they run builds, installs etc.
		assert.equal(detect("npm run build"), undefined);
		assert.equal(detect("echo hi | sed 's/h/H/'"), undefined);
	});

	// 2026-12-18：`-i` 只在 sed/perl 自己的 option 段里找。旧实现对整条命令的 token 找 `-i*`，
	// 把 `grep -iE`、`find -iname`、`xelatex -interaction=…` 全判成 `sed -i`
	// （近 30 天 141/380 次 sed_inplace 误报，占近 7 天全部拦截的 14%）。
	it("scopes the -i flag to sed/perl's own option list", () => {
		assert.equal(detect("sed -n '1,80p' a.md | grep -iE 'xvfb|gdk'"), undefined);
		assert.equal(detect("find . -maxdepth 4 -iname 'UPDATE.APP'"), undefined);
		assert.equal(detect("xelatex -interaction=nonstopmode hw8.tex"), undefined);
		assert.equal(detect("sed -n '810,830p' pubspec.lock; find ~/.pub-cache -iname '*get*'"), undefined);
		assert.equal(detect("cd /tmp && sed -n '1,118p' cloth.md | grep -i -E 'Noto Serif'"), undefined);
		// 真正的 in-place 写法（含短簇 / 后缀）仍然拦
		assert.equal(detect("sed -iE 's/a/b/' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("sed -ni 's/a/b/p' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("sed -i -e 's/a/b/' f.txt")?.kind, "sed_inplace");
		assert.equal(detect("find . -name '*.rs' -exec sed -i 's/a/b/' {} +")?.kind, "sed_inplace");
		assert.equal(detect("perl -pi -e 's/a/b/' f.txt")?.kind, "perl_inplace");
	});

	// 2026-12-05 审计：`>` 出现在引号里不是重定向，但旧实现按整串正则匹配，把它们全判成文件变异。
	it("ignores redirection-looking text inside quotes", () => {
		assert.equal(detect('git commit -m "fix: a > b"'), undefined);
		assert.equal(detect('echo "SELECT * FROM x > 3"'), undefined);
		assert.equal(detect('rg "foo>bar" src/'), undefined);
		assert.equal(detect('grep -c x file || echo "a>b"'), undefined);
		assert.equal(detect("cut -d'>' -f1 x"), undefined);
		assert.equal(detect(`python3 - <<'PY'\nprint("a > b")\nPY`), undefined);
	});

	it("still flags real redirections that sit next to quoted text", () => {
		const real = existing("real.txt");
		assert.equal(detect(`git commit -m "a > b" && echo done > ${existing("done.txt")}`)?.kind, "redirect");
		assert.equal(detect(`python3 -c 'print(1)' > ${existing("out.txt")}`)?.kind, "redirect");
		// heredoc 正文里的重定向不算，但 heredoc 自己的 `> target` 算
		assert.equal(detect(`cat <<'EOF' > ${real}\nkey = a > b\nEOF`)?.kind, "redirect");
	});

	it("snippet stays readable when the match sits after quoted text", () => {
		const real = existing("real.txt");
		const hit = detect(`echo "a > b" > ${real}`);
		assert.equal(hit?.kind, "redirect");
		assert.equal(hit?.snippet, `> ${real}`);
	});

	// heredoc 终止行遮蔽时也必须补齐等长空格（保留换行），否则 mask 与原文偏移错位、
	// 按原串 offset 回切的 snippet 会截到错位内容（heredoc 后还有命令的常见形态）。
	it("keeps maskQuoted length and offsets aligned across heredoc terminators", () => {
		const sample = "printf '%s' <<'END'\nhello\nEND\nprintf 'test'";
		const masked = maskQuoted(sample);
		assert.equal(masked.length, sample.length);
		assert.equal(masked.split("\n").length, sample.split("\n").length);
		for (let i = 0; i < sample.length; i += 1) {
			if (sample[i] === "\n") assert.equal(masked[i], "\n", `换行位置 ${i} 必须保留`);
		}
		// heredoc 正文与终止行都被抹成空格；终止行之后的命令在掩码里保持原偏移且引号已遮蔽
		assert.ok(!masked.includes("END"));
		const suffix = sample.indexOf("printf 'test'");
		assert.equal(masked.slice(suffix), `printf${" ".repeat(7)}`);
		// 命中偏移正确：snippet 必须从原串的 `>` 开始，而不是被 heredoc 错位带到前面
		const real = existing("after-heredoc.txt");
		const command = `printf '%s' <<'END'\nhello\nEND\nprintf 'test' > ${real}`;
		assert.equal(maskQuoted(command).length, command.length);
		const hit = detect(command);
		assert.equal(hit?.kind, "redirect");
		assert.equal(hit?.snippet, `> ${real}`);
	});

	// 2026-12-06 审计 §2.6：`node bench.mjs > /tmp/x.log` 这类正常流程不该被 bash_mutation: block 拦。
	it("does not flag redirects into the temp dir", () => {
		assert.equal(detectWithDefaults(`cmd > ${join(tmpdir(), "bg-scratch.log")}`), undefined);
		// 目标已存在也一样放行：临时目录里的落盘不是绕门禁改仓库文件。
		const scratch = join(tmpdir(), "bg-scratch-existing.log");
		writeFileSync(scratch, "seed\n");
		assert.equal(detectWithDefaults(`node bench.mjs > ${scratch}`), undefined);
	});

	// 同口径的另一半：目标不存在 = 新建文件，不可能覆盖别人的内容（与 not_read 一致）。
	it("does not flag a redirect that creates a new file", () => {
		assert.equal(detect("node bench.mjs > out.txt"), undefined);
		assert.equal(detect(`cargo build > ${join(cwd, "logs", "build.log")} 2>&1`), undefined);
		assert.equal(detect("node bench.mjs >> out.txt"), undefined);
	});

	// 2026-12-06 复核 p1-2：“新文件不算变异”对带 `~`/`$VAR`/glob 的目标是安全回归：
	// 它们解析成 `<cwd>/~/…`（必然不存在）被整条放过，而 shell 会展开到一个可能属于别人的文件。
	it("flags redirect targets the shell must expand (~ / $VAR / glob)", () => {
		assert.equal(detect("echo hi > ~/.bashrc")?.kind, "redirect");
		assert.equal(detect("echo hi >> ~/.bashrc")?.kind, "append_redirect");
		assert.equal(detect("echo hi > ~/.ssh/authorized_keys")?.kind, "redirect");
		assert.equal(detect("echo hi > $HOME/.bashrc")?.kind, "redirect");
		assert.equal(detect("echo hi > ${HOME}/.bashrc")?.kind, "redirect");
		assert.equal(detect("echo hi > $(mktemp)")?.kind, "redirect");
		assert.equal(detect("echo hi > `pwd`/x")?.kind, "redirect");
		assert.equal(detect("echo hi > *.json")?.kind, "redirect");
		assert.equal(detect("echo hi > src/?oo.ts")?.kind, "redirect");
		assert.equal(detect("echo hi > src/[ab].ts")?.kind, "redirect");
		// 临时目录里的 glob 也一样：豁免要查真实路径，而这里根本不知道落点。
		assert.equal(detectWithDefaults(`cmd > ${join(tmpdir(), "bg-*.log")}`)?.kind, "redirect");
	});

	// 2026-12-10 普查（P2 前置）：临时目录口径 **不能只认 os.tmpdir()**。
	// pi 托管会话把 TMPDIR 指到 ~/.cache/pi-tmp；只认 TMPDIR 时 `> /tmp/<既有文件>` 会被当成
	// 「非临时目标」——把 bash_mutation 翻 block 就是 8k 条历史命令级误杀（实测 /tmp 目标占 57% 命中）。
	it("treats /tmp and /var/tmp as temp roots even when TMPDIR points elsewhere", () => {
		const saved = process.env.TMPDIR;
		process.env.TMPDIR = "/home/me/.cache/pi-tmp";
		try {
			// 这里**不能**用 `detect`：它把 tmpDirs 固定成 NOT_TMP。要验的是缺省口径。
			const d = (command, exists = () => true) => detectBashMutation(command, { cwd, exists });
			assert.deepEqual(defaultTmpDirs().slice(0, 3), ["/home/me/.cache/pi-tmp", "/tmp", "/var/tmp"]);
			assert.equal(d("make > /tmp/build.log"), undefined, "既有文件、字面 /tmp 前缀 ⇒ 放行");
			assert.equal(d("make >> /tmp/build.log"), undefined);
			assert.equal(d("dd if=img of=/tmp/slice.bin"), undefined);
			assert.equal(d("cat k > /tmp/$b.dmesg"), undefined, "字面在临时根下、无 glob/`..` 的展开写法也放行");
			// 阴性对照：临时根外的既有文件照旧拦（证明上面不是把判据关掉）
			assert.equal(d("make > /etc/passwd")?.kind, "redirect");
			// glob/`..` 落在临时根下也 fail-closed（落点真的不可知）
			assert.equal(d("cat k > /tmp/*.log")?.kind, "redirect");
			assert.equal(d("cat k > /tmp/../etc/passwd")?.kind, "redirect");
			// dd 覆盖块设备：即使不存在也必须拦（写它覆盖的是设备节点）
			assert.equal(detectBashMutation("dd if=img of=/dev/sdb", { cwd, exists: () => false })?.kind, "dd_of");
		} finally {
			if (saved === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved;
		}
	});

	// 阴性对照：可静态解析的新文件与临时文件仍放行（否则上一条就等于关掉整个重定向判据）。
	it("keeps allowing statically resolvable new-file and temp-dir targets", () => {
		assert.equal(detect("node bench.mjs > fresh-out.txt"), undefined);
		assert.equal(detect("node bench.mjs >> fresh-out.txt"), undefined);
		assert.equal(detectWithDefaults(`cmd > ${join(tmpdir(), "bg-l11-scratch.log")}`), undefined);
	});

	// 阴性对照：非临时目录里已经存在的文件照旧检出，否则 §2.6 就变成了关掉整个重定向判据。
	it("still flags existing files outside the temp dir", () => {
		const tracked = existing("dist/app.js");
		assert.equal(detect(`esbuild src.ts > ${tracked}`)?.kind, "redirect");
		assert.equal(detect(`echo x >> ${tracked}`)?.kind, "append_redirect");
		// 绝对路径的目标也要查真实路径（相对 cwd 解析），不能因为写法不同就放过。
		assert.equal(detect(`echo x > ${join(cwd, tracked)}`)?.kind, "redirect");
	});
});
