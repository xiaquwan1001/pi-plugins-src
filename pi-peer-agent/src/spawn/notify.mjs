/**
 * spawn/notify.mjs —— 后来者通报：往同 cwd 的先起平级会话落点名件（fail-soft）。
 */
import { peerNoticeEnabled, writePeerNotice } from "../peer-notice.mjs";

/**
 * 往同 cwd 的每个「先起的」平级会话落一件点名件（`<stateRoot>/peer-notices/<pid>/`）。
 *
 * 为什么由写方点名而不是只靠名册扫描：hub 拉起的会话在名册里出现有延迟，`pi -p`/`json` 模式的
 * 会话根本不留名册；而 spawn 的返回值里已经有**确切的 pid 与时间**（用户口径：只要这两样）。
 * 失败一律 fail-soft：返回写成功的条数，通报坏了不改 spawn 的结果。
 *
 * @param {{peers:Array<Record<string, any>>, pid?:number, joinedAt:string, sessionId?:string,
 *   cwd?:string, env:Record<string,string|undefined>, now?:number, skip?:boolean}} input
 * @returns {number}
 */
export function notifyPeers(input) {
	if (input.skip === true) return 0;
	if (!peerNoticeEnabled(input.env)) return 0;
	const pid = Number(input.pid);
	if (!Number.isInteger(pid) || pid <= 0) return 0;
	let written = 0;
	for (const peer of input.peers ?? []) {
		const targetPid = Number(peer?.pid);
		if (!Number.isInteger(targetPid) || targetPid <= 0 || targetPid === pid) continue;
		const ok = writePeerNotice(
			{
				targetPid,
				pid,
				joinedAt: input.joinedAt,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
				...(input.cwd ? { cwd: input.cwd } : {}),
			},
			{ env: input.env, now: input.now },
		);
		if (ok) written += 1;
	}
	return written;
}
