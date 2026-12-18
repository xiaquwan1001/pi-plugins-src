# MONOREPO-NOTE: 多仓时代的发版脚本，已失效（各包现在是 ~/pi-plugins 单仓的 workspace）。
# 现行入口：bash .pi/plans/monorepo-20261206/release.sh [--dry-run|--publish] [--push-tags]
#!/usr/bin/env bash
# 批量发版驱动（串行，失败即停）。每个仓走 publish-one.sh：
#   CHANGELOG 定稿 → version bump（含 lock）→ 仓内门禁 → commit → tag → push → npm-pub publish → registry 校验
#
# 用法：bash publish-batch.sh
# 纪律：pi-undo 不在本表（npm 上的 `pi-undo` 属第三方 richardanaya，我们无发布权限，待改名后单发）。
set -uo pipefail

SLUG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SLUG_DIR/../../.."   # ~/pi-plugins

declare -a JOBS=(
  "pi-session-lock|0.6.0|feat(0.6.0): 新增 CORE_API_VERSION 冻结面 + 信箱根与 pi-mailbox 同源解析"
  "pi-wechat-gateway|0.3.1|fix(0.3.1): 第三方协议依赖精确锁 2.4.10 + vendor 四符号启动探针（缺则 exit 4）"
  "pi-auto|0.11.2|fix(0.11.2): 状态根去掉 PI_AUTO_STATE_DIR 双义 + plan.json 版本拒写与未知键保留"
  "pi-agent-handoff|0.2.0|feat(0.2.0): auto 交接把补丁在位变成硬前置（handoffAutoReadiness）+ validate 接 patch --check"
  "pi-file-write-guard|0.3.2|fix(0.3.2): 截断判据改 fail-closed（readKindOf 抽为 src/readkind.ts）"
  "web-search|0.2.1|fix(0.2.1): keyring 负结果不再永久缓存（失败后可重查，无需 /reload）"
  "pi-sub-view|0.6.0|feat(0.6.0): 验收 gate 收进仓（npm run gate）+ 上游布局变化响亮报错"
  "pi-sessions-index|0.2.1|fix(0.2.1): sessidx --path 对项目会话拼错（CSV 增 root 列，缺失 22.7%→0）+ 目录来源三级解析"
  "pi-review-chain|0.1.1|fix(0.1.1): verdict 缺失或自相矛盾（ok 却带 p0/p1）即失败，两轮都拦"
)

for job in "${JOBS[@]}"; do
  IFS='|' read -r repo ver msg <<< "$job"
  echo "########## $repo -> $ver"
  timeout -k 60 1800 bash "$SLUG_DIR/publish-one.sh" "$repo" "$ver" "$msg" >"/tmp/publish-$repo.log" 2>&1
  rc=$?
  tail -3 "/tmp/publish-$repo.log"
  if [ "$rc" -ne 0 ]; then
    echo "FAILED: $repo (rc=$rc)；完整日志 /tmp/publish-$repo.log" >&2
    tail -20 "/tmp/publish-$repo.log" >&2
    exit "$rc"
  fi
done
echo "ALL DONE"
