// 接线测试只写临时 Git 仓，不推送。真实双根另由仓根 verify（B1 + B3）验收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../../', import.meta.url));
const hook = '.githooks/pre-push';
const verify = 'tools/verify.sh';
const face = 'scripts/check-release-face.sh';
const zero = '0'.repeat(40);

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-wiring-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'repo');
  const log = path.join(tmp, 'calls');
  const env = {
    PATH: `${cwd}/bin:${process.env.PATH}`, HOME: tmp, LOG: log,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const write = (name, data) => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { mode: 0o755 });
  };
  for (const name of [hook, verify, face, 'scripts/gate-lib.sh']) write(name, fs.readFileSync(path.join(project, name)));
  write('package.json', '{"workspaces":["fixture"]}');
  write('fixture/package.json', '{"name":"fixture"}');
  write('registry.tsv', `fixture\t-\t${cwd}/fixture\t-\t-\tnpm:fixture\n`);
  write('bin/tsc', '#!/bin/sh\nexit 0\n');
  write('bin/npm', `#!/bin/sh
[ "$*" = 'run typecheck --silent' ] || { echo unexpected-npm >> "$LOG"; exit 1; }
`);
  for (const name of ['tests/contracts/contract-check', 'scripts/prepublish-scan', 'scripts/check-catalog',
    'scripts/check-portability', 'scripts/lint-registry', 'scripts/check-repo-hygiene',
    'scripts/ci-changed-selection.test', 'scripts/check-installed-versions.test', 'scripts/bench/test/a.test']) write(`${name}.mjs`, '');
  write('scripts/release/baseline.mjs', `
export const baselinePaths = () => ({baselineFile: 'fixture'});
export const readBaseline = () => ({baselineId:'base', packages:{example:{
  version:'1.0.0', sri:'expected', sourceCommit:process.env.RELEASE,
}}});`);
  write('scripts/release/snapshot.mjs', `
import fs from 'node:fs';
export async function buildSnapshot({ref, baselineId}) {
  fs.appendFileSync(process.env.LOG, 'build ' + ref + ' ' + baselineId + '\\n');
  return {source:{commit:process.env.WRONG || ref, dirty:false}, snapshotId:'id', snapshotDir:'local ' + ref,
    manifest:{packages:{example:{version:'1.0.0', sri:process.env.SRI || 'expected'}}}};
}`);
  write('scripts/check-clean-agent.mjs', `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.LOG, JSON.stringify(args) + '\\n');
if (args[0] === '--selftest') process.exit(0);
if (args.length !== 2 || args[0] !== '--local-snapshot' || args[1] !== 'local ' + process.env.EXPECT) process.exit(3);
if (process.env.DRIFT) execFileSync('git', ['commit', '--allow-empty', '-qm', 'drift']);
if (process.env.RC === '77') console.error('SKIP local 缺 B2 材料');
process.exit(Number(process.env.RC || 0));`);
  function run(cmd, args, { input = '', vars = {}, rc = 0 } = {}) {
    const result = spawnSync(cmd, args, { cwd, input, env: { ...env, ...vars }, encoding: 'utf8', timeout: 30000 });
    const out = result.stdout + result.stderr;
    assert.ifError(result.error);
    assert.equal(result.status, rc, `${cmd} ${args.join(' ')}\n${out}`);
    return out.trim();
  }
  const git = (...args) => run('git', args);
  git('init', '-q');
  git('add', '--', 'tools', 'scripts', 'bin', 'tests', '.githooks', 'fixture', 'package.json', 'registry.tsv');
  git('commit', '-qm', 'release');
  const release = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'development');
  const head = git('rev-parse', 'HEAD');
  env.EXPECT = head;
  env.RELEASE = release;
  const line = (sha = head, dest = 'refs/heads/main') => `refs/heads/topic ${sha} ${dest} ${zero}\n`;
  const push = (opts = {}) => run('bash', [hook, opts.remote || 'origin'], { input: line(), ...opts });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { run, git, write, push, calls, line, head, release, tmp };
}

test('origin/main: 完整待推 SHA → 一次 B1、一次显式双根 B3，11 项；其他引用不触发', t => {
  const f = fixture(t);
  f.push({ remote: 'elsewhere' });
  const other = f.line(f.release, 'refs/heads/topic') + f.line(f.release, 'refs/tags/v1');
  f.push({ input: other });
  assert.deepEqual(f.calls(), []);
  assert.match(f.push({ input: other + f.line() }), /SUMMARY pass=11 skip=0 fail=0/);
  assert.deepEqual(f.calls(), [`build ${f.head} base`, JSON.stringify(['--local-snapshot', `local ${f.head}`]), '["--selftest"]']);
});

for (const rc of [77, 1]) test(`本地候选 rc=${rc}：verify 保留三态，hook 拦下，不回源`, t => {
  const f = fixture(t);
  const vars = { RC: String(rc) };
  const out = f.run('bash', [verify], { vars, rc });
  assert.match(out, rc === 77 ? /SKIP local 缺 B2 材料/ : /SUMMARY pass=10 skip=0 fail=1/);
  assert.match(f.push({ vars, rc: 1 }), /被拦下/);
  assert.deepEqual(f.calls(), Array(2).fill([`build ${f.head} base`, JSON.stringify(['--local-snapshot', `local ${f.head}`]), '["--selftest"]']).flat());
});

test('拒绝非 HEAD、缩写、空值、删除、多个 main 及脏树；不进入验证', t => {
  const f = fixture(t);
  for (const sha of [f.release, f.head.slice(0, 8), '', 'HEAD', zero]) f.push({ input: f.line(sha), rc: 1 });
  f.push({ input: f.line() + f.line(), rc: 1 });
  f.run('bash', [verify, '--push-sha', f.release], { rc: 1 });
  f.write('registry.tsv', '# modified\n');
  f.push({ rc: 1 });
  f.git('add', '--', 'registry.tsv');
  f.push({ rc: 1 });
  assert.deepEqual(f.calls(), []);
});

test('显式跳过仍留痕；快照不匹配或验中 HEAD 漂移不能通过', t => {
  const f = fixture(t);
  f.push({ vars: { PI_VERIFY_SKIP: '1' } });
  assert.match(fs.readFileSync(path.join(f.tmp, '.pi/agent/state/cross-project-gate/skips.tsv'), 'utf8'), /origin\tverify-skip/);
  assert.deepEqual(f.calls(), []);
  assert.match(f.push({ vars: { WRONG: f.release }, rc: 1 }), /候选与指定提交不符/);
  assert.match(f.push({ vars: { DRIFT: '1' }, rc: 1 }), /HEAD 发生变化/);
});

test('content：只用基线绑定的发布提交；缺输入、开发提交、摘要错误不绿，公网无隐式入口', t => {
  const f = fixture(t);
  for (const file of [verify, face]) {
    f.run('bash', [file, '--content'], { rc: 77 });
    f.run('bash', [file, '--content', 'HEAD'], { rc: 1 });
    f.run('bash', [file, '--public'], { rc: 1 });
  }
  f.run('bash', [face, '--content', f.head], { rc: 1 });
  assert.deepEqual(f.calls(), []);
  assert.match(f.run('bash', [face, '--content', f.release], { vars: { SRI: 'other' }, rc: 1 }), /SRI 不符/);
  assert.match(f.run('bash', [verify, '--content', f.release]), /SUMMARY pass=12 skip=0 fail=0/);
  assert.equal(f.calls().at(-1), `build ${f.release} base`);
});
