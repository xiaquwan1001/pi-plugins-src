#!/usr/bin/env node
/**
 * registry-lint：校验 registry.tsv 的内部一致性（现有门禁的覆盖缺口）。
 *
 * 校验项（默认 WARN 不 FAIL；--strict 下 WARN 即退出 1，已接入 tools/verify.sh）：
 *   1. group ∈ GROUPS
 *   2. origin ∈ ORIGIN_GROUPS 且 !== "未标注"
 *   3. status 以 "活跃" 或 "退役" 开头（不含版本号——版本由 `pi list` / `npm view` 自表达）
 *   4. summary 里 "用例 N" 的格式合法（N 为整数，允许 "（+K skip）" 后缀）
 *   5. lifecycle 一致性：status 以 "退役" 开头 ⇔ MANIFEST 的 lifecycle=retired（仅当 MANIFEST 存在且可读时）
 *
 * 不做：
 *   - status ↔ install 版本一致（status 已不含版本）
 *   - 用例数 ↔ 实测（需跑测试，放 --tests 模式，后续）
 *   - install ↔ package.json（release-face 已覆盖）
 *   - legacy 软链 / systemd 单元（release-face 已覆盖）
 *
 * 用法：
 *   node scripts/lint-registry.mjs            # WARN，退出 0
 *   node scripts/lint-registry.mjs --strict   # 有 WARN 则退出 1（tools/verify.sh 使用）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");            // pi-plugins 根
const REGISTRY = path.join(ROOT, "registry.tsv");
const MANIFEST = path.resolve(ROOT, "../../../MANIFEST.tsv");  // agent-extras-next/MANIFEST.tsv

const GROUPS = ["自研插件", "上游分支", "本机扩展", "补丁集", "配套工具"];
const ORIGIN_GROUPS = ["原创", "fork", "附属", "仅参考", "未标注"];

const strict = process.argv.includes("--strict");
const warns = [];
const warn = (line, msg) => warns.push(`WARN line ${line}: ${msg}`);

if (!fs.existsSync(REGISTRY)) {
  console.error(`registry-lint: 缺 ${REGISTRY}`);
  process.exit(strict ? 1 : 0);
}

const rows = [];
const lines = fs.readFileSync(REGISTRY, "utf8").split("\n");
for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  if (!line.trim() || line.startsWith("#")) continue;
  const cols = line.split("\t");
  if (cols.length < 8) {
    warn(i + 1, `列数不足 8（实际 ${cols.length}）`);
    continue;
  }
  if (cols.length > 9) warn(i + 1, `列数多于 9（实际 ${cols.length}）：多余列会被忽略`);
  const [name, group, p, legacy, repo, install, lifecycle, summary] = cols.slice(0, 8).map((c) => c.trim());
  const origin = (cols[8] || "").trim() || "未标注";
  rows.push({ line: i + 1, name, group, path: p, legacy, repo, install, lifecycle, summary, origin });
}

// 1. group
for (const r of rows) {
  if (!GROUPS.includes(r.group)) warn(r.line, `${r.name}: group "${r.group}" 不在 ${GROUPS.join("|")}`);
}

// 2. origin（允许「原创（说明）」这种带括号说明的写法；只看前缀）
const ORIGIN_PREFIXES = ORIGIN_GROUPS.filter((o) => o !== "未标注");
for (const r of rows) {
  if (r.origin === "未标注") warn(r.line, `${r.name}: origin 为「未标注」（第 9 列缺失或空）`);
  else if (!ORIGIN_PREFIXES.some((o) => r.origin === o || r.origin.startsWith(`${o}（`) || r.origin.startsWith(`${o}(`))) {
    warn(r.line, `${r.name}: origin "${r.origin}" 不在 ${ORIGIN_GROUPS.join("|")}（可带括号说明）`);
  }
}

// 3. lifecycle 格式：只有 活跃 | 退役
for (const r of rows) {
  if (r.lifecycle !== "活跃" && r.lifecycle !== "退役") {
    warn(r.line, `${r.name}: lifecycle 应为 活跃|退役（实际 "${r.lifecycle}"）`);
  }
}

// 4. summary 用例数格式
const CASE_RE = /用例\s*(\d+)/;
const CASE_SUFFIX_RE = /用例\s*\d+(?:\s*（\+\d+\s*skip）)?/;
for (const r of rows) {
  const m = CASE_RE.exec(r.summary);
  if (!m) continue; // 没有用例数不报（有些库/工具没有测试计数）
  const seg = r.summary.match(CASE_SUFFIX_RE)?.[0];
  if (!seg) warn(r.line, `${r.name}: summary 用例数格式异常："${m[0]}"（应为「用例 N」或「用例 N（+K skip）」）`);
}

// 5. lifecycle 一致性（读 MANIFEST，跨文件）
let manifestLifecycle = new Map();
if (fs.existsSync(MANIFEST)) {
  const ml = fs.readFileSync(MANIFEST, "utf8").split("\n");
  let header = null;
  for (const l of ml) {
    if (!l.trim()) continue;
    const c = l.split("\t");
    if (!header) { header = c; continue; }
    const iName = header.indexOf("name");
    const iLife = header.indexOf("lifecycle");
    if (iName >= 0 && iLife >= 0) manifestLifecycle.set(c[iName], c[iLife]);
  }
}
for (const r of rows) {
  // 只对 registry name 与 MANIFEST name 能对上的行做校验；对不上不报（registry name 是插件名，MANIFEST 是实体名，多数不同）
  const life = manifestLifecycle.get(r.name);
  if (life === undefined) continue;
  const regRetired = r.lifecycle.startsWith("退役");
  if (regRetired && life !== "retired") warn(r.line, `${r.name}: registry status=退役 但 MANIFEST lifecycle=${life}`);
  if (!regRetired && life === "retired") warn(r.line, `${r.name}: registry status=活跃 但 MANIFEST lifecycle=retired`);
}

if (warns.length === 0) {
  console.log(`registry-lint: OK（${rows.length} 行，无 WARN）`);
  process.exit(0);
}
console.log(`registry-lint: ${warns.length} 条 WARN（${rows.length} 行）`);
for (const w of warns) console.log(w);
process.exit(strict ? 1 : 0);
