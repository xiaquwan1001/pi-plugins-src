#!/usr/bin/env bash
# install-sudo.sh —— 一键安装 pi 免密特权通道（用户批准的「相对宽松」范围，2026-11-19）。
#
# 做四件事（全部幂等，重跑安全）：
#   1. /usr/local/lib/pi-root/            root 所有的库目录（scripts/ + manifest）
#   2. /usr/local/sbin/pi-root            root 所有的统一入口（副本，不是软链！）
#   3. /etc/sudoers.d/pi-root             只授这一个文件，NOPASSWD，visudo 校验后落盘
#   4. /etc/udev/rules.d/70-pi-dev.rules  kvm/msr 设备组（消掉最高频的 chmod 类 sudo）
#      + 把 xuqianhui 补进 kvm 组（组变更要重登才生效）
#   5. ~/.local/bin/pi-sudo               无人值守快捷封装（sudo -n pi-root …，agent 用这个）
#
# 安全模型：用户可写脚本永远不进白名单；仓库脚本改动后重跑本安装（或 sudo -n pi-root sync-scripts）
# 才生效。审计：journalctl -t pi-root。撤销：sudo rm /etc/sudoers.d/pi-root + 删上面两个副本。
set -uo pipefail

REPO="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SRC="$REPO/pi-root"
DST=/usr/local/sbin/pi-root
LIB=/usr/local/lib/pi-root
DROPIN=/etc/sudoers.d/pi-root
UDEV=/etc/udev/rules.d/70-pi-dev.rules
WHO="${SUDO_USER:-$(id -un)}"

[[ $(id -u) -eq 0 ]] || { echo "需要 root：sudo bash $0" >&2; exit 2; }
[[ $WHO != root ]] || { echo "拒绝：目标用户解析成了 root（用 HW_HEAL_USER 风格指定）" >&2; exit 2; }
[[ -f $SRC ]] || { echo "源缺失：$SRC" >&2; exit 2; }

echo "==> 1/5 $LIB（root 所有的库目录 + manifest）"
install -d -o root -g root -m 0755 "$LIB/scripts"
# 初始 manifest：把已知的仓库脚本登记进来（想加新行必须 sudo 改这个文件）
if [[ ! -f $LIB/manifest ]]; then
  cat > "$LIB/manifest" <<EOF
# <名字>	<仓库源路径>（\$HOME 会展开；sync-scripts 只信这个清单）
# y700 构建（chroot 固定 /opt/elden/arm64-sid，脚本内部自校验）
y700-phosh-build	\$HOME/y700-elden/scripts/build-phosh-arm64.sh
y700-phoc-build	\$HOME/y700-elden/scripts/build-phoc-arm64.sh
y700-upstream-fix	\$HOME/y700-elden/scripts/build-phosh-upstream-fix.sh
y700-ime-focusd	\$HOME/y700-elden/packaging/elden-userland/build/elden-ime-focusd.sh
y700-f2fs-bench	\$HOME/y700-elden/scripts/f2fs-host-bench.sh
y700-rootfs-minbase	\$HOME/y700-elden/scripts/rootfs-minbase-build.sh
y700-chroot	\$HOME/y700-elden/scripts/host-arm64-chroot.sh
EOF
fi
chown root:root "$LIB/manifest"; chmod 0644 "$LIB/manifest"

echo "==> 2/5 $DST（root 副本，不是软链）"
install -o root -g root -m 0755 "$SRC" "$DST"

echo "==> 3/5 $DROPIN（sudoers，visudo 校验）"
TMP="$(mktemp /tmp/pi-root-sudoers.XXXXXX)"; trap 'rm -f "$TMP"' EXIT
cat > "$TMP" <<EOF
# pi 免密特权通道（2026-11-19 用户批准「相对宽松」范围）
# 只授权统一入口 /usr/local/sbin/pi-root；子命令白名单在其内部校验。
# 审计：journalctl -t pi-root；撤销：rm 本文件。
$WHO ALL=(root) NOPASSWD: $DST
EOF
if ! visudo -c -q -f "$TMP" >/dev/null 2>&1; then
  echo "sudoers 语法校验失败，未写入：" >&2; cat "$TMP" >&2; exit 4
fi
install -o root -g root -m 0440 "$TMP" "$DROPIN"

echo "==> 4/5 $UDEV（kvm/msr 设备组）+ $WHO 补进 kvm 组"
cat > "$UDEV" <<'EOF'
# pi 免密通道：模拟器(KVM) 与 MSR 采样免 sudo（2026-11-19 install-sudo.sh）
KERNEL=="kvm", GROUP="kvm", MODE="0660"
KERNEL=="msr[0-9]*", GROUP="adm", MODE="0640"
EOF
chmod 0644 "$UDEV"
udevadm control --reload-rules && udevadm trigger --subsystem-match=kvm --subsystem-match=msr 2>/dev/null || udevadm trigger
if ! id -nG "$WHO" | tr ' ' '\n' | grep -qx kvm; then
  usermod -aG kvm "$WHO"
  echo "    已把 $WHO 加入 kvm 组（重登/重插后生效）"
fi

echo "==> 5/5 ${UHOME:-$HOME}/.local/bin/pi-sudo（无人值守快捷封装）"
if [[ -n ${SUDO_USER:-} ]]; then
  UHOME="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
  install -d -o "$SUDO_USER" -g "$(id -gn "$SUDO_USER")" -m 0755 "$UHOME/.local/bin"
  cat > "$UHOME/.local/bin/pi-sudo" <<EOF
#!/bin/sh
# pi-sudo —— 免密特权入口的快捷封装（实体：/usr/local/sbin/pi-root，子命令见 sudo -n pi-root help）
# 用法：pi-sudo apt-install ripgrep / pi-sudo systemctl restart xxx / pi-sudo run-script y700-phosh-build
exec sudo -n /usr/local/sbin/pi-root "\$@"
EOF
  chown "$SUDO_USER:$(id -gn "$SUDO_USER")" "$UHOME/.local/bin/pi-sudo"
  chmod 0755 "$UHOME/.local/bin/pi-sudo"
fi

echo
echo "✅ 安装完成。验证（回到普通用户身份跑）："
echo "   sudo -n $DST probe                     # 应打印 version + 清单"
echo "   pi-sudo probe                           # 快捷封装"
echo "   pi-sudo run-script y700-phosh-build --dry-run   # 试跑一个白名单脚本"
echo "   journalctl -t pi-root | tail            # 审计"
echo "   仓库脚本改了之后：pi-sudo sync-scripts  # 重刷 root 副本"
