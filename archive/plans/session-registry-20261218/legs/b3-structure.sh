#!/usr/bin/env bash
# B3：mailbox 不再是 presence 写方；三消费方都接 registry lib；contract.md 写方口径已改。
set -u
[ -L node_modules/pi-session-registry ] || { echo "workspace 软链 node_modules/pi-session-registry 不存在"; exit 1; }
for pat in 'function writePresence' 'function resolveLabels' 'function labelsFor'; do
  if grep -q "$pat" pi-mailbox/index.ts 2>/dev/null; then echo "pi-mailbox/index.ts 仍有本地实现: $pat"; exit 1; fi
done
grep -q 'pi-session-registry/lib' pi-mailbox/src/presence.mjs || { echo "mailbox presence.mjs 未接 registry lib"; exit 1; }
grep -q 'pi-session-registry/lib' pi-peer-agent/src/state.mjs || { echo "peer state.mjs 未接 registry lib"; exit 1; }
grep -q 'pi-session-registry/lib' pi-wechat-gateway/src/presence.ts || { echo "wechat presence.ts 未接 registry lib"; exit 1; }
grep -q 'pi-session-registry' pi-mailbox/contract.md || { echo "contract.md §1 未写方改口到 pi-session-registry"; exit 1; }
echo "B3_OK"
