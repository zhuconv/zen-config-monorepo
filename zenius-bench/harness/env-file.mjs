// KEY=value lines from an env file, for the base URLs and keys that must never reach
// process.env, a log or a run record. Shared by run-mcp.mjs and anthropic.mjs.
import { readFileSync } from "node:fs";

export function readEnvFile(path) {
  const env = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const v = m[2];
    env[m[1]] = /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v;
  }
  return env;
}
