/**
 * 状态/队列 JSON 的统一落盘口径：**目录 0700、文件 0600**（别再各写一份）。
 *
 * 这些文件里有完整聊天正文（outbox / working / pending / inbox-queue / sync / pending-reply…），
 * 裸 `writeFileSync` 走的是 0666 & ~umask（常见 0644）＝ 同机其它用户能读；此前只有凭据是 0600。
 * 权限只对**新建**生效：已经躺在磁盘上的 0644 老文件不会被这里悄悄 chmod（不擅自改用户数据）。
 *
 * 原子写（`<file>.<pid>.tmp` + rename）交给 `pi-plugin-kit` 的 `writeJsonAtomic`，本文件不自带副本。
 * 「建目录带 mode」仍留在这里：已发布的 kit 0.1.0 只接文件 `mode`、不接目录 mode，靠它建出的是默认
 * 0755 目录（等于把状态目录的权限放宽），所以先由 `ensureStateDir` 建好 0700 目录，再让 kit 写文件。
 */
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "pi-plugin-kit";

export const STATE_DIR_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;

/** 建状态目录（0700）。递归建出来的父目录同样按此 mode（只对新建的目录生效）。 */
export function ensureStateDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
}

/**
 * 原子写一个状态 JSON：父目录 0700、tmp 文件 0600、再 rename 覆盖目标。
 * 原子写本身不在这里：委托 kit 的 `writeJsonAtomic`，本函数只补两件 kit 不管的事——
 * 先建 0700 目录、把 `mode` 钉成 0600（审计 §2.7）。
 * 失败照旧**抛**给调用方（kit 的叶子函数不抛、只返回 `false`）——各调用点现有的「吞掉 / 往上抛」
 * 取舍不在这里改；代价是 errno 被 kit 吞掉，错误信息只带目标路径。
 */
export const writeStateJson = (file: string, value: unknown): void => {
	ensureStateDir(path.dirname(file));
	if (!writeJsonAtomic(file, value, { mode: STATE_FILE_MODE })) {
		throw new Error(`写状态文件失败：${file}`);
	}
};
