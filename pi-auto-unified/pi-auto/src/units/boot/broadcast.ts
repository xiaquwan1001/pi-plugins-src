/** 显式收工的单向入口。CLI、认领和测试用的 sender 均为 Boot 内部细节。 */
import { createBootDoneUnit } from "./boot-done.ts";

import type { BootDoneInput } from "../../policy/boot-done.ts";

export function broadcastBootDone(input: BootDoneInput): void {
	// 不等待网关；发送失败由单元释放认领、记录审计，不改变调用方的收工结果。
	void createBootDoneUnit().broadcast(input).catch(() => undefined);
}
