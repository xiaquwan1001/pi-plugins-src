chk "P1 9 包 registry 版本已落地" bash -c '
for pair in "pi-session-integrity:0.10.1" "pi-mailbox:0.12.1" "pi-auto-unattended:5.3.1" "pi-undo-stack:0.1.7" "pi-plugin-kit:0.6.2" "pi-hub-status:0.2.1" "pi-peer-agent:0.5.1" "pi-plugins-ecosystem:0.3.5" "pi-reload-queue:0.2.1"; do
  p=${pair%%:*}; v=${pair##*:}
  got=$(timeout -k 10 60 /home/xuqianhui/bin/npm-pub view "$p" version 2>/dev/null | tail -1 | tr -d "\r")
  [ "$got" = "$v" ] || { echo "$p: want $v got \"$got\""; exit 1; }
done
echo P1_OK
'
chk "P2 verify --content 同版本逐字节" bash scripts/check-release-face.sh --content
