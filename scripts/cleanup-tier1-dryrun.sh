#!/usr/bin/env bash
# 磁盘清理第一档（零风险）核对器 —— 只测量、只打印，永不删除。
# 用法: bash cleanup-tier1-dryrun.sh           # 只报告
#       bash cleanup-tier1-dryrun.sh --list    # 额外列出将被删的顶层条目
# 数据来源: ~/.pi/boot-agents/reports/disk-cleanup-20261119.md
set -u
LIST=0
[ "${1:-}" = "--list" ] && LIST=1

sz() { [ -e "$1" ] && timeout 180 du -sh "$1" 2>/dev/null | cut -f1 || echo "-"; }
row() { printf '%-58s %8s  %s\n' "$1" "$(sz "$1")" "${2:-}"; }

echo "== 清理前 =="
df -h / | tail -1
echo
echo "== 第一档候选（零风险，可再生）=="
row ~/y700-elden/build            "build-kernel.sh 重建；删前 bundle+导 diff"
row ~/y700-elden/wt/reb-731       "kernel-downstream-replay 重建"
row ~/y700-elden/out/stage-min    "旧 staging"
row ~/y700-elden/out/r21-sbstop-pc1 "旧 staging"
row ~/y700-elden/geekidos-linux   "上游可重取"
row ~/lobcorp-remake-rs/target/debug/incremental "零代价增量缓存"
row ~/lobcorp-remake-rs/.venv-unitypy "uv pip install UnityPy"
row ~/limbus-auto/.pi/evidence/archive/2026-11-18 "tar -t 已核与活目录逐字重复"
echo
echo "== 需要仪式感的（git gc / 证据帧），默认不动 =="
row ~/lobcorp-remake-rs/.git       "git gc --prune=now 可回收约 95M"
row ~/limbus-auto/.pi/evidence     "frame-tap 帧 ~104M 可重录；先问用户"
echo
echo "== 第三档（不可再生，永不自动删）=="
row ~/y700-elden/backup            "原厂 dump，先云盘兜底"
echo
if [ $LIST -eq 1 ]; then
  echo "== 将被删的顶层条目（--list，仍未删除）=="
  for p in ~/y700-elden/build ~/y700-elden/wt/reb-731 ~/y700-elden/out/stage-min \
           ~/y700-elden/out/r21-sbstop-pc1 ~/y700-elden/geekidos-linux \
           ~/lobcorp-remake-rs/target/debug/incremental ~/lobcorp-remake-rs/.venv-unitypy; do
    [ -e "$p" ] && echo "$p"
  done
fi
echo
echo "注意：本脚本只测量。真要执行请由 Main 逐项删除并每项后记录 df。"
