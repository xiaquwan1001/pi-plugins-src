/**
 * 测试夹具：模拟一个在登记阶段抛错的扩展；错误信息故意带上 agentDir 与 env 值，
 * 用来验证基准输出会把临时路径替换成占位符、且不会泄漏父进程环境变量。
 */
export default function leakyFailure() {
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? "no-agent-dir";
	const key = process.env.OPENAI_API_KEY ?? "no-key";
	throw new Error(`boom at ${agentDir} with ${key}`);
}
