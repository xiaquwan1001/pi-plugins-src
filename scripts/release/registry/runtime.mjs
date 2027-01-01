// scripts/release/registry/runtime.mjs — B2：临时回环 registry 的日常启动、导入、证据与清理
//
// 口径与边界（设计报告 §4.2–4.3）：
//   1. 只在 127.0.0.1 的随机端口启动 Verdaccio（官方 runServer API + server.listen(0, "127.0.0.1")），
//      无 uplinks（禁上游回源），独立 HOME、配置、存储与客户端缓存；不继承生产 npm 配置/凭据。
//   2. 日常启动只加载已准备好的工具目录（prepare.mjs 检查；缺材料抛 exitCode=77），
//      不在日常路径安装工具、不联网下载。
//   3. 导入只发布到本实例：按 { name, version, sri, tarball, kind? } 核对本地 tarball，
//      SHA-512 SRI 与包内 name/version 必须一致，再经 HTTP PUT 导入并设置本实例 dist-tag。
//   4. 请求证据只记录方法、路径、状态码、时间与回环地址，不读取/保存请求头、凭据或查询串。
//   5. 清理接口 stopRegistry 真实关闭 server/连接并删除临时实例目录；子进程（npm）带独立进程组，
//      超时按进程组终止并等待退出；activeChildProcesses() 用于断言不遗留本任务进程。
//   6. 运行中丢失本应存在的候选（tarball 404 或摘要不符）在 verifyMaterialsPresent / 安装时
//      以 exitCode=1 失败；缺未准备材料仍为 exitCode=77。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { assertNpmPackageName } from "../records.mjs";
import {
  EXIT_CODES,
  REGISTRY_TOOL,
  RegistryError,
  assertMaterialsReady,
  assertRegistryToolsReady,
  checkMaterials,
} from "./prepare.mjs";

export const DEFAULT_PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const INSTANCES = new WeakMap();
const ACTIVE_CHILDREN = new Map(); // pid -> { command, startedAt }
let consumerCounter = 0;

export function activeChildProcesses() {
  return [...ACTIVE_CHILDREN.entries()].map(([pid, meta]) => ({ pid, ...meta }));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function encodeNpmName(name) {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function stateOf(handle) {
  const state = INSTANCES.get(handle);
  if (!state) throw new RegistryError("INVALID_REGISTRY_HANDLE", "不是本模块创建的 registry 句柄", {}, EXIT_CODES.FAIL);
  return state;
}

function snapshotRequests(handle) {
  const state = INSTANCES.get(handle);
  if (!state) return [];
  if (state.stopResult) return state.stopResult.requests;
  return state.requests.map(item => ({ ...item }));
}

function yamlString(value) {
  return JSON.stringify(value);
}

function writeRegistryConfig(dirs) {
  const config = [
    `storage: ${yamlString(dirs.storage)}`,
    "auth:",
    "  htpasswd:",
    `    file: ${yamlString(path.join(dirs.conf, "htpasswd"))}`,
    "uplinks: {}",
    "packages:",
    "  '**':",
    "    access: $all",
    "    publish: $all",
    "    unpublish: $all",
    "web:",
    "  enabled: false",
    "log:",
    "  - type: stdout",
    "    format: pretty",
    "    level: fatal",
    "listen: 127.0.0.1:0",
    "security:",
    "  api:",
    "    legacy: true",
    "",
  ].join("\n");
  fs.writeFileSync(dirs.configPath, config, "utf8");
  return config;
}

function writeClientConfig(dirs, url) {
  const npmrc = [
    `registry=${url}/`,
    "audit=false",
    "fund=false",
    "ignore-scripts=true",
    "update-notifier=false",
    "",
  ].join("\n");
  fs.writeFileSync(dirs.npmrc, npmrc, "utf8");
  fs.writeFileSync(dirs.globalConfig, "", "utf8");
}

function buildPackageMetadata(material, url, tags) {
  const pkg = material.packageJson;
  const baseName = material.name.includes("/") ? material.name.slice(material.name.indexOf("/") + 1) : material.name;
  const filename = `${baseName}-${material.version}.tgz`;
  const tarballUrl = `${url}/${encodeNpmName(material.name)}/-/${filename}`;
  const versionMeta = {
    ...pkg,
    _id: `${material.name}@${material.version}`,
    dist: {
      integrity: material.sri,
      shasum: material.shasum,
      tarball: tarballUrl,
    },
    readme: "",
  };
  const body = {
    _id: material.name,
    name: material.name,
    description: pkg.description ?? "",
    "dist-tags": { ...tags },
    versions: { [material.version]: versionMeta },
    readme: "",
    _attachments: {
      [filename]: {
        content_type: "application/octet-stream",
        data: fs.readFileSync(material.tarball).toString("base64"),
        length: material.size,
      },
    },
  };
  return { filename, tarballUrl, body };
}

async function fetchChecked(url, options, timeoutMs) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * 启动隔离的临时 Verdaccio 实例。
 * options: { projectRoot?, toolDir?, instanceParent?, instanceRoot?, startTimeoutMs?, keepInstanceOnFailure? }
 */
export async function startRegistry(options = {}) {
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : DEFAULT_PROJECT_ROOT;
  const startTimeoutMs = options.startTimeoutMs ?? 20000;
  let toolDir;
  let toolSource;
  if (options.toolDir) {
    const resolved = path.resolve(options.toolDir);
    const entry = path.join(resolved, REGISTRY_TOOL.entryRelativePath);
    if (!fs.existsSync(entry)) {
      throw new RegistryError(
        "REGISTRY_TOOL_MISSING",
        `指定的工具目录缺少 ${REGISTRY_TOOL.entryRelativePath}：${resolved}`,
        { toolDir: resolved },
        EXIT_CODES.MISSING,
      );
    }
    toolDir = resolved;
    toolSource = "explicit-tool-dir";
  } else {
    const ready = assertRegistryToolsReady(projectRoot);
    toolDir = ready.dir;
    toolSource = "prepared-cache";
  }

  let instanceRoot;
  let ownedInstance = false;
  if (options.instanceRoot) {
    instanceRoot = path.resolve(options.instanceRoot);
    if (fs.existsSync(instanceRoot) && fs.readdirSync(instanceRoot).length > 0) {
      throw new RegistryError("INVALID_INSTANCE_ROOT", `instanceRoot 必须为空或不存在：${instanceRoot}`, {}, EXIT_CODES.FAIL);
    }
  } else {
    const parent = options.instanceParent ? path.resolve(options.instanceParent) : os.tmpdir();
    fs.mkdirSync(parent, { recursive: true });
    instanceRoot = fs.mkdtempSync(path.join(parent, "pi-release-registry-"));
    ownedInstance = true;
  }
  const dirs = {
    root: instanceRoot,
    home: path.join(instanceRoot, "home"),
    conf: path.join(instanceRoot, "conf"),
    storage: path.join(instanceRoot, "storage"),
    logs: path.join(instanceRoot, "logs"),
    configPath: path.join(instanceRoot, "conf", "config.yaml"),
    npmrc: path.join(instanceRoot, "client-npmrc"),
    globalConfig: path.join(instanceRoot, "global-npmrc"),
  };
  for (const dir of [dirs.home, dirs.conf, dirs.storage, dirs.logs]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let server = null;
  const sockets = new Set();
  const requests = [];
  let cleaned = false;

  const forceCloseServer = async () => {
    if (!server) return;
    try {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => {
        let settled = false;
        let timer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        try {
          server.close(finish);
        } catch {
          finish();
        }
        timer = setTimeout(finish, 1000);
        if (settled) clearTimeout(timer);
      });
    } catch {
      // best-effort cleanup
    }
  };

  const cleanupFailure = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(instanceRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    const configText = writeRegistryConfig(dirs);
    const requireFromTool = createRequire(path.join(toolDir, "package.json"));
    const verdaccio = requireFromTool("verdaccio");
    const runServer = verdaccio.runServer ?? verdaccio.startVerdaccio ?? verdaccio.default;
    if (typeof runServer !== "function") {
      throw new RegistryError("REGISTRY_START_FAILED", "工具目录未导出 runServer/startVerdaccio", { toolDir }, EXIT_CODES.FAIL);
    }

    const deadline = Date.now() + startTimeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    try {
      server = await withTimeout(
        Promise.resolve().then(() => runServer(dirs.configPath)),
        remaining(),
        () => new RegistryError("REGISTRY_START_TIMEOUT", `Verdaccio runServer 超时（${startTimeoutMs}ms）`, { toolDir }, EXIT_CODES.FAIL),
      );
    } catch (error) {
      if (error instanceof RegistryError) throw error;
      throw new RegistryError(
        "REGISTRY_START_FAILED",
        `Verdaccio 启动失败：${error?.message ?? String(error)}`,
        { toolDir, cause: error?.message ?? String(error) },
        EXIT_CODES.FAIL,
      );
    }
    if (!server || typeof server.listen !== "function") {
      throw new RegistryError("REGISTRY_START_FAILED", "runServer 未返回可监听 server", { toolDir }, EXIT_CODES.FAIL);
    }

    server.on("connection", socket => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    // 证据：只记录方法/路径/状态码/时间/回环地址；不读取请求头与查询串。
    server.on("request", (req, res) => {
      let pathname;
      try {
        pathname = new URL(req.url, "http://127.0.0.1").pathname;
      } catch {
        pathname = String(req.url).split("?")[0];
      }
      const entry = {
        method: req.method,
        path: pathname,
        remoteAddress: req.socket?.remoteAddress ?? null,
        at: new Date().toISOString(),
        statusCode: null,
      };
      requests.push(entry);
      res.once("finish", () => {
        entry.statusCode = res.statusCode;
      });
    });

    await withTimeout(
      new Promise((resolve, reject) => {
        const onError = error => {
          reject(new RegistryError(
            "REGISTRY_START_FAILED",
            `Verdaccio 监听失败：${error?.message ?? String(error)}`,
            { toolDir, configPath: dirs.configPath },
            EXIT_CODES.FAIL,
          ));
        };
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", onError);
          resolve();
        });
      }),
      remaining(),
      () => new RegistryError("REGISTRY_START_TIMEOUT", `Verdaccio listen 超时（${startTimeoutMs}ms）`, { toolDir }, EXIT_CODES.FAIL),
    );

    const address = server.address();
    if (!address || address.address !== "127.0.0.1" || !(address.port > 0)) {
      throw new RegistryError("REGISTRY_NOT_LOOPBACK", `registry 未绑定 127.0.0.1 随机端口：${JSON.stringify(address)}`, {}, EXIT_CODES.FAIL);
    }
    const url = `http://127.0.0.1:${address.port}`;
    writeClientConfig(dirs, url);

    const handle = Object.freeze({
      url,
      host: "127.0.0.1",
      port: address.port,
      instanceRoot,
      dirs: Object.freeze({ ...dirs }),
    });
    INSTANCES.set(handle, {
      handle,
      projectRoot,
      toolDir,
      toolSource,
      server,
      sockets,
      requests,
      materials: new Map(),
      configText,
      closed: false,
      stopResult: null,
    });
    return handle;
  } catch (error) {
    await forceCloseServer();
    if (!options.keepInstanceOnFailure) cleanupFailure();
    if (error instanceof RegistryError) throw error;
    throw new RegistryError(
      "REGISTRY_START_FAILED",
      `Verdaccio 启动失败：${error?.message ?? String(error)}`,
      { toolDir, cause: error?.message ?? String(error) },
      EXIT_CODES.FAIL,
    );
  }
}

/** 读取实例的公开信息（含请求证据副本、配置文件路径；不含请求头/凭据）。 */
export function registryInfo(handle) {
  const state = stateOf(handle);
  return {
    url: handle.url,
    host: handle.host,
    port: handle.port,
    instanceRoot: handle.instanceRoot,
    dirs: { ...handle.dirs },
    toolDir: state.toolDir,
    toolSource: state.toolSource,
    running: !state.closed,
    requests: snapshotRequests(handle),
    materials: [...state.materials.values()].map(item => ({ ...item })),
  };
}

/** 返回本实例的客户端 npm 环境变量（独立 HOME/配置/空缓存；不含生产配置或凭据）。 */
export function clientEnvironment(handle, options = {}) {
  const state = stateOf(handle);
  const cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : path.join(handle.dirs.home, "npm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  return {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: handle.dirs.home,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      LANG: "C.UTF-8",
      npm_config_cache: cacheDir,
      npm_config_userconfig: handle.dirs.npmrc,
      npm_config_globalconfig: handle.dirs.globalConfig,
      npm_config_registry: handle.url,
      npm_config_ignore_scripts: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      npm_config_loglevel: "error",
      npm_config_fetch_retries: "0",
    },
    cacheDir,
    toolDir: state.toolDir,
  };
}

/**
 * 导入一组材料到本实例（仅本实例，不访问外网）。
 * materials: [{ name, version, sri, tarball, kind?, tags? }]
 */
export async function importMaterials(handle, materials, options = {}) {
  const state = stateOf(handle);
  if (state.closed) throw new RegistryError("REGISTRY_CLOSED", "registry 已停止，不能导入", {}, EXIT_CODES.FAIL);
  const baseDir = options.baseDir ?? process.cwd();
  const report = assertMaterialsReady(materials, { baseDir });
  const timeoutMs = options.timeoutMs ?? 20000;
  const results = [];

  for (let i = 0; i < materials.length; i += 1) {
    const material = report.checked[i];
    const entry = materials[i];
    const tags = entry.tags === null ? {} : { latest: material.version, ...(entry.tags ?? {}) };
    const metadataUrl = `${handle.url}/${encodeNpmName(material.name)}`;
    const existingResponse = await fetchChecked(metadataUrl, { method: "GET" }, timeoutMs);
    if (existingResponse.ok) {
      const existing = await existingResponse.json().catch(() => null);
      const existingMeta = existing?.versions?.[material.version];
      if (existingMeta) {
        const existingSri = existingMeta.dist?.integrity ?? null;
        if (existingSri !== material.sri) {
          throw new RegistryError(
            "MATERIAL_CONFLICT",
            `同号异摘要，拒绝覆盖：${material.name}@${material.version}`,
            { name: material.name, version: material.version, expected: material.sri, actual: existingSri },
            EXIT_CODES.FAIL,
          );
        }
        const record = {
          name: material.name,
          version: material.version,
          sri: material.sri,
          tarball: material.tarball,
          tarballUrl: existingMeta.dist?.tarball ?? null,
          status: "already-present",
        };
        state.materials.set(`${material.name}@${material.version}`, record);
        results.push(record);
        continue;
      }
    }
    const { filename, tarballUrl, body } = buildPackageMetadata(material, handle.url, tags);
    const response = await fetchChecked(
      metadataUrl,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new RegistryError(
        "MATERIAL_IMPORT_FAILED",
        `导入失败 ${material.name}@${material.version}（HTTP ${response.status}）`,
        { name: material.name, version: material.version, status: response.status, body: text.slice(0, 500) },
        EXIT_CODES.FAIL,
      );
    }
    const record = {
      name: material.name,
      version: material.version,
      sri: material.sri,
      tarball: material.tarball,
      filename,
      tarballUrl,
      status: "imported",
    };
    state.materials.set(`${material.name}@${material.version}`, record);
    results.push(record);
  }
  return results;
}

/**
 * 核对本应存在的候选仍在实例中且摘要一致；缺失/不符抛 exitCode=1。
 * materials: [{ name, version, sri }]
 */
export async function verifyMaterialsPresent(handle, materials, options = {}) {
  const state = stateOf(handle);
  if (state.closed) throw new RegistryError("REGISTRY_CLOSED", "registry 已停止，不能核对候选", {}, EXIT_CODES.FAIL);
  const timeoutMs = options.timeoutMs ?? 15000;
  const evidence = [];
  for (const material of materials) {
    const { name, version, sri } = material ?? {};
    const metadataUrl = `${handle.url}/${encodeNpmName(name)}`;
    const metaResponse = await fetchChecked(metadataUrl, { method: "GET" }, timeoutMs);
    if (metaResponse.status === 404 || !metaResponse.ok) {
      throw new RegistryError(
        "CANDIDATE_LOST",
        `本应存在的候选缺失：${name}@${version}（元数据 HTTP ${metaResponse.status}）`,
        { name, version, sri, status: metaResponse.status },
        EXIT_CODES.FAIL,
      );
    }
    const metadata = await metaResponse.json().catch(() => null);
    const versionMeta = metadata?.versions?.[version];
    if (!versionMeta) {
      throw new RegistryError(
        "CANDIDATE_LOST",
        `本应存在的候选版本缺失：${name}@${version}`,
        { name, version, sri },
        EXIT_CODES.FAIL,
      );
    }
    if (versionMeta.dist?.integrity !== sri) {
      throw new RegistryError(
        "CANDIDATE_DIGEST_MISMATCH",
        `候选摘要不符：${name}@${version}`,
        { name, version, expected: sri, actual: versionMeta.dist?.integrity ?? null },
        EXIT_CODES.FAIL,
      );
    }
    const tarballUrl = versionMeta.dist?.tarball;
    let parsed;
    try {
      parsed = new URL(tarballUrl);
    } catch {
      throw new RegistryError("CANDIDATE_LOST", `候选 tarball URL 非法：${name}@${version}`, { name, version, tarballUrl }, EXIT_CODES.FAIL);
    }
    if (parsed.origin !== new URL(handle.url).origin) {
      throw new RegistryError(
        "TARBALL_ORIGIN_MISMATCH",
        `候选 tarball 不在本实例回环源：${name}@${version}`,
        { name, version, tarballUrl, registry: handle.url },
        EXIT_CODES.FAIL,
      );
    }
    const tarballResponse = await fetchChecked(parsed.toString(), { method: "GET" }, timeoutMs);
    if (tarballResponse.status === 404 || !tarballResponse.ok) {
      throw new RegistryError(
        "CANDIDATE_LOST",
        `本应存在的候选 tarball 缺失：${name}@${version}（HTTP ${tarballResponse.status}）`,
        { name, version, sri, status: tarballResponse.status, path: parsed.pathname },
        EXIT_CODES.FAIL,
      );
    }
    const bytes = Buffer.from(await tarballResponse.arrayBuffer());
    const actualSri = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (actualSri !== sri) {
      throw new RegistryError(
        "CANDIDATE_DIGEST_MISMATCH",
        `候选 tarball 摘要不符：${name}@${version}`,
        { name, version, expected: sri, actual: actualSri, path: parsed.pathname },
        EXIT_CODES.FAIL,
      );
    }
    evidence.push({ name, version, sri, verified: true, path: parsed.pathname, size: bytes.length });
  }
  return evidence;
}

/**
 * 从空客户端缓存安装包（按包名解析），返回安装树/锁文件/摘要/请求证据。
 * request: { name, version?, consumerDir?, cacheDir?, timeoutMs?, expectedIntegrity?, onSpawn?, legacyPeerDeps? }
 */
export async function installPackage(handle, request = {}, options = {}) {
  const state = stateOf(handle);
  if (state.closed) throw new RegistryError("REGISTRY_CLOSED", "registry 已停止，不能安装", {}, EXIT_CODES.FAIL);
  let name;
  try {
    name = assertNpmPackageName(request.name, "安装包名");
  } catch (error) {
    throw new RegistryError("INVALID_PACKAGE_NAME", error.message, {}, EXIT_CODES.FAIL);
  }
  const version = request.version ?? null;
  const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? 60000;
  consumerCounter += 1;
  const consumerDir = request.consumerDir
    ? path.resolve(request.consumerDir)
    : path.join(handle.instanceRoot, "consumers", `consumer-${consumerCounter}`);
  if (fs.existsSync(consumerDir) && fs.readdirSync(consumerDir).length > 0) {
    throw new RegistryError("INVALID_CONSUMER_DIR", `consumerDir 必须为空或不存在：${consumerDir}`, {}, EXIT_CODES.FAIL);
  }
  fs.mkdirSync(consumerDir, { recursive: true });
  const pkgFile = path.join(consumerDir, "package.json");
  fs.writeFileSync(pkgFile, JSON.stringify({ name: "pi-release-registry-consumer", version: "0.0.0", private: true }, null, 2) + "\n", "utf8");
  const { env, cacheDir } = clientEnvironment(handle, { cacheDir: request.cacheDir });
  if (fs.existsSync(cacheDir) && request.cacheDir) {
    // 调用方显式给缓存目录时必须是空目录（空客户端缓存前提）。
    if (fs.readdirSync(cacheDir).length > 0) {
      throw new RegistryError("CLIENT_CACHE_NOT_EMPTY", `客户端缓存目录必须为空：${cacheDir}`, {}, EXIT_CODES.FAIL);
    }
  }
  const spec = version ? `${name}@${version}` : name;
  const args = [
    "install",
    spec,
    ...(request.legacyPeerDeps === true ? ["--legacy-peer-deps"] : []),
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--prefer-online",
    "--fetch-retries=0",
  ];

  const child = spawn("npm", args, {
    cwd: consumerDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const pid = child.pid;
  let timedOut = false;
  let spawnError = null;
  let stdout = "";
  let stderr = "";
  let spawnRecorded = false;
  if (pid) {
    ACTIVE_CHILDREN.set(pid, { command: `npm ${args.join(" ")}`, startedAt: new Date().toISOString() });
    spawnRecorded = true;
    if (typeof request.onSpawn === "function") request.onSpawn(pid);
  }
  child.stdout.on("data", chunk => {
    if (stdout.length < 65536) stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", chunk => {
    if (stderr.length < 65536) stderr += chunk.toString("utf8");
  });
  child.on("error", error => {
    spawnError = error;
  });
  const killTree = () => {
    if (!pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  };
  const exit = await new Promise(resolve => {
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (spawnRecorded) ACTIVE_CHILDREN.delete(pid);
      resolve({ code, signal });
    });
  });

  const evidence = {
    name,
    version,
    consumerDir,
    cacheDir,
    pid,
    requests: snapshotRequests(handle),
  };
  if (spawnError) {
    if (spawnError.code === "ENOENT") {
      throw new RegistryError("NPM_UNAVAILABLE", `找不到 npm 可执行文件：${spawnError.message}`, evidence, EXIT_CODES.MISSING);
    }
    throw new RegistryError("INSTALL_FAILED", `npm 进程启动失败：${spawnError.message}`, evidence, EXIT_CODES.FAIL);
  }
  if (timedOut) {
    throw new RegistryError("INSTALL_TIMEOUT", `npm install 超时（${timeoutMs}ms），已终止进程组 ${pid}`, { ...evidence, stdout, stderr }, EXIT_CODES.FAIL);
  }
  if (exit.code !== 0) {
    throw new RegistryError(
      "INSTALL_FAILED",
      `npm install ${spec} 失败（exit ${exit.code}${exit.signal ? `, signal ${exit.signal}` : ""}）`,
      { ...evidence, exitCode: exit.code, signal: exit.signal, stdout, stderr },
      EXIT_CODES.FAIL,
    );
  }

  const installedPkgFile = path.join(consumerDir, "node_modules", ...name.split("/"), "package.json");
  if (!fs.existsSync(installedPkgFile)) {
    throw new RegistryError("INSTALL_INCOMPLETE", `安装后找不到 ${name} 的 package.json`, { ...evidence, stdout, stderr }, EXIT_CODES.FAIL);
  }
  const installedPkg = JSON.parse(fs.readFileSync(installedPkgFile, "utf8"));
  if (installedPkg.name !== name || (version && installedPkg.version !== version)) {
    throw new RegistryError(
      "INSTALL_VERSION_MISMATCH",
      `安装结果身份不符：期望 ${spec}，实际 ${installedPkg.name}@${installedPkg.version}`,
      { ...evidence, installed: `${installedPkg.name}@${installedPkg.version}`, stdout, stderr },
      EXIT_CODES.FAIL,
    );
  }
  const lockPath = path.join(consumerDir, "package-lock.json");
  let lock = null;
  if (fs.existsSync(lockPath)) {
    try {
      lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch {
      lock = null;
    }
  }
  if (!lock || !lock.packages) {
    throw new RegistryError("INSTALL_LOCK_MISSING", `安装后缺少 package-lock.json 或 packages 字段`, { ...evidence, stdout, stderr }, EXIT_CODES.FAIL);
  }
  const tree = [];
  for (const [key, info] of Object.entries(lock.packages)) {
    if (!key.startsWith("node_modules/")) continue;
    const rel = key.slice("node_modules/".length);
    const resolved = info.resolved ?? null;
    if (resolved && !resolved.startsWith(`${handle.url}/`)) {
      throw new RegistryError(
        "NON_LOOPBACK_RESOLUTION",
        `安装解析到非本实例来源：${rel} -> ${resolved}`,
        { ...evidence, packageName: rel, resolved },
        EXIT_CODES.FAIL,
      );
    }
    tree.push({ name: rel, version: info.version ?? null, resolved, integrity: info.integrity ?? null });
  }
  const mainKey = `node_modules/${name}`;
  const mainLock = lock.packages[mainKey];
  if (!mainLock) {
    throw new RegistryError("INSTALL_INCOMPLETE", `锁文件缺少 ${mainKey}`, { ...evidence, tree }, EXIT_CODES.FAIL);
  }
  const expected = {};
  if (typeof request.expectedIntegrity === "string") expected[name] = request.expectedIntegrity;
  else if (request.expectedIntegrity && typeof request.expectedIntegrity === "object") Object.assign(expected, request.expectedIntegrity);
  for (const [pkgName, sri] of Object.entries(expected)) {
    const entry = lock.packages[`node_modules/${pkgName}`];
    if (!entry) {
      throw new RegistryError("INSTALL_INTEGRITY_MISMATCH", `锁文件缺少待核对包 ${pkgName}`, { ...evidence, tree }, EXIT_CODES.FAIL);
    }
    if (entry.integrity !== sri) {
      throw new RegistryError(
        "INSTALL_INTEGRITY_MISMATCH",
        `锁文件摘要不符：${pkgName} 期望 ${sri}，实际 ${entry.integrity}`,
        { ...evidence, packageName: pkgName, expected: sri, actual: entry.integrity, tree },
        EXIT_CODES.FAIL,
      );
    }
  }
  return {
    name,
    version: installedPkg.version,
    installedVersion: installedPkg.version,
    integrity: mainLock.integrity ?? null,
    resolved: mainLock.resolved ?? null,
    consumerDir,
    cacheDir,
    lockPath,
    tree,
    requests: snapshotRequests(handle),
    stdout,
    stderr,
  };
}

/** 真实关闭 server、销毁连接并按需删除临时实例目录；幂等。 */
export async function stopRegistry(handle, options = {}) {
  const state = stateOf(handle);
  if (state.closed) {
    return { ...state.stopResult, alreadyStopped: true, stopped: false };
  }
  state.closed = true;
  const server = state.server;
  try {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    for (const socket of state.sockets) socket.destroy();
    await withTimeout(
      new Promise(resolve => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      }),
      2000,
      () => null,
    );
  } catch {
    // best-effort
  }
  const addressed = (() => {
    try {
      return server.address();
    } catch {
      return null;
    }
  })();
  const cleanup = options.cleanup !== false;
  let removed = false;
  if (cleanup) {
    try {
      fs.rmSync(handle.instanceRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
    removed = !fs.existsSync(handle.instanceRoot);
  }
  let portReleased = !server.listening && !addressed;
  if (!portReleased) {
    // 再确认一次端口不再可连
    try {
      await fetchChecked(handle.url + "/-/ping", { method: "GET" }, 300);
      portReleased = false;
    } catch {
      portReleased = true;
    }
  }
  const result = {
    stopped: true,
    url: handle.url,
    port: handle.port,
    portReleased,
    requests: state.requests.map(item => ({ ...item })),
    materials: [...state.materials.values()].map(item => ({ ...item })),
    instanceRoot: handle.instanceRoot,
    removed,
  };
  state.stopResult = result;
  return result;
}

/** 主动等待子进程消失（测试清理辅助）；返回仍存活的 PID 列表。 */
export async function waitForNoChildren(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ACTIVE_CHILDREN.size === 0) return [];
    await delay(25);
  }
  return [...ACTIVE_CHILDREN.keys()];
}

export { EXIT_CODES, REGISTRY_TOOL, RegistryError, checkMaterials };
