chk "R1 verify --tests 全绿" bash tools/verify.sh --tests
chk "R2 catalog 对拍" node scripts/check-catalog.mjs
chk "R3 release-face offline" bash scripts/check-release-face.sh --offline
