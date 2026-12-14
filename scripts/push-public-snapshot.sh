#!/usr/bin/env bash
# 把当前 HEAD 导出成**公开快照**并推到公开仓 `xiaquwan1001/pi-plugins-src`（免费 CI 的落点）。
#
# 为什么要有这个脚本（2026-12-14）：私有仓的 Actions 额度是**按 job 计分钟**的共享池（Pro 3000 min/月），
# pi-plugins 一个仓就吃掉 93%（实测 12 月 2805/2984 min），额度到顶后 **job 直接被拒**
# （annotation 原文：The job was not started because recent account payments have failed or your
# spending limit needs to be increased）。公开仓的 Actions **100% 免费**（同一账单里 6263 min、
# discountAmount == grossAmount、net $0），且实测在私有仓被拒之后公开仓仍 17/17 job 全绿。
# ⇒ 日常验证面搬到公开镜像跑，私有仓只留「只能在私有检出跑」的内部计划门。
#
# 口径（与 `scripts/export-public-snapshot.sh` 同源，不重写第二份规则）：
#   - 脱敏/扫描全部由导出脚本负责，它自带**出口闸门**（prepublish-scan + LICENSE 署名 + README 重生成），
#     失败即 exit 1，本脚本直接终止 —— 本脚本**不**在它之外再加一套模式串。
#   - **必须是 fast-forward 提交链**（2026-12-14 实测）：GitHub 对「新 head 不是分支原 head 后代」的
#     force-push **不建 workflow run**（root commit / parent=fixed-base 两种形状实测 0 条 run，
#     而普通 fast-forward 提交 17/17 job 立即起跑）。所以快照提交一律接在远端 main 之上，
#     提交信息固定成 `snapshot: <私有仓 sha>` —— 历史里只有「每次发布的源码树」，没有私有仓的提交信息。
#   - **幂等**：本地快照树与远端 main 的树相同 ⇒ 不提交、不推送（避免制造只改时间戳的空 run）。
#
# 用法：
#   bash scripts/push-public-snapshot.sh            # 导出当前 HEAD 并推
#   bash scripts/push-public-snapshot.sh --dry-run  # 只导出与自检，不推
# 环境变量：
#   PI_SNAPSHOT_REMOTE  默认 git@github.com:xiaquwan1001/pi-plugins-src.git（SSH，不用 HTTPS：见规则 14）
#   PI_SNAPSHOT_BRANCH  默认 main
#
# 退出码：0 = 已推 / 已是同步态；1 = 导出或扫描失败、推送失败；2 = 用法错误。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE="${PI_SNAPSHOT_REMOTE:-git@github.com:xiaquwan1001/pi-plugins-src.git}"
BRANCH="${PI_SNAPSHOT_BRANCH:-main}"
SNAP_ID_NAME="Qianhui Xu"
SNAP_ID_MAIL="xiaqinghuan@mail.ustc.edu.cn"

DRY=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$a" >&2; exit 2 ;;
  esac
done

HEAD_SHA="$(git -C "$ROOT" rev-parse --short HEAD)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-pub-snap-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
OUT="$WORK/snap"

echo "== 1/3 导出快照（出口闸门在导出脚本里：扫描 / LICENSE / README）"
if ! bash "$ROOT/scripts/export-public-snapshot.sh" "$OUT"; then
  echo "FAIL：导出或扫描失败，未推送（公开面没有被污染）" >&2
  exit 1
fi

echo "== 2/3 幂等检查（本地快照树 vs 远端 $BRANCH 的树）"
CLONE="$WORK/remote"
if timeout -k 10 120 git ls-remote --exit-code "$REMOTE" "refs/heads/$BRANCH" >/dev/null 2>&1; then
  if ! timeout -k 10 240 git clone -q --depth 1 --branch "$BRANCH" "$REMOTE" "$CLONE"; then
    echo "FAIL：拉公开仓失败（$REMOTE $BRANCH）" >&2
    exit 1
  fi
  REMOTE_TREE="$(git -C "$CLONE" rev-parse 'HEAD^{tree}')"
  LOCAL_TREE="$(
    cd "$OUT" && git init -q -b "$BRANCH" . && git add -A \
      && git -c user.name="$SNAP_ID_NAME" -c user.email="$SNAP_ID_MAIL" commit -q -m "tree-only" \
      && git rev-parse 'HEAD^{tree}'
  )"
  if [ "$REMOTE_TREE" = "$LOCAL_TREE" ]; then
    echo "SKIP：远端 $BRANCH 已是同一棵树（tree=$LOCAL_TREE）—— 无内容变化，不推送（也就不会白起一条 CI）"
    exit 0
  fi
else
  echo "（远端还没有 $BRANCH：这次是首次发布，会建一个初始提交）"
  git clone -q "$REMOTE" "$CLONE" 2>/dev/null || { mkdir -p "$CLONE" && git -C "$CLONE" init -q -b "$BRANCH"; }
fi

if [ "$DRY" = 1 ]; then
  echo "DRY：跳过推送（HEAD=$HEAD_SHA）"
  exit 0
fi

echo "== 3/3 提交并推到公开仓（fast-forward，只追加一个 snapshot 提交）"
# 工作树整体替换成快照（保留 .git）：公开仓的每个 commit 都是「某次发布时的完整源码」
find "$CLONE" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} + 2>/dev/null
cp -a "$OUT"/. "$CLONE"/
cd "$CLONE" || exit 1
git add -A
if git diff --cached --quiet; then
  echo "SKIP：暂存区无变化（与远端树相同）"
  exit 0
fi
git -c user.name="$SNAP_ID_NAME" -c user.email="$SNAP_ID_MAIL" commit -q -m "snapshot: $HEAD_SHA"
if ! timeout -k 10 300 git push -q "$REMOTE" "HEAD:refs/heads/$BRANCH"; then
  echo "FAIL：公开仓推送失败（公开仓未更新，CI 面上还是上一版）" >&2
  exit 1
fi
echo "OK：公开仓 $BRANCH 已更新（HEAD=$HEAD_SHA，$(git rev-parse --short HEAD)）；免费 CI 会在这次 push 上跑全量矩阵"
