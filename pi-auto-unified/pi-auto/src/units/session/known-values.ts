import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, homeDir } from "pi-plugin-kit";

function collectSecretsFromJson(value: unknown, secrets: Set<string>, env: NodeJS.ProcessEnv, depth = 0) {
  if (depth > 8 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretsFromJson(item, secrets, env, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, val] of Object.entries(value)) {
    if (
      typeof val === "string" &&
      ["value", "key", "token", "apiKey", "api_key", "password"].includes(key)
    ) {
      const expanded = val.startsWith("$") ? env[val.replace(/^\$\{?|\}?$/g, "")] ?? "" : val;
      if (expanded.length >= 8 && !/^https?:\/\//.test(expanded)) secrets.add(expanded);
    } else {
      collectSecretsFromJson(val, secrets, env, depth + 1);
    }
  }
}

/** 读取本机密钥文件里的真实值用于精确脱敏（失败 fail-open，返回空列表）。 */
export function loadKnownSecrets(env = process.env, paths: { keys?: string; auth?: string } = {}) {
  const configPath = env.POOL_SIGNAL_CONFIG || join(homeDir(env), ".config", "pool-signal", "keys.json");
  const files = [paths.keys ?? configPath, paths.auth ?? join(agentDir(env), "auth.json")];
  const secrets = new Set<string>();
  for (const file of files) {
    try {
      const text = readFileSync(file, "utf8");
      const parsed = JSON.parse(text);
      collectSecretsFromJson(parsed, secrets, env);
    } catch {
      // 缺文件/坏 JSON 均忽略（不影响模式脱敏）
    }
  }
  return [...secrets];
}
