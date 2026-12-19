#!/usr/bin/env bash
# f1-watch —— handoff-watch 消费前 stale-done/checkpoints 核验 + selftest + 备份
set -u
W="$HOME/.pi/agent/bin/handoff-watch"
bad() { echo "FAIL F1: $1"; exit 1; }
[ -x "$W" ] || bad 'handoff-watch 不存在/不可执行'
[ -f "$W.bak-20261219" ] || bad '缺 handoff-watch.bak-20261219'
python3 -c "compile(open('$W',encoding='utf-8').read(),'handoff-watch','exec')" || bad 'handoff-watch 语法错'
grep -q 'stale-done' "$W" || bad '缺 stale-done 跳过判据'
grep -q 'checkpoints' "$W" || bad '未消费 checkpoints 字段'
grep -q 'taskId' "$W" || bad '未校验 taskId'
timeout -k 5 120 "$W" --selftest >/tmp/f1-selftest.log 2>&1 || { tail -60 /tmp/f1-selftest.log; exit 1; }
echo "PASS F1: handoff-watch stale-done 核验 + selftest 绿"
