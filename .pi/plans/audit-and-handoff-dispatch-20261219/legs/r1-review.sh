#!/usr/bin/env bash
# r1-review —— 产出方之外的 reviewer 独立重跑 gate 并落报告
set -u
HERE=${HERE:-$(cd -- "$(dirname -- "$0")/.." && pwd)}
f="$HERE/evidence/reviewer-report.md"
[ -s "$f" ] || { echo "缺 reviewer 报告：$f"; exit 3; }
[ "$(wc -c <"$f")" -ge 400 ] || { echo "reviewer 报告过短"; exit 1; }
grep -qE 'verdict[：: ]+PASS|结论[：: ]+PASS' "$f" || { echo "reviewer verdict 非 PASS（或未写 verdict）"; exit 1; }
echo "PASS R1: reviewer 独立复核报告存在且 verdict=PASS"
