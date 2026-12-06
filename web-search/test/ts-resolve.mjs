// 让 `node --test` 能直接跑本仓的 .ts 源码：
// 源码里沿用 ESM 习惯写 `./providers.js`（pi 打包时会解析到 .ts），
// 而 Node 的类型剥离只按扩展名认文件、不会自动做 .js→.ts 映射，所以在解析阶段补一条。
// 用法：node --import ./test/ts-resolve.mjs --test 'test/*.test.mjs'
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
			const target = fileURLToPath(new URL(specifier, context.parentURL));
			const ts = target.replace(/\.js$/, ".ts");
			if (existsSync(ts) && !existsSync(target)) {
				return { url: pathToFileURL(ts).href, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	},
});
