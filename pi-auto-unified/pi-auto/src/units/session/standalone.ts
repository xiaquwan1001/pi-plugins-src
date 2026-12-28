/** Guard-only entry for required child extensions and the retired package. No Auto controls or state. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installModelPolicy, type Options } from "./model-policy.ts";

export default function standalone(pi: ExtensionAPI, options?: Options): void {
	installModelPolicy(pi, options);
}
