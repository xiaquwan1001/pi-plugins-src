#!/usr/bin/env bash
# 别人的机器反向检查：干净容器里从 npm registry 装我们的 pi 插件包，验证「装得上 + 加载得了 + 依赖齐全 + bin 可执行」。
#
# 每个包在独立容器工作目录里跑四条判据：
#   ① npm 装成功：容器内 `npm i <pkg>@<ver> --legacy-peer-deps`（与 pi 的 npm 安装参数一致）
#   ② 加载：真 pi 资源加载器（DefaultResourceLoader + settings.json 的 `npm:<pkg>@<ver>` 源）
#      → errors 为空且 extensions>0；skills-only 包（pi-wechat-gateway）以 skills>0 计；
#      非插件库（pi-plugin-kit、mcp-stdio-server）以「可 import」代替，见 KIND=library 白名单
#   ③ 依赖齐全：pi 落盘的包内，package.json 每个 dependencies 都能 require.resolve
#   ④ bin 可执行：package.json 的 bin 目标文件存在且带执行位，且 node_modules/.bin 下有可执行软链
#
# 容器：node:22-bookworm-slim（Node 22 ≥ 引擎 22.19），`--network host` + 宿主 HTTP(S)_PROXY。
# 宿主包 pi-coding-agent 在容器内现装（`npm i -g @earendil-works/pi-coding-agent@<PI_VERSION>`），
# 只从 registry 取，不挂载宿主 install 目录。
#
# 用法：bash scripts/cleanroom/check-clean-install.sh [pkg...]
#   不带参数 = 全部 15 个包；带参数 = 只查这些 npm 名（如 pi-mailbox pi-plugin-kit）。
# 退出码：0 全 PASS / 1 有 FAIL / 2 环境不成立（缺 podman、容器网络不通、宿主包装不上）
# 环境变量：CLEANROOM_IMAGE、CLEANROOM_PROXY、PI_VERSION、PER_PKG_TIMEOUT、KEEP_CLEANROOM=1（保留容器排障）
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
EVID="$ROOT/.pi/evidence/cleanroom-20261214"
LOGDIR="$EVID/logs"
IMG="${CLEANROOM_IMAGE:-docker.io/library/node:22-bookworm-slim}"
PI_VERSION="${PI_VERSION:-1.10.0}"
NAME="${CLEANROOM_CONTAINER:-pi-cleanroom}"
# 代理从调用者环境继承（CLEANROOM_PROXY 优先）：不写死回环端口字面量（发布面扫描会把 127.0.0.1:<port> 判红）
PROXY="${CLEANROOM_PROXY:-${https_proxy:-${http_proxy:-}}}"
# 用户无关性：CLEANROOM_UID=1000 时用非 root、家目录在 /home/u 跑（证明包不依赖 root 或作者的家目录布局）
CLEANROOM_UID="${CLEANROOM_UID:-0}"
CLEANROOM_HOME="${CLEANROOM_HOME:-/tmp/u}"
NPM_CACHE="${CLEANROOM_NPM_CACHE:-}"
PER_PKG_TIMEOUT="${PER_PKG_TIMEOUT:-180}"

# 包名 版本 种类（plugin = pi.extensions；skills = 只有 pi.skills；library = 非插件库）
DEFAULT_PKGS="
pi-agent-handoff 0.11.0 plugin
pi-auto-unattended 3.4.1 plugin
pi-context-readout 0.1.8 plugin
pi-file-write-guard 0.4.4 plugin
pi-hub-status 0.1.1 plugin
pi-mailbox 0.10.5 plugin
pi-plugin-kit 0.6.1 library
pi-reload-queue 0.1.7 plugin
pi-session-integrity 0.6.1 plugin
pi-session-spawn 0.1.3 plugin
pi-undo-stack 0.1.6 plugin
pi-wechat-gateway 0.8.7 skills
pi-web-search-local 0.3.7 plugin
mcp-stdio-server 0.2.3 library
pi-plugins-ecosystem 0.1.1 plugin
"

die_env() { printf 'ENV %s\n' "$*" >&2; exit 2; }

want=("$@")
SELECTED=""
while read -r p v k; do
  [ -n "${p:-}" ] || continue
  if [ "${#want[@]}" -eq 0 ]; then
    SELECTED+="$p $v $k"$'\n'
    continue
  fi
  for w in "${want[@]}"; do
    if [ "$w" = "$p" ]; then SELECTED+="$p $v $k"$'\n'; fi
  done
done <<< "$DEFAULT_PKGS"
if [ "${#want[@]}" -gt 0 ]; then
  for w in "${want[@]}"; do
    printf '%s\n' "$SELECTED" | awk '{print $1}' | grep -qx -- "$w" \
      || { printf 'USAGE 不认识的包名 %s（见脚本顶部 DEFAULT_PKGS）\n' "$w" >&2; exit 1; }
  done
fi

command -v podman >/dev/null 2>&1 || die_env "缺 podman"
mkdir -p "$LOGDIR"
: > "$LOGDIR/_run.log"

TMP="$(mktemp -d)"
cleanup() {
  if [ "${KEEP_CLEANROOM:-0}" = 1 ]; then
    printf 'NOTE 保留容器 %s（KEEP_CLEANROOM=1）\n' "$NAME" >&2
  else
    podman rm -f "$NAME" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

cat > "$TMP/probe.mjs" <<'PROBE'
// 真 pi 资源加载器探针：settings.json 里的 npm: 源会触发真实 npm install。
const { DefaultResourceLoader } = await import(process.env.PIDIST);
const l = new DefaultResourceLoader({ cwd: process.env.PROBE_CWD || process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR });
await l.reload();
const res = l.getExtensions();
const exts = res.extensions ?? [];
console.log("EXTCOUNT", exts.length);
for (const e of exts) {
  const tools = [...(e.tools?.keys?.() ?? [])];
  const cmds = [...(e.commands?.keys?.() ?? [])];
  console.log("EXT", e.path, "tools=", tools.join(","), "cmds=", cmds.join(","));
}
console.log("ERRS", JSON.stringify(res.errors ?? []));
console.log("WARNS", JSON.stringify(res.warnings ?? []).slice(0, 800));
console.log("SKILLS", (l.getSkills().skills ?? []).length);
PROBE

cat > "$TMP/pkgcheck.sh" <<'PKGCHECK'
#!/usr/bin/env bash
# 容器内单包检查（由 check-clean-install.sh 注入）。每行判据：CRIT<n> ok|fail <detail>
set -uo pipefail
export npm_config_cache="${npm_config_cache:-/tmp/npmcache}"
PKG="${PKG:?}" VER="${VER:?}" KIND="${KIND:-plugin}"
D="${WORK_DIR:-/work}/$PKG"
rm -rf "$D"; mkdir -p "$D/app" "$D/agent"
oneline() { tr '\n' ' ' | tr -s ' ' | cut -c1-800; }

# ① npm 装得上
cd "$D/app" || exit 90
printf '{"name":"cleanroom-app","private":true}\n' > package.json
if npm i "$PKG@$VER" --no-audit --no-fund --legacy-peer-deps >npm.log 2>&1; then
  echo "CRIT1 ok npm i $PKG@$VER"
else
  echo "CRIT1 fail $(tail -6 npm.log | oneline)"
fi

# ② 加载：pi 资源加载器（顺带触发 pi 自己的 npm install 到 agent/npm）
printf '{"packages":["npm:%s@%s"]}\n' "$PKG" "$VER" > "$D/agent/settings.json"
PIDIST="$(npm root -g)/@earendil-works/pi-coding-agent/dist/core/resource-loader.js"
cd "$D" || exit 90
PI_CODING_AGENT_DIR="$D/agent" PIDIST="$PIDIST" node /probe.mjs >probe.out 2>probe.err
prc=$?
extcount=$(sed -n 's/^EXTCOUNT //p' probe.out | head -1)
errs=$(sed -n 's/^ERRS //p' probe.out | head -1)
skills=$(sed -n 's/^SKILLS //p' probe.out | head -1)
warns=$(sed -n 's/^WARNS //p' probe.out | head -1)
PKGDIR="$D/agent/npm/node_modules/$PKG"
case "$KIND" in
  library)
    if (cd "$D/agent/npm" && node --input-type=module -e "const m = await import('$PKG'); console.log('IMPORT_OK exports=' + Object.keys(m).length);" >import.out 2>&1); then
      echo "CRIT2 ok import $(oneline < "$D/agent/npm/import.out")"
    else
      echo "CRIT2 fail import: $( [ -f "$D/agent/npm/import.out" ] && oneline < "$D/agent/npm/import.out"; oneline < probe.err )"
    fi
    ;;
  skills)
    if [ "$prc" -eq 0 ] && [ "${errs:-x}" = "[]" ] && [ "${skills:-0}" -gt 0 ]; then
      echo "CRIT2 ok loader skills=$skills ext=${extcount:-0}"
    else
      echo "CRIT2 fail loader rc=$prc skills=${skills:-?} errs=${errs:-?} stderr=$(tail -3 probe.err | oneline)"
    fi
    ;;
  *)
    if [ "$prc" -eq 0 ] && [ "${errs:-x}" = "[]" ] && [ "${extcount:-0}" -gt 0 ]; then
      echo "CRIT2 ok loader ext=$extcount skills=${skills:-0} $(grep '^EXT ' probe.out | head -1 | oneline)"
    else
      echo "CRIT2 fail loader rc=$prc ext=${extcount:-0} skills=${skills:-0} errs=${errs:-?} stderr=$(tail -3 probe.err | oneline)"
    fi
    ;;
esac
[ "${warns:-}" = "[]" ] || echo "NOTE warns=${warns:-}"

# ③ 依赖齐全：pi 落盘副本里每个 dependencies 都能在包内 resolve
# 判定：exports 可解析 / package.json 可解析 / 最近 node_modules 里有目录（ESM-only 且无 exports 的包只能走最后一条）
if [ ! -d "$PKGDIR" ]; then
  echo "CRIT3 fail pi 落盘缺 $PKGDIR"
else
  depout=$(cd "$PKGDIR" && node -e '
const fs = require("fs"), path = require("path"), { createRequire } = require("module");
const deps = Object.keys(JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies || {});
const req = createRequire(path.resolve("package.json"));
const ok = (d) => {
  try { req.resolve(d); return true; } catch {}
  try { req.resolve(d + "/package.json"); return true; } catch {}
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "node_modules", d))) return true;
    if (path.dirname(dir) === dir) return false;
  }
};
const miss = deps.filter((d) => !ok(d));
console.log(JSON.stringify({ deps, miss }));')
  missing=$(printf '%s' "$depout" | sed -n 's/.*"miss":\[\(.*\)\].*/\1/p' | tr -d '"' | tr ',' ' ')
  if [ -n "${missing// /}" ]; then
    echo "CRIT3 fail 缺依赖:$missing"
  else
    echo "CRIT3 ok deps=$(printf '%s' "$depout" | sed -n 's/.*"deps":\[\(.*\)\],"miss".*/\1/p' | tr -d '"' | tr ',' ' ') (pi 落盘副本)"
  fi
fi

# ④ bin 可执行
bins=$(cd "$PKGDIR" 2>/dev/null && node -e 'const p=require("./package.json"); for (const [k,v] of Object.entries(p.bin||{})) console.log(k+"\t"+v)')
if [ -z "$bins" ]; then
  echo "CRIT4 ok 无 bin（不适用）"
else
  bad=""
  while IFS=$'\t' read -r bname bpath; do
    [ -n "${bname:-}" ] || continue
    if [ ! -f "$PKGDIR/$bpath" ]; then
      bad+=" ${bname}:文件缺($bpath)"
    elif [ ! -x "$PKGDIR/$bpath" ]; then
      bad+=" ${bname}:无执行位($bpath)"
    elif [ ! -x "$D/agent/npm/node_modules/.bin/$bname" ]; then
      bad+=" ${bname}:.bin 软链不可执行"
    fi
  done <<< "$bins"
  if [ -n "$bad" ]; then
    echo "CRIT4 fail$bad"
  else
    echo "CRIT4 ok $(printf '%s' "$bins" | tr '\t\n' ': ' ) "
  fi
fi
PKGCHECK

chmod +x "$TMP/pkgcheck.sh"

printf '== 启动干净容器 %s（image=%s, network=host, proxy=%s）\n' "$NAME" "$IMG" "$PROXY"
podman rm -f "$NAME" >/dev/null 2>&1 || true
USER_ARGS=()
if [ "$CLEANROOM_UID" != "0" ]; then
  USER_ARGS=(-u "$CLEANROOM_UID:$CLEANROOM_UID" -e "HOME=$CLEANROOM_HOME")
  NPM_CACHE="${NPM_CACHE:-/tmp/npmcache}"
  # 非 root 装不了全局前缀：装进家目录 prefix（普通用户的真实做法），并让所有 exec 都看到它
  GLOBAL_PREFIX="${CLEANROOM_PREFIX:-$CLEANROOM_HOME/.npm-global}"
fi
NPM_CACHE="${NPM_CACHE:-/npmcache}"
GLOBAL_PREFIX="${GLOBAL_PREFIX:-}"
EXEC_ENV=(-e npm_config_cache="$NPM_CACHE" -e "WORK_DIR=${CLEANROOM_WORKDIR:-/work}")
[ -n "$GLOBAL_PREFIX" ] && EXEC_ENV+=(-e npm_config_prefix="$GLOBAL_PREFIX" -e "PATH=$GLOBAL_PREFIX/bin:/usr/local/bin:/usr/bin:/bin")
if ! timeout -k 10 300 podman run -d --name "$NAME" --network host \
      "${USER_ARGS[@]}" \
      -e http_proxy="$PROXY" -e https_proxy="$PROXY" -e HTTP_PROXY="$PROXY" -e HTTPS_PROXY="$PROXY" \
      -e no_proxy=localhost,127.0.0.1 -e NO_PROXY=localhost,127.0.0.1 \
      "$IMG" sleep infinity >/dev/null 2>>"$LOGDIR/_run.log"; then
  die_env "容器起不来（$IMG 拉不下来？见 $LOGDIR/_run.log）"
fi
podman cp "$TMP/probe.mjs" "$NAME:/probe.mjs" || die_env "podman cp probe.mjs 失败"
podman cp "$TMP/pkgcheck.sh" "$NAME:/pkgcheck.sh" || die_env "podman cp pkgcheck.sh 失败"

first_pkg="$(printf '%s' "$SELECTED" | head -1 | awk '{print $1"@"$2}')"
printf '== 容器网络自检（npm view %s）\n' "$first_pkg"
if ! timeout -k 10 120 podman exec "${EXEC_ENV[@]}" "$NAME" npm view "$first_pkg" version >/dev/null 2>>"$LOGDIR/_run.log"; then
  die_env "容器内 npm registry 不可达（检查 --network host / proxy）"
fi

printf '== 容器内装宿主包 @earendil-works/pi-coding-agent@%s\n' "$PI_VERSION"
if ! timeout -k 15 600 podman exec "${EXEC_ENV[@]}" "$NAME" \
      npm i -g "@earendil-works/pi-coding-agent@$PI_VERSION" --no-audit --no-fund >>"$LOGDIR/_run.log" 2>&1; then
  die_env "宿主包装不上（npm i -g 失败，见 $LOGDIR/_run.log）"
fi

pass=0; fail=0; total=0
tsv="$EVID/results.tsv"
printf 'package\tversion\tkind\tstatus\tfailed\tcriterion2\tcriterion3\tseconds\n' > "$tsv"
printf '\n'
while read -r p v k; do
  [ -n "${p:-}" ] || continue
  total=$((total + 1))
  log="$LOGDIR/$p.log"
  t0=$SECONDS
  timeout -k 10 "$PER_PKG_TIMEOUT" podman exec "${EXEC_ENV[@]}" "$NAME" env PKG="$p" VER="$v" KIND="$k" bash /pkgcheck.sh >"$log" 2>&1
  rc=$?
  failed=""
  for i in 1 2 3 4; do
    if ! grep -q "^CRIT$i ok" "$log"; then failed+="$i"; fi
  done
  c2=$(grep -m1 '^CRIT2 ' "$log" | cut -c7-)
  c3=$(grep -m1 '^CRIT3 ' "$log" | cut -c7-)
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then failed="TIMEOUT"; fi
  if [ -z "$failed" ]; then
    pass=$((pass + 1))
    printf 'PASS %s@%s  [%s]  %s | %s\n' "$p" "$v" "$k" "$(grep -m1 '^CRIT2 ' "$log" | cut -c9-)" "$(grep -m1 '^CRIT4 ' "$log" | cut -c9-)"
    printf '%s\t%s\t%s\tPASS\t\t%s\t%s\t%d\n' "$p" "$v" "$k" "$c2" "$c3" "$((SECONDS - t0))" >> "$tsv"
  else
    fail=$((fail + 1))
    detail=$(grep -h '^CRIT[0-9] fail' "$log" | tr '\n' ' ' | cut -c1-400)
    [ -n "$detail" ] || detail="$(tail -3 "$log" | tr '\n' ' ' | cut -c1-300)"
    printf 'FAIL %s@%s  [%s]  判据 %s 失败: %s\n' "$p" "$v" "$k" "$failed" "$detail"
    printf '%s\t%s\t%s\tFAIL\t%s\t%s\t%s\t%d\n' "$p" "$v" "$k" "$failed" "$c2" "$c3" "$((SECONDS - t0))" >> "$tsv"
  fi
done <<< "$SELECTED"

printf '\nSUMMARY pass=%d fail=%d total=%d  (明细日志 %s, 表 %s)\n' "$pass" "$fail" "$total" "$LOGDIR" "$tsv"
[ "$fail" -eq 0 ] && exit 0
exit 1
