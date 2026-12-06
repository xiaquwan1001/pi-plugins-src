# MONOREPO-NOTE: 多仓时代的发版脚本，已失效（各包现在是 ~/pi-plugins 单仓的 workspace）。
# 现行入口：bash .pi/plans/monorepo-20261206/release.sh [--dry-run|--publish] [--push-tags]
#!/usr/bin/env bash
# 发布 2026-12-06 这批已 bump 的包。
# 用法：bash publish.sh [--otp CODE]
#
# npm 账号要求 2FA。两条路：
#   1) 传 --otp <6 位码>（authenticator 当前码；同一窗口内可连续发几个）；
#   2) 在 keyring 里换一个「Granular token + Bypass 2FA」（npmjs.com → Access Tokens），
#      之后不带参数也能直接发。
#
# 关键：**不要**在每发一个之后轮询 registry（那会把 2FA 的宽限窗口耗掉）；
# 这里先连续发完，最后统一轮询可见性。
# `timeout --foreground` 必须保留：默认的 timeout 会 setpgid 成后台组，读 tty 会 SIGTTIN 停住。
set -uo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
OTP_ARGS=()
if [ "${1:-}" = "--otp" ] && [ -n "${2:-}" ]; then OTP_ARGS=(--otp "$2"); fi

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

visible() { [ "$(timeout -k 10 40 npm view "$1@$2" version 2>/dev/null | tail -1)" = "$2" ]; }

echo "== 阶段 1：连续 publish（不轮询）"
TODO=()
for row in "${PKGS[@]}"; do
  IFS='|' read -r dir pkg ver <<<"$row"
  if visible "$pkg" "$ver"; then echo "已在 registry：跳过 $pkg@$ver"; continue; fi
  LOG="/tmp/npm-publish-$pkg.log"
  printf '\n=== %s  %s@%s\n' "$dir" "$pkg" "$ver"
  if ! ( cd "$ROOT/$dir" && timeout --foreground -k 30 600 \
        npm-pub publish --access public "${OTP_ARGS[@]}" >"$LOG" 2>&1 ); then
    echo "!! publish 失败：$pkg@$ver（日志 $LOG）" >&2
    tail -6 "$LOG" >&2
    if grep -q EOTP "$LOG"; then
      echo "   → 需要 2FA：重跑时带 --otp <6位码>，或换 Bypass-2FA 的 granular token。" >&2
    fi
    continue
  fi
  echo "+ $pkg@$ver 已提交"
  TODO+=("$pkg|$ver")
done

if [ "${#TODO[@]}" -eq 0 ]; then echo "没有需要轮询的包。"; exit 0; fi

echo "== 阶段 2：轮询 registry 可见性（上限 10 分钟）"
fail=0
deadline=$((SECONDS + 600))
for row in "${TODO[@]}"; do
  IFS='|' read -r pkg ver <<<"$row"
  while :; do
    if visible "$pkg" "$ver"; then echo "✓ $pkg@$ver"; break; fi
    if [ $SECONDS -ge $deadline ]; then echo "!! 超时未见 $pkg@$ver" >&2; fail=$((fail+1)); break; fi
    sleep 10
  done
done
printf '\n未可见 %d 个。\n' "$fail"
exit $(( fail > 0 ? 1 : 0 ))
