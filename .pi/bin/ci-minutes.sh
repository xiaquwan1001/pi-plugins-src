#!/usr/bin/env bash
# 读 GitHub Actions 分钟数的**真实账单**，按仓库可见性拆成「私有（占额度）/ 公开（免费）」两栏。
#
# 为什么要有它（2026-12-14）：私有仓 Actions 是按 job 计分钟的**共享池**（Pro 3000 min/月），
# 到顶后 job 直接不被启动（annotation：recent account payments have failed…），而公开仓 100% 免费。
# 判断「这个仓该不该搬去公开镜像」只看这一个数就够了 —— 但 `gh api` 的原始 JSON 里**没有可见性**，
# 按仓库名猜会算错（netease-mini-player / pi-hub / Median 都是公开仓，看着像私有）。本脚本逐个仓查
# visibility（结果缓存到 `~/.cache/pi-ci-minutes/`，同一个仓一天只查一次）。
#
# 用法：
#   bash .pi/bin/ci-minutes.sh            # 当月
#   bash .pi/bin/ci-minutes.sh 2026 11    # 指定年月
#   bash .pi/bin/ci-minutes.sh --json     # 机读
# 退出码：0 正常；1 取数失败（gh 未登录/网络）或 `--check` 超阀值；2 用法错误。
#   `--check [百分比=80]`：私有额度占用 ≥ 阀值就 exit 1 —— 给将来的 cron/timer 一个可判的出口。
#
# 口径注：`unitType=Minutes` 的 quantity 相加；`discountAmount==grossAmount` 的行 net 为 0（含在额度内），
# 超过额度的行才有 netAmount>0 —— 所以「私有合计 > 3000」不等于已经扣钱，要看 net 与拒跑 annotation。
set -uo pipefail

OWNER="${PI_CI_OWNER:-xiaquwan1001}"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pi-ci-minutes"
JSON=0
CHECK=0
if [ "${1:-}" = "--json" ]; then JSON=1; shift; fi
if [ "${1:-}" = "--check" ]; then CHECK="${2:-80}"; shift; [ $# -gt 0 ] && shift; fi
YEAR="${1:-$(date -u +%Y)}"
MONTH="${2:-$(date -u +%-m)}"
case "$MONTH" in 1|2|3|4|5|6|7|8|9|10|11|12) ;; *) echo "月份不合法：$MONTH" >&2; exit 2 ;; esac

mkdir -p "$CACHE"
BILL="$CACHE/bill-$YEAR-$MONTH.json"
if [ ! -s "$BILL" ]; then
  timeout -k 10 120 gh api "/users/$OWNER/settings/billing/usage?year=$YEAR&month=$MONTH" > "$BILL" 2>"$CACHE/err" \
    || { echo "取账单失败：$(head -2 "$CACHE/err")" >&2; rm -f "$BILL"; exit 1; }
fi

vis() { # $1=repo → private|public|unknown（按天缓存）
  local r="$1" f="$CACHE/vis-$r" v
  if [ -s "$f" ] && [ "$(find "$f" -mtime -1 | wc -l)" = 1 ]; then cat "$f"; return; fi
  v="$(timeout -k 5 30 gh api "/repos/$OWNER/$r" --jq '.visibility' 2>/dev/null)"
  [ -n "$v" ] || v="unknown"
  printf '%s' "$v" > "$f"
  printf '%s' "$v"
}

python3 - "$BILL" "$YEAR" "$MONTH" "$JSON" "$OWNER" "$CHECK" <<'PY'
import collections, json, subprocess, sys, os
bill, year, month, as_json, owner = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5]
check = float(sys.argv[6] or 0)
cache = os.environ.get("PI_CI_CACHE", "")
items = json.load(open(bill))["usageItems"]
agg, net, uniq = collections.Counter(), 0.0, set()
for r in items:
    if r.get("unitType") != "Minutes":
        continue
    agg[r.get("repositoryName") or "-"] += r.get("quantity", 0)
    net += r.get("netAmount", 0) or 0
priv, pub, unknown = collections.Counter(), collections.Counter(), collections.Counter()
for name, mins in agg.items():
    vis = subprocess.run(["gh", "api", f"/repos/{owner}/{name}", "--jq", ".visibility"],
                         capture_output=True, text=True, timeout=40).stdout.strip() or "unknown"
    {"private": priv, "public": pub}.get(vis, unknown)[name] = mins
out = {
    "year": year, "month": month,
    "privateMinutes": round(sum(priv.values()), 1),
    "publicMinutes": round(sum(pub.values()), 1),
    "unknownMinutes": round(sum(unknown.values()), 1),
    "netAmount": round(net, 2),
    "private": dict(priv.most_common()), "public": dict(pub.most_common()), "unknown": dict(unknown.most_common()),
}
if as_json:
    print(json.dumps(out, ensure_ascii=False, indent=1))
    if check > 0 and out["privateMinutes"] >= 3000 * check / 100:
        sys.exit(1)
    sys.exit(0)
print(f"== {year}-{int(month):02d} GitHub Actions 分钟数（owner={owner}）")
print(f"私有（占 Pro 3000 min 共享池）：{out['privateMinutes']:8.1f} min   → 额度占用 {out['privateMinutes']/3000*100:5.1f}%")
for k, v in priv.most_common():
    print(f"      {v:8.1f}  {k}")
print(f"公开（免费，不计额度）      ：{out['publicMinutes']:8.1f} min")
for k, v in pub.most_common():
    print(f"      {v:8.1f}  {k}")
if unknown:
    print(f"可见性未知（gh 查不到，可能已删仓）：{out['unknownMinutes']:.1f} min  {dict(unknown)}")
print(f"netAmount 合计：${out['netAmount']:.2f}（>0 才是真扣钱；到顶但 spending limit=$0 时表现为 job 被拒而不是扣费）")
if check > 0:
    line = 3000 * check / 100
    if out["privateMinutes"] >= line:
        print(f"CHECK FAIL：私有 {out['privateMinutes']} min ≥ {check:g}% × 3000 = {line:g} min —— 该收口了（搬公开镜像 / 关掉 push 面 CI）")
        sys.exit(1)
    print(f"CHECK OK：私有 {out['privateMinutes']} min < {check:g}% × 3000 = {line:g} min")
PY
