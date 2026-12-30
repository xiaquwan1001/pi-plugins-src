# tests/release/fixtures/records —— A0 五份数据契约样本

A0 冻结的公共样本，供 A1（基线）、B1（快照）、B2（registry 依赖准备）及后续单共用；均为合成数据，
不含本机路径、现场状态、凭据或私有配置。

| 文件 | 契约 | 说明 |
|---|---|---|
| `baseline.valid.json` | 公开基线 `baseline` | 4 个已核实包；含 `sourceCommit: "unknown"`；待发报告中缺基线的包不列入此表 |
| `snapshot.valid.json` | 开发快照 `snapshot` | 干净提交、工具链、包名→目录映射、`.tgz` 相对产物路径 |
| `pending.valid.json` | 待发报告 `pending` | 覆盖 `unchanged / pending / deferred / blocked` 四种状态 |
| `batch.valid.json` | 冻结批次 `batch` | 已 `sealed: true`，带 `sealDigest`、依赖顺序与验收证据 |
| `receipt.valid.json` | 发布回执 `receipt` | 针对 `batch.valid.json` 的 `pi-plugin-kit@1.3.0 confirmed` |
| `unknown-format.invalid.json` | 负例 | `formatVersion: 2`，应拒绝（`UNSUPPORTED_FORMAT_VERSION`） |
| `duplicate-package.invalid.json` | 负例 | 原始 JSON 中 `packages` 出现两个同名包键，应拒绝（`DUPLICATE_PACKAGE`） |
| `escape-artifact.invalid.json` | 负例 | `artifact` 为 `../outside/...`，越出快照目录，应拒绝（`ARTIFACT_PATH_ESCAPE`） |
| `missing-digest.invalid.json` | 负例 | 包条目缺少 `sri`，应拒绝（`MISSING_DIGEST`） |

五份 `.valid.json` 组成引用一致的记录集合，可通过 `validateRecordSet`。

## 依赖注入约定

- 契约模块 `scripts/release/records.mjs` 只依赖 `node:crypto`、`node:path`，纯逻辑；
  不导入 npm、Verdaccio、子进程或网络，不要求仓内 `node_modules`。
- 测试通过参数注入夹具目录（`loadFixture(name, { dir })`）与时钟/ID（记录内时间戳由调用方写入）；
  不需要预装 Verdaccio 即可运行 `node --test tests/release/records.test.mjs`。
- A1/B1/B2 可把同一批样本复制/引用为各自夹具基准，或通过注入目录读取；不要就地修改这些样本。
