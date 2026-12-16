// Codex headless runs: `codex exec --json`. The thread id comes from the `thread.started` event.
// Heijunka's MCP server is added with -c overrides, so nothing in ~/.codex changes. The Codex
// sandbox blocks writes to heijunka's state dir, so agents send mail through the MCP tools, which
// Codex runs outside the sandbox.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, which } from "../exec.ts";
import type { HarnessRunner, RunOutcome, RunSpec, Sandbox } from "../types.ts";

/** A TOML value for a -c override. JSON strings and arrays of strings are valid TOML. */
export function toml(value: string | string[] | Record<string, string>): string {
  if (typeof value === "string" || Array.isArray(value)) return JSON.stringify(value);
  return `{ ${Object.entries(value)
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
    .join(", ")} }`;
}

export function codexSandboxArgs(sandbox: Sandbox, resume: boolean): string[] {
  if (sandbox === "yolo") return ["--dangerously-bypass-approvals-and-sandbox"];
  const mode = sandbox === "read-only" ? "read-only" : "workspace-write";
  // `exec resume` has no -s flag; the config key does the same job.
  return resume ? ["-c", `sandbox_mode=${toml(mode)}`] : ["-s", mode];
}

export function codexArgs(spec: RunSpec, outFile: string): string[] {
  const resume = Boolean(spec.resumeSessionId);
  const [command, ...args] = spec.heijunkaCommand;
  const overrides = [
    `model_reasoning_effort=${toml(spec.effort)}`,
    `developer_instructions=${toml(spec.systemPrompt)}`,
    `mcp_servers.heijunka.command=${toml(command!)}`,
    `mcp_servers.heijunka.args=${toml([...args, "mcp"])}`,
    `mcp_servers.heijunka.env=${toml(spec.mcpEnv)}`,
    `mcp_servers.heijunka.default_tools_approval_mode=${toml("approve")}`,
  ];
  // Per-run skill deny: skills.config entries with enabled=false.
  if (spec.skillsDeny.length) {
    overrides.push(`skills.config=[${spec.skillsDeny.map((name) => `{ name = ${JSON.stringify(name)}, enabled = false }`).join(", ")}]`);
  }
  return [
    "exec",
    ...(resume ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    ...(resume ? [] : ["-C", spec.cwd]),
    "-m",
    spec.model,
    ...codexSandboxArgs(spec.sandbox, resume),
    ...overrides.flatMap((o) => ["-c", o]),
    "-o",
    outFile,
    ...(resume ? [spec.resumeSessionId!] : []),
    "-",
  ];
}

/** The thread id from `codex exec --json` output. */
export function parseThreadId(jsonl: string): string | null {
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: string; thread_id?: string };
      if (event.type === "thread.started" && event.thread_id) return event.thread_id;
    } catch {
      // Not an event line.
    }
  }
  return null;
}

/** The first error message in the event stream, if any. */
function parseError(jsonl: string): string | null {
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: string; message?: string; error?: { message?: string } };
      if (event.type === "error" || event.type === "turn.failed") return event.message ?? event.error?.message ?? line;
    } catch {
      // Not an event line.
    }
  }
  return null;
}

export const codexRunner: HarnessRunner = {
  id: "codex",
  // pin: tmux + `codex resume`. inject: `codex queue --thread` reaches a live TUI.
  capabilities: { resume: true, inject: true, pin: true, skillDeny: true },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const bin = which("codex", spec.env);
    if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: "codex not on PATH" };
    const outFile = join(spec.runDir, "last.txt");
    writeFileSync(join(spec.runDir, "system.md"), spec.systemPrompt);
    const args = codexArgs(spec, outFile);
    writeFileSync(join(spec.runDir, "command.json"), JSON.stringify([bin, ...args]));
    if (spec.resumeSessionId) spec.onSession?.(spec.resumeSessionId);
    const result = await run([bin, ...args], {
      cwd: spec.cwd,
      input: spec.prompt,
      env: spec.env,
      timeoutMs: spec.timeoutMs,
      // `codex exec --json` streams an event per step, so its output is the activity signal.
      idleTimeoutMs: spec.idleTimeoutMs,
      replaceEnv: true,
    });
    writeFileSync(join(spec.runDir, "events.jsonl"), result.stdout);
    writeFileSync(join(spec.runDir, "stderr.log"), result.stderr);
    const sessionId = parseThreadId(result.stdout) ?? spec.resumeSessionId;
    if (sessionId && !spec.resumeSessionId) spec.onSession?.(sessionId);
    let finalText = "";
    try {
      finalText = readFileSync(outFile, "utf8").trim();
    } catch {
      // No last message: the run failed or the model refused.
    }
    if (result.timedOut) {
      const error = result.idle ? `stopped after ${spec.idleTimeoutMs}ms with no activity` : `timed out after ${spec.timeoutMs}ms`;
      return { ok: false, sessionId, finalText, exitCode: result.code, error };
    }
    // A refused model can exit 0 with an empty last message. Judge by both.
    const ok = result.code === 0 && finalText.length > 0;
    const error = ok ? undefined : (parseError(result.stdout) ?? (result.stderr.trim().split("\n").at(-1) || `exit ${result.code}`));
    return { ok, sessionId, finalText, exitCode: result.code, error };
  },
};
