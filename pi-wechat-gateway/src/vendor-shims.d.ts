/**
 * 类型声明面：vendored 的 `src/vendor/openclaw-weixin/dist/**` 是上游发布的 JS（无 .d.ts / exports 映射），
 * 本仓 tsconfig 开了 `allowJs`，相对 import 的 `.js` 由 TS 直接推断导出形状（`checkJs` 关，不检查其实现）。
 * 因此这里不再为旧的外部 `@tencent-weixin/openclaw-weixin/dist/**` 写 ambient module 声明。
 *
 * `qrcode-terminal` 仍是不带 .d.ts 的直接依赖（`src/qr.ts` 与 vendored login-qr 动态 import），保留声明。
 */

declare module "qrcode-terminal" {
	/** 只声明 `generate`；`qr.ts` 的 `QrGenerator` 断言负责兜住 default/具名两种导出形态。 */
	export function generate(text: string, opts: { small?: boolean }, cb: (out: string) => void): void;
}
