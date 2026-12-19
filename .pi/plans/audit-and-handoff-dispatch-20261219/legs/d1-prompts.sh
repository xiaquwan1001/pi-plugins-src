#!/usr/bin/env bash
# d1-prompts —— ~/.pi/agent 提示词：矛盾/重复/过时项删除与改正（含备份存在）
set -u
A="$HOME/.pi/agent"
bad() { echo "FAIL D1: $1"; exit 1; }
for f in "$A/AGENTS.md.bak-20261219" "$A/rules/session-loop.md.bak-20261219" \
         "$A/agent-handoff.json.bak-20261219" "$A/state/auto/config.json.bak-20261219"; do
  [ -f "$f" ] || bad "缺备份 $f"
done
grep -qE '默认开|默认 on' "$A/AGENTS.md" "$A/rules/session-loop.md" && bad '仍有 auto_switch「默认开/默认 on」'
grep -q 'percent\|%' "$A/rules/session-loop.md" || true
grep -qE '35.*45.*60' "$A/rules/session-loop.md" || bad 'session-loop 缺 35/45/60 三档阈值'
grep -q '30% 出头' "$A/rules/session-loop.md" && bad '仍有「30% 出头」旧句'
grep -qE 'README\.md 第|第 102/204|第 50/204' "$A/rules/session-loop.md" && bad '仍有漂移行号引用'
grep -q '夜间提醒默认 23:30' "$A/rules/session-loop.md" && bad '仍有夜间提醒默认 23:30 旧句'
grep -q 'switchPolicy' "$A/rules/session-loop.md" "$A/agent-handoff.json" && bad '仍有废弃 switchPolicy'
grep -q 'ustcnet' "$A/AGENTS.md" && bad 'AGENTS 仍提不存在的 ustcnet'
grep -q 'deepseek 官网' "$A/rules/cross-project.md" && bad 'cross-project 仍提不存在的 deepseek 官网'
grep -q '优先 `npm unpublish`' "$A/rules/publish-ci.md" && bad 'publish-ci 仍先教 unpublish'
grep -q '~/pi-plugins/web-search 的' "$A/rules/subagents.md" && bad 'subagents 仍是过期 web-search 路径'
grep -q 'pi-web-search-local' "$A/rules/subagents.md" || bad 'subagents 缺现行 pi-web-search-local 路径'
grep -q 'defaultOn' "$A/state/auto/config.json" && bad 'state/auto/config.json 仍有 defaultOn 死键'
grep -q '（空号：' "$A/AGENTS.md" && bad 'AGENTS 空号仍带正文'
n=$(grep -o 'timeout -k' "$A/AGENTS.md" | wc -l); [ "$n" -le 1 ] || bad "timeout -k 重复 $n 处"
grep -q '能自决' "$A/AGENTS.md" && bad '「能自决」重复未删（规则 23 应删）'
grep -q '交接只由插件到线提醒触发' "$A/AGENTS.md" && bad '规则 23 绝对化句未改/未删'
echo "PASS D1: 提示词矛盾/重复/过时项已按唯一 owner 清理且备份存在"
