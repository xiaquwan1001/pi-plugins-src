/**
 * 投递模块兼容 barrel：实现拆到 `src/delivery/plan.ts`（纯决策）与 `src/delivery/drain.ts`（台账/副作用）。
 * 所有既有导出名/类型/签名继续从这里 re-export，`index.ts`、测试与跨包 import 路径不变。
 */
import { sha12 } from "./delivery/plan.ts";
import type { InboxMessage } from "./delivery/plan.ts";

export type {
	DeliverAs,
	DeliveryPlan,
	InboxAttachment,
	InboxItem,
	InboxMessage,
	InstanceIdentity,
	WrongRecipientReason,
} from "./delivery/plan.ts";
export {
	WRONG_RECIPIENT_REASONS,
	isExpired,
	messageIdOf,
	planDelivery,
	resolveDeliverAs,
	sha12,
	wrongRecipientReason,
} from "./delivery/plan.ts";
export type { DrainDeps } from "./delivery/drain.ts";
export {
	DELIVERED_ID_TTL_MS,
	deliveredLedgerMax,
	drainInbox,
	isStaleCtx,
} from "./delivery/drain.ts";

/** @deprecated 仅供旧台账对账；收件和记账都不再使用专属窗口或键。 */
export const DELIVERED_KEY_TTL_MS = 10 * 60_000;
/** @deprecated 保留历史 barrel 的纯计算接口；新写方请使用 id。 */
export function dedupeLedgerKeyOf(message: InboxMessage | undefined): string | undefined {
	if (message?.from !== "pi-auto") return undefined;
	const key = typeof message.dedupeKey === "string" ? message.dedupeKey.trim() : "";
	return key ? `pi-auto:${key}:${sha12(String(message.text ?? ""))}` : undefined;
}
