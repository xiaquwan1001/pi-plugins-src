/**
 * 测试夹具：session_start 起真实心跳（ref 的 20ms interval + unref 的 60s timeout），
 * session_shutdown 全部清理。用来验证常驻探针能观察到真实触发、注册清理行为与自然退出。
 */
export default function residentHeartbeat(pi) {
	pi.on("agent_end", () => {});
	let fast;
	let slow;
	pi.on("session_start", () => {
		fast = setInterval(() => {}, 20);
		slow = setTimeout(() => {}, 60000);
		slow.unref?.();
	});
	pi.on("session_shutdown", () => {
		if (fast) clearInterval(fast);
		if (slow) clearTimeout(slow);
		fast = undefined;
		slow = undefined;
	});
}
