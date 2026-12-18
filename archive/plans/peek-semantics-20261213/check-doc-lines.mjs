#!/usr/bin/env node
/**
 * check-doc-lines.mjs —— docs/ownership.md 里表格中的 `path:line` 对拍（L0 的门禁加强件）。
 *
 * 为什么需要：gate.sh 早期只 grep「锚点是否存在」，于是 L1 先测量、L2 后改代码（guard.mjs +137 行）时，
 * 文档里的行号整体过期而门禁仍绿（L4 reviewer 的 P1）。这里改成「真去读那一行」：
 *
 *   表格行 → 第 1 列标识（反引号里的裸词）+ 任一列里的 `文件:行号`
 *   ⇒ 读该文件 N 附近 ±3 行，要求出现：① 该标识，或 ② 定义/注册点关键字（pi.on( / registerTool( /
 *      registerCommand( / export function / const X = ... / function X(）
 *   ⇒ 对不上就列出来并 exit 1。
 *
 * 口径限制（写清以免被当成万能闸）：它证明「行号指到的源码邻域确实在讲这件事」，不证明语义等价；
 * 无行号的条目（如 MCP 的 `src/mcp.ts`）跳过并在输出里计数为 skipped。
 *
 * 用法：node check-doc-lines.mjs [--doc <path>] [--root <repo>] [--quiet]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const args = process.argv.slice(2);
function opt(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const DOC = opt("--doc", path.join(ROOT, "docs/ownership.md"));
const REPO = path.resolve(opt("--root", ROOT));
const QUIET = args.includes("--quiet");
const WINDOW = 3;

const DEF_RE = /pi\.on\(|registerTool\(|registerCommand\(|export (?:async )?function|export const|function \w+\(/;
const CELL_REF = /`([\w./-]+\.(?:ts|mts|cts|mjs|cjs|js|tsx)):(\d+)`/g;
const CELL_BARE_ID = /^`([A-Za-z_][\w.$]*)`$/;

const doc = fs.readFileSync(DOC, "utf8").split("\n");
const refs = [];
doc.forEach((line, i) => {
  if (!line.startsWith("|")) return;
  const cells = line.split("|").map((c) => c.trim());
  if (cells.length < 3) return;
  const first = cells[1] ?? "";
  const identMatch = CELL_BARE_ID.exec(first);
  const ident = identMatch ? identMatch[1] : null;
  const rowText = line;
  let m;
  CELL_REF.lastIndex = 0;
  while ((m = CELL_REF.exec(rowText))) {
    refs.push({ docLine: i + 1, file: m[1], line: Number(m[2]), ident, row: rowText.trim().slice(0, 90) });
  }
});

let ok = 0;
const failures = [];
const skipped = [];
for (const ref of refs) {
  const abs = path.join(REPO, ref.file);
  if (!fs.existsSync(abs)) {
    failures.push(`${ref.file}:${ref.line} 文件不存在（docs/ownership.md:${ref.docLine}）`);
    continue;
  }
  const src = fs.readFileSync(abs, "utf8").split("\n");
  if (ref.line < 1 || ref.line > src.length) {
    failures.push(`${ref.file}:${ref.line} 行号越界（文件 ${src.length} 行；docs/ownership.md:${ref.docLine}）`);
    continue;
  }
  const lo = Math.max(1, ref.line - WINDOW);
  const hi = Math.min(src.length, ref.line + WINDOW);
  const window = src.slice(lo - 1, hi).join("\n");
  const byIdent = ref.ident ? window.includes(ref.ident) : false;
  const byDef = DEF_RE.test(window);
  // 裸词标识行：标识必须出现（事件名/命令名）；非裸词行（状态根等）：定义或注册点关键字即可。
  const good = ref.ident ? byIdent || byDef : byDef;
  if (good) ok++;
  else failures.push(`${ref.file}:${ref.line} 邻域未见「${ref.ident ?? "定义/注册点"}」（docs/ownership.md:${ref.docLine}）`);
}

// 无行号的表格条目单独计数（诚实 SKIP，不算通过）
doc.forEach((line, i) => {
  if (!line.startsWith("|")) return;
  const hasRef = /`[\w./-]+\.(?:ts|mts|cts|mjs|cjs|js|tsx)`/.test(line);
  const hasLine = /`[\w./-]+\.(?:ts|mts|cts|mjs|cjs|js|tsx):\d+`/.test(line);
  if (hasRef && !hasLine) skipped.push(`docs/ownership.md:${i + 1}`);
});

if (!QUIET) {
  for (const f of failures) console.log(`FAIL ${f}`);
  for (const s of skipped) console.log(`SKIP ${s} 无行号（只登记条目名）`);
}
console.log(`ownership.md path:line 对拍：checked=${refs.length} ok=${ok} fail=${failures.length} skipped=${skipped.length}`);
process.exit(failures.length === 0 && refs.length > 0 ? 0 : 1);
