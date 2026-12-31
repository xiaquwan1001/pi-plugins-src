import { matchesKickoffModel } from "pi-plugin-kit";

// The child gets no brief or path until it reports its effective model at input.
// A closed pipe (including dispatcher death) cancels the waiting input hook.
export async function admitWorker(child, sessionId, model, timeoutMs) {
	const cancel = () => { if (child.connected) child.disconnect(); };
	const confirmed = await new Promise(resolve => {
		const reject = () => finish(false);
		const check = message => finish(message?.sessionId === sessionId && matchesKickoffModel(message.model, model));
		const finish = ok => {
			clearTimeout(timer);
			child.off("message", check);
			child.off("disconnect", reject);
			child.off("exit", reject);
			resolve(ok);
		};
		const timer = setTimeout(reject, timeoutMs);
		child.once("message", check);
		child.once("disconnect", reject);
		child.once("exit", reject);
		if (!child.connected) reject();
	});
	if (!confirmed) {
		cancel();
		return { kind: "failure", retryable: false, reasonCode: "model-not-applied",
			message: "Pi did not confirm " + model + "; kickoff withheld; check the worker log" };
	}
	return {
		cancel,
		deliver: kickoff => new Promise(resolve => {
			if (!child.connected) return resolve(false);
			child.send({ sessionId, kickoff }, error => {
				cancel();
				resolve(!error);
			});
		}),
	};
}
