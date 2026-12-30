// Root development dependencies only. No use of existing node_modules, registry resolution,
// or unpacked workspaces as evidence of a consumer install.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverWorkspaces, snapshotPaths } from '../snapshot.mjs';
import { checkMaterials, prepareRegistryTools, sha256File } from '../registry/index.mjs';

const lockSha = 'db2138a4d4591fe8610323ccc694b3d66964d15dbd65d05072277d312e5afe92';
// Official tarballs, in bundle/extra/{0..3}.tgz. First two are contract samples only.
const pins = [
  ['wechat-gateway-cli', '0.14.8', 'vNTGFj/de1Xid9xGNn6i1L+SAe+HQ45Kdd5D08iYUeEoya0HcgPGT0Mn1qIV+Z93N571qD/UgV1AAjYPZLSwSg=='],
  ['qrcode-terminal', '0.12.0', 'EXtzRZmC+YGmGlDFbXKxQiMZNwCLEO6BANKXG4iCtSIM0yqc/pappSx3RIKr4r0uh5JsBckOXeKrB3Iz7mdQpQ=='],
  ['typescript', '7.1.2', 'cdQgy9zeZD9/O33DgeCRmRCC2Krndfwy28I/iE3smiIe94nXIxVHOHTWDa/uVFOXVjsUlc6IWAgtn7cGAVIEog=='],
  ['@typescript/typescript-linux-x64', '7.1.2', 'LSv/JtN5OWFCbptROBUlqgGaYF1f7oF8jDCvrZiGIUQJZZEfCWI6QPVzV3L/o8at0PavPSzrjVhfUPdpJvg0cg=='],
];
const samples = ['wechat-gateway-cli', 'qrcode-terminal', 'mcp-stdio-server', 'pi-hub-client'];
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx' });
const packageName = key => key.split('node_modules/').at(-1);
function missing(message) { throw Object.assign(new Error(message), { exitCode: 77 }); }

export function checkPlatform({ platform, arch, glibc, node, npm, pi }) {
  if (platform !== 'linux' || arch !== 'x64' || !glibc || node !== 'v26.13.1' || npm !== '12.2.3' || pi !== '1.12.0') {
    missing('need linux-x64-glibc / Node 26.13.1 / npm 12.2.3 / Pi 1.12.0 material set');
  }
}

export function verifyFiles(entries) {
  for (const { tarball } of entries) {
    const stat = fs.lstatSync(tarball, { throwIfNoEntry: false });
    if (stat) assert(stat.isFile() && fs.realpathSync(tarball) === tarball, `invalid material ${tarball}`);
  }
  const { checked, gaps } = checkMaterials(entries);
  const detail = gaps.map(g => `${g.name}@${g.version}: ${g.reason}`).join(', ');
  if (gaps.some(g => g.reason !== 'missing-tarball')) throw new Error(detail);
  if (gaps.length) missing(detail);
  return new Map(checked.map(item => [`${item.name}@${item.version}`, item]));
}

function pool(root, extras, byName) {
  const base = path.join(snapshotPaths(root).cacheDir, 'b2/materials');
  const file = path.join(base, 'package-lock.json');
  if (!fs.existsSync(file)) missing('missing B2 materials/package-lock.json');
  assert.equal(fs.realpathSync(file), file);
  assert.equal(sha256File(file), lockSha, 'B2 lock digest');
  const lock = read(file);
  const entries = [];
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (!key) continue;
    const name = packageName(key);
    // Never fall back to the previously published kit, even if its workspace disappears.
    if (name === 'pi-plugin-kit' || byName.has(name)) {
      delete lock.packages[key];
      continue;
    }
    const tarball = path.join(base, 'packages', `${encodeURIComponent(`${name}@${pkg.version}`)}.tgz`);
    entries.push({ name, version: pkg.version, sri: pkg.integrity, tarball });
    pkg.resolved = `file:${tarball}`;
  }
  pins.forEach(([name, version, hash], i) => entries.push({
    name, version, sri: `sha512-${hash}`, tarball: path.resolve(extras, `${i}.tgz`),
  }));
  const sources = verifyFiles(entries);
  for (const [name, version] of pins.slice(2)) {
    const { tarball, sri, packageJson } = sources.get(`${name}@${version}`);
    const { bin, os, cpu, optionalDependencies } = packageJson;
    lock.packages[`node_modules/${name}`] = {
      name, version, integrity: sri, resolved: `file:${tarball}`, dev: true, bin, os, cpu, optionalDependencies,
    };
  }
  console.log(`POOL sha256=${lockSha} verified=${sources.size} (B2 + contract + TypeScript)`);
  return { lock, sources };
}

function installRoot({ root, packages, byName }, { lock, sources }) {
  // Keep relative workspace links valid across the rename; /tmp may be another mount.
  const stage = fs.mkdtempSync(path.resolve(root, '../dev-ci-'));
  const manifest = read('package.json');
  lock.name = manifest.name;
  lock.version = manifest.version;
  const dirs = [{ path: '', pkg: manifest }, ...packages];
  for (const { path: dir, pkg } of dirs) {
    for (const file of ['node_modules', '.npmrc', 'package-lock.json', 'npm-shrinkwrap.json']) {
      assert(!fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false }), `not a bare workspace: ${dir}/${file}`);
    }
    // npm 12 re-resolves tags in `ci`; narrow only the throwaway manifest copies.
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, range] of Object.entries(pkg[group] ?? {})) {
        const fixed = byName.get(name)?.version ?? lock.packages[`node_modules/${name}`]?.version;
        if (!fixed && !pkg.peerDependenciesMeta?.[name]?.optional) missing(`no pinned dependency ${name}@${range}`);
        if (range === 'latest' && fixed) pkg[group][name] = fixed;
      }
    }
    fs.mkdirSync(path.join(stage, dir), { recursive: true });
    write(path.join(stage, dir, 'package.json'), pkg);
    lock.packages[dir] = pkg;
    if (dir) lock.packages[`node_modules/${pkg.name}`] = { resolved: dir, link: true };
  }
  write(path.join(stage, 'package-lock.json'), lock);
  const cache = path.join(stage, 'empty-cache');
  fs.mkdirSync(cache);
  console.log('ROOT npm ci --offline --ignore-scripts; empty cache, only file: and workspace links');
  execFileSync('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage, env: { ...process.env, npm_config_cache: cache }, stdio: 'inherit', timeout: 120000,
  });
  const actual = read(path.join(stage, 'node_modules/.package-lock.json')).packages;
  let count = 0;
  for (const [key, pkg] of Object.entries(actual)) {
    if (!key.includes('node_modules/')) continue;
    const name = packageName(key);
    if (pkg.link) {
      assert.equal(byName.get(name)?.path, pkg.resolved, key);
      continue;
    }
    const item = sources.get(`${name}@${pkg.version}`);
    assert(item && !byName.has(name) && pkg.resolved.startsWith('file:'), key);
    assert.equal(path.resolve(stage, pkg.resolved.slice(5)), item.tarball, key);
    assert.equal(lock.packages[key]?.integrity, item.sri, `unexpected lock path ${key}`);
    assert.equal(pkg.integrity, item.sri, key);
    const installed = read(path.join(stage, key, 'package.json'));
    assert.equal(installed.name, name);
    assert.equal(installed.version, item.version);
    console.log(`FILE ${name}@${item.version} ${item.sri} ${pkg.resolved}`);
    count++;
  }
  // A single verified blob may occur at multiple lock paths.
  const expected = Object.entries(lock.packages).filter(([key, pkg]) => key.includes('node_modules/') && !pkg.link);
  assert.equal(count, expected.length, 'incomplete file installation');
  for (const { path: dir } of dirs) {
    const nm = path.join(stage, dir, 'node_modules');
    if (fs.existsSync(nm)) fs.renameSync(nm, path.join(root, dir, 'node_modules'));
  }
  for (const { name, absDir } of packages) assert.equal(fs.realpathSync(path.join('node_modules', name)), absDir);
  console.log(`ROOT verified files=${count} workspace-links=${packages.length}`);
  fs.rmSync(stage, { recursive: true });
}

// Only contract-check reads these sibling source fixtures. Never use them as Pi installs.
function contracts(root, sources) {
  const base = path.resolve(root, '../../npm-packages');
  assert.deepEqual(fs.readdirSync(base), [], 'expected empty private contract fixture mount');
  for (const name of samples) {
    const { tarball, sri, version, packageJson } = [...sources.values()].find(p => p.name === name);
    const dest = path.join(base, name);
    fs.mkdirSync(dest);
    execFileSync('tar', ['-xzf', tarball, '--strip-components=1', '-C', dest]);
    assert.equal(read(path.join(dest, 'package.json')).name, name);
    fs.mkdirSync(path.join(dest, 'node_modules'));
    for (const dep of Object.keys(packageJson.dependencies ?? {})) {
      const target = dep === 'qrcode-terminal' ? path.join(base, dep) : path.resolve('node_modules', dep);
      fs.symlinkSync(target, path.join(dest, 'node_modules', dep));
    }
    console.log(`CONTRACT-SAMPLE ${name}@${version} ${sri} file:${tarball}`);
  }
}

export function prepare(job, extras) {
  const root = process.cwd();
  const tools = prepareRegistryTools(root);
  if (tools.gaps.some(g => !g.reason.startsWith('missing-'))) throw new Error('invalid B2 tool input or prepared Verdaccio');
  if (tools.gaps.length) missing('missing B2 Verdaccio 6.11.6');
  // B3 owns the hub-client pin and candidate checks. No root dev lock, TypeScript
  // or sibling source fixtures are needed in this job, even for preflight.
  if (job === 'consumer') return;
  const workspaces = discoverWorkspaces(root);
  const inputs = pool(root, extras, workspaces.byName);
  installRoot(workspaces, inputs);
  if (job === 'contract') contracts(root, inputs.sources);
}
