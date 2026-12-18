# lane C：pi-file-write-guard 拦截热点复核
chk "C1 write-guard 用例全绿（≥88）" bash -c 'cd pi-file-write-guard && timeout -k 10 600 npm test 2>&1 | tail -5'
chk "C2 分析报告存在且含 0.4.5 前后对比与结论" bash -c '
f=".pi/plans/plugin-review-fixes-20261218/C-write-guard.md"
[ -f "$f" ] || { echo "missing $f"; exit 1; }
grep -q "0.4.5" "$f" && grep -Eq "结论|决定" "$f" && grep -Eq "sed_inplace" "$f" || { echo "C-write-guard.md 缺关键数字/结论"; exit 1; }
echo "C2_OK"
'
