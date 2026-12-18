import json, os, glob, time
root=os.path.expanduser("~/.pi/agent/sessions")
files=glob.glob(root+"/**/*.jsonl", recursive=True)
tot=0; fork=0; orph=0; fastfork=0; examples=[]
for f in files:
    try: data=open(f,'rb').read()
    except OSError: continue
    if not data: continue
    tot+=1
    ids=set(); parents={}; ts={}
    for line in data.split(b"\n"):
        if not line.strip(): continue
        try: e=json.loads(line)
        except Exception: continue
        i=e.get("id"); p=e.get("parentId"); ids.add(i)
        if p: parents.setdefault(p,[]).append(i)
        t=e.get("timestamp")
        if t: ts[i]=t
    hasfork=any(len(c)>1 for c in parents.values())
    if hasfork: fork+=1
    if any(p not in ids for p in parents): orph+=1
    ff=False
    for p,cs in parents.items():
        if len(cs)>1:
            times=[ts.get(c) for c in cs if ts.get(c)]
            if len(times)>1:
                tt=sorted(times)
                try:
                    a=time.mktime(time.strptime(tt[0][:19],"%Y-%m-%dT%H:%M:%S"))
                    b=time.mktime(time.strptime(tt[-1][:19],"%Y-%m-%dT%H:%M:%S"))
                    if b-a<10: ff=True
                except Exception: pass
    if ff:
        fastfork+=1
        if len(examples)<5: examples.append((f.split("/sessions/")[-1], len(parents)))
print(f"会话文件 {tot}；有分支点 {fork}；兄弟分支10s内出现 {fastfork}；父节点缺失 {orph}")
for e in examples: print(" e.g.", e[0][:70], "entries", e[1])
