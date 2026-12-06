# MONOREPO-NOTE: 多仓时代的发版脚本，已失效（各包现在是 ~/pi-plugins 单仓的 workspace）。
# 现行入口：bash .pi/plans/monorepo-20261206/release.sh [--dry-run|--publish] [--push-tags]
#!/usr/bin/env bash
# 发版收尾：publish.sh 全部成功之后跑本脚本。
#   1) 各仓打 annotated tag v<ver> 并 push（SSH）
#   2) registry.tsv 的 npm 版本 + 活跃版本改到新值，重建 README/sessions
# 用法：bash release-finish.sh [--dry-run]
set -uo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

PKGS=(
  "context-meter|pi-context-readout|0.1.4"
  "pi-auto|pi-auto-unattended|0.11.4"
  "pi-file-write-guard|pi-file-write-guard|0.3.3"
  "pi-mailbox|pi-mailbox|0.4.1"
  "pi-sessions-index|pi-sessions-index|0.2.2"
  "pi-undo|pi-undo-stack|0.1.3"
  "pi-wechat-gateway|pi-wechat-gateway|0.3.2"
  "web-search|pi-web-search-local|0.2.2"
)

fail=0
for row in "${PKGS[@]}"; do
  IFS='|' read -r dir pkg ver <<<"$row"
  if [ "$(timeout -k 10 60 npm view "$pkg@$ver" version 2>/dev/null | tail -1)" != "$ver" ]; then
    echo "!! registry 里没有 $pkg@$ver —— 先跑 publish.sh" >&2
    fail=$((fail+1)); continue
  fi
  if [ "$DRY" = "1" ]; then echo "[dry-run] tag $dir v$ver"; continue; fi
  if git -C "$ROOT/$dir" rev-parse -q --verify "refs/tags/v$ver" >/dev/null; then
    echo "tag 已存在：$dir v$ver（跳过创建）"
  else
    git -C "$ROOT/$dir" tag -a "v$ver" -m "release v$ver" || { fail=$((fail+1)); continue; }
  fi
  timeout -k 20 120 git -C "$ROOT/$dir" push origin "v$ver" || fail=$((fail+1))
done

[ "$fail" -gt 0 ] && { echo "有 $fail 个仓失败，registry 不改。" >&2; exit 1; }
[ "$DRY" = "1" ] && { echo "[dry-run] registry 不改"; exit 0; }

python3 - "$ROOT" <<'PY'
import re, sys, os
root = sys.argv[1]
p = os.path.join(root, "registry.tsv")
pkgs = {
  "pi-context-readout": "0.1.4",
  "pi-auto-unattended": "0.11.4",
  "pi-file-write-guard": "0.3.3",
  "pi-mailbox": "0.4.1",
  "pi-sessions-index": "0.2.2",
  "pi-undo-stack": "0.1.3",
  "pi-wechat-gateway": "0.3.2",
  "pi-web-search-local": "0.2.2",
}
s = open(p, encoding="utf-8").read()
lines = s.split("\n")
for i, line in enumerate(lines):
    if line.startswith("#") or not line.strip():
        continue
    cols = line.split("\t")
    if len(cols) < 8:
        continue
    # 第 6 列 install、第 7 列 status
    for pkg, ver in pkgs.items():
        cols[5] = re.sub(rf"(npm:{re.escape(pkg)}@)[0-9][^ ;)]*", rf"\g<1>{ver}", cols[5])
        if pkg in cols[5]:
            cols[6] = re.sub(r"((?:活跃|发布待审核)[^\t]*?)\d+\.\d+\.\d+", rf"\g<1>{ver}", cols[6])
    lines[i] = "\t".join(cols)
open(p, "w", encoding="utf-8").write("\n".join(lines))
print("registry.tsv 已更新")
PY

cd "$ROOT" && python3 build.py && python3 build.py --check
