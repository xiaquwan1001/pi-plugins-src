// TS「擦类型」loader 的唯一注册入口（实现在 ./ts-strip-loader.mjs）。
import { register } from "node:module";

/** 绝对 URL：注册时不依赖调用方的包布局，只指向本包内的 loader 文件。 */
const LOADER_URL = new URL("./ts-strip-loader.mjs", import.meta.url).href;

/**
 * 给当前 Node 进程注册擦类型 load hook：之后原生 `import()` 能加载 `.ts`，包括 node_modules 下的。
 * 某些发行版 Node 编译时关掉了 TypeScript 支持（`ERR_NO_TYPESCRIPT`），`register()` 会抛；
 * 本函数按「不抛只登记」以外的口径**原样抛出**，由调用方决定文案与退出码。
 *
 * @param {string | URL} [parentURL] 注册调用的 parent URL（默认本模块）
 */
export function registerTsStrip(parentURL = import.meta.url) {
	register(LOADER_URL, parentURL);
}

/**
 * 判断注册/擦类型失败是不是「这个 Node 构建没有内置 TypeScript 支持」。
 * 消费 bin 用它区分「环境不可用」与其它启动错误。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTypeScriptUnsupported(error) {
	return error?.code === "ERR_NO_TYPESCRIPT" || /TypeScript support/.test(String(error?.message));
}
