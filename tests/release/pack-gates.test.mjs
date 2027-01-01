// Worktree gates share the pack validator, not a cached snapshot or each other's results.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('工作树批量门：逐包归属、选包、P4 实物和扫描范围', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-gates-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo');
  fs.cpSync(new URL('./fixtures/pack/monorepo/', import.meta.url), root, { recursive: true });
  fs.writeFileSync(path.join(root, 'registry.tsv'), '');
  // Run the real CLIs without local rule overrides or any dependence on the host worktree.
  fs.mkdirSync(path.join(root, 'scripts/release'), { recursive: true });
  const scan = 'prepublish-scan', check = 'check-portability';
  for (const name of [scan, check, 'private-patterns', 'release/snapshot', 'release/records', 'release/baseline']) {
    const file = 'scripts/' + name + '.mjs';
    fs.copyFileSync(new URL('../../' + file, import.meta.url), path.join(root, file));
  }
  const a = 'packages/leaf-a', b = 'group/nested-b';
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, workspaces: [b, a] }));
  fs.writeFileSync(path.join(root, a, 'README.md'), Buffer.from([0]));

  // Forward to npm. Only change the second copy of leaf-a, never the JSON report.
  const log = path.join(tmp, 'calls');
  fs.writeFileSync(path.join(tmp, 'npm'), `#!/bin/sh
set -eu
log="$(dirname "$0")/calls"
case " $* " in *' --dry-run '*) echo preview;; *) echo pack;; esac >> "$log"
PATH=\${PATH#*:} npm "$@"
if [ "$(wc -l < "$log")" -eq 3 ]; then
  while [ "$1" != --pack-destination ]; do shift; done
  archive="$2/acme-leaf-a-1.0.0.tgz"
  if [ -f "$archive" ]; then printf x >> "$archive"; fi
fi
`, { mode: 0o755 });

  function run(tool, args, rc, calls) {
    fs.writeFileSync(log, '');
    const env = { HOME: tmp, TMPDIR: tmp, PATH: tmp + path.delimiter + process.env.PATH, npm_config_offline: 'true' };
    const out = spawnSync(process.execPath, ['scripts/' + tool + '.mjs', '--json', ...args], { cwd: root, env, encoding: 'utf8' });
    assert.ifError(out.error);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').join(' '), calls);
    assert.equal(out.status, rc, out.stderr + out.stdout);
    assert.ok(!fs.readdirSync(tmp).some(name => name.startsWith('pi-pack-')));
    return JSON.parse(out.stdout);
  }
  const { results } = run(check, [], 1, 'preview pack pack');
  assert.deepEqual(results.map(p => p.dir), [b, a]);
  assert.deepEqual(results[0].problems, []);
  assert.match(results[1].problems[0], /^P4 .*sha256/);
  const single = run(check, ['--only', b], 0, 'preview pack pack');
  assert.deepEqual(single.results, results.slice(0, 1));

  const report = run(scan, ['--strict'], 1, 'preview');
  assert.deepEqual(report.packages.map(p => [p.dir, p.advisory]), [[b, 0], [a, 1]]);
  assert.deepEqual(run(scan, [a, b], 0, 'preview').packages, report.packages.toReversed());
  assert.deepEqual(run(scan, [b], 0, 'preview').packages, report.packages.slice(0, 1));
  assert.equal(run(scan, ['--scan-dir', b], 0, '').ok, true);

  // -w group also matches group/nested-b, even when the parent package is named group.
  fs.writeFileSync(path.join(root, 'group/package.json'), JSON.stringify({ name: 'group', version: '1.0.0' }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, workspaces: ['group', b, a] }));
  assert.deepEqual(run(scan, ['group'], 0, 'preview').packages.map(p => p.name), ['group']);
});
