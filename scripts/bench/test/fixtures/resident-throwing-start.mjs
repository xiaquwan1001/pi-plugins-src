/**
 * 测试夹具：session_start 抛错，用来验证常驻探针诚实标 n/a 并保留原因。
 */
export default function residentThrowingStart(pi) {
	pi.on("session_start", () => {
		throw new Error("residency-fake-start-boom");
	});
}
