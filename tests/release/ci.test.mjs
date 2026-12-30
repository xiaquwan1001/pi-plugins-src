import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkPlatform, verifyFiles } from '../../scripts/release/ci/deps.mjs';
import { sha512Sri } from '../../scripts/release/registry/index.mjs';

const read = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/ci.yml');
const action = read('scripts/release/ci/action.yml');
const job = read('scripts/release/ci/job.sh');
const bootstrap = read('scripts/release/ci/isolate.sh');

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

test('CI: only exact, read-only restore; archive verified before extraction; private loopback and no 77 waiver', () => {
  assert.match(action, /uses: actions\/cache\/restore@/);
  assert.doesNotMatch(workflow + action, /actions\/cache(?:@|\/save)|restore-keys:|upload-artifact|setup-node/);
  assert.match(action, /key: .*runner.os.*runner.arch.*glibc-node26.13.1-npm12.2.3-pi1.12.0-.*PI_CI_BUNDLE_SHA256/);
  assert.match(action, /HIT != true.*exit 77/);
  assert.match(bootstrap, /sha256sum --check -[\s\S]*tar --no-same-owner[\s\S]*--unshare-all.*--clearenv/);
  assert.match(bootstrap, /--ro-bind "\$PWD\/b2"/);
  assert.match(job, /npm_config_offline=true/);
  assert.match(job, /strace -f .*trace=connect/);
  assert.match(job, /rc == 77.*block/);
  assert.doesNotMatch(job + bootstrap + action, /77[^\n]*exit 0|\|\| true/);
  for (const script of [bootstrap, job]) execFileSync('bash', ['-n'], {input: script});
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
