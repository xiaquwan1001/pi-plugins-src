// delivery.ts 兼容 barrel：拆出 delivery/plan.ts 与 delivery/drain.ts 后，运行时导出面保持不变。
import assert from "node:assert/strict";
import test from "node:test";

import * as delivery from "../src/delivery.ts";

test("delivery.ts barrel 保持拆分前的运行时导出集合", () => {
	assert.deepEqual(
		Object.keys(delivery).sort(),
		[
			"DELIVERED_ID_TTL_MS",
			"DELIVERED_KEY_TTL_MS",
			"WRONG_RECIPIENT_REASONS",
			"dedupeLedgerKeyOf",
			"deliveredLedgerMax",
			"drainInbox",
			"isExpired",
			"isStaleCtx",
			"messageIdOf",
			"planDelivery",
			"resolveDeliverAs",
			"sha12",
			"wrongRecipientReason",
		].sort(),
	);
});
