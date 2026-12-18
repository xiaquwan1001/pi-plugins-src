#!/usr/bin/env bash
# A1：新包测试全绿 + 导出面齐全 + 阴性样本存在。
set -u
node --input-type=module -e '
const m = await import("pi-session-inject");
const want = ["INJECT_API_VERSION","DELIVER_MODES","COMMAND_PREFIX","normalizeInjectOptions","injectUserMessage","tryInjectUserMessage","injectCommand","isStaleContextError"];
const miss = want.filter((k) => !(k in m));
if (miss.length) { console.error("缺导出: " + miss.join(",")); process.exit(1); }
console.log("inject lib exports OK: " + want.length);
' || exit 1
npm test -w pi-session-inject --silent || exit 1
tdir=pi-session-inject/test
grep -rqE 'deliverAs' "$tdir" || { echo "测试缺 deliverAs 样本"; exit 1; }
grep -rqE 'expandPromptTemplates' "$tdir" || { echo "测试缺 expandPromptTemplates 样本"; exit 1; }
grep -rqE 'TypeError|throws|rejects' "$tdir" || { echo "测试缺抛错阴性样本"; exit 1; }
grep -rqE 'tryInjectUserMessage' "$tdir" || { echo "测试缺 tryInjectUserMessage 样本"; exit 1; }
grep -rqE 'injectCommand' "$tdir" || { echo "测试缺 injectCommand 样本"; exit 1; }
grep -rqE 'isStaleContextError' "$tdir" || { echo "测试缺 isStaleContextError 样本"; exit 1; }
echo "A1_OK"
