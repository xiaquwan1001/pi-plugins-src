/**
 * pi-auto-boot 的纯 Node 契约出口（`pi-auto-boot/contract`）。
 *
 * 0.3.0 起 hub 侧 per-plugin boot GUI 退场（boot-list.txt / boot-aliases.tsv 与对应校验、读写导出已删除），
 * 本出口只保留运行期仍消费的 `<cwd>/.pi/boot/INBOX.md` 路径闸 + 陈旧判定 + 读写、pointers 只读视图，
 * 以及通用的 hub 配置目录解析 `resolveConfigDir`。
 *
 * 本文件是纯 Node 叶子：只 import node: 内置、零副作用、无宿主依赖、可被 CJS require()；
 * 不做鉴权（鉴权/CSRF 属调用方）。错误形状与 hub 对齐：抛本地 `HttpError(status, message, code)`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

/** 与 hub 同形的 HTTP 风格错误（status/code/message）。 */
export class HttpError extends Error {
	/**
	 * @param {number} status
	 * @param {string} message
	 * @param {string} [code]
	 */
	constructor(status, message, code) {
		super(message);
		this.name = "HttpError";
		this.status = status;
		this.code = code;
	}
}

/** hub 配置目录解析（与 hub `config-dir.mjs` / pi-hub-client 对齐）。 */
export function resolveConfigDir(env = process.env) {
	const explicit = typeof env?.PI_HUB_CONFIG_DIR === "string" ? env.PI_HUB_CONFIG_DIR.trim() : "";
	if (explicit) return explicit;
	const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
	return path.join(home, ".config", "pi-hub");
}

/** POSIX 归一化（与 hub `workspaces.mjs#normalizeWorkspacePath` 同式）。 */
function normalizeWorkspacePath(raw) {
	if (typeof raw !== "string" || raw === "") return "";
	const absolute = raw.startsWith("/");
	const segments = [];
	for (const seg of raw.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
			else if (!absolute) segments.push("..");
			continue;
		}
		segments.push(seg);
	}
	const joined = segments.join("/");
	if (absolute) return `/${joined}`;
	return joined;
}

/** INBOX.md / pointers 的读写上限（UTF-8 字节）。 */
export const BOOT_INBOX_MAX_BYTES = 262_144;
/** INBOX.md 超过 24h 视为 stale（与 pi-auto-boot BOOT_INBOX_STALE_MS 同值；不复制其解析器，只复用阈值）。 */
export const BOOT_INBOX_STALE_MS = 24 * 60 * 60 * 1000;

const INBOX_FILE = "INBOX.md";
const POINTERS_FILE = "pointers";

const INBOX_BACKUP_KEEP = 10;
const ARCHIVE_NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-INBOX\.md$/;

function localStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errText(err) {
  return err?.code ?? err?.message ?? String(err);
}

// ---------- 原子写 / 备份 ----------

/** 覆盖前留一份 `.bak-<stamp>`（0600）；同秒重复写追加 `-n`；只清理同名 `.bak-` 旧份。 */
function backupExisting(filePath, maxKeep) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!lst.isFile() || lst.isSymbolicLink()) return null;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const stamp = localStamp();
  let backup = path.join(dir, `${base}.bak-${stamp}`);
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(dir, `${base}.bak-${stamp}-${n}`);
  }
  try {
    fs.copyFileSync(filePath, backup);
    fs.chmodSync(backup, 0o600);
  } catch (err) {
    throw new HttpError(500, `cannot back up ${base}: ${errText(err)}`, "boot_write_failed");
  }
  pruneBackups(dir, base, maxKeep);
  return backup;
}

function pruneBackups(dir, base, maxKeep) {
  try {
    const prefix = `${base}.bak-`;
    const names = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort();
    const excess = names.length - maxKeep;
    for (let i = 0; i < excess; i++) {
      try {
        fs.unlinkSync(path.join(dir, names[i]));
      } catch {
        // 清理旧备份 best-effort，不影响主写
      }
    }
  } catch {
    // 列目录失败不影响主写
  }
}

/** 同目录 tmp + rename 原子写（0600）；失败清 tmp 并 500 boot_write_failed。 */
function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp 不存在/已清：忽略
    }
    throw new HttpError(500, `cannot write ${path.basename(filePath)}: ${errText(err)}`, "boot_write_failed");
  }
}

function assertContentSize(content, maxBytes, field) {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > maxBytes) {
    throw new HttpError(413, `${field} exceeds ${maxBytes} bytes (got ${bytes})`, "body_too_large");
  }
}

// ---------- 开机指令（`<cwd>/.pi/boot/INBOX.md` 读写 + pointers 只读） ----------

/** cwd 归一 + 已知工作区校验：400 invalid_path / 404 workspace_not_found；返回 `{requested, real}`。 */
function resolveWorkspaceRoot(rawCwd, knownCwds) {
  if (typeof rawCwd !== "string") {
    throw new HttpError(400, "cwd must be an absolute path", "invalid_path");
  }
  if (/[\0\r\n]/.test(rawCwd)) {
    throw new HttpError(400, "cwd contains control characters", "invalid_path");
  }
  const trimmed = rawCwd.trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    throw new HttpError(400, "cwd must be an absolute path", "invalid_path");
  }
  if (trimmed.split("/").includes("..")) {
    throw new HttpError(400, "cwd must not contain .. segments", "invalid_path");
  }
  const requested = normalizeWorkspacePath(trimmed);
  let real;
  try {
    real = fs.realpathSync(requested);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      throw new HttpError(404, `workspace not found: ${requested}`, "workspace_not_found");
    }
    throw new HttpError(500, `cannot resolve workspace: ${errText(err)}`, "boot_read_failed");
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new HttpError(404, `workspace not found: ${requested}`, "workspace_not_found");
  }
  if (!stat.isDirectory()) {
    throw new HttpError(404, `workspace is not a directory: ${requested}`, "workspace_not_found");
  }
  let matched = false;
  for (const candidate of Array.isArray(knownCwds) ? knownCwds : []) {
    if (typeof candidate !== "string" || !candidate.trim().startsWith("/")) continue;
    const normalized = normalizeWorkspacePath(candidate.trim());
    if (!normalized) continue;
    if (normalized === real || normalized === requested) {
      matched = true;
      break;
    }
    try {
      if (fs.realpathSync(normalized) === real) {
        matched = true;
        break;
      }
    } catch {
      // 已删除的候选工作区不算命中
    }
  }
  if (!matched) {
    throw new HttpError(404, `workspace not in known workspaces: ${requested}`, "workspace_not_found");
  }
  return { requested, real };
}

function isInsideRoot(rootReal, targetReal) {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

/**
 * `.pi` / `.pi/boot` 目录链闸：已存在的段不得是符号链接、realpath 必须在 root 内（兄弟前缀 `/ws-evil` 不算）。
 * create=true 时按需建 `.pi` 与 `.pi/boot`（0700）并复核 realpath。
 */
function safeBootDir(rootReal, { create }) {
  const piDir = path.join(rootReal, ".pi");
  const bootDir = path.join(piDir, "boot");
  const check = (dir, createIt) => {
    let lst;
    try {
      lst = fs.lstatSync(dir);
    } catch (err) {
      if (err.code === "ENOENT") {
        if (!createIt) return { exists: false, path: dir };
        try {
          fs.mkdirSync(dir, { mode: 0o700 });
        } catch (e) {
          throw new HttpError(500, `cannot create ${path.basename(dir)}: ${errText(e)}`, "boot_write_failed");
        }
        try {
          lst = fs.lstatSync(dir);
        } catch (e) {
          throw new HttpError(500, `cannot access ${path.basename(dir)}: ${errText(e)}`, "boot_read_failed");
        }
      } else {
        throw new HttpError(500, `cannot access ${path.basename(dir)}: ${errText(err)}`, "boot_read_failed");
      }
    }
    if (lst.isSymbolicLink()) {
      throw new HttpError(403, `${path.basename(dir)} must not be a symlink`, "path_not_allowed");
    }
    if (!lst.isDirectory()) {
      throw new HttpError(403, `${path.basename(dir)} is not a directory`, "path_not_allowed");
    }
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch (err) {
      throw new HttpError(500, `cannot resolve ${path.basename(dir)}: ${errText(err)}`, "boot_read_failed");
    }
    if (!isInsideRoot(rootReal, real)) {
      throw new HttpError(403, `${path.basename(dir)} escapes workspace`, "path_not_allowed");
    }
    return { exists: true, path: real };
  };
  check(piDir, create);
  const boot = check(bootDir, create);
  return { bootDir: boot.exists ? boot.path : bootDir, exists: boot.exists };
}

function readBootEntry(bootInfo, name, maxBytes) {
  const filePath = path.join(bootInfo.bootDir, name);
  const out = { path: filePath, exists: false, content: null, bytes: null, mtime: null, mtimeMs: null, tooLarge: false, readError: null };
  if (!bootInfo.exists) return out;
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return out;
    return { ...out, readError: errText(err) };
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    return { ...out, exists: true, readError: lst.isDirectory() ? "EISDIR" : "not a regular file" };
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    return { ...out, exists: true, readError: errText(err) };
  }
  if (path.dirname(real) !== bootInfo.bootDir || path.basename(real) !== name) {
    throw new HttpError(403, `${name} escapes boot dir`, "path_not_allowed");
  }
  const mtimeMs = lst.mtimeMs;
  const mtime = new Date(mtimeMs).toISOString();
  if (lst.size > maxBytes) {
    return { ...out, exists: true, bytes: lst.size, mtime, mtimeMs, tooLarge: true };
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ...out, exists: true, bytes: lst.size, mtime, mtimeMs, readError: errText(err) };
  }
  return { ...out, exists: true, content, bytes: Buffer.byteLength(content, "utf8"), mtime, mtimeMs };
}

/** 写入前对 `<cwd>/.pi/boot/INBOX.md` 做路径闸（symlink/越界拒绝）并读旧内容用于「未变化不写」。 */
function assertInboxWriteTarget(bootInfo, name) {
  const filePath = path.join(bootInfo.bootDir, name);
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return { filePath, exists: false, content: null };
    throw new HttpError(500, `cannot access ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot write ${name}: not a regular file`, "boot_write_failed");
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    throw new HttpError(500, `cannot resolve ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (path.dirname(real) !== bootInfo.bootDir || path.basename(real) !== name) {
    throw new HttpError(403, `${name} escapes boot dir`, "path_not_allowed");
  }
  let content = null;
  if (lst.size <= BOOT_INBOX_MAX_BYTES) {
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      // 读不到旧内容就当「有变化」继续写
    }
  }
  return { filePath, exists: true, content };
}

function resolveAutoStateRoot(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());
  const envValue = typeof process.env.PI_AUTO_AGENT_STATE === "string" ? process.env.PI_AUTO_AGENT_STATE.trim() : "";
  if (envValue) return path.resolve(envValue);
  const agentDir =
    process.env.PI_HUB_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "state", "auto");
}

/** pi-auto-boot 的消费归档目录（slug + sha256(cwd) 前 8 位；与 pi-auto-core paths.mjs 同口径）。 */
function consumedDirFor(cwd, autoRoot) {
  const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
  const tag = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
  return path.join(autoRoot, "boot-consumed", `${slug}-${tag}`);
}

function archiveConsumedAt(name) {
  const iso = name.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-INBOX\.md$/, "$1T$2:$3:$4.$5Z");
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

/** 只读列消费归档：不区分「已注入」与「超龄归档未注入」（只报存在/数量/最新时间）。 */
function computeConsumption({ requested, real, autoStateRoot }) {
  const autoRoot = resolveAutoStateRoot(autoStateRoot);
  if (requested !== real) {
    return {
      mapped: false,
      dir: null,
      archiveCount: null,
      latestArchive: null,
      latestConsumedAt: null,
      reason: "cwd realpath differs from requested path",
    };
  }
  const dir = consumedDirFor(real, autoRoot);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") {
      return { mapped: true, dir, archiveCount: 0, latestArchive: null, latestConsumedAt: null, reason: null };
    }
    return {
      mapped: false,
      dir,
      archiveCount: null,
      latestArchive: null,
      latestConsumedAt: null,
      reason: `cannot list consumed dir: ${errText(err)}`,
    };
  }
  const archives = names.filter((name) => ARCHIVE_NAME_RE.test(name)).sort();
  const latestArchive = archives.length ? archives[archives.length - 1] : null;
  return {
    mapped: true,
    dir,
    archiveCount: archives.length,
    latestArchive,
    latestConsumedAt: latestArchive ? archiveConsumedAt(latestArchive) : null,
    reason: null,
  };
}

function inspectBootInbox({ rawCwd, knownCwds, create = false, autoStateRoot = null, nowMs = Date.now() }) {
  const { requested, real } = resolveWorkspaceRoot(rawCwd, knownCwds);
  const bootInfo = safeBootDir(real, { create });
  const inboxEntry = readBootEntry(bootInfo, INBOX_FILE, BOOT_INBOX_MAX_BYTES);
  const pointersEntry = readBootEntry(bootInfo, POINTERS_FILE, BOOT_INBOX_MAX_BYTES);
  const consumption = computeConsumption({ requested, real, autoStateRoot });

  let state;
  let stale = false;
  let ageMs = null;
  let willInject = false;
  let reason = null;
  if (inboxEntry.exists && typeof inboxEntry.mtimeMs === "number") {
    ageMs = nowMs - inboxEntry.mtimeMs;
    stale = ageMs > BOOT_INBOX_STALE_MS;
    if (inboxEntry.readError) {
      state = "unknown";
      reason = inboxEntry.readError;
    } else {
      state = stale ? "stale" : "pending";
      willInject = state === "pending";
    }
  } else if (!inboxEntry.exists) {
    if (!consumption.mapped) {
      state = "unknown";
      reason = consumption.reason ?? "consumption mapping unavailable";
    } else {
      state = consumption.archiveCount > 0 ? "consumed" : "none";
    }
  } else {
    state = "unknown";
    reason = inboxEntry.readError ?? "inbox metadata unavailable";
  }

  const inbox = {
    path: inboxEntry.path,
    exists: inboxEntry.exists,
    content: inboxEntry.content,
    bytes: inboxEntry.bytes,
    mtime: inboxEntry.mtime,
    mtimeMs: inboxEntry.mtimeMs,
    state,
    stale,
    ageMs,
    willInject,
    reason,
    tooLarge: inboxEntry.tooLarge,
    readError: inboxEntry.readError,
  };
  const pointers = {
    path: pointersEntry.path,
    exists: pointersEntry.exists,
    content: pointersEntry.content,
    bytes: pointersEntry.bytes,
    mtime: pointersEntry.mtime,
    readOnly: true,
    tooLarge: pointersEntry.tooLarge,
    readError: pointersEntry.readError,
  };
  return { ok: true, cwd: real, bootDir: bootInfo.bootDir, inbox, pointers, consumption };
}

/** 读 `<cwd>/.pi/boot/INBOX.md` 状态（pending/stale/consumed/none/unknown）+ pointers 只读（不创建任何目录）。 */
export async function readBootInbox({ rawCwd, knownCwds = [], autoStateRoot = null } = {}) {
  return inspectBootInbox({ rawCwd, knownCwds, create: false, autoStateRoot });
}

/** 写 `<cwd>/.pi/boot/INBOX.md`：{content}；保存即刷新 mtime（重新激活一次性指令）。
 *  内容未变也走 tmp+rename 刷新 mtime（保留 changed:false，不多做备份）。 */
export async function saveBootInbox({ rawCwd, knownCwds = [], body, autoStateRoot = null } = {}) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "body must be a JSON object", "invalid_boot_content");
  }
  for (const key of Object.keys(body)) {
    if (key !== "content") {
      const hint = key.startsWith("pointers") ? " (pointers is read-only)" : "";
      throw new HttpError(400, `unsupported field for boot-inbox: ${key}${hint}`, "invalid_boot_content");
    }
  }
  if (typeof body.content !== "string") {
    throw new HttpError(400, "content must be a string", "invalid_boot_content");
  }
  assertContentSize(body.content, BOOT_INBOX_MAX_BYTES, "content");

  const { real } = resolveWorkspaceRoot(rawCwd, knownCwds);
  const bootInfo = safeBootDir(real, { create: true });
  const target = assertInboxWriteTarget(bootInfo, INBOX_FILE);
  const same = target.exists && target.content !== null && target.content === body.content;
  let backup = null;
  if (!same && target.exists) backup = backupExisting(target.filePath, INBOX_BACKUP_KEEP);
  writeAtomic(target.filePath, body.content);
  const view = inspectBootInbox({ rawCwd, knownCwds, create: false, autoStateRoot });
  return { ...view, saved: true, changed: !same, backup };
}
