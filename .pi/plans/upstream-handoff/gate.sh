#!/usr/bin/env bash
# gate for upstream-handoff: 4 份 LANE 产物存在 + 必需小节 + 无对外写操作痕迹
# cwd 口径：cd 到仓根（proj-audit 的 gate-cwd 判据），产物按 $D 前缀引用。
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
D=${HERE#"$(cd "$HERE/../../.." && pwd)/"}   # 相对仓根的计划目录，如 .pi/plans/upstream-handoff
cd "$HERE/../../.." || exit 2
fail=0; ok(){ printf '  PASS %s\n' "$1"; }; no(){ printf '  FAIL %s\n' "$1"; fail=1; }

need_section() { # file section_regex label
  if grep -qE "$2" "$1" 2>/dev/null; then ok "$3"; else no "$3 (缺小节 /$2/)"; fi
}
need_lines() { # file min label
  local n; n=$(wc -l <"$1" 2>/dev/null || echo 0)
  if [ "$n" -ge "$2" ]; then ok "$3 ($n 行)"; else no "$3 ($n < $2 行)"; fi
}

for f in LANE-A.md LANE-B.md LANE-C1.md LANE-C2.md; do
  if [ -s "$D/$f" ]; then ok "$f 存在且非空"; else no "$f 缺失/空"; continue; fi
  need_lines "$D/$f" 25 "$f 内容量"
done

# A: wechat 上游提案
if [ -s "$D/LANE-A.md" ]; then
  need_section "$D/LANE-A.md" '上游画像|Upstream profile' 'A 上游画像'
  need_section "$D/LANE-A.md" 'issue 正文|Issue body|提案正文' 'A issue 正文'
  need_section "$D/LANE-A.md" '结论|判定|Recommendation' 'A 结论'
  grep -qE '(github\.com/)?shenjiecode/pi-wechat-assistant' "$D/LANE-A.md" && ok 'A 引用了上游仓库' || no 'A 未引用上游仓库 URL/格'
fi

# B: fabric 上游提案
if [ -s "$D/LANE-B.md" ]; then
  need_section "$D/LANE-B.md" '上游画像|Upstream profile' 'B 上游画像'
  need_section "$D/LANE-B.md" 'issue 正文|Issue body|提案正文' 'B issue 正文'
  need_section "$D/LANE-B.md" '结论|判定|Recommendation' 'B 结论'
  grep -qE 'github\.com/fabric-runtime/pi-fabric' "$D/LANE-B.md" && ok 'B 引用了上游仓库' || no 'B 未引用上游仓库 URL'
  grep -qE '#[0-9]+|issues/[0-9]+' "$D/LANE-B.md" && ok 'B 引用了具体 issue 号' || no 'B 未引用任何 issue 号（18 个 open issue 中应至少核对一次）'
fi

# C1: 双语介绍清单 —— 必须逐包成行
# 在售包 = 16（2026-12-08 实测：maintainer:xuqianhui total=16；pi-nightly 已 unpublish，
# pi-fabric-agent-echo / pi-fabric-hardening 已删，pi-reload-queue 从未发布）
if [ -s "$D/LANE-C1.md" ]; then
  n=$(grep -cE '^\|\s*`?pi-|^\|\s*`?mcp-stdio-server' "$D/LANE-C1.md")
  if [ "$n" -ge 16 ]; then ok "C1 覆盖 $n 行包记录 (>=16)"; else no "C1 包记录 $n 行 (<16)"; fi
  need_section "$D/LANE-C1.md" 'description|README|双语' 'C1 检查维度'
  need_section "$D/LANE-C1.md" '口径说明' 'C1 口径说明（为何 16 而非 19）'
fi

# C2: 干净发布清单
if [ -s "$D/LANE-C2.md" ]; then
  n=$(grep -cE '^\|\s*`?pi-|^\|\s*`?mcp-stdio-server' "$D/LANE-C2.md")
  if [ "$n" -ge 16 ]; then ok "C2 覆盖 $n 行包记录 (>=16)"; else no "C2 包记录 $n 行 (<16)"; fi
  need_section "$D/LANE-C2.md" '口径说明' 'C2 口径说明（为何 16 而非 19）'
  grep -qE '/home/|127\.0\.0\.1|192\.168|10\.[0-9]+\.[0-9]+\.[0-9]+|token|@[a-z0-9.-]+\.(com|cn|edu)' "$D/LANE-C2.md" && ok 'C2 列出了硬编码/敏感样例' || no 'C2 未列出任何硬编码/敏感样例'
fi

# 全局：不得出现已执行对外操作的证据。
# 注：`gh issue create` / `npm publish` 等文字出现在「待用户执行」的草案里是预期产物，
# 所以判据不是命令文本，而是执行成功的输出痕迹。
if grep -lE 'Created issue|Created pull request|Published [0-9]|\+ [a-z0-9-]+@[0-9]+\.[0-9]+\.[0-9]+|deprecat(ed|ing) [a-z0-9-]+@' "$D"/LANE-*.md >/dev/null 2>&1; then
  no '产物里出现对外写操作的执行结果痕迹'
else ok '无对外写操作执行痕迹（仅草案）'; fi

echo
[ "$fail" -eq 0 ] && echo "GATE: PASS" || echo "GATE: FAIL"
exit "$fail"
