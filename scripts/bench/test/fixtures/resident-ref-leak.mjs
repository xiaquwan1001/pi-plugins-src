/**
 * 测试夹具：session_start 起一个 ref 的 20ms interval，session_shutdown 故意不清理。
 * 用来验证常驻探针能区分「清理干净」与「残留未 unref 的 handle 阻止退出」。
 */
export default function residentRefLeak(pi) {
	let timer;
	pi.on("session_start", () => {
		timer = setInterval(() => {}, 20);
	});
	pi.on("session_shutdown", () => {
		// 故意泄漏：不 clearInterval(timer)
	});
}
