#!/usr/bin/env node
// C29 的纯函数出口（marker 形状快照 + 对拍），契约真源：
//   PLAN `handoff-watcher-20261210` §1.1 —— `next/<cwdTag>.json` 的字段名与语义在那里冻结，
//   （计划目录本身是仓内私有物，不进发布面，所以这里只引计划名不引路径：prepublish-scan 的 `plans` 规则。）
//   消费方是**仓外**进程 `<agent dir>/bin/handoff-watch`（只 glob `next/*.json`、以文件内的 `cwd` 为准）。
//
// 为什么单独一个文件而不是写进 contract-check.mjs：`gate.sh` 的 D2 阴性控制要直接 import 这份判据
// 喂一份坏 key 列表，证明「增删字段必红」。所以这里只有两个纯导出——**不读盘、不 import fs、不依赖
// REPO 根、不读 process.env**；「实际形状从哪读」留在 contract-check.mjs 的 C29 里（它才有 ROOT）。
//
// 改这里的唯一正当理由：真源 PLAN §1.1 先改（写方 pi-auto/src/units/session/marker.ts 与它同改），
// 再把这行快照跟着改；否则 gate 变红就是在提醒你「契约悄悄改了而消费方不知道」。

/** 冻结的 marker 形状（9 个字段，按字母序，与写方用例的 `Object.keys(m).sort()` 同序）。 */
export const EXPECTED_KEYS = [
	"at",
	"cwd",
	"human",
	"next",
	"pid",
	"procStart",
	"sessionId",
	"todo",
	"version",
];

/**
 * 实际 key 集合 ↔ 快照。`added` = 多出来的字段（消费方可能不认），`missing` = 少掉的字段（消费方会读到
 * undefined）；两者都空才算 ok。
 */
export function compareShape(keys) {
	const got = new Set(keys);
	const added = [...got].filter((key) => !EXPECTED_KEYS.includes(key)).sort();
	const missing = EXPECTED_KEYS.filter((key) => !got.has(key));
	return { ok: added.length === 0 && missing.length === 0, added, missing };
}
