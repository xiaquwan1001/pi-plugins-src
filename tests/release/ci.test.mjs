import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hubClientMaterial, prepareConsumer } from '../../scripts/release/registry/consumer.mjs';
import { execFileSync } from 'node:child_process';
import { checkPlatform, verifyFiles } from '../../scripts/release/ci/deps.mjs';
import { sha512Sri } from '../../scripts/release/registry/index.mjs';

const read = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/ci.yml');
const action = read('scripts/release/ci/action.yml');
const job = read('scripts/release/ci/job.sh');
const bootstrap = read('scripts/release/ci/isolate.sh');
const offline = read('scripts/release/ci/offline.sh');

test('CI: unconditional consumer outside the dynamic packages matrix; four restricted checkouts', () => {
  assert.match(workflow, /permissions:\n  contents: read\n\n/);
  assert.doesNotMatch(workflow + action, /pull_request_target|secrets\.|: write|continue-on-error|npm (install|publish|stage)|\bnpx\b/);
  assert.equal(workflow.match(/persist-credentials: false/g).length, 4);
  assert.equal(workflow.match(/uses: \.\/scripts\/release\/ci/g).length, 4);
  const consumer = workflow.split('\n  consumer:\n')[1].split('\n  packages:')[0];
  assert.doesNotMatch(consumer, /needs:|if:|matrix:/);
  assert.match(consumer, /job: consumer/);
  assert.match(workflow, /include: \$\{\{ fromJson\(needs.changed.outputs.matrix\) \}\}/);
  assert.match(job, /consumer:pi node scripts\/check-clean-agent.mjs --local-snapshot "\$dir"\n/);
  assert.match(job, /PI_CLEAN_AGENT_SNAPSHOT=\$\(snapshot\)[\s\S]*npm run "\$cmd" -w "\$ws"/);
});

test('CI: push/PR and plain dispatch do not require a pre-seeded archive', () => {
  assert.doesNotMatch(action, /vars\./, 'repository variables are available only in the calling workflow');
  assert.match(workflow, /offline_audit:[\s\S]*type: boolean\s+default: false/);
  assert.match(workflow, /github.event_name == 'workflow_dispatch' && inputs.offline_audit/);
  assert.match(action, /if: env.PI_CI_OFFLINE != 'true'\s+uses: actions\/setup-node@/);
  assert.match(action, /if: env.PI_CI_OFFLINE == 'true'\s+shell: bash[\s\S]*missing trusted/);
  assert.match(action, /if: env.PI_CI_OFFLINE == 'true'\s+uses: actions\/cache\/restore@/);
  assert.match(action, /if \[\[ \$PI_CI_OFFLINE != true \]\]; then\s+exec bash .*job\.sh[\s\S]*HIT != true.*exit 77/);
  assert.match(job, /npm install --ignore-scripts --no-package-lock/);
  assert.match(job, /node scripts\/release\/registry\/consumer\.mjs/);
  assert.doesNotMatch(job, /PI_CI_BUNDLE_SHA256|bwrap|strace|npm_config_offline|npm (publish|stage)/);
  assert.match(job, /assert\.equal\(source\.commit, ref\)/);
});

test('CI: ordinary selector needs only git and Node; a mismatched checkout is refused', () => {
  const cwd = new URL('../../', import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), 'ci-selection-'));
  try {
    const env = { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: join(dir, 'selected') };
    const run = () => execFileSync('bash', ['scripts/release/ci/job.sh', 'changed'], { cwd, env, stdio: 'pipe' });
    run();
    assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /^any=true$/m);
    env.GITHUB_SHA = '0'.repeat(40);
    assert.throws(run, e => e.status === 1 && /checkout SHA mismatch/.test(e.stderr));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('explicit audit retains exact restore, archive verification, loopback and hard failures', () => {
  assert.doesNotMatch(workflow + action, /actions\/cache(?:@|\/save)|restore-keys:|upload-artifact/);
  assert.match(action, /key: .*runner.os.*runner.arch.*glibc-node26.13.1-npm12.2.3-pi1.12.0-.*PI_CI_BUNDLE_SHA256/);
  assert.match(bootstrap, /sha256sum --check -[\s\S]*tar --no-same-owner[\s\S]*--unshare-all.*--clearenv/);
  assert.match(bootstrap, /job\.sh --offline/);
  assert.match(offline, /npm_config_offline=true/);
  assert.match(job, /export WECHAT_MCP_TEST_BIN=.*node_modules\/\.bin\/wechat-gateway"\s+audit contracts node tests\/contracts\/contract-check\.mjs\n/);
  assert.doesNotMatch(job, /--allow-missing-wechat-bin/);
  assert.match(offline, /strace -f .*trace=connect/);
  assert.match(offline, /rc == 77.*block/);
  assert.doesNotMatch(offline + bootstrap + action, /77[^\n]*exit 0|\|\| true/);
  for (const script of [bootstrap, job, offline]) execFileSync('bash', ['-n'], {input: script});
});

test('a corrupt external tarball is not silently replaced by an npm download', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-pin-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const root = join(dir, 'src');
  const tools = 'scripts/release/registry/tools';
  mkdirSync(join(root, tools), { recursive:true });
  for (const file of ['package.json','package-lock.json']) writeFileSync(join(root, tools, file), read(tools + '/' + file));
  const {tarball} = hubClientMaterial(root);
  mkdirSync(dirname(tarball), {recursive:true});
  writeFileSync(tarball, 'not the pinned version');
  assert.throws(() => prepareConsumer(root), /pi-hub-client: sri-mismatch/);
  assert.equal(readFileSync(tarball,'utf8'), 'not the pinned version');
});

test('platform-specific tool and native TypeScript cache cannot cross architectures or runtimes', () => {
  const host = {platform:'linux', arch:'x64', glibc:'2.39', node:'v26.13.1', npm:'12.2.3', pi:'1.12.0'};
  checkPlatform(host);
  for (const field of Object.keys(host)) {
    assert.throws(() => checkPlatform({...host, [field]: undefined}), {exitCode:77});
  }
});

test('empty material cache is 77; wrong digest/identity is failure, including mixed gaps', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-materials-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const item = {name:'example', version:'1.2.3', tarball:join(dir, 'item.tgz')};
  writeFileSync(join(dir, 'package.json'), JSON.stringify({name:item.name, version:item.version}));
  const tgz = execFileSync('tar', ['-czf', '-', '--transform=s,^,package/,', 'package.json'], {cwd:dir});
  item.sri = sha512Sri(tgz);
  assert.throws(() => verifyFiles([item]), {exitCode:77, message:/example@1\.2\.3: missing-tarball/});
  writeFileSync(item.tarball, tgz);
  assert.equal(verifyFiles([item]).get('example@1.2.3').sri, item.sri);
  assert.throws(() => verifyFiles([{...item, name:'other'}]), /identity-mismatch/);
  writeFileSync(item.tarball, 'wrong');
  assert.throws(() => verifyFiles([item, {...item, tarball:join(dir, 'absent')}]),
    e => e.exitCode !== 77 && /sri-mismatch/.test(e.message));
});
