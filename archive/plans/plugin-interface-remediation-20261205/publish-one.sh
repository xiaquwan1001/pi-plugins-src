# MONOREPO-NOTE: 多仓时代的发版脚本，已失效（各包现在是 ~/pi-plugins 单仓的 workspace）。
# 现行入口：bash .pi/plans/monorepo-20261206/release.sh [--dry-run|--publish] [--push-tags]
#!/usr/bin/env bash
# publish-one.sh —— 单仓发版：CHANGELOG 定稿 → version bump（含 lock）→ 门禁 → commit → tag → push → npm publish
#
# 用法：bash publish-one.sh <repo-dir> <new-version> <commit-message>
#   例：bash publish-one.sh pi-mailbox 0.3.0 "fix(0.3.0): 信箱根单一真源 + 契约真源"
#
# 纪律：
#   - 所有外部命令套 timeout -k（无网络命令不套也行，但 push/publish 必须套）；
#   - 任一步失败即停（set -e），不自动回滚已 publish 的版本；
#   - 发布前必跑该仓自己的门禁（npm run validate/test），红就停；
#   - npm publish 只在 tag 与 push 都成功后才做（保证「仓上的 tag = 发出去的包」）。
set -euo pipefail

REPO="${1:?用法: publish-one.sh <repo> <ver> <msg>}"
VER="${2:?缺版本号}"
MSG="${3:?缺 commit message}"
DATE="$(date +%F)"

cd "$REPO"
PKG_NAME="$(node -e "console.log(require('./package.json').name)")"
OLD_VER="$(node -e "console.log(require('./package.json').version)")"

# 幂等：目标版本已在 registry ⇒ 直接跳过（batch 可安全重跑；npm 的可见延迟常有 3–8 分钟）
probe="$(timeout -k 5 15 curl -s -o /dev/null -w "%{http_code}" "https://registry.npmjs.org/$PKG_NAME/$VER" || echo 000)"
if [ "$probe" = "200" ]; then
  echo "== $PKG_NAME@$VER 已在 registry，跳过"
  exit 0
fi

echo "== $PKG_NAME: $OLD_VER → $VER"

# 1) 工作树必须只有本仓改动、且没有 staged 残留
git add -A

# 2) package.json + lock 里的版本
node -e '
const fs = require("fs");
const ver = process.argv[1];
for (const f of ["package.json", "package-lock.json"]) {
  if (!fs.existsSync(f)) continue;
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  if (f === "package.json") j.version = ver;
  else {
    if (j.version) j.version = ver;
    if (j.packages && j.packages[""] && j.packages[""].version) j.packages[""].version = ver;
  }
  fs.writeFileSync(f, JSON.stringify(j, null, f === "package.json" ? 2 : "\t") + "\n");
}
' "$VER"

# 3) CHANGELOG：Unreleased → 新版本标题；没有 Unreleased 就在头代表头后插一段
if ! grep -q '^## Unreleased' CHANGELOG.md; then
  echo "FAIL: CHANGELOG.md 里没有 '## Unreleased' 段 —— 先手工写好本版条目再来发版" >&2
  exit 1
fi
python3 - "$VER" "$DATE" <<'PY2'
import sys, re
ver, date = sys.argv[1], sys.argv[2]
p = "CHANGELOG.md"
s = open(p, encoding="utf-8").read()
s = re.sub(r'^## Unreleased.*$', f'## {ver} — {date}', s, count=1, flags=re.M)
open(p, "w", encoding="utf-8").write(s)
PY2
git add -A

# 4) 发布前门禁（红就停，不 publish）
if node -e 'process.exit(require("./package.json").scripts?.validate ? 0 : 1)'; then
  echo "-- validate"
  timeout -k 30 900 npm run --silent validate
elif node -e 'process.exit(require("./package.json").scripts?.check ? 0 : 1)'; then
  echo "-- check"
  timeout -k 30 900 npm run --silent check
else
  echo "-- test"
  timeout -k 30 900 npm test
fi

# 5) commit + tag + push（SSH remote，规则 14）
git commit -q -m "$MSG"
git tag -a "v$VER" -m "v$VER"

echo "-- push"
timeout -k 30 180 git push --quiet origin HEAD --follow-tags

# 6) 只有在 tag 已推上去之后才发布
# 凭据唯一真源 = keyring：直接 `npm publish` 会读到 ~/.npmrc 的 ${NPM_TOKEN} 模板而为空（实测 401/404），
# 必须走 npm-pub（调用时从 keyring 注入 NPM_TOKEN）。
echo "-- publish"
timeout -k 30 300 npm-pub publish --silent

# npm 11 的 publish 会异步处理（"being processed and may take a few minutes"），命令返回 0 ≠ 已在 registry 可见。
# 必须轮询 registry 确认：200 才算发布成功；否则 FAIL（别把「命令返回 0」当「发出去了」——2026-12-05 踩过）。
echo "-- verify on registry"
ok=0
for i in $(seq 1 150); do
  code=$(timeout -k 5 10 curl -s -o /dev/null -w "%{http_code}" "https://registry.npmjs.org/$(node -e "console.log(encodeURIComponent(require('./package.json').name).replace('%40','@'))")/$VER" || echo 000)
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 4
done
if [ "$ok" != 1 ]; then
  echo "FAIL: $PKG_NAME@$VER 在 registry 上查不到（HTTP $code）——publish 命令返回 0 但版本不可见" >&2
  exit 1
fi

echo "== done: $PKG_NAME@$VER（registry 已可见）"
