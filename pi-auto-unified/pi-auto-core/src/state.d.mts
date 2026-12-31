export { inspectAutoWakeAdmission, recordAutoWakeAdmission, type AutoWakeAdmission, type AutoWakeHold } from "./wake-admission.mjs";
export type { AutoState, WaitScope } from "../index.mjs";
export {
	REHYDRATE_MAX_AGE_MS,
	clearKeepAliveState,
	createSessionScope,
	initialKeepAlive,
	pruneDeadSessionStates,
	readState,
	removeState,
	rehydrateState,
	writeState,
} from "../index.mjs";
