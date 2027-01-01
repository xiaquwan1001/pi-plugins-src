// tests/release/registry.test.mjs — B2：一次性准备与临时回环 Verdaccio registry 的真实正/负例。
//
// 约定：
//   - 真实服务/安装/测试通过 ../evidence/B2/sandbox.sh 执行：只有 lo、空 HOME、临时 /tmp、
//     项目根只读；本测试不联网、不下载、不安装工具，不读写仓外工具缓存或生产配置。
//   - 工具材料取自项目根解析的已准备缓存（<state>/cache/b2/verdaccio-6.11.6），
//     缺工具材料/依赖材料一律 exitCode=77；运行中丢失候选/摘要不符 exitCode=1。
//   - 夹具包在临时目录用 npm pack --ignore-scripts --offline 生成，不写源码树。
//   - 断言覆盖：真实启动后按包名从空客户端缓存安装；两实例同号异包互不污染；缺包不回源；
//     启动失败、启动超时、安装超时与正常结束均不遗留本任务进程/临时目录。

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readTarballPackageJson } from "../../scripts/release/registry/prepare.mjs";

import {
  EXIT_CODES,
  REGISTRY_TOOL,
  activeChildProcesses,
  assertMaterialsReady,
  assertRegistryToolsReady,
  checkMaterials,
  importMaterials,
  inspectToolInputs,
  installPackage,
  isPrerequisiteMissingError,
  prepareRegistryTools,
  registryInfo,
  sha256File,
  sha512Sri,
  startRegistry,
  stopRegistry,
  verifyMaterialsPresent,
  waitForNoChildren,
} from "../../scripts/release/registry/index.mjs";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const FIXTURE_PACKAGES = fileURLToPath(new URL("./fixtures/registry/packages/", import.meta.url));
const LIB_NAME = "pi-registry-fixture-lib";
const APP_NAME = "pi-registry-fixture-app";

let fixtureRoot;
let fixtures;

test("第三方类型包可以用 node/ 等单层目录，但不能把嵌套清单当作根清单", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "registry-types-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pkg = { name: "@types/node", version: "1.0.0" };
  const archive = path.join(tmp, "types.tgz");
  const pack = (folder) => {
    fs.mkdirSync(path.join(tmp, folder), { recursive: true });
    fs.writeFileSync(path.join(tmp, folder, "package.json"), JSON.stringify(pkg));
    execFileSync("tar", ["-czf", archive, "-C", tmp, folder]);
    return readTarballPackageJson(archive);
  };
  assert.deepEqual(pack("node"), pkg);
  assert.throws(() => pack("other/nested"), error => error.code === "INVALID_TARBALL");
});

function makeTemp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isolatedNpmEnv(dir) {
  const home = path.join(dir, "home");
  const cache = path.join(dir, "cache");
  for (const sub of [home, cache]) fs.mkdirSync(sub, { recursive: true });
  const userconfig = path.join(dir, "npmrc");
  const globalconfig = path.join(dir, "global-npmrc");
  fs.writeFileSync(userconfig, "", "utf8");
  fs.writeFileSync(globalconfig, "", "utf8");
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: "C.UTF-8",
    npm_config_cache: cache,
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

function firstPackEntry(parsed) {
  if (Array.isArray(parsed)) return parsed[0] ?? null;
  if (parsed && typeof parsed === "object") {
    if (typeof parsed.filename === "string") return parsed;
    const entries = Object.values(parsed).filter(value => value && typeof value === "object");
    return entries[0] ?? null;
  }
  return null;
}

function packFixture(name, outDir, envDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const pkgDir = path.join(FIXTURE_PACKAGES, name);
  const env = isolatedNpmEnv(envDir);
  const stdout = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--offline", "--pack-destination", outDir, "--json"],
    { cwd: pkgDir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const entry = firstPackEntry(JSON.parse(stdout));
  assert.ok(entry && typeof entry.filename === "string", `npm pack 未返回压缩包名：${name}`);
  const tarball = path.join(outDir, entry.filename);
  const bytes = fs.readFileSync(tarball);
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  return { name: pkg.name, version: pkg.version, tarball, sri: sha512Sri(bytes), size: bytes.length };
}

function material(fixture, kind) {
  return { name: fixture.name, version: fixture.version, sri: fixture.sri, tarball: fixture.tarball, kind };
}

function listFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function makeFakeTool(root, source) {
  const buildDir = path.join(root, "node_modules", "verdaccio", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fake-release-tools", version: "0.0.0" }));
  fs.writeFileSync(
    path.join(root, "node_modules", "verdaccio", "package.json"),
    JSON.stringify({ name: "verdaccio", version: REGISTRY_TOOL.version, main: "build/index.js" }),
  );
  fs.writeFileSync(path.join(buildDir, "index.js"), source, "utf8");
  return root;
}

async function waitForPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return true;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-release-registry-fixtures-"));
  const outDir = path.join(fixtureRoot, "tgz");
  fixtures = {
    libAlpha: packFixture("fixture-lib-a", path.join(outDir, "lib-a"), path.join(fixtureRoot, "npm-lib-a")),
    libBeta: packFixture("fixture-lib-b", path.join(outDir, "lib-b"), path.join(fixtureRoot, "npm-lib-b")),
    app: packFixture("fixture-app", path.join(outDir, "app"), path.join(fixtureRoot, "npm-app")),
    peerConsumer: packFixture("fixture-peer-consumer", path.join(outDir, "peer"), path.join(fixtureRoot, "npm-peer")),
  };
  assert.equal(fixtures.libAlpha.name, LIB_NAME);
  assert.equal(fixtures.libBeta.name, LIB_NAME);
  assert.equal(fixtures.libAlpha.version, fixtures.libBeta.version);
  assert.notEqual(fixtures.libAlpha.sri, fixtures.libBeta.sri, "同号异包夹具必须摘要不同");
});

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test("一次性准备：工具输入与锁定 VERDACCIO 版本一致，已准备材料可核对", () => {
  const toolPkg = path.join(PROJECT_ROOT, "scripts", "release", "registry", "tools", "package.json");
  const toolLock = path.join(PROJECT_ROOT, "scripts", "release", "registry", "tools", "package-lock.json");
  assert.equal(sha256File(toolPkg), REGISTRY_TOOL.packageJsonSha256);
  assert.equal(sha256File(toolLock), REGISTRY_TOOL.packageLockSha256);
  assert.equal(REGISTRY_TOOL.version, "6.11.6");
  const inputs = inspectToolInputs(PROJECT_ROOT);
  assert.equal(inputs.ok, true);
  assert.deepEqual(inputs.gaps, []);

  const report = prepareRegistryTools(PROJECT_ROOT);
  assert.equal(report.status, "ready");
  assert.equal(report.exitCode, EXIT_CODES.PASS);
  assert.equal(report.tool.version, "6.11.6");
  assert.equal(report.tool.verdaccioVersion, "6.11.6");
  const ready = assertRegistryToolsReady(PROJECT_ROOT);
  assert.ok(fs.existsSync(ready.entry));
});

test("未准备材料报 77：缺工具目录不自动联网安装", async t => {
  const tmp = makeTemp(t, "pi-release-b2-missing-");
  const fakeRoot = path.join(tmp, "pi-release");
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, "package.json"), JSON.stringify({ name: "fake", private: true }));

  const report = prepareRegistryTools(fakeRoot);
  assert.equal(report.status, "missing");
  assert.equal(report.exitCode, 77);
  assert.ok(report.gaps.length > 0);
  assert.ok(report.nextSteps.some(line => line.includes("npm ci")));

  assert.throws(
    () => assertRegistryToolsReady(fakeRoot),
    error => error.code === "REGISTRY_TOOL_MISSING" && error.exitCode === 77 && isPrerequisiteMissingError(error),
  );
  await assert.rejects(
    () => startRegistry({ projectRoot: fakeRoot }),
    error => error.code === "REGISTRY_TOOL_MISSING" && error.exitCode === 77,
  );
});

test("材料核对：只解析本次通过 SRI 的字节，不再打开归档", t => {
  const item = material(fixtures.libAlpha, "third-party");
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === item.tarball && ++reads > 1) throw new Error("重复读取");
    return read(file, ...args);
  });
  const [checked] = assertMaterialsReady([item]).checked;
  assert.equal(reads, 1);
  assert.equal(checked.packageJson.name, item.name);
  assert.equal(checked.sri, item.sri);
});

test("依赖材料缺口检查报 77：覆盖仓外自有包、必要 peer 与第三方", t => {
  const tmp = makeTemp(t, "pi-release-b2-materials-");
  const complete = material(fixtures.libAlpha, "third-party");
  const missingSelf = {
    name: "pi-hub-client",
    version: "0.1.7",
    sri: `sha512-${"A".repeat(86)}==`,
    tarball: path.join(tmp, "not-prepared-pi-hub-client-0.1.7.tgz"),
    kind: "out-of-repo-self",
  };
  const badPeer = {
    name: "pi-registry-fixture-peer",
    version: "1.0.0",
    sri: `sha512-${"B".repeat(86)}==`,
    tarball: fixtures.libAlpha.tarball,
    kind: "peer",
  };
  const identityWrong = {
    name: APP_NAME,
    version: fixtures.libAlpha.version,
    sri: fixtures.libAlpha.sri,
    tarball: fixtures.libAlpha.tarball,
    kind: "third-party",
  };

  const report = checkMaterials([complete, missingSelf, badPeer, identityWrong]);
  assert.equal(report.ready, false);
  assert.equal(report.exitCode, 77);
  assert.equal(report.gaps.length, 3);
  assert.deepEqual(
    report.gaps.map(gap => `${gap.kind}:${gap.reason}`).sort(),
    ["out-of-repo-self:missing-tarball", "peer:sri-mismatch", "third-party:identity-mismatch"],
  );
  assert.deepEqual(report.missing.map(item => item.kind).sort(), ["out-of-repo-self", "peer", "third-party"]);

  const ok = checkMaterials([complete]);
  assert.equal(ok.ready, true);
  assert.equal(ok.exitCode, EXIT_CODES.PASS);

  assert.throws(
    () => assertMaterialsReady([complete, missingSelf]),
    error => error.code === "DEPENDENCY_MATERIALS_MISSING" && error.exitCode === 77 && isPrerequisiteMissingError(error),
  );
  assert.equal(assertMaterialsReady([complete]).ready, true);

  // 夹具自带必需 peer 声明可被读取，供 B3 建立材料清单时核对。
  const peerPkg = JSON.parse(fs.readFileSync(path.join(FIXTURE_PACKAGES, "fixture-peer-consumer", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(peerPkg.peerDependencies), ["pi-registry-fixture-peer"]);
});

test("真实启动后按包名从空客户端缓存安装夹具，并记录回环请求证据", async t => {
  const tmp = makeTemp(t, "pi-release-b2-install-");
  const registry = await startRegistry({ instanceParent: tmp });
  t.after(() => stopRegistry(registry));
  const info = registryInfo(registry);
  assert.equal(info.host, "127.0.0.1");
  assert.ok(info.port > 0 && info.port < 65536);
  assert.equal(info.running, true);
  const configText = fs.readFileSync(registry.dirs.configPath, "utf8");
  assert.match(configText, /uplinks: \{\}/);
  assert.doesNotMatch(configText, /registry\.npmjs\.org|npmjs/);
  const npmrc = fs.readFileSync(registry.dirs.npmrc, "utf8");
  assert.match(npmrc, new RegExp(`registry=http://127\\.0\\.0\\.1:${registry.port}/`));

  const materials = [material(fixtures.libAlpha, "candidate"), material(fixtures.app, "candidate")];
  const imported = await importMaterials(registry, materials);
  assert.deepEqual(imported.map(item => [item.name, item.version, item.status]), [
    [LIB_NAME, "1.0.0", "imported"],
    [APP_NAME, "1.0.0", "imported"],
  ]);
  const verified = await verifyMaterialsPresent(registry, materials);
  assert.equal(verified.length, 2);
  assert.ok(verified.every(item => item.verified === true));

  const emptyCache = path.join(tmp, "client-cache");
  const installed = await installPackage(registry, {
    name: APP_NAME,
    cacheDir: emptyCache,
    timeoutMs: 60000,
    expectedIntegrity: { [LIB_NAME]: fixtures.libAlpha.sri, [APP_NAME]: fixtures.app.sri },
  });
  assert.equal(installed.name, APP_NAME);
  assert.equal(installed.version, "1.0.0");
  assert.equal(installed.integrity, fixtures.app.sri);
  assert.ok(installed.resolved.startsWith(`${registry.url}/`));
  const treeByName = Object.fromEntries(installed.tree.map(item => [item.name, item]));
  assert.ok(treeByName[LIB_NAME], "依赖应被按包名解析安装");
  assert.equal(treeByName[APP_NAME].integrity, fixtures.app.sri);
  assert.equal(treeByName[LIB_NAME].integrity, fixtures.libAlpha.sri);
  assert.equal(treeByName[LIB_NAME].version, "1.0.0");
  for (const item of installed.tree) {
    assert.ok(item.resolved.startsWith(`${registry.url}/`), `${item.name} 解析来源必须是本实例回环源`);
    assert.notEqual(item.resolved.includes("registry.npmjs.org"), true);
  }
  // 确认实际装上的内容来自本实例夹具（而不是源码链接或旧缓存）。
  const req = createRequire(path.join(installed.consumerDir, "package.json"));
  const appModule = req(APP_NAME);
  assert.equal(appModule.describe(), "app+fixture-lib-alpha");
  assert.equal(req(LIB_NAME).marker, "fixture-lib-alpha");

  const requests = registryInfo(registry).requests;
  assert.ok(requests.length > 0);
  assert.ok(requests.every(item => item.remoteAddress === "127.0.0.1" || item.remoteAddress === "::ffff:127.0.0.1"));
  assert.ok(requests.every(item => !("headers" in item) && !("authorization" in item) && !("token" in item)));
  assert.ok(requests.some(item => item.method === "GET" && item.path.includes(APP_NAME) && item.statusCode === 200));
  assert.ok(requests.some(item => item.method === "GET" && item.path.includes(LIB_NAME) && item.statusCode === 200));
  assert.ok(requests.some(item => item.method === "GET" && item.path.endsWith(".tgz") && item.statusCode === 200));
});

test("缺包不回源：未导入包在本实例 404，安装失败且无上游配置", async t => {
  const tmp = makeTemp(t, "pi-release-b2-missing-pkg-");
  const registry = await startRegistry({ instanceParent: tmp });
  t.after(() => stopRegistry(registry));
  const configText = fs.readFileSync(registry.dirs.configPath, "utf8");
  assert.match(configText, /uplinks: \{\}/);
  assert.doesNotMatch(configText, /proxy:|https?:\/\//);

  const missingName = "pi-registry-fixture-missing";
  const metaResponse = await fetch(`${registry.url}/${missingName}`);
  assert.equal(metaResponse.status, 404);
  const metaText = await metaResponse.text();
  assert.match(metaText, /not found|NotFound|no such package|404/i);

  await assert.rejects(
    () => installPackage(registry, { name: missingName, timeoutMs: 30000 }),
    error => error.code === "INSTALL_FAILED" && error.exitCode === EXIT_CODES.FAIL,
  );
  const requests = registryInfo(registry).requests;
  assert.ok(requests.some(item => item.path.includes(missingName) && item.statusCode === 404));
  assert.ok(requests.every(item => item.remoteAddress === "127.0.0.1" || item.remoteAddress === "::ffff:127.0.0.1"));
  // 未出现任何非回环请求（沙盒仅 lo，可再结合证据证明未回源）。
  assert.ok(fs.existsSync(registry.dirs.storage));
  const storageFiles = listFiles(registry.dirs.storage).filter(file => file.endsWith(".tgz"));
  assert.equal(storageFiles.length, 0);
});

test("两实例同号异包互不污染：独立端口/存储/摘要/版本内容", async t => {
  const tmp = makeTemp(t, "pi-release-b2-isolation-");
  const [r1, r2] = await Promise.all([
    startRegistry({ instanceParent: tmp }),
    startRegistry({ instanceParent: tmp }),
  ]);
  t.after(async () => {
    await stopRegistry(r1);
    await stopRegistry(r2);
  });
  assert.notEqual(r1.port, r2.port);
  assert.notEqual(r1.instanceRoot, r2.instanceRoot);
  assert.notEqual(r1.dirs.storage, r2.dirs.storage);

  const matAlpha = material(fixtures.libAlpha, "candidate");
  const matBeta = material(fixtures.libBeta, "candidate");
  await importMaterials(r1, [matAlpha]);
  await importMaterials(r2, [matBeta]);
  await verifyMaterialsPresent(r1, [matAlpha]);
  await verifyMaterialsPresent(r2, [matBeta]);

  const i1 = await installPackage(r1, {
    name: LIB_NAME,
    timeoutMs: 60000,
    expectedIntegrity: { [LIB_NAME]: fixtures.libAlpha.sri },
  });
  const i2 = await installPackage(r2, {
    name: LIB_NAME,
    timeoutMs: 60000,
    expectedIntegrity: { [LIB_NAME]: fixtures.libBeta.sri },
  });
  assert.equal(i1.integrity, fixtures.libAlpha.sri);
  assert.equal(i2.integrity, fixtures.libBeta.sri);
  assert.notEqual(i1.integrity, i2.integrity);

  const req1 = createRequire(path.join(i1.consumerDir, "package.json"));
  const req2 = createRequire(path.join(i2.consumerDir, "package.json"));
  assert.equal(req1(LIB_NAME).marker, "fixture-lib-alpha");
  assert.equal(req2(LIB_NAME).marker, "fixture-lib-beta");
  assert.match(fs.readFileSync(path.join(i1.consumerDir, "node_modules", LIB_NAME, "index.js"), "utf8"), /alpha/);
  assert.doesNotMatch(fs.readFileSync(path.join(i1.consumerDir, "node_modules", LIB_NAME, "index.js"), "utf8"), /beta/);

  // 两个实例各自存储的 tarball 字节摘要与各自导入一致，不串包。
  const tarballs1 = listFiles(r1.dirs.storage).filter(file => file.endsWith(".tgz"));
  const tarballs2 = listFiles(r2.dirs.storage).filter(file => file.endsWith(".tgz"));
  assert.equal(tarballs1.length, 1);
  assert.equal(tarballs2.length, 1);
  assert.equal(sha512Sri(fs.readFileSync(tarballs1[0])), fixtures.libAlpha.sri);
  assert.equal(sha512Sri(fs.readFileSync(tarballs2[0])), fixtures.libBeta.sri);
  assert.notEqual(tarballs1[0], tarballs2[0]);

  // 用另一实例的摘要核对必须失败（exit 1）。
  await assert.rejects(
    () => verifyMaterialsPresent(r1, [{ name: LIB_NAME, version: "1.0.0", sri: fixtures.libBeta.sri }]),
    error => error.code === "CANDIDATE_DIGEST_MISMATCH" && error.exitCode === EXIT_CODES.FAIL,
  );
});

test("运行中丢失本应存在的候选报 1：tarball 丢失与摘要被改", async t => {
  const tmp = makeTemp(t, "pi-release-b2-lost-");
  const matAlpha = material(fixtures.libAlpha, "candidate");

  const r1 = await startRegistry({ instanceParent: tmp });
  t.after(() => stopRegistry(r1));
  await importMaterials(r1, [matAlpha]);
  await verifyMaterialsPresent(r1, [matAlpha]);
  const stored1 = listFiles(r1.dirs.storage).filter(file => file.endsWith(".tgz"));
  assert.equal(stored1.length, 1);
  fs.rmSync(stored1[0]);
  await assert.rejects(
    () => verifyMaterialsPresent(r1, [matAlpha]),
    error => error.code === "CANDIDATE_LOST" && error.exitCode === EXIT_CODES.FAIL,
  );
  await assert.rejects(
    () => installPackage(r1, { name: LIB_NAME, timeoutMs: 30000 }),
    error => error.exitCode === EXIT_CODES.FAIL,
  );

  const r2 = await startRegistry({ instanceParent: tmp });
  t.after(() => stopRegistry(r2));
  await importMaterials(r2, [matAlpha]);
  await verifyMaterialsPresent(r2, [matAlpha]);
  const stored2 = listFiles(r2.dirs.storage).filter(file => file.endsWith(".tgz"));
  assert.equal(stored2.length, 1);
  fs.copyFileSync(fixtures.libBeta.tarball, stored2[0]);
  await assert.rejects(
    () => verifyMaterialsPresent(r2, [matAlpha]),
    error => error.code === "CANDIDATE_DIGEST_MISMATCH" && error.exitCode === EXIT_CODES.FAIL,
  );
});

test("启动失败/启动超时/安装超时/正常结束均不遗留本任务进程与临时目录", async t => {
  const tmp = makeTemp(t, "pi-release-b2-cleanup-");

  // 1) 启动失败：server 创建阶段抛错，清理实例目录。
  const failDir = path.join(tmp, "fail-instances");
  const failTool = makeFakeTool(path.join(tmp, "fail-tool"), "exports.runServer = async () => { throw new Error('boom-startup'); };\n");
  await assert.rejects(
    () => startRegistry({ toolDir: failTool, instanceParent: failDir, startTimeoutMs: 2000 }),
    error => error.code === "REGISTRY_START_FAILED" && error.exitCode === EXIT_CODES.FAIL,
  );
  assert.equal(fs.existsSync(failDir) ? fs.readdirSync(failDir).length : 0, 0);
  assert.deepEqual(activeChildProcesses(), []);

  // 2) 启动超时：runServer 永不返回，按超时失败并清理。
  const hangDir = path.join(tmp, "hang-instances");
  const hangTool = makeFakeTool(path.join(tmp, "hang-tool"), "exports.runServer = () => new Promise(() => {});\n");
  const startedAt = Date.now();
  await assert.rejects(
    () => startRegistry({ toolDir: hangTool, instanceParent: hangDir, startTimeoutMs: 250 }),
    error => error.code === "REGISTRY_START_TIMEOUT" && error.exitCode === EXIT_CODES.FAIL,
  );
  assert.ok(Date.now() - startedAt < 3000, "启动超时应及时返回");
  assert.equal(fs.existsSync(hangDir) ? fs.readdirSync(hangDir).length : 0, 0);
  assert.deepEqual(activeChildProcesses(), []);

  // 3) 安装超时：真实 registry + 极短超时，按进程组终止 npm 并等待退出。
  const r1 = await startRegistry({ instanceParent: tmp });
  t.after(() => stopRegistry(r1));
  await importMaterials(r1, [material(fixtures.libAlpha, "candidate"), material(fixtures.app, "candidate")]);
  let spawnedPid = null;
  await assert.rejects(
    () => installPackage(r1, {
      name: APP_NAME,
      timeoutMs: 5,
      onSpawn: pid => {
        spawnedPid = pid;
      },
    }),
    error => error.code === "INSTALL_TIMEOUT" && error.exitCode === EXIT_CODES.FAIL && error.details.pid === spawnedPid,
  );
  assert.ok(spawnedPid > 0, "应记录本任务启动的 npm 子进程 PID");
  assert.equal(await waitForPidGone(spawnedPid), true, "超时的 npm 子进程必须已退出");
  assert.throws(() => process.kill(spawnedPid, 0), error => error.code === "ESRCH");
  assert.deepEqual(await waitForNoChildren(2000), []);

  // 4) 正常结束：真实关闭 server、端口释放、目录删除、幂等且无子进程。
  const r2 = await startRegistry({ instanceParent: tmp });
  await importMaterials(r2, [material(fixtures.libAlpha, "candidate")]);
  const stopped = await stopRegistry(r2);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.portReleased, true);
  assert.equal(stopped.removed, true);
  assert.equal(fs.existsSync(r2.instanceRoot), false);
  assert.ok(stopped.requests.length > 0);
  await assert.rejects(() => fetch(`${r2.url}/-/ping`), () => true);
  const again = await stopRegistry(r2);
  assert.equal(again.stopped, false);
  assert.equal(again.alreadyStopped, true);
  assert.deepEqual(activeChildProcesses(), []);
  assert.deepEqual(await waitForNoChildren(1000), []);
});
