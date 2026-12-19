/**
 * spawn-api.mjs —— 本包的纯 Node 服务面（`pi-peer-agent/api`）barrel：
 * 实现拆在 spawn.mjs（spawn 编排/判定装配）与 api-contract.mjs（provider 注册/能力契约）。
 *
 * 调用方有三类，都走这里：
 *   - 扩展的 tool `spawn_peer_session` / 命令 `/spawn`（`extensions/pi-peer-agent.ts`）；
 *   - 进程内 provider（`globalThis[Symbol.for("pi.session.spawn.provider")]`，见 `createSpawnProvider()`）；
 *   - 进程外 CLI（`bin/pi-peer-agent.mjs`，`--json` 输出的就是 `SpawnResult`）。
 */
export { resolveAllowFile, transports, spawn, notifyPeers, listSpawned } from "./spawn.mjs";
export {
	SPAWN_PROVIDER_KEY,
	SPAWN_API_VERSION,
	SPAWN_PROVIDER_VERSION,
	capability,
	createSpawnProvider,
	registerSpawnProvider,
	resolveSpawnProvider,
	lookupSpawnProvider,
} from "./api-contract.mjs";
export { kickoffText, allowWorkspace, exitCodeForReason } from "./policy.mjs";
