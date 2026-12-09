#!/usr/bin/env bash
# 把 HEAD 导出一份「可公开的干净快照」——无 git 历史、无本机路径、无内部计划/会话/归档。
#
# 用法：bash scripts/export-public-snapshot.sh <输出目录>
# 为什么不用 filter-repo 重写历史：全历史 315 commit 里 48 个碰过 `.pi/plans`、459 条已删路径
# 仍在历史里，重写会改掉全部 hash 与 tag，且 CI 直接跑 `.pi/plans/*/gate.sh`（含 $HOME 路径）。
# 快照法只暴露「当前要公开的源码」，一次单 commit，风险面与工作量都小一个数量级。
#
# 出口：脚本最后一步是**扫描闸门**——命中本机路径/家目录/内部项目名/凭据形态即 exit 1。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-}"
[ -n "$OUT" ] || { echo "用法: $0 <输出目录>" >&2; exit 2; }
[ ! -e "$OUT" ] || { echo "输出目录已存在：$OUT" >&2; exit 2; }

PKGS="pi-agent-handoff pi-auto pi-file-write-guard pi-mailbox pi-plugin-kit pi-reload-queue pi-session-integrity pi-undo pi-wechat-gateway context-meter web-search mcp-stdio-server"

echo "== 1/5 导出 HEAD（无历史）"
mkdir -p "$OUT"
git -C "$ROOT" archive HEAD | tar -x -C "$OUT"

echo "== 2/5 剔除本机专用件（计划/会话库/归档/生成器/注册表/入口脚本）"
cd "$OUT" || exit 1
rm -rf .pi archive __pycache__ sessions.md .no-backlinks bin build.py registry.tsv node_modules

echo "== 3/5 通用化引用（本机家目录 / 内部项目名）"
# 只改文本文件；二进制与 .png 跳过。顺序有讲究：长前缀先替换。
mapfile -t files < <(git -C "$ROOT" ls-files | grep -vE '\.(png|jpg|gif|ico|woff2?|tgz)$' | while read -r f; do [ -f "$f" ] && echo "$f"; done)
for f in "${files[@]}"; do
  case "$f" in .pi/*|archive/*|sessions.md|bin/*|build.py|registry.tsv) continue ;; esac
  sed -i \
    -e 's#/home/xuqianhui/pi-plugins/#./#g' \
    -e 's#~/pi-plugins/#./#g' \
    -e 's#~/pi-hub-suite/pi-hub#the hub project#g' \
    -e 's#~/pi-hub-suite#the hub project#g' \
    -e 's#/home/xuqianhui1001/#<home>/#g' \
    -e 's#/home/xuqianhui/#<home>/#g' \
    -e 's#--home-xuqianhui-pi-plugins--#--<home>-pi-plugins--#g' \
    "$f"
done

echo "== 4/5 CI 去掉跑内部计划的 step（快照里没有 .pi/plans）"
python3 - <<'PY'
import pathlib, re
p = pathlib.Path(".github/workflows/ci.yml")
if p.exists():
    lines = p.read_text().split("\n")
    out, skip = [], False
    for ln in lines:
        if re.match(r"\s*# .*第 6 轮审计门的 A 段", ln):
            skip = True
        if skip:
            if re.match(r"\s*- name: 审计整改门", ln) or re.match(r"\s*- name: monorepo 收敛门", ln):
                continue
            if re.match(r"\s*run: bash \.pi/plans/", ln):
                continue
            if re.match(r"\s*- name: ", ln) and "审计整改门" not in ln and "monorepo 收敛门" not in ln:
                skip = False
            elif re.match(r"\s*[a-z]+:\s*$", ln):
                skip = False
            else:
                continue
        out.append(ln)
    p.write_text("\n".join(out))
PY

echo "== 5/5 生成公开 README（不沿用本机生成的 README）"
python3 - "$ROOT/registry.tsv" "$PKGS" > README.public <<'PYEOF'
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

HOST_LITERAL = [
    ("~/pi-hub-suite/pi-hub", "pi-hub"),
    ("~/pi-hub-suite", "pi-hub"),
    ("/home/xuqianhui/pi-plugins/", "./"),
    ("~/pi-plugins/", "./"),
    ("~/.pi/agent/", "<agent dir>/"),
    ("~/.pi/agent", "<agent dir>"),
]
HOST_REGEX = [(r"~/work/[A-Za-z0-9._-]+", "a pinned local checkout")]

def one_liner(summary: str) -> str:
    s = summary
    for a, b in HOST_LITERAL:
        s = s.replace(a, b)
    for a, b in HOST_REGEX:
        s = re.sub(a, b, s)
    s = s.replace("**", "")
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
print("| 目录 | npm 包 | 一句话 |")
print("|---|---|---|")
for d in sys.argv[2].split():
    registry_name, summary = rows.get(d, (d, ""))
    # npm 列取 package.json 的 name（registry 第 1 列是插件名：pi-auto 的包叫 pi-auto-unattended）
    try:
        import json
        manifest = json.load(open(os.path.join(d, "package.json"), encoding="utf-8"))
        npm_name = manifest.get("name") or registry_name
    except OSError:
        npm_name = registry_name
    print(f"| `{d}` | `{npm_name}` | {one_liner(summary)} |")
print()
print("装任意一个：`pi install npm:<包名>`（本地检出则让 `~/.pi/agent/settings.json` 的 `packages` 指向该目录）。")
print("安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。")
PYEOF
# 生成器自己出错时 python 可能已经返回 0 并留下空文件（实际踩过：少一个右括号 ⇒ 0 字节 README）
[ -s README.public ] || { echo "FAIL：README.public 为空（生成器出错）" >&2; exit 1; }
mv README.public README.md

echo "== 扫描闸门（命中即失败）"
bad=0
while IFS= read -r hit; do
  case "$hit" in
    ./LICENSE:*|*/LICENSE:*) continue ;;                       # 作者署名（GitHub handle）允许
    ./scripts/export-public-snapshot.sh:*) continue ;;         # 本脚本自己写着这些模式串（自指，不是泄露）
  esac
  echo "HIT $hit"; bad=$((bad + 1))
done < <(grep -rInE '/home/xuqianhui|xuqianhui1001|pi-hub-suite|127\.0\.0\.1:7890|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}' . 2>/dev/null | grep -v '^\./\.git/')

if [ "$bad" -gt 0 ]; then
  echo "FAIL：$bad 处隐私/本机引用残留（上面 HIT 行）" >&2
  exit 1
fi

echo "OK：快照干净（$(du -sh . | cut -f1)，$(find . -type f | wc -l) 文件）"
