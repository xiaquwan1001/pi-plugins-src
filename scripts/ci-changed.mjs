#!/usr/bin/env node
// 变更面选择器：算出「这次 push/PR 到底改了哪些 workspace」，供 ci.yml 的 packages job 用 job 级 `if` 跳过。
//
// 为什么要有它：私有仓 Actions 按 job 计费且**进一取整到分钟**，14 个 `validate` job 每个只跑 30–60 s
// ⇒ 14 个 job 至少算 14 分钟，而实际工作量常常只有 1 个包。实测 30 天里 503 个提交有 342 个
// 根本没碰任何 workspace（scripts/ 与 docs 占大头），被跳过的 job 不占 runner、不计费。
//
// 语义只有一条：**看不懂就全量**（fail-open）。任何识别不出的路径都当「可能影响所有包」处理，
// 宁可多花钱也绝不漏跑——跳过判据宁松勿紧，这是这个脚本唯一的红线。
//
// 用法：
//   node scripts/ci-changed.mjs              # CI 里跑：读 GITHUB_* + event json，写 $GITHUB_OUTPUT
//   node scripts/ci-changed.mjs --selftest   # 离线自测（纯函数判别力，真坏值必红）
//   node scripts/ci-changed.mjs --files a b  # 调试：对给定文件列表打印选择结果
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// 永不进任何 workspace tarball 的路径（与 ci.yml 的 paths-ignore 一致）：改了它们不算「改了包」。
// 注意故意**不含** `**/*.md`：各包的 README/CHANGELOG 是 tarball 内容，由 contract job 的
// prepublish-scan 兜底，而 contract job 永远跑。
const IGNORED = [/^\.pi\//, /^docs\//, /^archive\//, /^sessions\.md$/, /^registry\.tsv$/];

/**
 * 纯函数：文件列表 + workspace 列表 → 该跑哪些包。
 * @param {string[]} files 相对仓库根的路径
 * @param {string[]} workspaces 根 package.json 的 workspaces
 * @returns {{pkgs: string[], all: boolean, why: string}}
 */
export function select(files, workspaces) {
  const pkgs = new Set();
  for (const f of files) {
    if (!f) continue;
    if (IGNORED.some((re) => re.test(f))) continue;
    const top = f.split('/')[0];
    // 根级 Markdown（AGENTS/LANE/README）不属于任何包，且不进任何 tarball ⇒ 不算改了包。
    if (!f.includes('/') && f.endsWith('.md')) continue;
    if (workspaces.includes(top)) {
      pkgs.add(top);
      continue;
    }
    // 其余一律 fail-open：根 package.json / package-lock / tsconfig / scripts/ / tools/ / bin/ /
    // .github/ / 未知新目录 —— 都可能改变依赖图或判据，跑全量。
    return { pkgs: workspaces.slice().sort(), all: true, why: `未归属路径：${f}` };
  }
  return { pkgs: [...pkgs].sort(), all: false, why: pkgs.size ? '按包择取' : '无包变更' };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd: cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 从 CI 环境推出改动的文件列表；任何一步不成立就返回 null（调用方按 fail-open 处理）。 */
export function changedFiles(env = process.env) {
  const cwd = process.cwd();
  const eventPath = env.GITHUB_EVENT_PATH;
  let ev = {};
  try {
    if (eventPath && fs.existsSync(eventPath)) ev = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  } catch {
    return null;
  }
  const eventName = env.GITHUB_EVENT_NAME || '';
  let before = null;
  let head = env.GITHUB_SHA || null;
  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    before = ev?.pull_request?.base?.sha || null;
    head = ev?.pull_request?.head?.sha || head;
  } else if (eventName === 'push') {
    before = ev?.before || null;
    // 新建分支时 before 是全 0；force-push 时 before 可能不在本地。
    if (before && /^0+$/.test(before)) before = null;
  } else {
    return null; // workflow_dispatch / schedule 等：只要不是 push/PR 就全量
  }
  // 只认同 ``before..head`` 这一个区间。**不拿 ``head~1..head`` 兜底**：新分支/force-push 时 before 不可达，
  // 拿上一个提交会比实际区间窄 ⇒ 会把本该重跑的包静默跳过（假绿）。拿不到就交给调用方全量。
  if (!before || !head) return null;
  try {
    const out = git(['diff', '--name-only', '--no-renames', `${before}..${head}`], cwd);
    return out.split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

function selftest() {
  const ws = ['pkg-a', 'pkg-b', 'pkg-c'];
  const cases = [
    { name: 'docs-only ⇒ 不跑任何包', files: ['docs/x.md', '.pi/plans/y.md'], want: { all: false, pkgs: [] } },
    { name: '单包 ⇒ 只跑它', files: ['pkg-b/src/x.ts'], want: { all: false, pkgs: ['pkg-b'] } },
    { name: '两包 ⇒ 两个', files: ['pkg-a/a.ts', 'pkg-c/b.ts'], want: { all: false, pkgs: ['pkg-a', 'pkg-c'] } },
    { name: '根 package.json ⇒ 全量', files: ['pkg-a/a.ts', 'package.json'], want: { all: true } },
    { name: 'package-lock ⇒ 全量', files: ['package-lock.json'], want: { all: true } },
    { name: 'scripts/ ⇒ 全量', files: ['scripts/prepublish-scan.mjs'], want: { all: true } },
    { name: '未知新目录 ⇒ 全量（fail-open）', files: ['pkg-new/x.ts'], want: { all: true } },
    { name: '根 md ⇒ 不算改包', files: ['README.md', 'AGENTS.md'], want: { all: false, pkgs: [] } },
    { name: '包内 md ⇒ 算改包（tarball 内容）', files: ['pkg-a/README.md'], want: { all: false, pkgs: ['pkg-a'] } },
    { name: '包内文件 ⇒ 只跑该包', files: ['pkg-c/src/x.ts'], want: { all: false, pkgs: ['pkg-c'] } },
    { name: 'mixed 包+根文件 ⇒ 全量', files: ['pkg-a/a.ts', 'tsconfig.json'], want: { all: true } },
  ];
  let bad = 0;
  for (const c of cases) {
    const got = select(c.files, ws);
    const okAll = c.want.all === undefined || got.all === c.want.all;
    const okPkgs = c.want.pkgs === undefined || JSON.stringify(got.pkgs) === JSON.stringify(c.want.pkgs);
    const pass = okAll && okPkgs;
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'} ${c.name} ⇒ all=${got.all} pkgs=[${got.pkgs.join(',')}]`);
  }
  // 判别力的阴性控制：把「未知即全量」的兜底去掉后，第 7 例必须变红（否则这条判据是假绿）。
  const withoutFailOpen = (files, w) => {
    const pkgs = new Set();
    for (const f of files) {
      if (IGNORED.some((re) => re.test(f))) continue;
      const top = f.split('/')[0];
      if (w.includes(top)) pkgs.add(top);
    }
    return { pkgs: [...pkgs].sort(), all: false };
  };
  const neg = withoutFailOpen(['pkg-new/x.ts'], ws);
  const negOk = neg.all === false && neg.pkgs.length === 0;
  console.log(`${negOk ? 'PASS' : 'FAIL'} 阴性控制：去掉 fail-open 后未知目录会被静默忽略（证明第 7 例有判别力）`);
  if (!negOk) bad++;
  console.log(`SUMMARY selftest cases=${cases.length + 1} fail=${bad}`);
  return bad === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--selftest')) process.exit(selftest());
  const rootPkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const workspaces = rootPkg.workspaces || [];
  const fi = argv.indexOf('--files');
  let files;
  if (fi >= 0) {
    files = argv.slice(fi + 1);
  } else {
    files = changedFiles();
    if (files === null) {
      return emit(workspaces.slice().sort(), true, '无法确定改动面（非 push/PR 或 git diff 失败）⇒ 全量');
    }
  }
  const r = select(files, workspaces);
  return emit(r.pkgs, r.all, r.why);
}

function emit(pkgs, all, why) {
  const pkgsStr = pkgs.join(' ');
  console.log(`changed: all=${all} pkgs=[${pkgsStr}] (${why})`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `pkgs=${pkgsStr}\nall=${all}\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exit(main(process.argv.slice(2)));
}
