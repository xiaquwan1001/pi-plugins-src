import { anysearch } from "./anysearch.ts";
import { brave } from "./brave.ts";
import { brightdata } from "./brightdata.ts";
import { browser } from "./browser.ts";
import { exa } from "./exa.ts";
import { firecrawl } from "./firecrawl.ts";
import type { Provider } from "./shared.ts";
import { tavily } from "./tavily.ts";

export const providers: Provider[] = [firecrawl, brave, exa, tavily, brightdata, anysearch, browser];

export function getProvider(id: string): Provider | undefined {
	return providers.find((p) => p.id === id.toLowerCase());
}
