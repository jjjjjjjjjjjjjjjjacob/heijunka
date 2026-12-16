// Claude Code headless runs: `claude -p --output-format json`. Heijunka assigns the session id up
// front with --session-id, so a resume never depends on parsing output.

import { readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run, which } from "../exec.ts";
import type { HarnessRunner, RunOutcome, RunSpec, Sandbox } from "../types.ts";

const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit", "MultiEdit"];

/** Permission flags per sandbox tier. `auto` lets the classifier approve safe tool calls headless. */
export function claudePermissionArgs(sandbox: Sandbox, skillsDeny: string[]): string[] {
  const deny = skillsDeny.map((name) => `Skill(${name})`);
  if (sandbox === "yolo") return ["--permission-mode", "bypassPermissions", ...(deny.length ? ["--disallowedTools", ...deny] : [])];
  if (sandbox === "read-only") return ["--permission-mode", "auto", "--disallowedTools", ...WRITE_TOOLS, ...deny];
  return ["--permission-mode", "auto", ...(deny.length ? ["--disallowedTools", ...deny] : [])];
}

export function claudeMcpConfig(spec: Pick<RunSpec, "heijunkaCommand" | "mcpEnv">): string {
  const [command, ...args] = spec.heijunkaCommand;
  return JSON.stringify({ mcpServers: { heijunka: { command, args: [...args, "mcp"], env: spec.mcpEnv } } }, null, 2);
}

function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * Session-scoped hooks for a heijunka run, passed with --settings so nothing global changes.
 * PostToolUse delivers urgent mail mid-run. Stop keeps the run going while mail is unread.
 * If the owner also installed the heijunka plugin, both hooks run; the claim is atomic, so the
 * second one finds nothing.
 */
export function claudeRunSettings(heijunkaCommand: string[]): string {
  const base = heijunkaCommand.map(shellQuote).join(" ");
  const hook = (event: string) => [{ hooks: [{ type: "command", command: `${base} hook ${event} --harness claude`, timeout: 10 }] }];
  return JSON.stringify({ hooks: { PostToolUse: hook("PostToolUse"), Stop: hook("Stop") } }, null, 2);
}

export function claudeArgs(
  spec: RunSpec,
  files: { system: string; mcp: string; settings?: string },
  sessionId: string,
  resume: boolean,
): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--model",
    spec.model,
    "--effort",
    spec.effort,
    "--append-system-prompt-file",
    files.system,
    "--mcp-config",
    files.mcp,
    ...(files.settings ? ["--settings", files.settings] : []),
    "--allowedTools",
    "mcp__heijunka",
    ...claudePermissionArgs(spec.sandbox, spec.skillsDeny),
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
}

type ClaudeJson = { session_id?: string; result?: string; is_error?: boolean; subtype?: string };

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** The newest mtime under a directory, at most `depth` levels down. */
function newestMtime(dir: string, depth: number): number | null {
  let newest = mtimeMs(dir);
  if (depth <= 0) return newest;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return newest;
  }
  for (const name of entries) {
    const t = newestMtime(join(dir, name), depth - 1);
    if (t !== null && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/**
 * The last activity of a Claude session: Claude Code appends to the session transcript after each
 * step, and subagents write under the session's own folder. Returns null until the transcript exists.
 */
export function claudeSessionActivity(configDir: string, sessionId: () => string): () => number | null {
  const projects = join(configDir, "projects");
  let found: { id: string; dir: string } | null = null;
  return () => {
    const id = sessionId();
    if (!found || found.id !== id) {
      found = null;
      let dirs: string[] = [];
      try {
        dirs = readdirSync(projects);
      } catch {
        return null;
      }
      for (const d of dirs) {
        if (mtimeMs(join(projects, d, `${id}.jsonl`)) !== null) {
          found = { id, dir: join(projects, d) };
          break;
        }
      }
      if (!found) return null;
    }
    const transcript = mtimeMs(join(found.dir, `${id}.jsonl`));
    const sub = newestMtime(join(found.dir, id), 3);
    if (transcript === null) return sub;
    return sub === null ? transcript : Math.max(transcript, sub);
  };
}

export const claudeRunner: HarnessRunner = {
  id: "claude",
  // pin: `claude --bg`. inject: none for a live session; a pinned idle session is resumed.
  capabilities: { resume: true, inject: false, pin: true, skillDeny: true },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const bin = which("claude", spec.env);
    if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: "claude not on PATH" };
    const files = {
      system: join(spec.runDir, "system.md"),
      mcp: join(spec.runDir, "mcp.json"),
      settings: join(spec.runDir, "settings.json"),
    };
    writeFileSync(files.system, spec.systemPrompt);
    writeFileSync(files.mcp, claudeMcpConfig(spec));
    writeFileSync(files.settings, claudeRunSettings(spec.heijunkaCommand));

    const configDir = spec.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const attempt = async (sessionId: string, resume: boolean) => {
      spec.onSession?.(sessionId);
      const args = claudeArgs(spec, files, sessionId, resume);
      writeFileSync(join(spec.runDir, "command.json"), JSON.stringify([bin, ...args]));
      return run([bin, ...args], {
        cwd: spec.cwd,
        input: spec.prompt,
        env: spec.env,
        timeoutMs: spec.timeoutMs,
        idleTimeoutMs: spec.idleTimeoutMs,
        lastActivityMs: spec.idleTimeoutMs ? claudeSessionActivity(configDir, () => sessionId) : undefined,
        replaceEnv: true,
      });
    };

    let sessionId = spec.resumeSessionId ?? crypto.randomUUID();
    let result = await attempt(sessionId, Boolean(spec.resumeSessionId));
    // A resume fails when the session file is gone. Start fresh rather than drop the mail.
    if (spec.resumeSessionId && result.code !== 0 && /No conversation found|not found/i.test(result.stdout + result.stderr)) {
      sessionId = crypto.randomUUID();
      result = await attempt(sessionId, false);
    }
    writeFileSync(join(spec.runDir, "stdout.json"), result.stdout);
    writeFileSync(join(spec.runDir, "stderr.log"), result.stderr);
    if (result.timedOut) {
      const error = result.idle ? `stopped after ${spec.idleTimeoutMs}ms with no activity` : `timed out after ${spec.timeoutMs}ms`;
      return { ok: false, sessionId, finalText: "", exitCode: result.code, error };
    }
    let body: ClaudeJson = {};
    try {
      body = JSON.parse(result.stdout) as ClaudeJson;
    } catch {
      return { ok: false, sessionId, finalText: "", exitCode: result.code, error: (result.stderr || result.stdout).trim().slice(0, 500) };
    }
    const finalText = (body.result ?? "").trim();
    writeFileSync(join(spec.runDir, "last.txt"), finalText);
    const ok = result.code === 0 && !body.is_error;
    return { ok, sessionId: body.session_id ?? sessionId, finalText, exitCode: result.code, error: ok ? undefined : finalText || body.subtype };
  },
};
