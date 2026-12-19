/**
 * Barrel for the provider registry (kept path-compatible with `./providers.ts`).
 * Implementations live under `./providers/`.
 */
export type { CurlSpec, ParsedFetch, ParsedSearch, Provider, SearchHit } from "./providers/shared.ts";
export { getProvider, providers } from "./providers/index.ts";
