#!/usr/bin/env bash
# A3：docs/capabilities.md 含分层定义、四条规则、能力表；G5 的 capability id 都能在文档里找到。
set -u
[ -s docs/capabilities.md ] || { echo "缺 docs/capabilities.md"; exit 1; }
for k in 'L0' 'L1' 'L2' 'L3' 'pi-plugin-kit' 'pi-session-inject' 'pi-session-registry' 'pi-hub-client' 'pi-source-gate'; do
  grep -q "$k" docs/capabilities.md || { echo "文档缺关键项: $k"; exit 1; }
done
# G5 表里的每个 capability id 必须出现在文档
ids=$(grep -oE 'id: "[a-z0-9-]+"' tools/boundary-gates.mjs | sed 's/id: "//;s/"//' | sort -u)
[ -n "$ids" ] || { echo "从 boundary-gates.mjs 取不到 CAPABILITIES id 表（期望 id: \"...\" 形状）"; exit 1; }
for id in $ids; do
  grep -q "$id" docs/capabilities.md || { echo "文档缺 capability id: $id"; exit 1; }
done
echo "A3_OK 文档与 G5 表对齐"
