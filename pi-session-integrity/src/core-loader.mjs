/**
 * core 的运行时装载（原 `extensions/session-guard.ts:31-149`）：内容寻址副本 + 契约版本闸。
 *
 * 为什么不能直接 import 源码、也不能靠 URL 加查询串：pi 的 `/reload` 只重新编译扩展，**不清模块缓存**；
 * 而 pi 的加载器（jiti）对自己 import 的 `.mjs` 按文件名缓存，**忽略查询串**（实测：`?m=<mtime>` 仍返回旧模块），
 * 于是 reload 后会拿到进程首次加载的旧 core（0.4.0 事故：`(0,_core.detectConflicts) is not a function`）。
 * 用 sha1(内容) 命名副本，内容一变路径就变，原生 ESM 与 jiti 的缓存都必然穿透；副本很小且只在内容变化时才写。
 *
 * 扩展侧的两个 .mjs（`src/guard.mjs` / `src/commands.mjs`）同样受这条缓存律约束，所以它们**也从副本目录载入**
 * （`importRuntimeModule`），而不是从源码目录静态 import。
 *
 * env 只在调用时读（`resolveStateDir`），不在模块顶层读。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { agentDir as resolveAgentDir } from "pi-plugin-kit";

/** 扩展写死它认的 core 契约版本：core 契约变了就要求重启 pi，而不是半新半旧地跑。 */
export const CORE_API_VERSION_EXPECTED = 3;

/**
 * 副本落在 `<agentDir>/session-integrity/runtime/`；env 在这里读（调用时），不在模块顶层。
 * `agentDir` 的判据在 `pi-plugin-kit`（`PI_CODING_AGENT_DIR` trim 后优先，否则 `<home>/.pi/agent`）：
 * 本文件手抄过一份且**不 trim**，扩展与守卫会在「变量带空白」时算到两个目录去（2026-12-11 去重）。
 */
function resolveStateDir() {
  return path.join(resolveAgentDir(), "session-integrity");
}

/**
 * 运行时副本离开了包目录 ⇒ 裸 import（`pi-plugin-kit` / `pi-session-jsonl`）解析不到。把依赖包的可运行面
 * （`package.json` + 根 `.mjs` + 可选 `src/` 递归）复制成副本旁边的 `node_modules/<pkg>`，让 Node 解析从
 * runtime 目录就能找到它们：kit 的 `index.mjs` 只是 barrel，漏掉 `src/` 会在 runtime 目录里解析不到
 * `pi-plugin-kit/src/*.mjs`；`pi-session-jsonl` 是零依赖单文件库，复制根 `.mjs` 即可。
 * 解析/复制失败时不抛：让真正的 import 去报错（错误信息更贴近事实）。
 */
const RUNTIME_DEPENDENCIES = ["pi-plugin-kit", "pi-session-jsonl"];

function ensureDependencyRuntime(dir, corePath) {
  for (const packageName of RUNTIME_DEPENDENCIES) {
    try {
      const entry = createRequire(corePath).resolve(packageName);
      const packageDir = path.dirname(entry);
      const dest = path.join(dir, "node_modules", packageName);
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(path.join(packageDir, "package.json"), path.join(dest, "package.json"));
      for (const name of fs.readdirSync(packageDir)) {
        if (name.endsWith(".mjs")) fs.copyFileSync(path.join(packageDir, name), path.join(dest, name));
      }
      const srcDir = path.join(packageDir, "src");
      if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(dest, "src"), { recursive: true });
    } catch {
      /* 让 import 自己失败，错误里有真实原因 */
    }
  }
}

/**
 * core.mjs 现在只是 re-export 面（`./src/*.mjs`）：副本必须搬**整张图**，只搬 core.mjs 会在 runtime
 * 目录里解析不到兄弟文件。src 里的文件同样要按内容换路径 —— 否则改 `src/` 后 reload 拿到的还是旧模块。
 */
function coreGraph(corePath, srcDir) {
  const rows = [];
  let names = [];
  try {
    names = fs.readdirSync(srcDir).filter((name) => name.endsWith(".mjs")).sort();
  } catch {
    /* 没有 src/：让下面的 import 自己报错（错误信息比这里猜的准） */
  }
  for (const name of names) rows.push({ rel: `src/${name}`, file: path.join(srcDir, name) });
  rows.push({ rel: "core.mjs", file: corePath });
  return rows;
}

/**
 * 副本按**全图内容**的 sha1 命名：`runtime/core-<hash>.mjs/`（一棵目录：`core.mjs` + `src/`）。
 * 目录名沿用 `core-<hash>.mjs` 的形状是有意的：`test/reload-cache.test.mjs` 的判据就是「runtime 下
 * 出现 ≥2 个 `core-…mjs` 条目」，这条回归不该因为内部拆分而改口径。
 */
function runtimeCorePath(corePath, srcDir) {
  const graph = coreGraph(corePath, srcDir);
  const digest = crypto.createHash("sha1");
  for (const row of graph) digest.update(row.rel).update("\u0000").update(fs.readFileSync(row.file));
  const hash = digest.digest("hex").slice(0, 12);
  const dir = path.join(resolveStateDir(), "runtime");
  const out = path.join(dir, `core-${hash}.mjs`);
  const entry = path.join(out, "core.mjs");
  if (!fs.existsSync(entry)) {
    // 写入顺序 = 先 src/ 最后 core.mjs：`core.mjs` 在场就表示这棵树是完整的，
    // 不需要 tmp 目录 + rename（两个进程同时写的是同一份字节）。
    for (const row of graph) {
      const dest = path.join(out, row.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(row.file, dest);
    }
    // 只保留最近 5 份副本（旧内容不再需要；删已加载的文件不影响运行中的进程）
    try {
      const stale = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("core-") && name !== `core-${hash}.mjs`)
        .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(5);
      for (const row of stale) fs.rmSync(path.join(dir, row.name), { recursive: true, force: true });
    } catch {
      /* 清理不是关键路径 */
    }
  }
  ensureDependencyRuntime(out, corePath);
  return { dir: out, entry, hash };
}

/**
 * 载入 core.mjs 的当前内容（内容寻址副本），保证 `/reload` 读到磁盘最新版本。
 *
 * `extensionDir` 由扩展自己给出（pi/jiti 把扩展编成 `data:` URL，只有扩展能定位到自己）。
 * 返回的 `coreStatus` 是给装配层看的装载事实：副本目录、哈希、双方契约版本。
 */
export async function loadCore({ extensionDir }) {
  const corePath = path.resolve(extensionDir, "..", "core.mjs");
  const srcDir = path.resolve(extensionDir, "..", "src");
  const { dir, entry, hash } = runtimeCorePath(corePath, srcDir);
  const mod = await import(pathToFileURL(entry).href);
  if (CORE_API_VERSION_EXPECTED !== mod.CORE_API_VERSION || typeof mod.detectConflicts !== "function") {
    throw new Error(
      `core.mjs 与扩展不匹配（期望 CORE_API_VERSION=${CORE_API_VERSION_EXPECTED}，实际 ${mod.CORE_API_VERSION}）：先重启 pi`,
    );
  }
  return {
    core: mod,
    coreStatus: {
      runtimeDir: dir,
      hash,
      apiVersion: mod.CORE_API_VERSION,
      expectedApiVersion: CORE_API_VERSION_EXPECTED,
    },
  };
}

/**
 * 从副本目录载入同包的 .mjs（`rel` 形如 `src/guard.mjs`）。
 *
 * 为什么不从源码目录 import：jiti 按文件名缓存（见文件头），源码路径 reload 后仍是旧模块；
 * 副本路径按内容变，才能让「改了 src/ 再 reload」真的生效。缺文件说明副本树不完整 ⇒ 直接报错并要求重启。
 */
export async function importRuntimeModule(coreStatus, rel) {
  const target = path.join(coreStatus.runtimeDir, rel);
  if (!fs.existsSync(target)) {
    throw new Error(`运行时副本缺 ${rel}（${coreStatus.runtimeDir}）：先重启 pi`);
  }
  return import(pathToFileURL(target).href);
}
