// D2: local rehearsal only. The candidate pin and the *complete*, independently
// verified pre-release baseline (including external consumers) are trust roots.
// Never use the rest of the development/final workspace as a package source.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify, isDeepStrictEqual as equal } from "node:util";
import { gunzipSync } from "node:zlib";
import { installLocalAgent, taskboardHostPeer } from "../check-clean-agent.mjs";
import { caretFloor } from "./pending.mjs";
import { FINAL_CHECKS, freezeBatch, reviewBatch, verifyCandidate, verifyFrozenBatch } from "./freeze.mjs";
import { digest } from "./plan.mjs";
import { declaredTargets, deriveSnapshotId } from "./snapshot.mjs";
import {
  DEFAULT_PROJECT_ROOT, assertRegistryToolsReady, clientEnvironment, importMaterials, inspectMaterial,
  installPackage, registryInfo, sha256File, sha512Sri, startRegistry, stopRegistry, verifyMaterialsPresent,
} from "./registry/index.mjs";

const run = promisify(execFile);
const approved = new WeakMap();
const board = "pi-taskboard";
const report = "pi-last-report";
const piRoots = new Set(["pi-mailbox", "pi-auto-unattended", board]);
const hasBoard = items => items.some(p => p.name === board);
// Mirror Pi's peer handling only for the audited Taskboard closure. B3 verifies
// the host and the actual loaded extension; no host package goes in the lock.
const peerArgs = items => hasBoard(items) ? ["--legacy-peer-deps"] : [];
const host = "@earendil-works/pi-coding-agent";
const names = Object.keys;
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const identity = ({ name, version, sri }) => ({ name, version, sri });
const dependencies = m => ({ ...m.peerDependencies, ...m.dependencies });
const sorted = xs => [...xs].sort();

function check(ok, message, exitCode = 1) {
  if (!ok) throw Object.assign(new Error(message), { exitCode });
}

function regular(file) {
  const st = fs.lstatSync(file);
  check(st.isFile() && st.nlink === 1 && fs.realpathSync(file) === file, "非独立普通文件");
  return file;
}

function tools() {
  const { dir } = assertRegistryToolsReady(DEFAULT_PROJECT_ROOT);
  const load = createRequire(path.join(dir, "package.json"));
  const locked = name => {
    const p = path.join(dir, "node_modules", name);
    check(fs.existsSync(p), `缺 B2 工具 ${name}`, 77);
    return load(p);
  };
  return { tar: locked("tar-stream"), semver: locked("semver") };
}

// Keep hashes of actual files, not just a packument or a claimed installation.
async function material(pin, file, kind, { tar, semver }) {
  const { name, version } = pin;
  check(file && fs.existsSync(file), `缺基线材料 ${name}@${version}`, 77);
  const item = inspectMaterial({ ...identity(pin), tarball: regular(path.resolve(file)), kind });
  check(item.ok, `${name}@${version} 材料不符：${item.reason}`);
  const m = item.packageJson;
  check(!name.includes("/") && semver.valid(version) === version && !semver.prerelease(version) &&
    (!m.dependencies || (typeof m.dependencies === "object" && !Array.isArray(m.dependencies))) &&
    !m.private && !m.optionalDependencies && !m.bundleDependencies && !m.bundledDependencies &&
    !m.os && !m.cpu && !m.libc && !m.workspaces && !m.overrides &&
    !names(m.scripts ?? {}).some(k => /^(pre|post)?(install|pack|prepare|publish|publishOnly)$/.test(k)),
  `${name} 不支持的包形态或生命周期`);
  check(!m.engines?.node || semver.satisfies(process.version, m.engines.node), `${name} Node 版本不满足`);
  check(!m.pi || piRoots.has(name) || (name === report && kind !== "candidate"), `未支持的 Pi 入口 ${name}`);
  check(!JSON.stringify(m.exports ?? {}).includes("*") && !JSON.stringify(m.pi ?? {}).includes("*") &&
    (!m.bin || typeof m.bin === "object"), `${name} 不支持通配入口或隐式 bin`);
  for (const [peer, range] of Object.entries(m.peerDependencies ?? {})) {
    const optional = m.peerDependenciesMeta?.[peer]?.optional === true;
    const integration = name === board && ["pi-peer-agent", "pi-agent-handoff"].includes(peer);
    check(!Object.hasOwn(m.dependencies ?? {}, peer) && typeof range === "string" && semver.validRange(range) &&
      (taskboardHostPeer(name, peer, range) || (optional && (peer === host || integration))),
      `${name} 不支持的 peer ${peer}`);
  }
  for (const [dep, range] of Object.entries(m.dependencies ?? {})) {
    check(dep !== host && dep !== name && typeof range === "string" &&
      (/^(?:>=\s*)?\d+\.\d+\.\d+$/.test(range) || caretFloor(range)) &&
      semver.validRange(range), `${name} 未支持的运行依赖 ${dep}`);
  }
  const files = new Map();
  const bytes = fs.readFileSync(file);
  check(sha512Sri(bytes) === pin.sri, `${name} 包体漂移`);
  const stream = tar.extract();
  stream.end(gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }));
  for await (const entry of stream) {
    const [top, ...parts] = entry.header.name.split("/");
    const rel = parts.join("/");
    check(entry.header.type === "file" && top === "package" && parts.length && !files.has(rel) &&
      parts.every(p => p && ![".", "..", "node_modules", ".npmrc", "npm-shrinkwrap.json", "binding.gyp"].includes(p)),
    `${name} 非法包内文件`);
    const chunks = [];
    for await (const chunk of entry) chunks.push(chunk);
    files.set(rel, sha512Sri(Buffer.concat(chunks)));
  }
  for (const target of declaredTargets(m)) {
    check(files.has(target.path) || [...files.keys()].some(f => f.startsWith(`${target.path}/`)),
      `${name} 缺入口 ${target.why}`);
  }
  return { ...item, files };
}

async function inventory({ candidate, baseline, baselineFiles }, snapshot) {
  const tool = tools();
  const old = new Map(), final = new Map();
  check(baselineFiles, "缺已核实基线包体", 77);
  check(names(baselineFiles).every(n => Object.hasOwn(baseline.packages, n)), "基线材料含未核实包");
  for (const pin of Object.values(baseline.packages)) {
    const p = await material(pin, baselineFiles[pin.name], "out-of-repo-self", tool);
    old.set(p.name, p);
    final.set(p.name, p);
  }
  for (const name of names(snapshot.manifest.packages)) check(old.has(name), `无已核实旧版 ${name}`, 77);
  for (const { name, file } of snapshot.artifacts) {
    const pin = candidate.packages[name];
    const p = await material(pin, file, "candidate", tool);
    check(pin.tag === "latest" && tool.semver.gt(p.version, old.get(name).version), `${name} 非 latest 正向升级`);
    check(!p.packageJson.peerDependencies || piRoots.has(name), `${name} 非 Pi 候选不支持宿主 peer`);
    check(equal(dependencies(p.packageJson), snapshot.manifest.packages[name].dependencies), `${name} 包内依赖漂移`);
    const edges = names(p.packageJson.dependencies ?? {}).filter(dep => Object.hasOwn(candidate.packages, dep));
    check(equal(sorted(edges), sorted(pin.dependsOn)) && edges.every(dep => candidate.packages[dep].order < pin.order),
      `${name} 批内依赖顺序不符`);
    final.set(name, p);
  }
  return { old, final, semver: tool.semver, manifest: snapshot.manifest };
}

// v1: one version per name, no nested fallback. Test each candidate's own
// declared floors (including unchanged declarations), not just the intent delta.
function closure(root, { old, final, semver }, mode) {
  const source = mode === "before" ? old : final;
  const rootItem = mode === "upgrade" ? old.get(root) : source.get(root);
  const selected = new Map([[root, rootItem]]);
  if (mode === "minimum") {
    for (const [dep, range] of Object.entries(rootItem.packageJson.dependencies ?? {})) {
      const floor = semver.minVersion(range).version;
      const exact = [final.get(dep), old.get(dep)].find(p => p?.version === floor);
      check(exact, `缺已核实下限 ${root} → ${dep}@${floor}`, 77);
      selected.set(dep, exact);
    }
  }
  for (const item of selected.values()) {
    for (const [dep, range] of Object.entries(item.packageJson.dependencies ?? {})) {
      const p = selected.get(dep) ?? source.get(dep);
      check(p, `${item.name} 未核实的依赖 ${dep}`);
      check(semver.satisfies(p.version, range), `${item.name} 依赖不兼容 ${dep}@${p.version}`);
      selected.set(dep, p);
    }
  }
  // An upgrade must never resolve the old consumer itself as a dependency
  // of the new graph. Reject ambiguous cycles, including across repositories.
  const visiting = new Set(), done = new Set();
  function visit(name) {
    check(!visiting.has(name), `循环依赖 ${name}`);
    if (done.has(name)) return;
    visiting.add(name);
    for (const dep of names(selected.get(name).packageJson.dependencies ?? {})) visit(dep);
    visiting.delete(name);
    done.add(name);
  }
  visit(root);
  return [...selected.values()];
}

function matrix(ctx, candidate, probes) {
  const batch = names(candidate.packages);
  const upgrades = [], external = [];
  for (const name of ctx.old.keys()) {
    const before = closure(name, ctx, "before");
    if (!before.slice(1).some(p => batch.includes(p.name))) continue;
    upgrades.push(name);
    if (!Object.hasOwn(ctx.manifest.packages, name)) external.push(name);
  }
  check(external.length, "缺受影响的已核实跨仓消费者", 77);
  const roots = [...new Set([...batch, ...upgrades])];
  const required = roots.filter(n => !piRoots.has(n));
  check(required.length && probes, "缺可执行的跨仓行为契约", 77);
  for (const name of required) {
    const probe = probes?.[name];
    check(probe, `缺必要行为契约 ${name}`, 77);
    check(equal(names(probe).sort(), ["args", "expected", "method"]) && Array.isArray(probe.args) &&
      typeof probe.method === "string" && /^[a-zA-Z_$][\w$]*$/.test(probe.method) &&
      equal(JSON.parse(JSON.stringify(probe)), probe), `${name} 只接受 JSON 调用样例`);
  }
  check(names(probes).every(n => ctx.old.has(n) && !piRoots.has(n)), "契约清单不符");
  return { batch, upgrades, roots, external };
}

async function withRegistry(items, fn) {
  const h = await startRegistry();
  try {
    await importMaterials(h, items);
    await verifyMaterialsPresent(h, items);
    return await fn(h);
  } finally {
    const stopped = await stopRegistry(h);
    check(stopped.portReleased && stopped.removed, "临时 registry 未清理");
  }
}

const tgz = ({ name, version }) => `/${name}/-/${name}-${version}.tgz`;
function audit(h, point, items, required) {
  const allowed = new Set(items.flatMap(p => [`/${p.name}`, tgz(p)]));
  const missing = new Set(required.map(tgz));
  const optionalHost = piRoots.has(items[0].name) && !hasBoard(items) && items.some(p =>
    p.packageJson.peerDependencies?.[host] && p.packageJson.peerDependenciesMeta?.[host]?.optional === true);
  const requests = registryInfo(h).requests.slice(point).map(({ method, path, statusCode, remoteAddress }) => {
    // npm can probe an absent optional peer even with no package to install.
    // Only its metadata may 404; B3 verifies the actual Pi host and range.
    const peerMiss = optionalHost && statusCode === 404 && path === `/${host.replace("/", "%2f")}`;
    check(method === "GET" && remoteAddress === "127.0.0.1" && (peerMiss || (allowed.has(path) &&
      (statusCode === 200 || (statusCode === 304 && !path.endsWith(".tgz"))))), "非预期消费者请求");
    if (statusCode === 200) missing.delete(path);
    return { path, statusCode };
  });
  check(!missing.size, `缺实际取件 ${[...missing].join(",")}`);
  return { registry: h.url, requests };
}

function verifyTree(dir, h, items) {
  const json = rel => readJson(regular(path.join(dir, rel)));
  const deps = json("package.json").dependencies;
  const lock = json("package-lock.json").packages;
  const hidden = json("node_modules/.package-lock.json").packages;
  const nm = path.join(dir, "node_modules");
  check(fs.realpathSync(nm) === nm && equal(names(deps), [items[0].name]) && equal(lock[""]?.dependencies, deps) &&
    names(lock).length === items.length + 1 && names(hidden).length === items.length, "单根或锁闭包不符");
  const bins = new Map();
  for (const p of items) {
    const key = `node_modules/${p.name}`, entry = lock[key];
    check(entry && !entry.link && entry.version === p.version && entry.integrity === p.sri &&
      entry.resolved === h.url + tgz(p) && equal(entry, hidden[key]) &&
      equal(entry.dependencies ?? {}, p.packageJson.dependencies ?? {}), `${p.name} 双锁/版本/摘要/依赖不符`);
    const folder = path.join(nm, p.name);
    const remaining = new Map(p.files);
    check(fs.realpathSync(folder) === folder, `${p.name} 非真实目录`);
    for (const f of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (f.isDirectory()) continue;
      const file = regular(path.join(f.parentPath, f.name));
      const rel = path.relative(folder, file);
      check(remaining.get(rel) === sha512Sri(fs.readFileSync(file)), `${p.name} 实装文件不符：${rel}`);
      remaining.delete(rel);
    }
    check(!remaining.size, `${p.name} 缺实装文件`);
    for (const [bin, target] of Object.entries(p.packageJson.bin ?? {})) {
      const dest = path.resolve(folder, target);
      check(/^[a-zA-Z0-9._-]+$/.test(bin) && ![".", ".."].includes(bin) && !bins.has(bin) &&
        p.files.has(path.relative(folder, dest)), `bin 入口不符 ${bin}`);
      bins.set(bin, dest);
    }
  }
  const expected = [".package-lock.json", ...items.map(p => p.name)];
  if (bins.size) {
    expected.push(".bin");
    const dir = path.join(nm, ".bin");
    check(fs.realpathSync(dir) === dir && equal(sorted(fs.readdirSync(dir)), sorted(bins.keys())), "额外 bin");
    for (const [name, target] of bins) check(fs.realpathSync(path.join(dir, name)) === target, "bin 链接不符");
  }
  check(equal(sorted(fs.readdirSync(nm)), sorted(expected)), "安装树含额外来源");
  return sha256File(path.join(dir, "package-lock.json"));
}

function environment(h) {
  const home = fs.mkdtempSync(path.join(h.instanceRoot, "home-"));
  const cacheDir = path.join(home, "cache");
  return { ...clientEnvironment(h, { cacheDir }).env, HOME: home, TMPDIR: home };
}

async function command(h, cwd, cmd, args) {
  try {
    const env = environment(h);
    if (cmd !== "npm") env.npm_config_offline = "true";
    const { stdout } = await run(cmd, args, { cwd, env, timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    // No private output, command lines or config in evidence.
    const task = cmd === "npm" ? `npm ${args[0]}` : args[0] === "--input-type=module" ? "实装 API 调用" : path.basename(args[0]);
    check(false, `${task} 失败 (${error.code ?? "timeout"})`, error.code === "ENOENT" ? 77 : 1);
  }
}

async function scan(h, dir, p, scans) {
  const review = scans.filter(s => s.name === p.name);
  check(review.length === 1 && review[0].files === p.files.size && equal(review[0].hits, []),
    `${p.name} 最终包扫描缺失或仍有待处理发现`);
  const pkg = path.join(dir, "node_modules", p.name);
  const script = file => path.join(DEFAULT_PROJECT_ROOT, "scripts", file);
  const report = JSON.parse(await command(h, dir, process.execPath,
    [script("prepublish-scan.mjs"), "--json", "--scan-dir", pkg]));
  check(report.ok && report.fileCount === p.files.size && !report.block.length && !report.advisory.length,
    `${p.name} 复扫未通过`);
  // Run the existing static/import/CLI checks on a copy of installed bytes.
  // Any diagnostic repacks are discarded; never substitute them for D1 files.
  const root = fs.mkdtempSync(path.join(dir, "portable-"));
  fs.writeFileSync(path.join(root, "registry.tsv"), "");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, workspaces: ["payload"] }));
  fs.cpSync(pkg, path.join(root, "payload"), { recursive: true });
  const pass = JSON.parse(await command(h, dir, process.execPath,
    [script("check-portability.mjs"), "--json", "--root", root]));
  const [row] = pass.results;
  check(pass.typescript, "缺 TypeScript", 77);
  check(pass.results.length === 1 && row.npm === p.name && row.version === p.version && !row.problems.length &&
    row.files === p.files.size, `${p.name} 可移植性未通过`);
  return { ...identity(p), files: report.fileCount, portability: digest(row), entries: declaredTargets(p.packageJson) };
}

// Only data crosses this boundary. Invoke a real installed API and compare its
// value in the parent. A successful import or a child exiting 0 is not a test.
const invoke = `
  import { registerHooks } from 'node:module';
  import { fileURLToPath } from 'node:url';
  import path from 'node:path';
  const [name, method, args] = JSON.parse(process.argv[1]);
  const loaded = new Set();
  registerHooks({ load(url, context, next) {
    if (!url.startsWith('node:')) {
      const rel = path.relative(path.resolve('node_modules'), fileURLToPath(url));
      if (rel.startsWith('..')) throw Error('unexpected source');
      loaded.add(rel.split(path.sep)[0]);
    }
    return next(url, context);
  }});
  const api = await import(name);
  if (!Object.hasOwn(api, method) || typeof api[method] !== 'function') throw Error('missing API');
  const actual = await api[method](...args);
  console.log(JSON.stringify({ actual, loaded: [...loaded].sort() }));
`;

async function exercise(h, dir, items, probe) {
  const root = items[0].name;
  check(items.every(p => !p.packageJson.peerDependencies?.[host] ||
    (hasBoard(items) && [board, report].includes(p.name))), `${root} 非 Pi 根无法核验宿主 peer`);
  const out = await command(h, dir, process.execPath, ["--input-type=module", "-e", invoke,
    JSON.stringify([root, probe.method, probe.args])]);
  const { actual, loaded } = JSON.parse(out);
  check(equal(actual, probe.expected) && equal(loaded, sorted(items.map(p => p.name))),
    `${root} 行为或实际加载契约不符`);
  return { call: digest(probe), response: digest(actual), loaded };
}

// B3 consumes B1 directories. Construct a disposable, explicitly NON-formal
// view of just this closure. No copying a full workspace manifest or repacking.
async function piLoad(h, items, manifest) {
  const packages = {};
  for (const p of items) {
    if (p.name === "pi-hub-client") continue; // B3 uses its own independently pinned B2 lock, checked below.
    const ws = manifest.packages[p.name];
    check(ws, `B3 不支持该仓外依赖 ${p.name}`);
    packages[p.name] = { ...identity(p), path: ws.path, dependencies: dependencies(p.packageJson), artifact: `packages/${p.name}.tgz` };
  }
  const view = { ...manifest, source: { ...manifest.source, dirty: true }, packages };
  view.snapshotId = deriveSnapshotId(view);
  const snapshotDir = path.join(fs.mkdtempSync(path.join(h.instanceRoot, "pi-view-")), view.snapshotId);
  fs.mkdirSync(path.join(snapshotDir, "packages"), { recursive: true });
  for (const p of items) if (packages[p.name]) fs.copyFileSync(p.tarball, path.join(snapshotDir, packages[p.name].artifact));
  fs.writeFileSync(path.join(snapshotDir, "manifest.json"), JSON.stringify(view));
  const { installed, registry, requests, load, locks } = await installLocalAgent({ snapshotDir, name: items[0].name });
  const identities = entries => sorted(entries.map(p => digest(identity(p))));
  check(equal(identities(installed), identities(items)), "B3 实装组合不符");
  return { viewId: view.snapshotId, registry, requests: requests.map(({ path, statusCode }) => ({ path, statusCode })), locks, load };
}

async function inspect(h, dir, items, ctx, probe) {
  const lock = verifyTree(dir, h, items);
  const name = items[0].name;
  const behavior = piRoots.has(name) ? await piLoad(h, items, ctx.manifest) : await exercise(h, dir, items, probe);
  // A Node reader exercises /contract, not the host. Verify its exact Taskboard
  // subtree separately, including the OLD version before npm update.
  if (name !== board && hasBoard(items)) {
    const selected = new Map(items.map(p => [p.name, p]));
    const subtree = closure(board, { ...ctx, final: selected }, "install");
    behavior.taskboard = await piLoad(h, subtree, ctx.manifest);
  }
  check(lock === verifyTree(dir, h, items), "加载后安装树变化");
  return { name, lock, installed: items.map(identity), behavior };
}

async function first(h, items) {
  const point = registryInfo(h).requests.length;
  const { consumerDir } = await installPackage(h, {
    name: items[0].name, expectedIntegrity: Object.fromEntries(items.map(p => [p.name, p.sri])),
    cacheDir: path.join(h.instanceRoot, "first-cache"), legacyPeerDeps: hasBoard(items),
  });
  return { dir: consumerDir, receipt: audit(h, point, items, items) };
}

async function fresh(ctx, items, probe, review) {
  return withRegistry(items, async h => {
    const { dir, receipt } = await first(h, items);
    const lock = verifyTree(dir, h, items);
    const scanResult = review && await scan(h, dir, items[0], review);
    const install = { ...receipt, ...await inspect(h, dir, items, ctx, probe) };
    check(install.lock === lock, "检查期间锁漂移");
    const replayDir = fs.mkdtempSync(path.join(h.instanceRoot, "replay-"));
    const copy = file => fs.copyFileSync(path.join(dir, file), path.join(replayDir, file), fs.constants.COPYFILE_EXCL);
    copy("package.json");
    copy("package-lock.json");
    const point = registryInfo(h).requests.length;
    await phase("replay", () => command(h, replayDir, "npm", ["ci", "--ignore-scripts", "--prefer-online", ...peerArgs(items)]));
    const replay = { ...audit(h, point, items, items), ...await inspect(h, replayDir, items, ctx, probe) };
    check(replay.lock === lock, "重放未使用同一把锁");
    return { install, replay, scanResult };
  });
}

async function upgrade(ctx, name, probe) {
  const before = closure(name, ctx, "before"), after = closure(name, ctx, "upgrade");
  const changed = after.filter(p => !before.includes(p));
  check(changed.some(p => p.kind === "candidate"), `${name} 升级未覆盖候选`);
  return withRegistry(before, async h => {
    const { dir, receipt } = await first(h, before);
    const prior = { ...receipt, ...await inspect(h, dir, before, ctx, probe) };
    const originalRoot = sha256File(regular(path.join(dir, "package.json")));
    // Keep the old consumer itself and its own lock. Only now make the new
    // dependency versions visible. Do not promote any library to a root.
    await importMaterials(h, changed);
    await verifyMaterialsPresent(h, after);
    const point = registryInfo(h).requests.length;
    await command(h, dir, "npm", ["update", "--prefer-online", "--ignore-scripts", ...peerArgs(after)]);
    const updated = { ...audit(h, point, after, changed), ...await inspect(h, dir, after, ctx, probe) };
    check(prior.lock !== updated.lock && originalRoot === sha256File(regular(path.join(dir, "package.json"))),
      `${name} 旧锁未升级或消费者根被改写`);
    return { name, prior, updated };
  });
}

async function phase(label, fn) {
  try {
    return await fn();
  } catch (error) {
    throw Object.assign(new Error(`${label}: ${error.message}`), { exitCode: error.exitCode === 77 ? 77 : 1 });
  }
}

function sandboxCandidate(input) {
  const snapshot = verifyCandidate(input);
  check(Object.values(os.networkInterfaces()).flat().every(i => i.internal), "只允许断网回环沙盒", 77);
  check(typeof process.versions.node === "string" && Number(process.versions.node.split(".")[0]) >= 24,
    "需要支持同步模块加载钩子的 Node 24+", 77);
  return snapshot;
}

// Non-sealing diagnostic for a one-package Taskboard candidate. Resolve every
// dependency from that candidate's pinned baseline, never the other workspace
// artifacts. This deliberately produces NO acceptance or WeakMap approval.
export async function checkTaskboardInstall({ candidate, candidateId, baseline, baselineFiles }) {
  const input = structuredClone({ candidate, candidateId, baseline, baselineFiles });
  const snapshot = sandboxCandidate(input);
  check(equal(names(input.candidate.packages), [board]), "仅支持单包 Taskboard 安装诊断");
  const tool = tools();
  const final = new Map();
  const todo = new Set([board]);
  for (const name of todo) {
    const root = name === board;
    const pin = root ? input.candidate.packages[name] : input.baseline.packages[name];
    check(pin?.name === name, `缺基线依赖 ${name}`, 77);
    const file = root ? snapshot.artifacts[0].file : input.baselineFiles?.[name];
    const p = await material(pin, file, root ? "candidate" : "out-of-repo-self", tool);
    final.set(name, p);
    for (const dep of names(p.packageJson.dependencies ?? {})) todo.add(dep);
  }
  const ctx = { final, semver: tool.semver, manifest: snapshot.manifest };
  const result = await fresh(ctx, closure(board, ctx, "install"), undefined, input.candidate.scans);
  verifyCandidate(input);
  return { diagnosticOnly: true, candidateId, ...result };
}

async function validate(input) {
  const { candidate, candidateId, probes } = input;
  const snapshot = sandboxCandidate(input);
  const ctx = await inventory(input, snapshot);
  const { batch, roots, upgrades, external } = matrix(ctx, candidate, probes);
  const { node, npm } = snapshot.manifest.toolchain;
  check(candidate.scans.length === batch.length, "扫描覆盖不全");
  const reports = { install: [], replay: [], minimum: [], upgrade: [], scan: [], contracts: [] };
  for (const name of roots) {
    const { install, replay, scanResult } = await phase(`install ${name}`, () =>
      fresh(ctx, closure(name, ctx, "install"), probes[name], batch.includes(name) ? candidate.scans : null));
    reports.install.push(install);
    reports.replay.push(replay);
    if (scanResult) reports.scan.push(scanResult);
    if (batch.includes(name)) {
      const minimum = closure(name, ctx, "minimum");
      reports.minimum.push(await phase(`minimum ${name}`, () => withRegistry(minimum, async h => {
        const { dir, receipt } = await first(h, minimum);
        return { ...receipt, ...await inspect(h, dir, minimum, ctx, probes[name]) };
      })));
    }
  }
  for (const name of upgrades) {
    const row = await phase(`upgrade ${name}`, () => upgrade(ctx, name, probes[name]));
    reports.upgrade.push(row);
    if (external.includes(name)) {
      const current = reports.install.find(p => p.name === name);
      check(equal(current.installed, row.updated.installed) && equal(row.prior.behavior.response, row.updated.behavior.response) &&
        row.updated.behavior.response && current.behavior.response === row.updated.behavior.response, `${name} 跨仓契约不兼容`);
      reports.contracts.push({ name, before: row.prior.behavior, after: row.updated.behavior,
        fresh: current.behavior, installed: current.installed });
    }
  }
  const checks = {};
  for (const key of FINAL_CHECKS) {
    check(reports[key].length, `${key} 未验`);
    const evidence = { candidateId, packToolchain: { node, npm }, runtime: process.version, rows: reports[key] };
    if (key === "scan") evidence.reviewedScans = digest(candidate.scans);
    checks[key] = { result: "pass", evidence };
  }
  const acceptance = { candidateId, snapshotId: candidate.snapshotId, commit: candidate.commit,
    verifiedAt: new Date().toISOString(), checks };
  const review = reviewBatch({ ...input, acceptance }); // Recheck original bytes after all consumers exited.
  const result = { ...review, acceptance, artifacts: snapshot.artifacts };
  approved.set(result, { input, pin: digest(result) });
  return result;
}

/** Success resolves with draft + confirmationDigest, evidence and D1 originals.
 * Failure rejects with exitCode 1 or 77; never returns a partial acceptance. */
export async function validateBatch(options) {
  try {
    const input = structuredClone(options);
    check(names(input).every(k => ["candidate", "candidateId", "baseline", "baselineFiles", "probes"].includes(k)),
      "不接受注入验收结果或替代来源");
    return await validate(input);
  } catch (error) {
    throw Object.assign(new Error(error.message), { exitCode: error.exitCode === 77 ? 77 : 1 });
  }
}

/** Same-process handoff only. The reviewer must pin confirmationDigest separately.
 * Persist the sealed record, original baseline, evidence and candidate directory;
 * after restart D3 uses D1 verifyFrozenBatch with the independent confirmation. */
export function sealValidatedBatch(result, confirmationDigest) {
  const state = approved.get(result);
  check(state && state.pin === digest(result), "非本次实测结果或报告已变化");
  const { input } = state;
  const batch = freezeBatch({ ...input, acceptance: result.acceptance, confirmationDigest });
  return verifyFrozenBatch({ batch, confirmationDigest, baseline: input.baseline, snapshotDir: input.candidate.snapshotDir });
}
