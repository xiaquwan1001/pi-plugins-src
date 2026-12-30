// Only the external runtime dependency is fetched. All workspace packages come from B1.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectMaterial, prepareRegistryTools, preparedToolDir } from './prepare.mjs';

// Pin the one external package rather than requiring the full offline development lock.
export function hubClientMaterial(root) {
  const name = 'pi-hub-client', version = '0.1.7';
  return {
    name, version, kind: 'out-of-repo-self',
    sri: 'sha512-NTITAIRVggYV4s27KWc2XzYmK6RGQOnQha1ZxN94SREZWVY3Dyou0B8+Bp4eMt9Xt2hSim+JU92snZMGsENQOw==',
    tarball: join(dirname(preparedToolDir(root)), 'materials', 'packages', encodeURIComponent(name + '@' + version) + '.tgz'),
  };
}

function checkClient(item) {
  const st = lstatSync(item.tarball);
  if (!st.isFile() || st.nlink !== 1 || realpathSync(item.tarball) !== item.tarball) throw Error('invalid client material path');
  const checked = inspectMaterial(item);
  if (!checked.ok) throw Error(item.name + ': ' + checked.reason);
}

// Never install as a side effect of importing, verifying or reopening a snapshot.
export function prepareConsumer(root) {
  const { inputs, tool, prepared } = prepareRegistryTools(root);
  if (!inputs.ok) throw Error('registry tool input mismatch');
  const client = hubClientMaterial(root);
  const cached = lstatSync(client.tarball, { throwIfNoEntry: false });
  if (cached) checkClient(client);
  if (prepared.ready && cached) return;
  const base = dirname(tool.dir);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (realpathSync(base) !== base) throw Error('invalid registry cache path');
  const stage = mkdtempSync(join(base, '.prepare-'));
  const npm = (cwd, ...args) => execFileSync('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd, timeout: 240_000, stdio: 'inherit' });
  try {
    if (!prepared.ready) {
      if (existsSync(tool.dir)) throw Error('incomplete or modified registry cache: ' + tool.dir);
      const dir = join(stage, 'tools');
      mkdirSync(dir);
      for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(inputs.dir, file), join(dir, file));
      npm(dir, 'ci');
      renameSync(dir, tool.dir);
      if (!prepareRegistryTools(root).prepared.ready) throw Error('registry tool verification failed');
    }
    if (!cached) {
      npm(stage, 'pack', '--silent', client.name + '@' + client.version);
      const tarball = join(stage, client.name + '-' + client.version + '.tgz');
      checkClient({ ...client, tarball });
      mkdirSync(dirname(client.tarball), { recursive: true, mode: 0o700 });
      if (realpathSync(dirname(client.tarball)) !== dirname(client.tarball)) throw Error('invalid material directory');
      renameSync(tarball, client.tarball);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareConsumer(fileURLToPath(new URL('../../../', import.meta.url)));
  console.log('Consumer tools ready: Verdaccio and pinned pi-hub-client');
}
