export interface AutoControl {
	clearKeepAlive?(ctx?: unknown, note?: string): boolean;
	syncWaiting?(): void;
}
export function offerAutoControl(control: AutoControl): void;
export function getAutoControl(): AutoControl | undefined;
export function clearAutoControl(control: AutoControl): void;
