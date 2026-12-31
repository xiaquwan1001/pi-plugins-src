// Classify intent before opening storage or touching unrelated session leases.
export function isBoardQuery(action, input = {}) {
	switch (action) {
		case "list":
		case "show":
		case "report":
		case "brief":
		case "inbox":
		case "check":
			return true;
		case "dispatch":
			return input.dryRun === true;
		case "index":
			return input.mode === "check" || input.mode === "dry-run";
		case "resource":
			return input.resourceAction === "list" || (input.resourceAction !== "set" && !input.resource);
		case "probe":
			return !["set", "rm", "remove"].includes(input.probeAction);
		case "config":
			return [input.maxParallel, input.enabled, input.autoDispatch, input.auto_dispatch, input.pointerFile, input.pointer_file]
				.every(value => value === undefined);
		default:
			return false;
	}
}
