/**
 * pi-sudo-gate 纯 Node 库出口（可被非宿主测试/工具直接 import；无宿主依赖）。
 * 扩展入口见 ./extension（extensions/pi-sudo-gate.ts）。
 */
export {
	DEFAULT_COMMAND_TIMEOUT_MS,
	DEFAULT_CONFIRM_TIMEOUT_MS,
	DEFAULT_INPUT_TIMEOUT_MS,
	SUDO_GATE_API_VERSION,
	SudoGateError,
	approveSudo,
	projectSensitiveInputOptions,
	assertSecureTransport,
	createSudoGate,
	defaultExecSudo,
	isSecureTransport,
	resolveSensitiveInputCapability,
	resolveUiInputCapabilities,
	runSudo,
	scrubSecret,
} from "./src/gate.mjs";
