/**
 * 本机私有字面量（**未跟踪**；形状说明用，真实文件是 `private-patterns.local.mjs`）。
 *
 * 为什么单独一份：`scripts/` 会进公开快照，规则模块里只能放通用形态（A3-01）。真实账户名、本机主机名、
 * 私有项目名、旧家目录变体放在未跟踪的 local 模块里 —— 本地存在就叠加，不存在就只用通用规则。
 *
 * 加载：`scripts/private-patterns.mjs` 的 `loadRules()` 自动 `import` 同目录的 `private-patterns.local.mjs`。
 * 形状（照抄改成真值，并 `chmod 600`）：
 */
export default {
  // 追加规则：{ id, severity: 'block'|'advisory', re | test(line), note, allow?, sample? }
  rules: [
    { id: 'local-identity', severity: 'block', re: /\b(?:exampleuser|Example Name)\b/, note: '本机账户名/旧署名', sample: 'hostname exampleuser' },
    { id: 'local-project', severity: 'block', re: /\bexample-suite\b/, note: '外部私活项目名', sample: 'deploy example-suite' },
  ],
  // 按规则 id 追加白名单（对命中文本测试）
  allow: {},
  // 追加通用化替换（export 第 3 步用）
  generalize: [{ re: /exampleuser1001/g, to: '<user>' }],
}
