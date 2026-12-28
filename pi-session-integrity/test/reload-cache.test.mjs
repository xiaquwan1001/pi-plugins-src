// 回归：pi 的 `/reload` 只重编扩展、不清模块缓存。扩展必须按 core.mjs 的**内容**加载（内容寻址副本），
// 否则 reload 后拿到的还是进程首次加载的旧 core（0.4.0 事故：`(0,_core.detectConflicts) is not a function`）。
// 两条事实钉在这里：
//   1. pi 的加载器（jiti）按文件名缓存自己 import 的 .mjs，**URL 查询串被忽略** ⇒ 靠 `?m=mtime` 不管用；
//   2. 换路径（sha1(内容)）后，jiti 与原生 ESM 都会重新加载。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const SRC_CORE = new URL("../core.mjs", import.meta.url);
const SRC_EXT = new URL("../extensions/session-guard.ts", import.meta.url);
const SRC_LOADER = new URL("../src/core-loader.mjs", import.meta.url);
const EXT_SRC = fs.readFileSync(SRC_EXT, "utf8");
// 2026-12-08 拆分：内容寻址的哈希 + 副本布局在 src/core-loader.mjs，扩展只动态调 `loadCore()`。
// 断言跟着代码走（否则删掉 loader 里的 createHash 也绿）：机制在 loader 文件里，纪律在扩展文件里。
const LOADER_SRC = fs.readFileSync(SRC_LOADER, "utf8");

/** pi 安装目录里的 jiti（不在本包依赖里）；找不到就诚实 SKIP。 */
function loadJiti() {
  const piRoot = path.join(
    os.homedir(),
    ".pi/agent/install/releases",
    process.env.PI_RELEASE ?? "1.8.0",
    "node_modules/@earendil-works/pi-coding-agent",
  );
  for (const base of [piRoot, path.dirname(pathToFileURL(import.meta.url).pathname)]) {
    try {
      const require = createRequire(path.join(base, "noop.js"));
      const mod = require("jiti");
      return mod.createJiti ?? mod.default?.createJiti ?? mod.default;
    } catch {
      /* 换下一条路 */
    }
  }
  return null;
}

async function canImportTs() {
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-probe-"));
  try {
    await import(SRC_EXT.href);
    return true;
  } catch (error) {
    return !/typescript|Unknown file extension|strip/i.test(String(error));
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
}

test("扩展对 core.mjs 只能是 type-only import；运行时走内容寻址副本", () => {
  const valueImports = [...EXT_SRC.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(!valueImports.includes("../core.mjs"), `不应静态值 import core.mjs：${valueImports.join(", ")}`);
  assert.ok(
    valueImports.every((spec) => spec.startsWith("node:") || !spec.startsWith(".")),
    `相对路径只允许 type import：${valueImports.join(", ")}`,
  );
  assert.ok(/import type \* as CoreModule from "\.\.\/core\.mjs"/.test(EXT_SRC), "core 的类型仍应来自 type-only import");
  assert.ok(/createHash\("sha1"\)/.test(LOADER_SRC), "内容寻址副本的哈希缺了");
  assert.ok(/core-\$\{hash\}\.mjs/.test(LOADER_SRC), "运行时副本路径应含内容哈希");
  assert.ok(!/searchParams\.set\("m"/.test(EXT_SRC + LOADER_SRC), "不要再用 mtime 查询串（jiti 忽略查询串）");
  // 拆分后的新缝隙：guard/commands 也从副本目录载入（同一条缓存律），扩展自己不写死副本路径布局。
  assert.ok(/importRuntimeModule\(/.test(EXT_SRC), "扩展应通过 importRuntimeModule 从副本载入 .mjs");
  assert.ok(/loadCore\(\{ extensionDir/.test(EXT_SRC), "扩展应把自身目录交给 loadCore 定位包根");
});

// 单源纪律：副本落在哪个 `<agentDir>` 下，只由 kit 的 `agentDir()`（`PI_CODING_AGENT_DIR` trim 后优先）决定。
// loader 曾经手抄一份且不 trim ⇒ `PI_CODING_AGENT_DIR="  "` 时扩展与 core 算到两个目录；改回手抄 ⇒ 本用例必红。
test("agent 目录判据只有一条：loader 用 kit 的 agentDir，不手摸 PI_CODING_AGENT_DIR", () => {
  assert.match(
    LOADER_SRC,
    /import\s*\{[^}]*\bagentDir as resolveAgentDir\b[^}]*\}\s*from\s*"pi-plugin-kit"/,
    "loader 应从 pi-plugin-kit 取 agentDir",
  );
  assert.ok(!/process\.env\.PI_CODING_AGENT_DIR/.test(LOADER_SRC), "手抄的 env 判据已去重：loader 里不应再读 process.env.PI_CODING_AGENT_DIR");
});

test("jiti 按文件名缓存 .mjs 且忽略查询串（这是必须换路径的原因）", async (t) => {  const createJiti = loadJiti();
  if (!createJiti) return t.skip("本机找不到 pi 自带的 jiti");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-jiti-"));
  const file = path.join(root, "core.mjs");
  fs.writeFileSync(file, "export const VALUE = 1;\n");
  const jiti = createJiti(path.join(root, "noop.js"), { moduleCache: true });
  const url = pathToFileURL(file);
  const first = await jiti.import(`${url.href}?m=1`);
  assert.equal(first.VALUE, 1);

  fs.writeFileSync(file, "export const VALUE = 2;\n");
  const samePath = await jiti.import(`${url.href}?m=2`);
  assert.equal(samePath.VALUE, 1, "jiti 忽略查询串：同路径永远拿旧模块（所以 mtime 方案无效）");

  const otherPath = path.join(root, "core-2.mjs");
  fs.writeFileSync(otherPath, fs.readFileSync(file));
  const fresh = await jiti.import(pathToFileURL(otherPath).href);
  assert.equal(fresh.VALUE, 2, "换路径后 jiti 必须重新加载");
});

test("core.mjs 改了以后，重新加载扩展必须读到新文件（而不是缓存里的旧模块）", async (t) => {
  if (!(await canImportTs())) return t.skip("本机 node 不能直接 import .ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-reload-"));
  const pkg = path.join(root, "pkg");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(pkg, "extensions"), { recursive: true });
  // core.mjs 现在从 pi-plugin-kit 取叶子工具、从 pi-session-jsonl 取只读解析原语；
  // 临时包树要在根上能解析到它们（运行时副本也靠这条链）。
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  for (const packageName of ["pi-plugin-kit", "pi-session-jsonl"]) {
    fs.symlinkSync(
      fs.realpathSync(new URL(`../../node_modules/${packageName}`, import.meta.url).pathname),
      path.join(root, "node_modules", packageName),
      "dir",
    );
  }
  const coreFile = path.join(pkg, "core.mjs");
  const extFile = path.join(pkg, "extensions", "session-guard.ts");
  fs.copyFileSync(SRC_CORE.pathname, coreFile);
  // core.mjs 只是 re-export 面，实现在 src/：临时包树要带上整张图（扩展的运行时副本也按整张图内容命名）。
  fs.cpSync(new URL("../src", import.meta.url).pathname, path.join(pkg, "src"), { recursive: true });
  fs.copyFileSync(SRC_EXT.pathname, extFile);
  const extUrl = (tag) => `${pathToFileURL(extFile).href}?probe=${tag}`;

  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    // 契约版本从磁盘现读，不写死数字（0.5.0 起是 3）
    const readVersion = () =>
      Number(/export const CORE_API_VERSION = (\d+);/.exec(fs.readFileSync(coreFile, "utf8"))?.[1]);
    const v0 = readVersion();
    assert.ok(Number.isInteger(v0), "core.mjs 里应有 CORE_API_VERSION");

    // 1) 首次加载：扩展与 core 同版本 → 正常
    const first = await import(extUrl(1));
    assert.equal(typeof first.default, "function");

    // 2) 磁盘上的 core 改成 v0+1（模拟「改了 core.mjs 后 reload」）：必须按新文件报错，而不是用缓存里的 v0
    fs.writeFileSync(
      coreFile,
      fs.readFileSync(coreFile, "utf8").replace(`export const CORE_API_VERSION = ${v0};`, `export const CORE_API_VERSION = ${v0 + 1};`),
    );
    await assert.rejects(
      () => import(extUrl(2)),
      new RegExp(`core\\.mjs 与扩展不匹配（期望 CORE_API_VERSION=${v0}，实际 ${v0 + 1}）`),
      "reload 后拿到的还是旧 core（内容寻址没生效）",
    );

    // 3) 改回原版本：再加载一次又能起来（证明读的是磁盘内容，不是第一次的缓存）
    fs.writeFileSync(
      coreFile,
      fs.readFileSync(coreFile, "utf8").replace(`export const CORE_API_VERSION = ${v0 + 1};`, `export const CORE_API_VERSION = ${v0};`),
    );
    const third = await import(extUrl(3));
    assert.equal(typeof third.default, "function");

    // 运行时副本落在自己 agentDir 下，且按内容各一份
    const runtimeDir = path.join(agentDir, "session-integrity", "runtime");
    const copies = fs.readdirSync(runtimeDir).filter((name) => name.endsWith(".mjs"));
    assert.ok(copies.length >= 2, `内容变了应产生新副本：${copies.join(", ")}`);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});
