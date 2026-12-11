#!/usr/bin/env bash
# r13 发布收尾：等 npm 异步发布落地（tarball 200 + dist-tags.latest 到位），再补打 tag 并推两远端。
# 三态：0 全live+tag 已推 / 1 有未落地或 tag 失败 / 77 无 node。
set -uo pipefail
PKGS=(
  "pi-plugin-kit@0.5.0"
  "pi-agent-handoff@0.10.1"
  "pi-file-write-guard@0.4.2"
  "pi-session-integrity@0.5.5"
  "pi-mailbox@0.10.1"
  "pi-auto-unattended@3.2.1"
  "pi-reload-queue@0.1.5"
  "pi-wechat-gateway@0.8.3"
)
command -v node >/dev/null 2>&1 || { echo "SKIP 无 node"; exit 77; }
cd /home/xuqianhui/pi-plugins || exit 1

deadline=$(( $(date +%s) + 1500 ))
all=1
while :; do
  all=1
  for v in "${PKGS[@]}"; do
    p="${v%@*}"; ver="${v#*@}"
    code=$(timeout -k 5 40 curl -s -o /dev/null -w '%{http_code}' --noproxy '*' "https://registry.npmjs.org/$p/-/$p-$ver.tgz")
    latest=$(timeout -k 5 40 npm view "$p" dist-tags.latest 2>/dev/null)
    [ "$code" = 200 ] && [ "$latest" = "$ver" ] || all=0
  done
  [ "$all" = 1 ] && break
  [ "$(date +%s)" -ge "$deadline" ] && break
  sleep 30
done

echo "=== 最终读数 $(date -u +%H:%M:%SZ)"
fail=0
for v in "${PKGS[@]}"; do
  p="${v%@*}"; ver="${v#*@}"
  code=$(timeout -k 5 40 curl -s -o /dev/null -w '%{http_code}' --noproxy '*' "https://registry.npmjs.org/$p/-/$p-$ver.tgz")
  latest=$(timeout -k 5 40 npm view "$p" dist-tags.latest 2>/dev/null)
  if [ "$code" = 200 ] && [ "$latest" = "$ver" ]; then echo "LIVE $v"; else echo "DEAD $v tgz=$code latest=$latest"; fail=1; fi
done

# tag 打到发布提交（HEAD 必须就是 80129b0 那条发布批次提交）
head="$(git rev-parse --short HEAD)"
echo "=== HEAD=$head"
for v in "${PKGS[@]}"; do
  p="${v%@*}"; ver="${v#*@}"
  [ "$fail" = 1 ] && continue
  if git rev-parse -q --verify "refs/tags/$v" >/dev/null; then echo "TAG-EXISTS $v"; continue; fi
  timeout -k 5 30 git tag -a "$v" -m "$p $ver" && echo "TAG $v" || { echo "TAG-FAIL $v"; fail=1; }
done

if [ "$fail" = 0 ]; then
  timeout -k 10 180 git push origin --tags 2>&1 | tail -2 || fail=1
  timeout -k 10 180 git push ustc --tags 2>&1 | tail -2 || fail=1
fi
echo "SUMMARY fail=$fail"
[ "$fail" -eq 0 ] || exit 1
exit 0
