// OpenCode CLI (`opencode run`) detection, probes, and headless runs.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasFlags, parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, HarnessRunner, ProbeResult, RunOutcome, RunSpec } from "../types.ts";

const RUN_FLAGS = ["--format", "--model", "--session", "--continue", "--agent", "--file"];

export function opencodeArgs(spec: Pick<RunSpec, "model" | "resumeSessionId">, prompt: string): string[] {
  const args = ["run", "--format", "json"];
  if (spec.model) args.push("--model", spec.model);
  if (spec.resumeSessionId) args.push("--session", spec.resumeSessionId);
  args.push(prompt);
  return args;
}

/** Parse OpenCode NDJSON stream (or single JSON object / fallback plain text). */
export function parseOpenCodeOutput(stdout: string): { sessionId: string | null; text: string; error: string | null } {
  let sessionId: string | null = null;
  let error: string | null = null;
  const chunks: string[] = [];
  let sawJson = false;
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const ev = JSON.parse(s) as Record<string, unknown>;
      sawJson = true;
      const sid =
        (typeof ev.sessionID === "string" && ev.sessionID) ||
        (typeof ev.session_id === "string" && ev.session_id) ||
        (typeof ev.sessionId === "string" && ev.sessionId) ||
        null;
      if (sid) sessionId = sid;
      if (ev.type === "error" || ev.error) {
        const msg = typeof ev.message === "string" ? ev.message : typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error);
        error ??= msg;
      }
      const part = ev.part as Record<string, unknown> | undefined;
      if (ev.type === "text" && typeof part?.text === "string") chunks.push(part.text);
      else if (ev.type === "text" && typeof ev.text === "string") chunks.push(ev.text);
      else if (typeof ev.result === "string") chunks.push(ev.result);
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  const text = sawJson ? chunks.join("").trim() : stdout.trim();
  return { sessionId, text, error };
}

export const opencodeDetector: HarnessDetector = {
  id: "opencode",

  async detect(): Promise<Detection> {
    const bin = which("opencode");
    if (!bin) return { id: "opencode", ok: false, bin: null, version: null, features: {}, error: "opencode not on PATH" };
    const version = await run([bin, "--version"], { timeoutMs: 15_000 });
    const help = await run([bin, "run", "--help"], { timeoutMs: 15_000 });
    return {
      id: "opencode",
      ok: version.code === 0,
      bin,
      version: parseVersion(version.stdout),
      features: hasFlags(help.stdout + help.stderr, RUN_FLAGS),
      error: version.code === 0 ? undefined : version.stderr.trim() || "opencode --version failed",
    };
  },

  async probe(model: string, timeoutMs = 90_000): Promise<ProbeResult> {
    const bin = which("opencode");
    if (!bin) return { model, ok: false, detail: "opencode not on PATH" };
    const args = [bin, "run", "--format", "json", ...(model ? ["--model", model] : []), "Reply with only: ok"];
    const result = await run(args, { cwd: tmpdir(), timeoutMs });
    if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
    const parsed = parseOpenCodeOutput(result.stdout);
    if (result.code === 0 && !parsed.error && parsed.text) return { model, ok: true, detail: "answered" };
    return { model, ok: false, detail: (parsed.error || result.stderr || result.stdout).trim().slice(0, 200) || `exit ${result.code}` };
  },
};

export const opencodeRunner: HarnessRunner = {
  id: "opencode",
  capabilities: { resume: true, inject: false, pin: false, skillDeny: false },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const bin = which("opencode", spec.env);
    if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: "opencode not on PATH" };
    writeFileSync(join(spec.runDir, "system.md"), spec.systemPrompt);
    const prompt = spec.resumeSessionId ? spec.prompt : `${spec.systemPrompt.trim()}\n\n---\n\n${spec.prompt}`;
    const args = opencodeArgs(spec, prompt);
    writeFileSync(join(spec.runDir, "command.json"), JSON.stringify([bin, ...args.slice(0, -1), "<prompt>"]));
    if (spec.resumeSessionId) spec.onSession?.(spec.resumeSessionId);
    const result = await run([bin, ...args], {
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: spec.timeoutMs,
      idleTimeoutMs: spec.idleTimeoutMs,
      replaceEnv: true,
    });
    writeFileSync(join(spec.runDir, "events.jsonl"), result.stdout);
    writeFileSync(join(spec.runDir, "stderr.log"), result.stderr);
    if (result.timedOut) {
      const error = result.idle ? `stopped after ${spec.idleTimeoutMs}ms with no activity` : `timed out after ${spec.timeoutMs}ms`;
      return { ok: false, sessionId: spec.resumeSessionId, finalText: "", exitCode: result.code, error };
    }
    const parsed = parseOpenCodeOutput(result.stdout);
    const sessionId = parsed.sessionId ?? spec.resumeSessionId;
    if (sessionId && !spec.resumeSessionId) spec.onSession?.(sessionId);
    writeFileSync(join(spec.runDir, "last.txt"), parsed.text);
    const ok = result.code === 0 && !parsed.error && parsed.text.length > 0;
    return { ok, sessionId, finalText: parsed.text, exitCode: result.code, error: ok ? undefined : (parsed.error || result.stderr || `exit ${result.code}`).trim().slice(0, 500) };
  },
};
