import type { InboxMessage } from "./plan.ts";
export function messageIdOf(message: InboxMessage | undefined): string | undefined;
export function isCompletion(message: InboxMessage): boolean;
