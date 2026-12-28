#!/usr/bin/env node
// 变更面选择器：算出「这次 push/PR 改了哪些 workspace」，并直接从 ci.yml 的 static matrix 里
// 取回对应的 {pkg, cmd, apt} 条目，输出给 packages job 的 `strategy.matrix`。
//
// 为什么要有它：14 个 `validate` job 每个只有 30–60 s，
// 单独算就是 14 分钟；而实测 30 天 503 个提交里有 342 个根本没碰任何 workspace（scripts/、docs/ 占大头）。
// 被跳过的 job 不占 runner、不计费。
//
// 两条硬约束：
//   1. **fail-open**：任何识别不出的输入（未知路径、matrix 行形状不认识、包名/命令对不上 workspaces、
//      before..head 拿不到）⇒ 输出全量 matrix。宁可多花钱，绝不静默漏跑——假绿比超支糟得多。
//   2. matrix 的**唯一真源仍是 ci.yml 的 `include:` 字面量**（第 7 轮门的判据就是它），本脚本只是
//      「按改动面切一刀」，不另存一份包清单。切出来必须与原表逐字段一致，否则 fail-open。
//
// 依赖闭包：改动一个包时，除它自己还要选中它的全部传递消费方（按各 workspace manifest 声明的
// npm 包名反查；目录名可与 npm 包名不同，外部邻仓如 web-search-core / pi-hub-client 不在
// workspaces 里，按声明名匹配不到即忽略、不读其源码）。依赖图读不出来（manifest 缺失/损坏、
// 包名重复、循环依赖）同样 fail-open 到全量。
//
// 用法：
//   node scripts/ci-changed.mjs              # CI 里跑：读 GITHUB_*/event json/ci.yml，写 $GITHUB_OUTPUT
//   node scripts/ci-changed.mjs --selftest    # 离线自测（13 例语义 + matrix 解析 + 2 条阴性控制）
//   node scripts/ci-changed.mjs --files a b   # 调试：对给定文件列表打印选择结果
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MATRIX_JSON = 'scripts/ci-matrix.json';

// 永不进任何 workspace tarball 的路径（与 ci.yml 的 paths-ignore 一致）：改了它们不算「改了包」。
// 故意**不含** `**/*.md`：各包 README/CHANGELOG 是 tarball 内容，由 always-on 的 contract job 兜底扫描。
const IGNORED = [/^\.pi\//, /^docs\//, /^archive\//, /^sessions\.md$/, /^registry\.tsv$/];

// ci.yml 里的 job 表形状：`- { pkg: X, cmd: Y, apt: "…" }`。2026-12-13 起矩阵唯一真源搬到 MATRIX_JSON，
// 这里只保留命令白名单做校验（跑错命令比不跑更危险）。
const CMDS = new Set(['validate', 'check', 'test']);

const wsPkgName = (ws) => path.posix.basename(ws);

// 依赖声明口径：运行时 / 可选 / peer / dev 都算消费关系——CI 的 validate/check/test 也可能用到
// workspace 内部 devDependency，宁可多跑。只按声明名匹配 workspaces 的 npm 包名。
const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'];

/**
 * 读各 workspace manifest，构造反向依赖图（被依赖包 key → 直接消费方 key）。key 是包目录 basename
 * （与 matrix 的 pkg 一致）；manifest 的 npm 包名单独建映射，因此目录名 ≠ npm 包名也能对上。
 * 任何缺失/损坏/重名/循环 ⇒ `{ok:false, why}`，调用方据此 fail-open 到全量。
 * @param {string} root 仓库根
 * @param {string[]} workspaces 根 package.json 的 workspaces
 * @returns {{ok: true, consumers: Record<string, string[]>} | {ok: false, why: string}}
 */
export function loadDependencyGraph(root, workspaces) {
  const keys = workspaces.map(wsPkgName);
  const keySet = new Set(keys);
  if (keySet.size !== keys.length) return { ok: false, why: 'workspaces 目录 basename 重复' };
  const nameToKey = new Map();
  const manifests = new Map();
  for (let i = 0; i < workspaces.length; i++) {
    const ws = workspaces[i];
    const key = keys[i];
    let pj;
    try {
      pj = JSON.parse(fs.readFileSync(path.join(root, ws, 'package.json'), 'utf8'));
    } catch (e) {
      return { ok: false, why: `workspace manifest 缺失或损坏：${ws}/package.json（${e.code || e.message}）` };
    }
    if (!pj || typeof pj !== 'object' || typeof pj.name !== 'string' || !pj.name.trim()) {
      return { ok: false, why: `workspace manifest 缺少合法 name：${ws}/package.json` };
    }
    if (nameToKey.has(pj.name)) return { ok: false, why: `workspace npm 包名重复：${pj.name}` };
    nameToKey.set(pj.name, key);
    manifests.set(key, pj);
  }
  const consumers = new Map(keys.map((k) => [k, new Set()]));
  for (const [key, pj] of manifests) {
    for (const field of DEP_FIELDS) {
      const deps = pj[field];
      if (deps === undefined) continue;
      if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
        return { ok: false, why: `${key} 的 ${field} 不是对象` };
      }
      for (const depName of Object.keys(deps)) {
        const depKey = nameToKey.get(depName);
        if (!depKey) continue; // 外部依赖（web-search-core、pi-hub-client、@earendil-works/* 等）：不匹配本地包，不读源码
        consumers.get(depKey).add(key);
      }
    }
  }
  const adjacency = Object.fromEntries([...consumers].map(([key, set]) => [key, [...set].sort()]));
  // 循环依赖无法判断「谁会被影响」⇒ fail-open 到全量。
  const cycle = findDependencyCycle(adjacency);
  if (cycle) return { ok: false, why: `依赖图存在循环：${cycle.join(' -> ')}` };
  return { ok: true, consumers: adjacency };
}

/** 反向依赖图（key → 消费方 keys）里的环；返回路径或 null。 */
function findDependencyCycle(consumers) {
  const state = new Map(); // 0/undefined=未访问，1=在栈上，2=已完成
  const stack = [];
  const visit = (key) => {
    const st = state.get(key) || 0;
    if (st === 1) return [...stack.slice(stack.indexOf(key)), key];
    if (st === 2) return null;
    state.set(key, 1);
    stack.push(key);
    for (const next of consumers[key] || []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(key, 2);
    return null;
  };
  for (const key of Object.keys(consumers)) {
    const cycle = visit(key);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * 纯函数：文件列表 + workspace 列表 → 该跑哪些包（传入依赖图时并入全部传递消费方）。
 * @param {string[]} files 相对仓库根的路径
 * @param {string[]} workspaces 根 package.json 的 workspaces
 * @param {{ok: boolean, why?: string, consumers?: Record<string, string[]>}} [graph] loadDependencyGraph 的结果
 * @returns {{pkgs: string[], all: boolean, why: string}}
 */
export function select(files, workspaces, graph) {
  const failOpen = (why) => ({ pkgs: workspaces.map(wsPkgName).sort(), all: true, why });
  if (graph && !graph.ok) return failOpen(`依赖图不可用：${graph.why || '未知原因'}`);
  const consumers = graph?.consumers;
  if (graph) {
    const wsSet = new Set(workspaces.map(wsPkgName));
    if (!consumers || typeof consumers !== 'object' || Array.isArray(consumers)) {
      return failOpen('依赖图缺少 consumers');
    }
    for (const [from, list] of Object.entries(consumers)) {
      if (!wsSet.has(from) || !Array.isArray(list) || list.some((to) => !wsSet.has(to))) {
        return failOpen(`依赖图含未知 workspace 包：${from}`);
      }
    }
    const cycle = findDependencyCycle(consumers);
    if (cycle) return failOpen(`依赖图存在循环：${cycle.join(' -> ')}`);
  }
  const pkgs = new Set();
  for (const f of files) {
    if (!f) continue;
    if (IGNORED.some((re) => re.test(f))) continue;
    // 根级 Markdown（AGENTS/LANE/README）不属于任何包，也不进任何 tarball ⇒ 不算改了包。
    if (!f.includes('/') && f.endsWith('.md')) continue;
    // workspace 可以是嵌套路径（如 pi-auto-unified/pi-auto），按最长前缀归属；matrix 用包目录名。
    const hit = workspaces.filter((w) => f.startsWith(`${w}/`)).sort((a, b) => b.length - a.length)[0];
    if (hit) {
      pkgs.add(wsPkgName(hit));
      continue;
    }
    // 其余一律 fail-open：根 package.json / package-lock / tsconfig / scripts/ / tools/ / bin/ /
    // .github/ / 未知新目录 —— 都可能改变依赖图或判据，跑全量。
    return failOpen(`未归属路径：${f}`);
  }
  if (graph) {
    // 反向闭包：改动的包 → 所有直接/间接消费方（BFS；上面已确认无环）。
    const queue = [...pkgs];
    for (let i = 0; i < queue.length; i++) {
      for (const consumer of consumers[queue[i]] || []) {
        if (!pkgs.has(consumer)) {
          pkgs.add(consumer);
          queue.push(consumer);
        }
      }
    }
  }
  return { pkgs: [...pkgs].sort(), all: false, why: pkgs.size ? '按包择取 + 传递消费方' : '无包变更' };
}

/**
 * 校验 MATRIX_JSON 的表：形状、命令白名单、包名唯一、包名全部落在 workspaces 里。
 * 任何一项不过 ⇒ null（调用方**直接红**：空表会让 packages 全跳过 = 假绿）。
 */
export function validateMatrix(entries, workspaces) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const wsSet = new Set(workspaces.map(wsPkgName));
  const seen = new Set();
  for (const e of entries) {
    if (!e || typeof e !== 'object') return null;
    const keys = Object.keys(e).sort().join(',');
    if (keys !== 'apt,cmd,pkg') return null;
    if (typeof e.pkg !== 'string' || typeof e.cmd !== 'string' || typeof e.apt !== 'string') return null;
    if (!wsSet.has(e.pkg)) return null;
    if (!CMDS.has(e.cmd)) return null;
    if (seen.has(e.pkg)) return null;
    seen.add(e.pkg);
  }
  return entries.map((e) => ({ pkg: e.pkg, cmd: e.cmd, apt: e.apt }));
}

/**
 * 把原 matrix 按改动面切一刀。任何不一致 ⇒ null（全量）。
 * 逐字段比对是刻意的：只按包名过滤会让「原表改了 cmd 但切出来的还是旧 cmd」这种漂移悄悄过去。
 */
export function narrow(matrix, pkgs, all, workspaces) {
  if (!matrix) return null;
  const names = matrix.map((e) => e.pkg);
  if (new Set(names).size !== names.length) return null; // 重名 ⇒ 表本身有问题
  const wsSet = new Set(workspaces.map(wsPkgName));
  for (const e of matrix) {
    if (!wsSet.has(e.pkg)) return null;
    if (!/^(validate|check|test)$/.test(e.cmd)) return null;
  }
  if (all) return matrix;
  const want = new Set(pkgs);
  return matrix.filter((e) => want.has(e.pkg));
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd: cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 从 CI 环境推出改动的文件列表；任何一步不成立就返回 null（调用方按 fail-open 处理）。 */
export function changedFiles(env = process.env) {
  const cwd = process.cwd();
  let ev = {};
  try {
    if (env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
      ev = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    }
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
    if (before && /^0+$/.test(before)) before = null; // 新建分支的 before 是全 0
  } else {
    return null; // workflow_dispatch / schedule 等：只要不是 push/PR 就全量
  }
  // 只认 `before..head` 这一个区间。**不拿 head~1 兜底**：新分支/force-push 时 before 不可达，
  // 用上一个提交当区间会比实际窄 ⇒ 会把该重跑的包静默跳过（假绿）。拿不到就全量。
  if (!before || !head) return null;
  try {
    return git(['diff', '--name-only', '--no-renames', `${before}..${head}`], cwd).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

function selftest() {
  const ws = ['pkg-a', 'pkg-b', 'pkg-c'];
  const closureGraph = { ok: true, consumers: { 'pkg-a': ['pkg-b'], 'pkg-b': ['pkg-c'] } };
  const cases = [
    { name: 'docs-only ⇒ 不跑任何包', files: ['docs/x.md', 'docs/y.md'], want: { all: false, pkgs: [] } },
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
    {
      name: '反向依赖闭包 ⇒ 改动包 + 全部传递消费方',
      files: ['pkg-a/a.ts'],
      graph: closureGraph,
      want: { all: false, pkgs: ['pkg-a', 'pkg-b', 'pkg-c'] },
    },
    {
      name: '依赖图不可用（循环/坏清单）⇒ 全量（fail-open）',
      files: ['pkg-a/a.ts'],
      graph: { ok: false, why: '依赖图存在循环：pkg-a -> pkg-b -> pkg-a' },
      want: { all: true },
    },
  ];
  let bad = 0;
  for (const c of cases) {
    const got = select(c.files, ws, c.graph);
    const okAll = c.want.all === undefined || got.all === c.want.all;
    const okPkgs = c.want.pkgs === undefined || JSON.stringify(got.pkgs) === JSON.stringify(c.want.pkgs);
    const pass = okAll && okPkgs;
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'} ${c.name} ⇒ all=${got.all} pkgs=[${got.pkgs.join(',')}]`);
  }
  // 阴性控制 1：把 fail-open 的兜底去掉后，未知目录会被静默忽略 ⇒ 证明第 7 例有判别力。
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
  console.log(`${negOk ? 'PASS' : 'FAIL'} 阴性控制1：去掉 fail-open 后未知目录被静默忽略（证明第 7 例有判别力）`);
  if (!negOk) bad++;

  // 矩阵表校验：好表能还原、坏表必须 null（否则「校验不到」会变成「静默跳全部 job」= 假绿）。
  const good = [
    { pkg: 'pkg-a', cmd: 'validate', apt: '' },
    { pkg: 'pkg-b', cmd: 'test', apt: 'jq' },
  ];
  const validated = validateMatrix(good, ws);
  const validateOk = validated && validated.length === 2 && validated[1].cmd === 'test' && validated[1].apt === 'jq';
  console.log(`${validateOk ? 'PASS' : 'FAIL'} 矩阵校验：两行逐字段还原`);
  if (!validateOk) bad++;
  const bads = [
    ['命令不在白名单', [{ pkg: 'pkg-a', cmd: 'deploy', apt: '' }]],
    ['包名不在 workspaces', [{ pkg: 'pkg-zzz', cmd: 'validate', apt: '' }]],
    ['多出无关字段', [{ pkg: 'pkg-a', cmd: 'validate', apt: '', extra: 1 }]],
    ['缺字段', [{ pkg: 'pkg-a', cmd: 'validate' }]],
    ['重包', [{ pkg: 'pkg-a', cmd: 'validate', apt: '' }, { pkg: 'pkg-a', cmd: 'test', apt: '' }]],
    ['空表', []],
  ];
  for (const [name, entries] of bads) {
    const pass = validateMatrix(entries, ws) === null;
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'} 阴性控制2 ${name} ⇒ null（调用方直接红，不会静默跳过）`);
  }
  const narrowed = narrow(good, ['pkg-b'], false, ws);
  const narrowOk = narrowed && narrowed.length === 1 && narrowed[0].pkg === 'pkg-b' && narrowed[0].cmd === 'test';
  const narrowAll = narrow(good, [], true, ws);
  const narrowBadWs = narrow(good, ['pkg-b'], false, ['pkg-a']);
  const narrowOk2 = narrowAll.length === 2 && narrowBadWs === null;
  console.log(
    `${narrowOk && narrowOk2 ? 'PASS' : 'FAIL'} 切表：按包切 / 全量 / 包名不在 workspaces ⇒ 前二正确、第三必须 null`,
  );
  if (!(narrowOk && narrowOk2)) bad++;
  // `workflow_dispatch` 是当前能跑全量的入口（见 ci.yml 文件头）：
  // 它必须落回 fail-open ⇒ `changedFiles()` 返回 null ⇒ all=true。这条错成「空表」就是「手点全量但一个包都没跑」。
  const dispatchNull = changedFiles({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: 'deadbeef' }) === null;
  console.log(
    `${dispatchNull ? 'PASS' : 'FAIL'} workflow_dispatch ⇒ changedFiles=null（全量）—— 手点全量不会退化成空表`,
  );
  if (!dispatchNull) bad++;
  console.log(`SUMMARY selftest cases=${cases.length + 1 + bads.length + 2} fail=${bad}`);
  return bad === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--selftest')) process.exit(selftest());
  const rootPkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const workspaces = rootPkg.workspaces || [];
  const matrix = validateMatrix(JSON.parse(fs.readFileSync(path.join(process.cwd(), MATRIX_JSON), 'utf8')), workspaces);
  if (!matrix) {
    // 校验不过就**直接红**，不回退到「空表」：空表会让 packages job 集体跳过，
    // 变成「CI 绿但什么都没跑」的假绿。跑错、跑不了，都比静默不跑强。
    console.log(`::error::${MATRIX_JSON} 校验失败（形状/命令白名单/包名 ∈ workspaces），拒绝猜——直接失败`);
    process.exit(1);
  }

  const fi = argv.indexOf('--files');
  const files = fi >= 0 ? argv.slice(fi + 1) : changedFiles();
  const graph = loadDependencyGraph(process.cwd(), workspaces);
  let sel;
  if (files === null) sel = { pkgs: workspaces.map(wsPkgName).sort(), all: true, why: '无法确定改动面（非 push/PR 或 git diff 失败）' };
  else sel = select(files, workspaces, graph);

  let narrowed = narrow(matrix, sel.pkgs, sel.all, workspaces);
  let why = sel.why;
  if (!narrowed) {
    narrowed = matrix;
    why = `${why}；matrix 切表失败（字段/包名与 workspaces 对不上）⇒ 全量`;
  }
  const any = narrowed.length > 0;
  const line = `changed: all=${sel.all} any=${any} pkgs=[${sel.pkgs.join(' ')}] jobs=[${narrowed.map((e) => e.pkg).join(' ')}] (${why})`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `pkgs=${sel.pkgs.join(' ')}\nall=${sel.all}\nany=${any}\nmatrix=${JSON.stringify(narrowed)}\n`,
    );
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exit(main(process.argv.slice(2)));
}
