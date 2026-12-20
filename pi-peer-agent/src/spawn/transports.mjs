/**
 * spawn/transports.mjs —— 传输面装配（v1 只有 hub；local 是 P2 占位）。
 */
import { hubProbe, hubSpawn, resolveHubEndpoint } from "../transports/hub.mjs";
import { localTransport } from "../transports/local.mjs";

/**
 * 传输面（v1 只有 hub；local 是 P2 占位）。
 * @returns {{hub: {id:string, probe:Function, spawn:Function}, local: {id:string, probe:Function, spawn:Function}}}
 */
export function transports() {
	return {
		hub: {
			id: "hub",
			/**
			 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function}} [opts]
			 */
			probe(opts = {}) {
				const env = opts.env ?? process.env;
				const endpoint = resolveHubEndpoint(env);
				if (!endpoint) {
					return { available: false, reason: "no-transport", message: "hub endpoint is not configured" };
				}
				return hubProbe(endpoint, /** @type {any} */ (opts.fetchImpl));
			},
			/**
			 * @param {Record<string, any>} input
			 */
			async spawn(input) {
				const env = input.env ?? process.env;
				const endpoint = resolveHubEndpoint(env);
				if (!endpoint) {
					return { ok: false, reason: "no-transport", message: "hub endpoint is not configured" };
				}
				return hubSpawn(endpoint, input);
			},
		},
		local: localTransport,
	};
}
