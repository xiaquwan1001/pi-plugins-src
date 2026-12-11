#!/usr/bin/env bash
# 依赖边清链：撤掉「声明过退役包」的依赖方版本 → 退役包失去依赖边 → 才能再撤退役包本身。
# 判据与坑见 ~/.pi/agent/rules/publish-ci.md「能不能 unpublish 是注册表判的」。
#
# 本机实测（2026-12-08）：keyring 里那只 token 是 bypass-2FA granular，unpublish 一律
#   E403 "Granular access tokens that bypass two-factor authentication may not perform this action"
#   ⇒ 必须换成**不勾 bypass-2FA** 的 granular token（写进 NPM_TOKEN）或走 web 交互会话。OTP 单独给。
#
# 用法：
#   NPM_TOKEN=<non-bypass-token> OTP=123456 bash scripts/npm-retire-deps-chain.sh --dry-run
#   NPM_TOKEN=<non-bypass-token> OTP=123456 bash scripts/npm-retire-deps-chain.sh --apply
set -uo pipefail

DRY=1; [ "${1:-}" = "--apply" ] && DRY=0
: "${NPM_TOKEN:?需要不勾 bypass-2FA 的 granular token（web 建）}"
: "${OTP:?需要 6 位 OTP}"

# 顺序 = 先断边、后撤包（每步都复核注册表，失败即停，不猜）
STEPS=(
  "pi-hub-server@0.4.1"   # -> pi-session-lock
  "pi-hub-server@0.4.2"   # -> pi-session-lock
  "pi-hub-server@0.8.0"   # -> pi-session-lock
  "pi-session-lock"       # 依赖边清空后才允许（周下载 >=300 时只能靠自身 72h 窗口）
  "pi-session-follow"     # 唯一依赖方是 pi-session-lock，随其消失而失去依赖边
)

dependents() { # 扫我们自己的包，列出仍声明 $1 的 包@版本
  python3 - "$1" <<'PY'
import json,urllib.request,sys
target=sys.argv[1]
owned=["pi-hub-server","pi-auto-unattended","pi-wechat-gateway","pi-mailbox","pi-web-search-local",
       "pi-agent-handoff","pi-file-write-guard","pi-session-integrity","pi-plugin-kit",
       "mcp-stdio-server","pi-context-readout","pi-undo-stack","pi-session-lock","pi-session-follow",
       "pi-loop-core","pi-sessions-index","pi-wechat-assistant-plus"]
hits=[]
for o in owned:
    try: d=json.load(urllib.request.urlopen(f"https://registry.npmjs.org/{o}?t={__import__('time').time()}",timeout=30))
    except Exception: continue
    for v,m in (d.get("versions") or {}).items():
        deps={**m.get("dependencies",{}),**m.get("optionalDependencies",{}),**m.get("peerDependencies",{})}
        if target in deps: hits.append(f"{o}@{v}")
print(" ".join(hits))
PY
}

exists() { # 包或版本是否还在注册表
  local spec="$1"
  curl -s --max-time 30 "https://registry.npmjs.org/${spec%@*}?t=$(date +%s%N)" \
    | python3 -c "
import json,sys
spec='''$spec'''
d=json.load(sys.stdin)
if '@' in spec:
    print('yes' if spec.split('@')[-1] in (d.get('versions') or {}) else 'no')
else:
    print('yes' if d.get('versions') else 'no')"
}

for spec in "${STEPS[@]}"; do
  pkg="${spec%@*}"
  if [ "$(exists "$spec")" = "no" ]; then echo "SKIP $spec 已不在注册表"; continue; fi
  if [ "$pkg" != "pi-hub-server" ]; then
    deps=$(dependents "$pkg")
    if [ -n "$deps" ]; then echo "BLOCK $spec 仍有依赖方: $deps -- 先撤依赖方版本"; exit 2; fi
  fi
  if [ $DRY = 1 ]; then echo "DRY  npm unpublish $spec"; continue; fi
  echo "== unpublish $spec"
  if ! timeout -k 20 180 npx --yes npm@latest unpublish "$spec" --otp="$OTP" --force; then
    echo "FAIL $spec -- 看报错是 policy(72h/300) 还是 token(bypass-2FA)"; exit 3
  fi
  sleep 5
  [ "$(exists "$spec")" = "no" ] && echo "OK $spec 已撤" || { echo "FAIL $spec 回显成功但注册表还在"; exit 4; }
done
echo "done: dry=$DRY"
