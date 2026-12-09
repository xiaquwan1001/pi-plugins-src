/**
 * 上游只发 `dist/**` 的 JS（`@tencent-weixin/openclaw-weixin` 的 package.json 没有 types/exports 映射，
 * `qrcode-terminal` 也不带 .d.ts），所以这几处深引在 strict 下是 TS7016。
 *
 * 这里只声明本仓真正用到的那几个符号：参数一律 `never`/最小形状，调用点本来就写着 `as never`
 * （见 `gateway.ts` 的 realDeps），返回体在调用点用 `assertSendResult()` 校验，不是靠类型保证。
 * 改动上游版本时按 `node_modules/<pkg>/dist/**` 的实际导出手工对齐。
 */

declare module "@tencent-weixin/openclaw-weixin/dist/src/api/api.js" {
	export function notifyStart(opts: { baseUrl: string; token: string }): Promise<unknown>;
	export function notifyStop(opts: { baseUrl: string; token: string }): Promise<unknown>;
	/** 调用点把返回体 `as never` 交给 `GatewayDeps.getUpdates` 的宽类型，形状由调用方解析。 */
	export function getUpdates(params: unknown): Promise<unknown>;
}

declare module "@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js" {
	export function sendMessageWeixin(params: never): Promise<unknown>;
}

declare module "@tencent-weixin/openclaw-weixin/dist/src/auth/login-qr.js" {
	export function startWeixinLoginWithQr(params: { accountId: string }): Promise<{
		qrcodeUrl?: string;
		sessionKey: string;
		message?: string;
	}>;
	export function waitForWeixinLogin(params: { sessionKey: string; timeoutMs: number }): Promise<{
		connected?: boolean;
		alreadyConnected?: boolean;
		botToken?: string;
		userId?: string;
		baseUrl?: string;
		accountId?: string;
		message?: string;
	}>;
}

declare module "qrcode-terminal" {
	/** 只声明 `generate`；`qr.ts` 的 `QrGenerator` 断言负责兜住 default/具名两种导出形态。 */
	export function generate(text: string, opts: { small?: boolean }, cb: (out: string) => void): void;
}
