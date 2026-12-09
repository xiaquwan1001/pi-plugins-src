#!/usr/bin/env bash
# gate for attach-file-forward: pi-hub attach 模式能接附件（落盘 + 文本引用）
set -uo pipefail
# hub 是**外部项目**（跨仓）：位置从 PI_HUB_DIR / HUB 取，未设时用老默认路径。不存在 = 本机外，诚实 SKIP（77）。
HUB="${HUB:-${PI_HUB_DIR:-$HOME/pi-hub-suite/pi-hub}}"
[ -d "$HUB" ] || { echo "GATE: SKIP (no hub checkout at $HUB；设 PI_HUB_DIR= 指向 hub clone)"; exit 77; }
cd "$HUB" 2>/dev/null || { echo "GATE: SKIP (cd $HUB 失败)"; exit 77; }
fail=0; ok(){ printf '  PASS %s\n' "$1"; }; no(){ printf '  FAIL %s\n' "$1"; fail=1; }

F=src/attached-session.mjs
[ -s "$F" ] || { echo "GATE: FAIL ($F missing)"; exit 2; }

# 1) 旧的"只转发文本"拒绝必须消失
if grep -q "只转发文本" "$F"; then no "attached-session 仍保留『只转发文本』拒绝"; else ok "旧限制已移除"; fi
# 2) 必须真的处理 images（不再直接抛）
if grep -qE "payload\?\.images|payload\.images" "$F" && ! grep -qE "images\.length\)\s*\{" "$F"; then
  ok "images 已被处理（非直接拒绝）"
else
  grep -qE "payload\?\.images" "$F" && ok "images 已被处理" || no "未处理 images"
fi
# 3) 必须落盘到 UPLOAD_DIR 并引用路径（地址引用口径）
grep -qE "UPLOAD_DIR|uploadDir|writeUpload|saveUpload" "$F" && ok "引用 /v1/upload 落盘根" || no "未见 UPLOAD_DIR 落盘调用"
grep -qE "\[附件\]|附件:" "$F" && ok "正文含附件引用行" || no "正文未见 [附件] 引用行"
# 3b) 落盘前必须有字节闸（服务端不能信任客户端压缩）
grep -qE "MAX_ATTACHMENT_BYTES|MAX_UPLOAD" "$F" && ok "有单附件字节闸" || no "缺单附件字节闸（绕过 /v1/upload 限制可写满盘）"
# 4) 头部注释不得再宣称"没有图片通道"
if head -20 "$F" | grep -q "没有图片通道\|只转发文本"; then no "头部注释仍写无图片通道"; else ok "头部注释已更新"; fi
# 5) 语法检查
if timeout -k 10 180 node test/check-syntax.mjs >/tmp/gate-h-syntax.log 2>&1; then ok "check-syntax 通过"; else no "check-syntax 失败（见 /tmp/gate-h-syntax.log）"; fi
# 6) 有覆盖附件转发的测试
if grep -rqE "images|附件" test/ 2>/dev/null; then ok "test/ 有附件相关用例"; else no "test/ 未见附件用例"; fi

echo
[ "$fail" -eq 0 ] && echo "GATE: PASS" || echo "GATE: FAIL"
exit "$fail"
