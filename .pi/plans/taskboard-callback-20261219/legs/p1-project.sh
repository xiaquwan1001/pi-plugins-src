#!/usr/bin/env bash
# p1-project —— 立项书存在/章节/锚点/实测数字判据（只读自证）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R_DIR=".pi/plans/taskboard-callback-20261219"
R="$R_DIR/PROJECT.md"
fail=0
[ -s "$R" ] && echo "PASS project exists ($(wc -c <"$R") bytes)" || { echo "FAIL project missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 140 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<140)"; fail=1; }
for k in 'C1' 'C2' 'C3' 'orchestrator' 'task_notify' 'mailbox-send' 'digest' '回调' '立项' '幂等' '失败隔离' '验收' '风险'; do
  grep -q -- "$k" "$R" && echo "PASS has $k" || { echo "FAIL missing $k"; fail=1; }
done
# 关键实测数字（lobcorp 板快照 + digest 上限）
for tok in 143 95 88 170 128 12 2.5 140; do
  grep -q -- "$tok" "$R" && echo "PASS numeric $tok" || { echo "FAIL numeric $tok missing"; fail=1; }
done
# 源码锚点：文件:行号必须存在且该行命中关键词（防行号漂移假锚）
check_anchor() {
  local file="$1" line="$2" word="$3"
  [ -f "$file" ] || { echo "FAIL anchor file missing $file"; fail=1; return; }
  local text; text=$(sed -n "${line}p" "$file")
  printf '%s' "$text" | grep -q -- "$word" || { echo "FAIL anchor drift $file:$line expected '$word' got: $text"; fail=1; return; }
  echo "PASS anchor $file:$line ($word)"
}
check_anchor pi-taskboard/src/db.mjs 111 task_notify
check_anchor pi-taskboard/src/db.mjs 34 created_by
check_anchor pi-taskboard/src/core/tasks-write.mjs 168 task_notify
check_anchor pi-taskboard/src/core/tasks-write.mjs 510 pending.push
check_anchor pi-taskboard/src/core/notify.mjs 22 flushNotifications
check_anchor pi-taskboard/src/pump.mjs 368 flushNotifications
check_anchor pi-taskboard/src/pump.mjs 421 pump.reused
check_anchor pi-taskboard/src/pump.mjs 497 pump.spawned
check_anchor pi-taskboard/src/mailbox.mjs 131 sendTaskNotification
check_anchor pi-taskboard/extensions/pi-taskboard.ts 30 owner
check_anchor archive/plans/peer-orchestration-20261215/DESIGN.md 218 best-effort
check_anchor archive/plans/peer-orchestration-20261215/DESIGN.md 222 digest
check_anchor archive/plans/peer-orchestration-20261215/DESIGN.md 225 140
# 锚点总数不少于 20 个
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|md):[0-9]+' "$R" | wc -l)
[ "$a" -ge 20 ] && echo "PASS anchors=$a" || { echo "FAIL anchors=$a (<20)"; fail=1; }
exit "$fail"
