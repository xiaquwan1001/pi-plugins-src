// 让「装在 node_modules 里的 .ts」也能跑：Node 内置的类型剥离明确拒绝 node_modules 下的文件
// （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），而本仓多数包的源码就是 .ts（没有构建步骤）。
// 这里用官方 API node:module 的 stripTypeScriptTypes 自己擦掉类型，Node 就不再走那条内部路径。
// 由 registerTsStrip()（./ts-strip.mjs）注册；消费包不要各自再抄一份 loader。
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export async function load(url, context, nextLoad) {
	if (!url.endsWith(".ts")) return nextLoad(url, context);
	const source = await readFile(new URL(url), "utf8");
	return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
}
