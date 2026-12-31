// Loaded explicitly only for a model-pinned pi -p process. Pi CLI flags allow fuzzy
// matches. Replace the inert startup marker with the pointer only on parent approval.
export default function workerModel(pi) {
	let pending = true;
	pi.on("input", async (event, ctx) => {
		if (!pending) return;
		const blocked = { action: "handled" };
		try {
			if (!process.connected || ctx.mode !== "print" || event.text !== "[taskboard:await-kickoff]") return blocked;
			const sessionId = ctx.sessionManager.getSessionId();
			const current = () => ({ provider: ctx.model?.provider, id: ctx.model?.id });
			const model = current();
			// Pi may synthesize a custom ID when an exact CLI lookup fails.
			if (!ctx.modelRegistry.getAvailable().some(m => m.provider === model.provider && m.id === model.id)) return blocked;
			const reply = await new Promise(resolve => {
				process.once("disconnect", () => resolve(null));
				process.once("message", resolve);
				process.send({ sessionId, model }, error => { if (error) resolve(null); });
			});
			if (reply?.sessionId !== sessionId || !reply?.kickoff ||
				current().provider !== model.provider || current().id !== model.id) return blocked;
			pending = false;
			return { action: "transform", text: reply.kickoff };
		} catch {
			// Pi logs input hook exceptions and continues: never let one escape this gate.
			return blocked;
		}
	});
}
