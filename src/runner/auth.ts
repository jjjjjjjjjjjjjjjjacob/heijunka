// The owner's Claude sign-in for woken runs. Claude Code starts MCP servers and hooks without
// CLAUDE_CODE_OAUTH_TOKEN, and a run's own MCP server gets only heijunka's shared settings, so a
// wake from there has no sign-in and the run fails with "Not logged in". Every wake ends in
// runInstance, which builds each harness env with harnessEnv: a Claude run gets the sign-in, other
// harnesses get the waker's env as it is. The value goes into process env only: never into
// mcp.json, command.json, run logs or the audit log.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../core/schema.ts";
import { getSecret, type SecretRun } from "../core/secrets.ts";

type Env = Record<string, string | undefined>;

export const CLAUDE_AUTH_VAR = "CLAUDE_CODE_OAUTH_TOKEN";
/** `heijunka secret set claude-code-oauth-token` stores it in the login keychain. */
export const CLAUDE_AUTH_SECRET = "claude-code-oauth-token";

/** The env for one harness process: the Claude sign-in for claude, the waker's env unchanged for others. */
export function harnessEnv(harness: string, env: Env, policy: Pick<Policy, "runs">, options: { run?: SecretRun } = {}): Env {
  return harness === "claude" ? withClaudeAuth(env, policy, options) : env;
}

/**
 * The env with the Claude sign-in. The first source wins: the waker's env, the file named by
 * policy `runs.auth_env_file` (for example ~/.envrc), the keychain secret. Only this one variable:
 * ANTHROPIC_API_KEY would move Claude runs to API billing.
 */
export function withClaudeAuth(env: Env, policy: Pick<Policy, "runs">, options: { run?: SecretRun } = {}): Env {
  if (env[CLAUDE_AUTH_VAR]) return env;
  const file = policy.runs.auth_env_file.trim();
  const value = (file ? readEnvFileVar(expandHome(file, env), CLAUDE_AUTH_VAR) : null) ?? getSecret(CLAUDE_AUTH_SECRET, { env, run: options.run });
  return value ? { ...env, [CLAUDE_AUTH_VAR]: value } : env;
}

/**
 * One variable from a shell env file, without running the file: `NAME=value`, `export NAME=value`,
 * single or double quotes. The last assignment wins, as when the shell sources it. A value that
 * needs the shell ($, backticks, escapes) gives null.
 */
export function readEnvFileVar(file: string, name: string): string | null {
  let text: string;
  try {
    if (!existsSync(file)) return null;
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}=(.*)$`);
  let value: string | null = null;
  for (const line of text.split("\n")) {
    const match = assignment.exec(line);
    if (match) value = literal(match[1]!.trim());
  }
  return value || null;
}

function literal(raw: string): string | null {
  const quote = raw[0];
  if (quote === "'" || quote === '"') {
    const end = raw.indexOf(quote, 1);
    if (end < 0) return null;
    const inner = raw.slice(1, end);
    return quote === '"' && /[$`\\]/.test(inner) ? null : inner;
  }
  const word = raw.split(/\s/)[0] ?? "";
  return /[$`\\"'()]/.test(word) ? null : word;
}

function expandHome(file: string, env: Env): string {
  return file === "~" || file.startsWith("~/") ? join(env.HOME || homedir(), file.slice(1)) : file;
}
