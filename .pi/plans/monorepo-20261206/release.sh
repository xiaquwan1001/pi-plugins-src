#!/usr/bin/env bash
# monorepo 发布入口：按 workspace 逐包 publish + 打 <pkg>@<ver> tag。
# tag 判据：publish 成功即打（不等 registry）；registry 可见性只做事后 WARN 复核（npm 异步 202）。
#
#   bash .pi/plans/monorepo-20261206/release.sh --dry-run            # 只自检（默认）：看哪些包未发布、能打包、能打 tag
#   bash .pi/plans/monorepo-20261206/release.sh --dry-run pi-mailbox # 只看一个
#   bash .pi/plans/monorepo-20261206/release.sh --publish            # 真发（走 npm-pub：keyring 注入 NPM_TOKEN）
#   bash .pi/plans/monorepo-20261206/release.sh --publish --push-tags # 发完把 tag 推到 origin
#
# 纪律（与 AGENTS.md 一致）：
#   - 版本号由人改（本脚本不 bump、不猜 major/minor/patch）；
#   - 凭据唯一真源是 keyring：优先用 `npm-pub`（判活 `npm-pub whoami`），没有就退回 `npm`；
#   - 一切外部命令套 `timeout -k`；发布前必须工作区干净、在 main 上。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT" || exit 1

MODE="dry"; PUSH_TAGS=0; PKGS=()
for a in "$@"; do
  case "$a" in
    --publish) MODE="publish" ;;
    --dry-run) MODE="dry" ;;
    --push-tags) PUSH_TAGS=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    -*) echo "unknown arg: $a" >&2; exit 2 ;;
    *) PKGS+=("$a") ;;
  esac
done

# 顺序是语义：`pi-plugin-kit` 是其它包的叶子依赖，`mcp-stdio-server` 是两个 MCP server 的骨架 ⇒ 都排在消费者前，
# 发布日志里「底先上」才可读（npm 安装时并不看发布顺序，这是给人看的）。
ALL_PKGS=(pi-plugin-kit pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo pi-reload-queue pi-hub-status mcp-stdio-server web-search pi-wechat-gateway pi-session-spawn)
[ "${#PKGS[@]}" -eq 0 ] && PKGS=("${ALL_PKGS[@]}")

fail=0
note() { printf '%-4s %s\n' "$1" "$2"; }

# 前置闸门
# 干净树是 `--publish` 的硬线（发布物必须可指回一个 commit）；`--dry-run` 只是自检，多 lane 并行整改时树
# 本来就是脏的 ⇒ 允许显式 `MONOREPO_ALLOW_DIRTY=1` 跳过，但**打一行 WARN**：读数不再代表能指回某个 commit。
if [ -n "$(git status --porcelain)" ]; then
  if [ "$MODE" = "dry" ] && [ "${MONOREPO_ALLOW_DIRTY:-0}" = 1 ]; then
    note WARN "跳过干净闸门（MONOREPO_ALLOW_DIRTY=1, dry-run）：本读数不代表能指回某个 commit"
  else
    note FAIL "工作区不干净（先提交：发布物必须可指回一个 commit）"; git status --short | head -10; exit 1
  fi
fi
branch="$(git branch --show-current)"
[ "$branch" = "main" ] || { note FAIL "当前分支 $branch（发布只允许在 main）"; exit 1; }

if [ "$MODE" = "publish" ]; then
  # 只查 PATH 会漏：本机 ~/.local/bin 在某些非登录壳里不在 PATH（2026-12-13 实测 `npm whoami` 收到
  # 401 就是因为落到了 else 分支）。而且 `~/bin/npm-pub` 自己又 `exec npm-kr`（委托），所以光把
  # 绝对路径判到还不够 —— 必须把这两个目录补进 PATH，子进程里的委托才解得开。
  export PATH="$HOME/.local/bin:$HOME/bin:$PATH"
  find_pub() {
    local p
    for p in npm-pub "$HOME/.local/bin/npm-pub" "$HOME/bin/npm-pub"; do
      command -v "$p" >/dev/null 2>&1 && { command -v "$p"; return 0; }
    done
    return 1
  }
  find_kr() {
    local p
    for p in npm-kr "$HOME/.local/bin/npm-kr" "$HOME/bin/npm-kr"; do
      command -v "$p" >/dev/null 2>&1 && { command -v "$p"; return 0; }
    done
    return 1
  }
  if PUBBIN="$(find_pub)"; then
    if ! who="$(timeout -k 5 60 "$PUBBIN" whoami 2>&1 | tail -1)"; then
      note FAIL "npm-pub whoami 失败：$who"; exit 1
    fi
    note OK "npm 身份：$who（npm-pub/keyring）"
    PUB=("$PUBBIN" publish)
  elif KRBIN="$(find_kr)"; then
    # keyring 注入式的通用包装（keyring 条目 service=npm account=$USER）：`npm-pub` 退役后的本机入口。
    if ! who="$(timeout -k 5 90 "$KRBIN" npm whoami 2>&1 | tail -1)"; then
      note FAIL "npm-kr npm whoami 失败：$who（keyring 锁了/令牌过期？）"; exit 1
    fi
    note OK "npm 身份：$who（npm-kr/keyring）"
    PUB=("$KRBIN" npm publish)
  else
    if ! who="$(timeout -k 5 60 npm whoami 2>&1 | tail -1)"; then
      note FAIL "npm whoami 失败：$who"; exit 1
    fi
    note WARN "没有 npm-pub，退回 npm whoami=$who（2FA 需交互终端）"
    PUB=(npm publish)
  fi
fi

published=0; skipped=0; PUBLISHED=()
# tag 的规矩（2026-12-11 两次踩坑后定）：**发布成功即打 tag**，registry 可见性只做事后 WARN 复核。
# 原因：npm 异步发布常回 202（十几秒到几分钟才可见），旧逻辑「可见才打 tag」会静默吞掉 tag，只能手工补。
for d in "${PKGS[@]}"; do
  [ -f "$d/package.json" ] || { note FAIL "$d 不是包目录"; fail=1; continue; }
  name="$(node -p "require('./$d/package.json').name")"
  ver="$(node -p "require('./$d/package.json').version")"
  tag="$(node -p "const n=require('./$d/package.json').name; n.startsWith('@')? n+'' : n")@$ver"

  # 已发布就不重复发（幂等：重跑安全）
  if timeout -k 5 90 npm view "$name@$ver" version >/dev/null 2>&1; then
    note SKIP "$name@$ver 已在 registry"; skipped=$((skipped+1))
    # 已发布不代表 tag 在（旧版会吞 tag）⇒ 幂等补打；tag 已存在但不在 HEAD 说明版本号复用了，报 WARN。
    # 只在 --publish 下打 tag（dry-run 只自检，不许有写操作）。
    if [ "$MODE" = "publish" ]; then
      if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
        [ "$(git rev-parse "$tag^{commit}")" = "$(git rev-parse HEAD)" ] \
          || note WARN "tag $tag 已存在但不在 HEAD（版本号复用？）"
      else
        # 补打按 HEAD：发布批次里 HEAD 就是升版提交；手动补历史版本请用 `git tag -a <tag> <commit>`。
        git tag -a "$tag" -m "$name $ver" && note OK "补 tag $tag → $(git rev-parse --short HEAD)（幂等）" \
          || note WARN "补 tag $tag 失败"
      fi
    fi
    continue
  fi

  if ! timeout -k 5 300 npm pack --dry-run -w "$d" >/tmp/rel-$d.log 2>&1; then
    note FAIL "$name pack --dry-run 失败（log /tmp/rel-$d.log）"; fail=1; continue
  fi
  files="$(grep -oE 'total files: [0-9]+' /tmp/rel-$d.log | tail -1)"

  if [ "$MODE" = "dry" ]; then
    note DRY "$name@$ver 可发布（$files）→ 会打 tag $tag"
    continue
  fi

  if timeout -k 5 600 "${PUB[@]}" -w "$d" >/tmp/rel-$d.log 2>&1; then
    note OK "published $name@$ver（$files）"
    published=$((published+1)); PUBLISHED+=("$tag|$name@$ver")
    # 不等 registry：publish 返回成功（含异步 202）就打 tag。
    git tag -a "$tag" -m "$name $ver" 2>/dev/null && note OK "tag $tag → $(git rev-parse --short HEAD)" \
      || note WARN "tag $tag 已存在"
  else
    note FAIL "publish $name@$ver 失败：$(tail -3 /tmp/rel-$d.log | tr '\n' ' ')"; fail=1; continue
  fi
done

# registry 可见性复核：只出 WARN（异步发布要几十秒到几分钟），**不**回滚 tag、不改 exit code。
if [ "$MODE" = "publish" ] && [ "${#PUBLISHED[@]}" -gt 0 ]; then
  for e in "${PUBLISHED[@]}"; do
    nv="${e#*|}"; vis=0
    for i in $(seq 1 20); do
      timeout -k 5 60 npm view "$nv" version >/dev/null 2>&1 && { vis=1; break; }
      sleep 3
    done
    [ "$vis" = 1 ] && note OK "registry LIVE $nv" \
      || note WARN "$nv 还没在 registry 可见（异步发布常见；稍后核：npm view $nv version）"
  done
fi

if [ "$MODE" = "publish" ] && [ "$PUSH_TAGS" = 1 ]; then
  timeout -k 5 180 git push origin --tags && note OK "tags pushed" || { note FAIL "push tags 失败"; fail=1; }
fi

printf '\nSUMMARY mode=%s published=%s skipped=%s fail=%s\n' "$MODE" "$published" "$skipped" "$fail"
[ "$fail" -eq 0 ] || exit 1
[ "$MODE" = "publish" ] && [ "$published" -eq 0 ] && exit 77   # 全 SKIP：诚实三态
exit 0
