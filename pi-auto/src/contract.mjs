/**
 * 只读「判活」契约（`pi-auto-unattended/contract`）出口：
 * 实现已随共享运行时移到 `pi-auto-core/contract`，这里按原 ABI 显式转出（v2 字段/形状不变；
 * 仓外 `pi-hub` 的判活与空闲回收消费方无感）。
 */
export {
	AUTO_API_VERSION,
	CONTRACT_VERSION,
	DEFAULT_BG_TIMEOUT_MS,
	agentDirOf,
	autoRoot,
	bgIndexPath,
	describeSession,
	readAutoState,
	readBgEntries,
	readTimerEntries,
	sessionParked,
	statePath,
	timersPath,
} from "pi-auto-core/contract";
