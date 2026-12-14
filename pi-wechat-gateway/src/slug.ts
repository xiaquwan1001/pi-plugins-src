// slug 是 gateway 自有语义：把 presence 上报的 cwd 映射成投递目录名。
// 口径：会话目录 →「相对 $HOME 的路径，非 [A-Za-z0-9_-] 一律压成 -」，$HOME 本身是 "home"。
// 网关靠它把 presence.cwd 映射回 slug，才能把微信消息投到正确的在线会话。
// 不是跨包契约：pi-auto 2.0 已删 slugFor，只剩 src/kit/paths.ts 里 boot 消费的私有 slug
// （算法不同），逐字对拍没有对象；这里由 test/router.test.mjs 的固定向量单独断言。
import os from "node:os";
import path from "node:path";

export function slugFor(cwd: string): string {
	const home = path.resolve(os.homedir());
	const abs = path.resolve(cwd);
	if (abs === home) return "home";
	const rel = abs.startsWith(`${home}${path.sep}`) ? abs.slice(home.length + 1) : abs.replace(/^\/+/, "");
	const clean = rel.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}
