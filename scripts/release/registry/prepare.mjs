// scripts/release/registry/prepare.mjs — B2：一次性依赖准备与材料核对（设计报告 §4.2–4.3）
//
// 口径与边界：
//   1. 一次性准备（本模块）与日常启动（runtime.mjs）分开：
//        - 本模块锁定 Verdaccio 工具版本（6.11.6）、受控输入 tools/package.json 与
//          tools/package-lock.json 的 SHA256；只核对已准备材料是否齐全，不联网、不执行
//          npm ci / npx / 下载，不继承生产 npm 配置，不写源码树。
//        - 已准备的工具目录按项目根解析：<state>/cache/b2/verdaccio-6.11.6（
//          <state> 与 A1 baselinePaths 同一布局：<projectRoot 的父目录>/.pi-release/<basename>）。
//          材料缺失时返回缺口清单和 exitCode=77，交由调用方列出缺项，不自动补装。
//   2. 依赖材料（仓外自有包、必要 peer、第三方依赖、本批候选）用统一的导入接口描述：
//        { name, version, sri, tarball, kind? }
//      逐个核对：本地 tarball 存在、SHA-512 SRI 匹配、包内 package.json 的 name/version
//      与声明一致。任何缺口都用稳定 reason 列出；未备齐报 77（EXIT_CODES.MISSING）。
//   3. 不给任何发布包增加运行时依赖：本模块只用 Node 内置模块（zlib/crypto/fs/path）与
//      A1 的项目路径解析；Verdaccio 只在 runtime.mjs 按需从受控工具目录加载。

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { baselinePaths } from "../baseline.mjs";

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  MISSING: 77,
});

// 锁定工具版本与受控输入的 SHA256（与 ../.pi-release/.../cache/b2/verdaccio-6.11.6 一致）。
export const REGISTRY_TOOL = Object.freeze({
  name: "verdaccio",
  version: "6.11.6",
  packageJsonSha256: "7bd16b9a706a878c2d4fb8c7b7bc02ae1263c71d2e10bccecd72f2b9997d02e8",
  packageLockSha256: "a3fb3a54a7bbb0eb961b22a6cc3efcf461b6b2f32a06522e4eac32de55f5d367",
  toolsRelativeDir: path.join("scripts", "release", "registry", "tools"),
  preparedRelativeDir: path.join("cache", "b2", "verdaccio-6.11.6"),
  entryRelativePath: path.join("node_modules", "verdaccio", "build", "index.js"),
});

export const MATERIAL_KINDS = Object.freeze(["out-of-repo-self", "peer", "third-party", "candidate", "unspecified"]);

export class RegistryError extends Error {
  constructor(code, message, details = {}, exitCode = EXIT_CODES.FAIL) {
    super(`${code}: ${message}`);
    this.name = "RegistryError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function isPrerequisiteMissingError(error) {
  return Boolean(error) && error.exitCode === EXIT_CODES.MISSING;
}

export function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function sha512Sri(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function sha1Shasum(bytes) {
  return createHash("sha1").update(bytes).digest("hex");
}

// ───────────────────────────── 工具材料（一次性准备） ─────────────────────────────

export function toolInputsDir(projectRoot) {
  return path.join(path.resolve(projectRoot), REGISTRY_TOOL.toolsRelativeDir);
}

export function preparedToolDir(projectRoot) {
  const base = baselinePaths(projectRoot);
  return path.join(base.cacheDir, "b2", "verdaccio-6.11.6");
}

/** 核对受控工具输入文件（tools/package.json、tools/package-lock.json）是否与锁定摘要一致。 */
export function inspectToolInputs(projectRoot) {
  const dir = toolInputsDir(projectRoot);
  const gaps = [];
  const files = {};
  for (const [key, filename, expected] of [
    ["packageJson", "package.json", REGISTRY_TOOL.packageJsonSha256],
    ["packageLock", "package-lock.json", REGISTRY_TOOL.packageLockSha256],
  ]) {
    const file = path.join(dir, filename);
    if (!fs.existsSync(file)) {
      gaps.push({ reason: "missing-tool-input", file, expected });
      continue;
    }
    const actual = sha256File(file);
    files[key] = { file, sha256: actual };
    if (actual !== expected) {
      gaps.push({ reason: "tool-input-sha256-mismatch", file, expected, actual });
    }
  }
  if (files.packageJson) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(files.packageJson.file, "utf8"));
    } catch {
      gaps.push({ reason: "tool-input-invalid-json", file: files.packageJson.file });
    }
    if (pkg && pkg.dependencies?.[REGISTRY_TOOL.name] !== REGISTRY_TOOL.version) {
      gaps.push({
        reason: "tool-version-mismatch",
        file: files.packageJson.file,
        expected: `${REGISTRY_TOOL.name}@${REGISTRY_TOOL.version}`,
        actual: pkg.dependencies?.[REGISTRY_TOOL.name] ?? null,
      });
    }
  }
  return { ok: gaps.length === 0, dir, files, gaps };
}

/** 核对已准备的 Verdaccio 工具目录（不含安装动作）。 */
export function inspectPreparedTool(projectRoot, options = {}) {
  const dir = options.toolDir ? path.resolve(options.toolDir) : preparedToolDir(projectRoot);
  const gaps = [];
  if (options.toolDir) {
    const entry = path.join(dir, REGISTRY_TOOL.entryRelativePath);
    if (!fs.existsSync(entry)) gaps.push({ reason: "missing-prepared-tool", dir, entry });
    return { ready: gaps.length === 0, dir, verdaccioVersion: "unknown", entry, gaps };
  }
  const pkgFile = path.join(dir, "package.json");
  const lockFile = path.join(dir, "package-lock.json");
  const entry = path.join(dir, REGISTRY_TOOL.entryRelativePath);
  for (const [file, expected, label] of [
    [pkgFile, REGISTRY_TOOL.packageJsonSha256, "prepared-tool-package-json"],
    [lockFile, REGISTRY_TOOL.packageLockSha256, "prepared-tool-package-lock"],
  ]) {
    if (!fs.existsSync(file)) {
      gaps.push({ reason: "missing-prepared-tool-file", label, file });
    } else if (sha256File(file) !== expected) {
      gaps.push({ reason: "prepared-tool-sha256-mismatch", label, file, expected, actual: sha256File(file) });
    }
  }
  let verdaccioVersion = null;
  const verdaccioPkg = path.join(dir, "node_modules", "verdaccio", "package.json");
  if (!fs.existsSync(entry)) {
    gaps.push({ reason: "missing-prepared-tool", dir, entry });
  } else if (fs.existsSync(verdaccioPkg)) {
    try {
      verdaccioVersion = JSON.parse(fs.readFileSync(verdaccioPkg, "utf8")).version ?? null;
    } catch {
      verdaccioVersion = null;
    }
    if (verdaccioVersion !== REGISTRY_TOOL.version) {
      gaps.push({
        reason: "prepared-tool-version-mismatch",
        expected: REGISTRY_TOOL.version,
        actual: verdaccioVersion,
      });
    }
  }
  return { ready: gaps.length === 0, dir, verdaccioVersion, entry, gaps };
}

/**
 * 一次性准备接口（只检查、不联网、不安装）。
 * 返回 { status: "ready" | "missing", exitCode, tool, inputs, gaps, nextSteps }。
 */
export function prepareRegistryTools(projectRoot) {
  const root = path.resolve(projectRoot);
  const inputs = inspectToolInputs(root);
  const tool = inspectPreparedTool(root);
  const gaps = [...inputs.gaps, ...tool.gaps];
  const ready = inputs.ok && tool.ready;
  const nextSteps = ready ? [] : [
    `在隔离目录 ${preparedToolDir(root)} 放入受控工具输入（${REGISTRY_TOOL.toolsRelativeDir}/package.json 与 package-lock.json），`,
    `并在获得网络/安装授权后于该目录执行 npm ci --ignore-scripts；本模块不自动下载或安装。`,
  ];
  return {
    status: ready ? "ready" : "missing",
    exitCode: ready ? EXIT_CODES.PASS : EXIT_CODES.MISSING,
    projectRoot: root,
    tool: { ...REGISTRY_TOOL, dir: tool.dir, verdaccioVersion: tool.verdaccioVersion },
    inputs,
    prepared: tool,
    gaps,
    nextSteps,
  };
}

/** 日常启动前的工具就绪断言；缺材料一律抛 exitCode=77。 */
export function assertRegistryToolsReady(projectRoot) {
  const report = prepareRegistryTools(projectRoot);
  if (report.status !== "ready") {
    throw new RegistryError(
      "REGISTRY_TOOL_MISSING",
      `Verdaccio ${REGISTRY_TOOL.version} 工具材料未准备齐（缺 ${report.gaps.length} 项），不自动联网安装`,
      { report, gaps: report.gaps, nextSteps: report.nextSteps },
      EXIT_CODES.MISSING,
    );
  }
  return { dir: report.tool.dir, verdaccioVersion: report.tool.verdaccioVersion, entry: report.prepared.entry };
}

// ───────────────────────────── tarball 包名/版本读取（纯 Node，无子进程） ─────────────────────────────

export function readTarballPackageJson(tarball) {
  return parseTarballPackageJson(fs.readFileSync(tarball), tarball);
}

/** npm 解包会去掉一层目录；@types 包常用 node/、retry/ 而非 package/。 */
function parseTarballPackageJson(compressed, tarball) {
  let tar;
  try {
    tar = zlib.gunzipSync(compressed, { maxOutputLength: 128 * 1024 * 1024 });
  } catch (error) {
    throw new RegistryError("INVALID_TARBALL", `不是合法 gzip 压缩包：${tarball}`, { tarball, cause: error.message }, EXIT_CODES.FAIL);
  }
  let offset = 0;
  let manifest;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeText = header.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim();
    const size = Number.parseInt(sizeText || "0", 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new RegistryError("INVALID_TARBALL", `tar 头 size 非法：${tarball}`, { tarball }, EXIT_CODES.FAIL);
    }
    const dataStart = offset + 512;
    if (dataStart + size > tar.length) throw new RegistryError("INVALID_TARBALL", "tar 内容不完整", {}, EXIT_CODES.FAIL);
    if (/^(?:\.\/)?[a-zA-Z0-9_@-][a-zA-Z0-9._@-]*\/package\.json$/.test(name)) {
      if (manifest !== undefined || ![0, 48].includes(header[156]) || !size) {
        throw new RegistryError("INVALID_TARBALL", "根清单不唯一或不是普通文件", {}, EXIT_CODES.FAIL);
      }
      const text = tar.subarray(dataStart, dataStart + size).toString("utf8");
      try {
        manifest = JSON.parse(text);
      } catch (error) {
        throw new RegistryError("INVALID_TARBALL", `包内 package.json 不是合法 JSON：${tarball}`, { tarball, cause: error.message }, EXIT_CODES.FAIL);
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) return manifest;
  throw new RegistryError("INVALID_TARBALL", `压缩包内缺少有效根清单：${tarball}`, { tarball }, EXIT_CODES.FAIL);
}

const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SRI_SHA512_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** 校验单个依赖材料条目；返回 {ok, reason?, ...}。不做网络访问。 */
export function inspectMaterial(entry, options = {}) {
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : process.cwd();
  const kind = entry?.kind ?? "unspecified";
  const base = {
    name: entry?.name ?? null,
    version: entry?.version ?? null,
    kind,
  };
  const gap = (reason, detail = {}) => ({ ok: false, reason, ...base, ...detail });
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return gap("invalid-entry", { detail: "材料条目必须是对象" });
  }
  if (typeof entry.name !== "string" || !NPM_NAME_RE.test(entry.name)) {
    return gap("invalid-name", { detail: `name 不是合法 npm 包名：${JSON.stringify(entry.name)}` });
  }
  if (typeof entry.version !== "string" || !SEMVER_RE.test(entry.version)) {
    return gap("invalid-version", { detail: `version 不是合法 semver：${JSON.stringify(entry.version)}` });
  }
  if (typeof entry.sri !== "string" || !SRI_SHA512_RE.test(entry.sri)) {
    return gap("missing-sri", { detail: "必须给出完整 sha512-... SRI" });
  }
  if (!MATERIAL_KINDS.includes(kind)) {
    return gap("invalid-kind", { detail: `kind 必须是 ${MATERIAL_KINDS.join("/")} 之一` });
  }
  if (typeof entry.tarball !== "string" || entry.tarball.trim() === "") {
    return gap("missing-tarball-path", { detail: "必须给出本地 tarball 路径" });
  }
  const tarball = path.isAbsolute(entry.tarball) ? entry.tarball : path.resolve(baseDir, entry.tarball);
  if (!fs.existsSync(tarball) || !fs.statSync(tarball).isFile()) {
    return gap("missing-tarball", { tarball });
  }
  let bytes;
  try {
    bytes = fs.readFileSync(tarball);
  } catch (error) {
    return gap("unreadable-tarball", { tarball, detail: error.message });
  }
  const actualSri = sha512Sri(bytes);
  if (actualSri !== entry.sri) {
    return gap("sri-mismatch", { tarball, expected: entry.sri, actual: actualSri });
  }
  let pkg;
  try {
    pkg = parseTarballPackageJson(bytes, tarball);
  } catch (error) {
    return gap("invalid-tarball", { tarball, detail: error.message });
  }
  if (pkg.name !== entry.name || pkg.version !== entry.version) {
    return gap("identity-mismatch", {
      tarball,
      expected: `${entry.name}@${entry.version}`,
      actual: `${pkg.name ?? null}@${pkg.version ?? null}`,
    });
  }
  return {
    ok: true,
    name: entry.name,
    version: entry.version,
    kind,
    sri: actualSri,
    shasum: sha1Shasum(bytes),
    tarball,
    size: bytes.length,
    packageJson: pkg,
  };
}

/**
 * 核对一组依赖材料（仓外自有包 / 必要 peer / 第三方依赖 / 候选）是否准备齐。
 * 返回 { ready, exitCode, checked, gaps, missing }；缺任何一项 exitCode=77。
 */
export function checkMaterials(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new RegistryError("INVALID_MATERIALS", "materials 必须是由 {name,version,sri,tarball} 组成的数组", {}, EXIT_CODES.FAIL);
  }
  const checked = [];
  const gaps = [];
  for (const entry of entries) {
    const result = inspectMaterial(entry, options);
    if (result.ok) checked.push(result);
    else gaps.push(result);
  }
  return {
    ready: gaps.length === 0,
    exitCode: gaps.length === 0 ? EXIT_CODES.PASS : EXIT_CODES.MISSING,
    checked,
    gaps,
    missing: gaps.map(item => ({ name: item.name, version: item.version, kind: item.kind, reason: item.reason, tarball: item.tarball ?? null })),
  };
}

/** 材料未备齐时抛 exitCode=77；已备齐返回 checkMaterials 结果。 */
export function assertMaterialsReady(entries, options = {}) {
  const report = checkMaterials(entries, options);
  if (!report.ready) {
    const summary = report.missing.map(item => `${item.kind}:${item.name ?? "?"}@${item.version ?? "?"}(${item.reason})`).join(", ");
    throw new RegistryError(
      "DEPENDENCY_MATERIALS_MISSING",
      `依赖材料未准备齐（${report.gaps.length} 项缺口）：${summary}`,
      { report },
      EXIT_CODES.MISSING,
    );
  }
  return report;
}
