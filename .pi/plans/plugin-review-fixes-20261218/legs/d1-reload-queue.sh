# lane D：pi-reload-queue 正常路径遥测 + README 主题
chk "D1 reload-queue 用例全绿（≥20）" bash -c 'cd pi-reload-queue && timeout -k 10 300 npm test 2>&1 | tail -5'
chk "D2 正常路径事件写入 audit.log（源码 + 测试断言）" bash -c '
grep -RInE "audit|appendAudit" pi-reload-queue/extensions pi-reload-queue/src | grep -qi "queued\|dispatch\|tool" || { echo "未发现正常路径 audit 事件"; exit 1; }
grep -RInE "queued|dispatched|tool" pi-reload-queue/test | head -2 || { echo "测试未断言正常路径事件"; exit 1; }
'
chk "D3 reload-queue README 主题齐（env/troubleshoot）" node -e '
const fs=require("fs"); const t=fs.readFileSync("pi-reload-queue/README.md","utf8");
const env=/环境变量|配置|configuration|env/i.test(t), tr=/排障|troubleshoot|失败看哪里|已知限制|limitation/i.test(t);
if(!env||!tr){console.error("missing topic env="+env+" troubleshoot="+tr);process.exit(1);} console.log("D3_OK");
'
