#!/usr/bin/env bash
# B1：kit 0.6.5 + registry/mailbox 去副本 + 三包测试。
set -u
grep -q '"version": "0.6.5"' pi-plugin-kit/package.json || { echo "kit 版本未 bump 到 0.6.5"; exit 1; }
grep -q 'compact' pi-plugin-kit/index.mjs || { echo "kit writeJsonAtomic 未支持 compact 选项"; exit 1; }
grep -q 'fsyncDir' pi-plugin-kit/index.mjs || { echo "kit writeJsonAtomic 未支持 fsyncDir 选项"; exit 1; }

# registry：本地副本必须消失，改走 kit
grep -q 'from "pi-plugin-kit"' pi-session-registry/src/registry.mjs || { echo "registry.mjs 未从 kit import"; exit 1; }
! grep -qE 'function\s+(pidAlive|readProcStart|expandHomeTilde|writePresenceJsonAtomic)\s*\(' pi-session-registry/src/registry.mjs || { echo "registry.mjs 仍有本地副本函数"; exit 1; }
! grep -q 'process.kill(' pi-session-registry/src/registry.mjs || { echo "registry.mjs 仍有本地 pidAlive 实现体"; exit 1; }
grep -qE 'export\s+function\s+registryRoot\s*\(' pi-session-registry/src/registry.mjs || { echo "registry.mjs registryRoot 唯一 owner 丢失"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-session-registry/package.json || { echo "registry package.json 未 pin kit 0.6.5"; exit 1; }

# mailbox：日志/原子写/根解析都必须走 kit 或 registry
grep -q 'rotateLogUnique' pi-mailbox/src/log.mjs || { echo "mailbox log.mjs 未走 kit rotateLogUnique"; exit 1; }
grep -q 'appendAuditLine' pi-mailbox/src/log.mjs || { echo "mailbox log.mjs 未走 kit appendAuditLine"; exit 1; }
! grep -q 'fs.appendFileSync' pi-mailbox/src/log.mjs || { echo "mailbox log.mjs 仍有本地 JSONL 追加实现体"; exit 1; }
! grep -qE 'function\s+pruneRotated\s*\(' pi-mailbox/src/log.mjs || { echo "mailbox log.mjs 仍有本地保留期清理"; exit 1; }
grep -q 'writeJsonAtomic' pi-mailbox/src/contract.mjs || { echo "mailbox contract.mjs atomicWriteJson 未走 kit"; exit 1; }
! grep -qE 'function\s+fsyncDir\s*\(' pi-mailbox/src/contract.mjs || { echo "mailbox contract.mjs 仍有本地 fsyncDir"; exit 1; }
! grep -q 'fs.writeFileSync(tmp' pi-mailbox/src/contract.mjs || { echo "mailbox contract.mjs 仍有本地原子写实现体"; exit 1; }
grep -q 'registryRoot' pi-mailbox/src/paths.mjs || { echo "mailbox paths.mjs mailboxRoot 未转出 registryRoot"; exit 1; }
! grep -q 'os.homedir()' pi-mailbox/src/paths.mjs || { echo "mailbox paths.mjs 仍有本地家目录展开"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-mailbox/package.json || { echo "mailbox package.json 未 pin kit 0.6.5"; exit 1; }

for d in pi-plugin-kit pi-session-registry pi-mailbox; do
  echo "--- npm test -w $d"
  npm test -w "$d" --silent || exit 1
done
echo "B1_OK"
