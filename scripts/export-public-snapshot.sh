#!/usr/bin/env bash
# 把 HEAD 导出一份「可公开的干净快照」——无 git 历史、无本机路径、无内部计划/会话/归档。
#
# 用法：bash scripts/export-public-snapshot.sh <输出目录>
# 为什么不用 filter-repo 重写历史：全历史 315 commit 里 48 个碰过内部计划目录、459 条已删路径
# 仍在历史里，重写会改掉全部 hash 与 tag，且 CI 直接跑 `.pi/plans/*/gate.sh`（含 $HOME 路径）。
# 快照法只暴露「当前要公开的源码」，一次单 commit，风险面与工作量都小一个数量级。
#
# 脱敏与判据**同源**：通用化替换表与扫描规则都在 `scripts/private-patterns.mjs`（本机私有字面量在
# 未跟踪的 `scripts/private-patterns.local.mjs`）。本脚本自身只保留通用调用，不写第二套模式串。
#
# 出口：脚本最后一步是**扫描闸门**——整树过 prepublish-scan（同一份规则表），命中即 exit 1。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCANNER="$ROOT/scripts/prepublish-scan.mjs"
OUT="${1:-}"
[ -n "$OUT" ] || { echo "用法: $0 <输出目录>" >&2; exit 2; }
OUT="$(mkdir -p "$(dirname "$OUT")" && cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
[ ! -e "$OUT" ] || { echo "输出目录已存在：$OUT" >&2; exit 2; }

PKGS="pi-agent-handoff pi-auto pi-file-write-guard pi-mailbox pi-plugin-kit pi-reload-queue pi-hub-status pi-session-integrity pi-peer-agent pi-undo pi-wechat-gateway context-meter web-search mcp-stdio-server pi-plugins-ecosystem"

echo "== 1/5 导出 HEAD（无历史）"
mkdir -p "$OUT"
git -C "$ROOT" archive HEAD | tar -x -C "$OUT"

echo "== 2/5 剔除本机专用件（计划/会话库/归档/生成器/注册表/入口脚本/持有本机模式串的工具）"
rm -rf "$OUT"/{.pi,archive,__pycache__,sessions.md,.no-backlinks,.githooks,bin,build.py,registry.tsv,node_modules}
rm -f "$OUT"/scripts/export-public-snapshot.sh "$OUT"/scripts/npm-retire-deps-chain.sh \
      "$OUT"/scripts/push-public-snapshot.sh

echo "== 3/5 通用化引用（规则模块的替换表：家目录 / 缓存 / work 检出 / 外部项目目录）"
node "$ROOT/scripts/private-patterns.mjs" --generalize-dir "$OUT" || { echo "FAIL：通用化失败" >&2; exit 1; }

echo "== 4/5 CI 去掉跑内部计划的 step（按 run: 内容删，连同相邻 - name: 与注释）"
python3 - "$OUT/.github/workflows/ci.yml" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
if p.exists():
    out = []
    for ln in p.read_text().split("\n"):
        if re.match(r"\s*run:\s*bash \.pi/plans/", ln):
            # 连同紧跟其上的注释 / `- name:`（以及 name 之上的注释）一起删，不碰相邻保留步骤的注释
            while out and re.match(r"\s*#", out[-1]):
                out.pop()
            if out and re.match(r"\s*- name:", out[-1]):
                out.pop()
                while out and re.match(r"\s*#", out[-1]):
                    out.pop()
            continue
        out.append(ln)
    p.write_text("\n".join(out))
PY

echo "== 4b/5 公开仓把「私有仓省额度」的那几道 if 拆掉（公开侧免费，必须跑全量）"
python3 - "$OUT/.github/workflows/ci.yml" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
if p.exists():
    src = p.read_text()
    # ① packages：私有形态 = 改动面 AND dispatch；公开形态 = 只看改动面
    before = "needs.changed.outputs.any == 'true' && github.event_name == 'workflow_dispatch'"
    after = "needs.changed.outputs.any == 'true'"
    if before in src:
        src = src.replace(before, after)
    elif after not in src:
        sys.exit("FAIL: 公开 ci.yml 里既没有私有形态的 packages.if 也没有公开形态的 if —— 判据漂了，先对齐 export 再发")
    # ② changed：私有形态 = 只在 dispatch 时算变更面；公开形态 = 无条件（push 的矩阵靠它）
    bare = "    if: ${{ github.event_name == 'workflow_dispatch' }}\n"
    if bare in src:
        src = src.replace(bare, "")
    lines = src.split("\n")
    # ③ 收口断言：公开面不许再有任何 dispatch 条件（on: 里的 workflow_dispatch: 是触发器，不是 if）
    bad = [ln for ln in lines if ln.strip().startswith("if:") and "event_name == 'workflow_dispatch'" in ln]
    if bad:
        sys.exit("FAIL: 公开 ci.yml 还残留 dispatch 条件：" + " | ".join(bad))
    p.write_text("\n".join(lines))
PY

echo "== 4c/5 公开仓把私有仓关掉的 push/PR 触发恢复回来（公开侧免费，日常验证面靠它）"
# 私有仓 2026-12-14 起 `on:` 只剩 workflow_dispatch（额度到顶，自动跑只会出红叉）。公开快照必须仍是
# push/PR 触发，否则「公开镜像 = 日常验证面」整条路断掉（推上去没有任何 CI 跑）。
python3 - "$OUT/.github/workflows/ci.yml" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
if not p.exists():
    sys.exit(0)
src = p.read_text()
marker = "  workflow_dispatch:  # 【export-4c:私有 on 块】"
public_on = """  push:
    branches: ['**']
    tags-ignore: ['**']
    paths-ignore:
      - '.pi/**'
      - 'docs/**'
      - 'sessions.md'
      - 'registry.tsv'
  pull_request:
    paths-ignore:
      - '.pi/**'
      - 'docs/**'
      - 'sessions.md'
      - 'registry.tsv'
  workflow_dispatch:"""
if marker in src:
    # 连同「私有仓省额度」那段注释一起换成公开口径（公开面不该看到私有额度叙事）。
    out, skipping = [], False
    for line in src.split("\n"):
        if line.startswith("  # 【私有仓省额度】"):
            skipping = True
            out.append(public_on)
            continue
        if skipping:
            if line.strip() == marker.strip():
                skipping = False
            continue
        out.append(line)
    src = "\n".join(out)
elif "  push:" not in src:
    sys.exit("FAIL: 公开 ci.yml 既没有【export-4c】标记块也没有 on.push —— 判据漂了，先对齐 export 再发")
# 收口：公开面必须同时有 push 与 pull_request 触发（只恢复一半 = 静默少跑一半）
for need in ("  push:", "  pull_request:", "  workflow_dispatch:"):
    if need not in src:
        sys.exit(f"FAIL: 公开 ci.yml 缺 {need.strip()} 触发")
p.write_text(src)
PY

echo "== 5/5 生成公开 README（不沿用本机生成的 README）"
REG_GENERIC="$(mktemp "${TMPDIR:-/tmp}/snapshot-registry-XXXXXX")"
trap 'rm -f "$REG_GENERIC"' EXIT
node "$ROOT/scripts/private-patterns.mjs" --generalize-file "$ROOT/registry.tsv" --out "$REG_GENERIC" \
  || { echo "FAIL：registry 通用化失败" >&2; exit 1; }
python3 - "$REG_GENERIC" "$PKGS" > "$OUT/README.public" <<'PYEOF'
import json
import os
import re
import sys

# 行按「第 3 列物理路径的 basename」索引：PKGS 是目录名，而 registry 第 1 列是插件/包名
# （pi-undo-stack 在 pi-undo/、pi-context-readout 在 context-meter/、pi-web-search-local 在 web-search/），
# 按第 1 列查表会漏掉这三行（曾经生成过三个空单元格）。
rows = {}
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("#") or not line.strip():
        continue
    c = line.rstrip("\n").split("\t")
    if len(c) < 8:
        continue
    name, path, summary = c[0], c[2], c[7]
    rows[path.rstrip("/").split("/")[-1]] = (name, summary)

def one_liner(summary: str) -> str:
    s = summary.replace("**", "")
    # 先取第一个句子；句子太长就在最近的分句标点处截断，不切半个词。
    s = re.split(r"(?<=[。！？])", s)[0].strip()
    if len(s) > 120:
        cut = max(s.rfind("；", 0, 120), s.rfind("，", 0, 120), s.rfind("、", 0, 120))
        s = s[: cut if cut > 40 else 120].rstrip("，；、") + "…"
    return s

print("# pi-plugins")
print()
print("自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。")
print("本仓是**干净快照**：不含本机计划、会话库与生成器；权威开发仓保持私有。")
print()
# 生态全貌：数据取随包发布的 catalog.json（本仓内的真源，不在这里抄第二份版本/清单）
try:
    catalog = json.load(open("pi-plugins-ecosystem/catalog.json", encoding="utf-8"))
except OSError:
    catalog = {"packages": []}
entry = catalog.get("entryPackage") or "pi-plugins-ecosystem"
print(f"## 生态全貌：先装 `{entry}`")
print()
print(f"本仓一共 **{len(catalog.get('packages', []))} 个独立 npm 包**。只装了其中一两个时，装这一个就能看见全貌：")
print()
print("```bash")
print(f"pi install npm:{entry}")
print(f"pi-ecosystem list     # 全部包：版本 / 分层 / 装没装 / 一句话")
print(f"pi-ecosystem status   # 本机装了哪些、还缺哪些（会话内 = /ecosystem）")
print(f"pi-ecosystem add --tier core --run   # 补齐核心包；--run 才真的装")
print("```")
print()
tier_titles = {"core": "核心（无外部服务依赖，装完即用）", "optional": "可选（要先有外部服务）", "lib": "依赖库（不要手装，随消费包带下来）"}
for tier in ("core", "optional", "lib"):
    members = [p for p in catalog.get("packages", []) if p.get("tier") == tier]
    if not members:
        continue
    print(f"- **{tier_titles[tier]}**：" + "、".join(f"`{p['npm']}`" for p in members))
print()
print("为什么不是「一个元包装全家」：pi 会安装包的 `dependencies`，但**不会加载**依赖包自己的 extensions/skills；"
      "要加载只能把 `node_modules/<包>/...` 逐条手写进 `pi` manifest，且与单独安装同一个包并存时会双载。"
      "所以入口做成「目录 + 安装器」，每个包保持独立发版。")
print()
print("## 全部包")
print()
print("| 目录 | npm 包 | 一句话 |")
print("|---|---|---|")
for d in sys.argv[2].split():
    registry_name, summary = rows.get(d, (d, ""))
    # npm 列取 package.json 的 name（registry 第 1 列是插件名：pi-auto 的包叫 pi-auto-unattended）
    try:
        manifest = json.load(open(os.path.join(d, "package.json"), encoding="utf-8"))
        npm_name = manifest.get("name") or registry_name
    except OSError:
        npm_name = registry_name
    print(f"| `{d}` | `{npm_name}` | {one_liner(summary)} |")
print()
print("装任意一个：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。")
print()
print("## 包的可移植性契约（别人机器上应该怎么表现）")
print()
print("- **自包含**：tarball 里带全部运行代码；运行时依赖只有 `dependencies` 里声明过的 npm 包。"
      "宿主提供包（`@earendil-works/*`、`typebox`）只写 `peerDependencies`，绝不带副本（带副本会造出第二份类/注册表）。")
print("- **环境无关**：不硬编码作者路径；配置只从 `PI_CODING_AGENT_DIR`/`HOME`/项目 `.pi/` 与各包自己的环境变量读，"
      "缺省就走默认值。")
print("- **零配置**：装完即用，不需要写额外配置。需要外部服务的三个包（`pi-peer-agent`、`pi-hub-status` 要 pi-hub，"
      "`pi-wechat-gateway` 要微信登录 + systemd `--user`）在各自 README 顶部写明前置，缺前置时只给一条可执行提示、不崩。")
print("- **幂等发布**：同一份源码 `npm pack` 两次逐字节相同（tarball sha256 一致），拿到包的人行为一致。")
print("- **平台差异（如实写）**：Linux 专有读取只有两处 —— `/proc/<pid>/stat` 用于排除 pid 复用、`/proc/<pid>/fd` 用于"
      "找「以写方式打开着会话文件的进程」。非 Linux 上它们**降级**：pid 判活退回 `kill(pid, 0)`（证明不了 starttime，"
      "宁可不接管活进程），写 fd 检测返回空（不假装检测过）。")
print()
print("安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。")
PYEOF
# 生成器自己出错时 python 可能已经返回 0 并留下空文件（实际踩过：少一个右括号 ⇒ 0 字节 README）
[ -s "$OUT/README.public" ] || { echo "FAIL：README.public 为空（生成器出错）" >&2; exit 1; }
mv "$OUT/README.public" "$OUT/README.md"

echo "== 扫描闸门（与 prepublish-scan 同一份规则表；命中即失败）"
bad=0
cd "$OUT" || exit 1

# ① 整树内容扫描（文本 + package.json 结构 + 图片 strings；规则见 scripts/private-patterns.mjs）
if ! node "$SCANNER" --scan-dir "$OUT"; then
  bad=$((bad + 1))
fi

# ② 内部计划目录：导出后不得有任何**路径**残留（含 CI 里的引用）。
# `pi-agent-handoff/src/brief-compose.ts` 的 `BRIEF_POINTER_CANDIDATES` 刻意含裸 `.pi/plans`
# （产品识别的交接指针目录名，不是内部计划内容）⇒ 只放行这一行**声明本身**（故意不钉文件路径：
# 曾从 `pi-auto/src/policy/handoff-brief.ts` 迁到 handoff，钉路径的白名单就静默失效了），其余一律红。
PLAN_HITS="$(grep -rIn --exclude-dir=.git -E '\.pi/plans' . 2>/dev/null |
  grep -vE '^[^:]+:[0-9]+:[[:space:]]*export const BRIEF_POINTER_CANDIDATES[[:space:]]*=' || true)"
if [ -n "$PLAN_HITS" ]; then
  echo "FAIL：快照里仍有内部计划目录引用" >&2
  printf '%s\n' "$PLAN_HITS" | head -5 >&2
  bad=$((bad + 1))
fi

# ③ 本机 SSOT / 生成器不得进快照；README 必须是重新生成的公开版
for f in registry.tsv sessions.md build.py .pi/plans; do
  if [ -e "$f" ]; then echo "FAIL：$f 不该出现在快照里" >&2; bad=$((bad + 1)); fi
done
if [ ! -s README.md ] || ! grep -q '本仓是\*\*干净快照\*\*' README.md; then
  echo "FAIL：README.md 不是重新生成的公开版" >&2
  bad=$((bad + 1))
fi
if grep -qE '/home/[A-Za-z0-9._-]+' README.md; then
  echo "FAIL：README.md 仍含家目录绝对路径" >&2
  bad=$((bad + 1))
fi

# ④ LICENSE 署名只允许精确的一行形态（不再整文件白名单）
while IFS= read -r lic; do
  if ! sed -n '3p' "$lic" | grep -qE '^Copyright \(c\) 20[0-9][0-9] Qianhui Xu$'; then
    echo "FAIL：$lic 第 3 行不是规范署名：$(sed -n '3p' "$lic")" >&2
    bad=$((bad + 1))
  fi
done < <(find . -name LICENSE -not -path './.git/*' -not -path '*/vendor/*')  # vendor/ 下是第三方上游许可证（保留原版权署名）

if [ "$bad" -gt 0 ]; then
  echo "FAIL：$bad 项检查未通过（见上面的 HIT/FAIL 行）" >&2
  exit 1
fi

echo "OK：快照干净（$(du -sh . | cut -f1)，$(find . -type f | wc -l) 文件）"
