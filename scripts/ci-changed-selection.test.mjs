#!/usr/bin/env node
// scripts/ci-changed.mjs 的反向依赖闭包选择用例：真实仓链路 + 临时 fixture 正反例。
// 纯离线：不联网、不改仓内文件；fixture 用系统临时目录并在 t.after 清理。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadDependencyGraph, narrow, select, validateMatrix } from './ci-changed.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'scripts/ci-changed.mjs');
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const realWorkspaces = rootPkg.workspaces;
const realGraph = loadDependencyGraph(repoRoot, realWorkspaces);
const realMatrix = validateMatrix(
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/ci-matrix.json'), 'utf8')),
  realWorkspaces,
);

const KIT_CONSUMERS = [
  'pi-agent-handoff',
  'pi-auto',
  'pi-auto-core',
  'pi-bash-timeout',
  'pi-file-write-guard',
  'pi-last-report',
  'pi-mailbox',
  'pi-notify-core',
  'pi-peer-agent',
  'pi-plugin-kit',
  'pi-plugins-ecosystem',
  'pi-pool-signal',
  'pi-project-rules',
  'pi-session-integrity',
  'pi-taskboard',
];

function makeFixture(t, entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-changed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [ws, manifest] of Object.entries(entries)) {
    if (manifest === null) continue; // 故意缺 package.json
    const file = path.join(root, ws, 'package.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }
  return { root, workspaces: Object.keys(entries) };
}

test('真实仓：pi-plugin-kit 改动覆盖全部直接/传递消费方，不退化为全量', () => {
  assert.equal(realGraph.ok, true, realGraph.why);
  const got = select(['pi-plugin-kit/index.mjs'], realWorkspaces, realGraph);
  assert.equal(got.all, false);
  assert.deepEqual(got.pkgs, KIT_CONSUMERS);
  assert.ok(got.pkgs.length < realWorkspaces.length, '应小于全量：非消费方不跑');
  for (const key of ['pi-auto', 'pi-mailbox']) {
    assert.ok(got.pkgs.includes(key), `缺少消费者 ${key}`);
  }
  const jobs = narrow(realMatrix, got.pkgs, got.all, realWorkspaces);
  assert.deepEqual(
    jobs.map((e) => e.pkg).sort(),
    KIT_CONSUMERS.filter((k) => realMatrix.some((e) => e.pkg === k)).sort(),
  );
});

test('真实仓：Bash 判据覆盖三个消费者，不扩大到整个 kit 依赖树', () => {
  const got = select(['pi-bash-guard/index.mjs'], realWorkspaces, realGraph);
  assert.equal(got.all, false);
  assert.deepEqual(got.pkgs, ['pi-bash-guard', 'pi-bash-timeout', 'pi-file-write-guard', 'pi-project-rules']);
});

test('真实仓：pi-session-jsonl 链路覆盖 context-meter / pi-session-integrity / pi-last-report / pi-mailbox / pi-peer-agent / pi-auto', () => {
  const got = select(['pi-session-jsonl/src/index.ts'], realWorkspaces, realGraph);
  assert.equal(got.all, false);
  assert.deepEqual(got.pkgs, [
    'context-meter',
    'pi-auto',
    'pi-last-report',
    'pi-mailbox',
    'pi-peer-agent',
    'pi-session-integrity',
    'pi-session-jsonl',
    'pi-taskboard',
  ]);
});

test('真实仓：嵌套 workspace 与目录名≠npm 包名（context-meter / pi-auto-*）按目录 key 选中', () => {
  // context-meter 目录的 npm 名是 pi-context-readout；没有包依赖它 ⇒ 只选自身，不退化为全量。
  assert.deepEqual(select(['context-meter/src/x.ts'], realWorkspaces, realGraph).pkgs, ['context-meter']);
  assert.equal(select(['context-meter/src/x.ts'], realWorkspaces, realGraph).all, false);

  // 嵌套路径 pi-auto-unified/pi-auto-core：选 key pi-auto-core + 传递消费方；pi-auto 目录的 npm 名是 pi-auto-unattended。
  const nested = select(['pi-auto-unified/pi-auto-core/src/x.ts'], realWorkspaces, realGraph);
  assert.equal(nested.all, false);
  assert.deepEqual(nested.pkgs, [
    'pi-agent-handoff',
    'pi-auto',
    'pi-auto-core',
    'pi-mailbox',
    'pi-peer-agent', // optional consumer of pi-agent-handoff/contract
    'pi-taskboard',
  ]);
});

test('真实仓：外部邻仓 web-search-core 按声明名匹配不到本地包即忽略，不误伤也不报错', () => {
  assert.equal(realGraph.ok, true, realGraph.why);
  const got = select(['web-search/src/x.ts'], realWorkspaces, realGraph);
  assert.equal(got.all, false);
  assert.deepEqual(got.pkgs, ['web-search']);
  assert.equal(Object.hasOwn(realGraph.consumers, 'web-search-core'), false);
});

test('真实仓：docs/registry-only/根 README 不跑包；未知路径仍 fail-open 全量', () => {
  const docs = select(['docs/x.md', 'registry.tsv', 'README.md'], realWorkspaces, realGraph);
  assert.deepEqual({ all: docs.all, pkgs: docs.pkgs }, { all: false, pkgs: [] });

  const unknown = select(['new-top-level/x.ts'], realWorkspaces, realGraph);
  assert.equal(unknown.all, true);
  assert.deepEqual(unknown.pkgs, [...realWorkspaces.map((w) => w.split('/').pop())].sort());
});

test('fixture：目录名≠npm 包名、嵌套 workspace、deps/optional/peer/dev 口径与传递消费者', (t) => {
  const { root, workspaces } = makeFixture(t, {
    'nested/dir-alpha': { name: 'alpha-npm' },
    'dir-beta': { name: 'beta-npm', dependencies: { 'alpha-npm': '*' } },
    'dir-gamma': { name: 'gamma-npm', optionalDependencies: { 'alpha-npm': '*' } },
    'dir-delta': { name: 'delta-npm', peerDependencies: { 'alpha-npm': '*' } },
    'dir-epsilon': { name: 'epsilon-npm', devDependencies: { 'alpha-npm': '*' } },
    'dir-zeta': { name: 'zeta-npm', dependencies: { 'beta-npm': '*' } },
    'dir-external': {
      name: 'external-npm',
      dependencies: { 'web-search-core': '>=0.1.0', 'pi-hub-client': '>=0.1.4' },
    },
  });
  const graph = loadDependencyGraph(root, workspaces);
  assert.equal(graph.ok, true, graph.why);
  assert.deepEqual(graph.consumers['dir-alpha'], ['dir-beta', 'dir-delta', 'dir-epsilon', 'dir-gamma']);
  assert.deepEqual(graph.consumers['dir-beta'], ['dir-zeta']);
  assert.deepEqual(graph.consumers['dir-external'], []);

  const got = select(['nested/dir-alpha/src/x.ts'], workspaces, graph);
  assert.equal(got.all, false);
  assert.deepEqual(got.pkgs, ['dir-beta', 'dir-delta', 'dir-epsilon', 'dir-gamma', 'dir-zeta', 'nested/dir-alpha'].map((w) => w.split('/').pop()).sort());
  assert.equal(got.pkgs.includes('dir-external'), false, '外部依赖声明不构成内部消费方');

  // 反向传播只沿消费者方向：改 beta 不会把被它依赖的 alpha 拉进来。
  assert.deepEqual(select(['dir-beta/src/y.ts'], workspaces, graph).pkgs, ['dir-beta', 'dir-zeta']);
});

test('fixture：循环依赖 ⇒ fail-open 全量', (t) => {
  const { root, workspaces } = makeFixture(t, {
    a: { name: 'pkg-a', dependencies: { 'pkg-b': '*' } },
    b: { name: 'pkg-b', dependencies: { 'pkg-a': '*' } },
  });
  const graph = loadDependencyGraph(root, workspaces);
  assert.equal(graph.ok, false);
  assert.match(graph.why, /循环/);
  const got = select(['a/x.ts'], workspaces, graph);
  assert.equal(got.all, true);
  assert.deepEqual(got.pkgs, ['a', 'b']);
});

test('fixture：缺失/损坏/无名/重名 manifest ⇒ fail-open 全量', async (t) => {
  const cases = [
    ['package.json 缺失', { a: { name: 'pkg-a' }, b: null }],
    ['package.json 损坏', { a: { name: 'pkg-a' }, b: '{ not json' }],
    ['manifest 缺 name', { a: { name: 'pkg-a' }, b: { version: '1.0.0' } }],
    ['npm 包名重复', { a: { name: 'pkg-a' }, b: { name: 'pkg-a' } }],
  ];
  for (const [name, entries] of cases) {
    await t.test(name, (st) => {
      const { root, workspaces } = makeFixture(st, entries);
      const graph = loadDependencyGraph(root, workspaces);
      assert.equal(graph.ok, false, `${name} 应失败`);
      const got = select(['a/x.ts'], workspaces, graph);
      assert.equal(got.all, true);
      assert.deepEqual(got.pkgs, ['a', 'b']);
    });
  }
});

test('fixture：注入带环的 ok 图 ⇒ select 仍 fail-open 全量', () => {
  const workspaces = ['a', 'b'];
  const got = select(['a/x.ts'], workspaces, { ok: true, consumers: { a: ['b'], b: ['a'] } });
  assert.equal(got.all, true);
  assert.deepEqual(got.pkgs, ['a', 'b']);
});

test('CLI --files：真实仓输出闭包矩阵并写入 GITHUB_OUTPUT', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-changed-out-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outFile = path.join(outDir, 'github-output');
  const stdout = execFileSync(process.execPath, [scriptPath, '--files', 'pi-session-jsonl/src/x.ts'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: outFile },
  });
  assert.match(stdout, /all=false/);
  assert.match(stdout, /pi-session-jsonl/);
  assert.match(stdout, /context-meter/);
  assert.match(stdout, /pi-auto/);

  const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n');
  const field = (prefix) => lines.find((l) => l.startsWith(`${prefix}=`));
  assert.equal(field('all'), 'all=false');
  assert.equal(field('any'), 'any=true');
  assert.equal(field('pkgs'), 'pkgs=context-meter pi-auto pi-last-report pi-mailbox pi-peer-agent pi-session-integrity pi-session-jsonl pi-taskboard');
  const matrix = JSON.parse(field('matrix').slice('matrix='.length));
  assert.deepEqual(
    matrix.map((e) => e.pkg),
    ['context-meter', 'pi-session-integrity', 'pi-mailbox', 'pi-session-jsonl', 'pi-auto', 'pi-peer-agent', 'pi-taskboard', 'pi-last-report'],
  );
});
