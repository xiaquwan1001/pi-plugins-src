/**
 * 换会话时等待件（计时器 / 后台命令）怎么处理：只看宿主给的 `session_start.reason` 与
 * 新会话头的 `parentSession`（不靠交接文件猜）。
 *
 *   - `none`  ⇒ 旧会话的条目**休眠**（不删、不 arm），预算从 0 起算；
 *   - `adopt` ⇒ 条目改写成认领（fork / 交棒都是同一段对话的分支，等的是同一件事）；
 *   - `own`   ⇒ sessionId 没变，天然继承（`/reload`、`resume`）。
 */
export function inheritPolicyFor(reason, parentSession) {
	if (reason === "startup") return "none";
	if (reason === "reload" || reason === "resume") return "own";
	if (reason === "fork") return "adopt";
	if (reason === "new") return parentSession ? "adopt" : "none";
	return "none";
}

/** 新会话头里的 `parentSession`（交棒/克隆/分支的血缘）；旧 ctx 一碰就抛 ⇒ try/catch 兜底。 */
export function parentSessionOf(ctx) {
	try {
		const parent = ctx.sessionManager?.getHeader?.()?.parentSession;
		return typeof parent === "string" && parent ? parent : undefined;
	} catch {
		return undefined;
	}
}
