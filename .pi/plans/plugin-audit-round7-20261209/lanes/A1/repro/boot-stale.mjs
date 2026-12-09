// A1 / Q4 复跑：陈旧 INBOX（>24h）会让 pointers 也一起不投（整条开机简报 0 字节）。
// 用法（任意目录）：node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/boot-stale.mjs
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 相对本文件解析（不写死家目录/checkout 位置）：文件在 .pi/plans/<batch>/lanes/A1/repro/ 下。
import { createBootBriefUnit, BOOT_INBOX_STALE_MS } from "../../../../../../pi-auto/src/units/boot/index.ts";

const root = mkdtempSync(join(tmpdir(), "a1-boot-"));
const bootDir = join(root, ".pi", "boot");
mkdirSync(bootDir, { recursive: true });
writeFileSync(join(bootDir, "INBOX.md"), "上周写的：今天先做 A");
writeFileSync(join(bootDir, "pointers"), "NEXT-ROUND.md:3");
writeFileSync(join(root, "NEXT-ROUND.md"), "第一行\n第二行\n第三行\n第四行\n");
const old = new Date(Date.now() - BOOT_INBOX_STALE_MS - 3600_000);
utimesSync(join(bootDir, "INBOX.md"), old, old);

const stateRoot = mkdtempSync(join(tmpdir(), "a1-state-"));
process.env.PI_AUTO_AGENT_STATE = stateRoot;
const sent = [];
const unit = createBootBriefUnit({ inject: (t) => sent.push(t), env: { PI_HUB_BOOT: "1" } });
unit.onSessionStart({ reason: "startup" }, root);
console.log("stale INBOX + valid pointers ⇒ injected:", sent.length);
console.log("audit:", readFileSync(join(stateRoot, "audit.log"), "utf8").trim());
console.log("pointers still on disk:", existsSync(join(bootDir, "pointers")));
