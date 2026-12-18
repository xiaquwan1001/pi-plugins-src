# lane A：8 包 README 主题补齐（source 进 gate.sh）
chk "A1 README 主题齐（8 包）" node -e '
const {execFileSync}=require("child_process");
const want=["pi-session-integrity","pi-mailbox","pi-auto","pi-undo","pi-plugin-kit","pi-hub-status","pi-peer-agent","pi-plugins-ecosystem"];
const out=execFileSync(process.execPath,["scripts/plugin-review.mjs","--mode","structure","--no-write","--json"],{encoding:"utf8",timeout:180000,maxBuffer:32*1024*1024});
const j=JSON.parse(out);
const bad=[];
for(const d of want){const r=j.structure.results.find(x=>x.dir===d); if(!r) {bad.push(d+":missing");continue;} const m=r.selfContained.missingTopics||[]; if(m.length) bad.push(d+":"+m.join(","));}
if(bad.length){console.error("still missing topics: "+bad.join(" | "));process.exit(1);} 
console.log("READMES_OK "+want.length);
'
# 只许改 README：这 8 个包目录里若出现非 README 的改动/新增文件，lane A 越界（其他 lane 的文件不计）
chk "A2 只改 8 包 README（无源码越界）" bash -c '
pkgs="pi-session-integrity pi-mailbox pi-auto pi-undo pi-plugin-kit pi-hub-status pi-peer-agent pi-plugins-ecosystem"
bad=""
for p in $pkgs; do
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in "$p/README.md") ;; *) bad="$bad $f";; esac
  done < <(git status --porcelain -- "$p" | awk "{print \$2}")
done
[ -z "$bad" ] || { echo "unexpected modified:$bad"; exit 1; }
echo "A2_OK"
'
