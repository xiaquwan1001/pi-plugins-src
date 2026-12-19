import fs from "node:fs";
import path from "node:path";

/**
 * 原子写一份 JSON：先写 `<file>.<pid>.tmp` 再 rename（同目录内 rename 是原子的）。
 * tmp 名带 pid：两个进程写同一个目标（`timers/<pid>.json` 由各自 pid 区分，但 `state.json` 这类可能被并发写）
 * 时不再互相覆盖对方的半截文件；失败路径清掉的也是自己那一份，不会删掉别人的。
 * 任一步失败都返回 `false`，并且不留下 `.tmp`（失败路径会尽力清理）。成功返回 `true`。
 *
 * `mode` 可选：调用方要 0600 这类权限时传 `{ mode: 0o600 }`（不传就沿用进程 umask，别在这里硬编码）。
 * `compact` 可选：`true` 写单行 JSON（仍带结尾换行）；不传按 pretty（2 空格缩进）。默认行为与旧版一致。
 * `fsyncDir` 可选：`true` 时 rename 后 fsync 父目录（掉电后目录项不丢；文件系统不支持时静默跳过）。
 *
 * @param {string} file
 * @param {unknown} value
 * @param {{mode?: number, compact?: boolean, fsyncDir?: boolean}} [opts]
 * @returns {boolean}
 */
export function writeJsonAtomic(file, value, opts = {}) {
	const tmp = `${file}.${process.pid}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { mode: opts.mode } : undefined;
	try {
		const dir = path.dirname(file);
		fs.mkdirSync(dir, { recursive: true });
		const text = opts.compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
		fs.writeFileSync(tmp, text, writeOpts);
		fs.renameSync(tmp, file);
		if (opts.fsyncDir) fsyncDir(dir);
		return true;
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 清理也失败：保持原样，不抛 */
		}
		return false;
	}
}

/**
 * fsync 一个目录（rename 是元数据操作，不 fsync 目录则掉电后目录项可能没落盘）。
 * 有的文件系统（/proc、部分 overlay）不支持 fsync 目录：失败不是致命错误，静默跳过。
 *
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
	let fd;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch {
		/* ignore */
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/**
 * 原子写一份**文本**：先写同目录 tmp 再 rename（同目录内 rename 是原子的）。
 *
 * 与 `writeJsonAtomic` 的区别：内容按原样写入（不做 JSON 序列化/包裹），并可为文件与新建目录分别指定 mode。
 * 失败口径同 kit：任一步失败返回 `false` 且尽力清掉 tmp，不抛（成功返回 `true`）。
 *
 * tmp 名带 pid + 时间 + 随机后缀：同进程/跨进程并发写同一目标时互不覆盖，失败清理只删自己那一份。
 * `opts.mode` 落到文件（如 `0o644`）；`opts.dirMode` 落到新建目录（如 `0o700`）；不传均沿用进程 umask。
 *
 * @param {string} file
 * @param {string} text
 * @param {{mode?: number, dirMode?: number}} [opts]
 * @returns {boolean}
 */
export function writeFileAtomic(file, text, opts = {}) {
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { encoding: "utf8", mode: opts.mode } : { encoding: "utf8" };
	try {
		fs.mkdirSync(path.dirname(file), typeof opts.dirMode === "number" ? { recursive: true, mode: opts.dirMode } : { recursive: true });
		fs.writeFileSync(tmp, text, writeOpts);
		fs.renameSync(tmp, file);
		return true;
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 清理也失败：保持原样，不抛 */
		}
		return false;
	}
}
