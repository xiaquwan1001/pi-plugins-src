/**
 * `/handoff-new` 两处等待的**上界**：`ctx.waitForIdle()` 与 `ctx.newSession()` 都可能永不 settle。
 *
 * 为什么必须有界：`newSession` 会先过 `session_before_switch`，而 pi-subagents 的换会话守卫在「还有后台
 * 子代理在跑」时会弹一个 TUI select，那个 select 自身没有超时（只有 `sessionSwitch.promptTimeoutMs` 才
 * 给它上界）。没配这个选项的机器上（npm 0.90.0 不认 `sessionSwitch`），一次无人值守交接就会挂在
 * `waitForIdle` / `newSession` 里 —— 命令永不返回，调用链（pi-auto 的派发）跟着一起挂住。
 *
 * 口径是「可重试的取消」而不是「失败」：超时后调用方回滚 brief 与去抖时钟再拒收，重试立刻有效。
 */

/** 上界默认 90 s：远超任何一次正常的 run 收尾 / 换会话，又短到不会让无人值守交接白等一整夜。 */
export const DEFAULT_WAIT_MS = 90_000;

/** 覆盖上界的 env（毫秒）；空串/非法/≤0 一律回落默认值。 */
export const WAIT_MS_ENV = "PI_AGENT_HANDOFF_WAIT_MS";

/**
 * `Number("") === 0`：不先排除空串就会把「没配」读成「0 ms 超时」，交接当场全部超时。
 * 所以先 trim 出空串再 parse，`<= 0` 与 `NaN` 一起回落默认值。
 */
export function waitTimeoutMs(): number {
	const raw = (process.env[WAIT_MS_ENV] ?? "").trim();
	if (raw === "") return DEFAULT_WAIT_MS;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_WAIT_MS;
}

/** 超时专用错误：调用方按 `instanceof` 分支，超时走「回滚 + 拒收 + return」，别的错误照旧抛。 */
export class WaitTimeoutError extends Error {
	readonly label: string;
	readonly ms: number;

	constructor(label: string, ms: number) {
		super(`${label} did not return within ${ms} ms`);
		this.name = "WaitTimeoutError";
		this.label = label;
		this.ms = ms;
	}
}

/** `Promise.race` 包一层上界；正常 settle 语义不变（resolve 值 / reject 原样透出）。 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				// 不 unref：这条 timer 是等待的唯一「活句柄」，unref 掉会让短命进程在超时判定前就退出。
				timer = setTimeout(() => reject(new WaitTimeoutError(label, ms)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
