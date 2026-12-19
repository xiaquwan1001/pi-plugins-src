# CHANGELOG

## 0.1.0 — 2026-12-19

- 首发：项目自注册规则（`.pi/rules/registry.json` + 准则文档）+ 确定性引擎/CLI `project-rules`（validate / snapshot / diff / audit / selftest）。
- 扩展：`tool_call` 准则阅读门（活跃上下文全文证据，拒绝 offset/limit 截断）+ 单次 confirm（带 timeout、无 UI fail-closed）+ `.pi/rules/**` 规则面写保护 + 会话内 TAMPERED 检测。
- 单测含 ≥6 条阴控（未批准删规则、未读准则、改 doc 1 字节、截断读、无 UI、hub 超时、空夹具 SKIP）。
