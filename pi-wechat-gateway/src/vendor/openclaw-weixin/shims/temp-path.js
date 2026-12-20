// Local shim for `openclaw/plugin-sdk/temp-path`.
// Upstream `resolvePreferredOpenClawTmpDir()` returns `/tmp/openclaw` (or a state-dir fallback);
// the vendored logger writes `<tmpDir>/openclaw-YYYY-MM-DD.log` there. That shared `/tmp/openclaw`
// is an OpenClaw host convention (and grows unbounded on this machine), so point the logger at a
// gateway-owned state-subdirectory instead.
import path from "node:path";
import { resolveStateDir } from "../dist/src/storage/state-dir.js";

export function resolvePreferredOpenClawTmpDir() {
	return path.join(resolveStateDir(), "openclaw-weixin", "logs");
}
