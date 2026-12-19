/**
 * 投递模块兼容 barrel：实现拆到 `src/delivery/plan.ts`（纯决策）与 `src/delivery/drain.ts`（台账/副作用）。
 * 所有既有导出名/类型/签名继续从这里 re-export，`index.ts`、测试与跨包 import 路径不变。
 */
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
	dedupeLedgerKeyOf,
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
	DELIVERED_KEY_TTL_MS,
	deliveredLedgerMax,
	drainInbox,
	isStaleCtx,
} from "./delivery/drain.ts";
