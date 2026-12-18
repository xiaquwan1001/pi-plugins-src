chk "P3 双远端 main 同步（HEAD == origin/main == ustc/main）" bash -c '
head=$(git rev-parse HEAD); o=$(timeout -k 10 30 git ls-remote origin refs/heads/main | awk "{print \$1}"); u=$(timeout -k 10 30 git ls-remote ustc refs/heads/main | awk "{print \$1}");
[ "$head" = "$o" ] && [ "$head" = "$u" ] || { echo "head=$head origin=$o ustc=$u"; exit 1; }; echo P3_OK
'
