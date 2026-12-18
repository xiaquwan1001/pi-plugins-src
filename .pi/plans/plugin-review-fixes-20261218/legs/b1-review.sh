# lane B：plugin-review 健壮性 + 基线报告
chk "B1 plugin-review selftest（含失败注入）" node scripts/plugin-review.mjs --selftest
chk "B2 重跑基线报告无 portability 失败噪声" node -e '
const j=require(process.env.HOME+"/.local/state/plugin-review/latest.json");
if(j.structure && j.structure.portability && j.structure.portability.error){console.error("portability.error still present: "+j.structure.portability.error);process.exit(1);}
const bad=(j.structure.findings||[]).filter(f=>/portability 机检失败/.test(f.msg||""));
if(bad.length){console.error("per-pkg portability failure findings: "+bad.length);process.exit(1);}
console.log("B2_OK packages="+j.structure.results.length+" findings="+(j.structure.findings||[]).length);
'
chk "B3 注入失败只出 1 条全局 finding（阴性控制）" bash -c '
out=$(PI_PLUGIN_REVIEW_PORTABILITY_SCRIPT=/nonexistent/check-portability.mjs node scripts/plugin-review.mjs --mode structure --json --no-write 2>/dev/null) || exit 1
printf "%s" "$out" | node -e "
let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{
  const j=JSON.parse(s);
  const hits=(j.structure.findings||[]).filter(f=>/portability/i.test(f.msg||\"\"));
  const portErr=j.structure.portability && j.structure.portability.error;
  if(!portErr){console.error(\"expected global portability error\");process.exit(1);}
  if(hits.length!==1){console.error(\"expected exactly 1 global finding, got \"+hits.length+\": \"+JSON.stringify(hits));process.exit(1);}
  console.log(\"B3_OK \"+hits[0].msg.slice(0,80));
})"
'
