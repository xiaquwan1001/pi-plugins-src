// The only cross-extension control: handoff can clear keepAlive and waiting writers can refresh liveness.
const CONTROL = Symbol.for("pi.auto.control.v1");

export function offerAutoControl(control) {
	globalThis[CONTROL] = control;
}

export function getAutoControl() {
	return globalThis[CONTROL];
}

export function clearAutoControl(control) {
	if (globalThis[CONTROL] === control) delete globalThis[CONTROL];
}
