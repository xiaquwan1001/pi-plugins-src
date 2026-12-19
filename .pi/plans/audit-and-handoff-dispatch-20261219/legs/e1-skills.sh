#!/usr/bin/env bash
# e1-skills —— SKILLS-INDEX 重生成一致 + 本地技能描述 ≤120 + 摘除 project-rules 死装包
set -u
A="$HOME/.pi/agent"
bad() { echo "FAIL E1: $1"; exit 1; }
[ -f "$A/settings.json.bak-20261219" ] || bad '缺 settings.json.bak-20261219'
[ -f "$A/SKILLS-INDEX.md.bak-20261219" ] || bad '缺 SKILLS-INDEX.md.bak-20261219'
python3 - <<'PY' || bad 'settings.json 非合法 JSON'
import json,os
json.load(open(os.path.expanduser('~/.pi/agent/settings.json')))
PY
grep -q 'pi-project-rules' "$A/settings.json" && bad 'settings.json 仍装 pi-project-rules'
grep -q '第三方包\|豁免' "$A/bin/skills-index" || bad 'skills-index 生成器未注明第三方包豁免'
tmp=$(mktemp)
"$A/bin/skills-index" -o "$tmp" >/dev/null 2>&1 || { rm -f "$tmp"; bad 'skills-index 生成失败'; }
if ! diff -q <(grep -v '生成时间' "$tmp") <(grep -v '生成时间' "$A/SKILLS-INDEX.md") >/dev/null; then
  rm -f "$tmp"; bad 'SKILLS-INDEX.md 与 skills-index 重生成结果不一致'
fi
rm -f "$tmp"
python3 - <<'PY' || bad '本地技能 description 超过 120 字符'
import glob,re,os,sys
rows=[]
for f in glob.glob(os.path.expanduser('~/.pi/agent/skills/**/SKILL.md'), recursive=True):
  t=open(f,errors='ignore').read()
  m=re.search(r'^---\n(.*?)\n---',t,re.S)
  if not m: continue
  dm=re.search(r'^description:\s*(.+)$',m.group(1),re.M)
  if dm and len(dm.group(1).strip().strip('"\'')) > 120:
    rows.append((f,len(dm.group(1).strip())))
if rows:
  print(rows[:5]); sys.exit(1)
PY
echo "PASS E1: 技能索引一致、本地描述 ≤120、project-rules 已摘除"
