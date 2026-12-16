// Pi CLI (`pi -p --mode json`) detection, probes, and headless runs.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasFlags, parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, HarnessRunner, ProbeResult, RunOutcome, RunSpec } from "../types.ts";

const FLAGS = ["--print", "--mode", "--model", "--append-system-prompt", "--session", "--no-session", "--provider"];

export function piArgs(spec: Pick<RunSpec, "model" | "effort" | "resumeSessionId">, systemFile: string): string[] {
  const args = ["-p", "--mode", "json", "--append-system-prompt", systemFile];
  if (spec.model) {
    const modelArg = spec.effort && !spec.model.includes(":") ? `${spec.model}:${spec.effort}` : spec.model;
    args.push("--model", modelArg);
  }
  if (spec.resumeSessionId) args.push("--session", spec.resumeSessionId);
  return args;
}

/** Parse Pi JSON/NDJSON stream or fallback plain text. */
export function parsePiOutput(stdout: string): { sessionId: string | null; text: string; error: string | null } {
  let sessionId: string | null = null;
  let error: string | null = null;
  let lastAssistant = "";
  const deltas: string[] = [];
  let sawJson = false;
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const ev = JSON.parse(s) as Record<string, unknown>;
      sawJson = true;
      const sid =
        (typeof ev.sessionId === "string" && ev.sessionId) ||
        (typeof ev.session_id === "string" && ev.session_id) ||
        (typeof ev.session === "string" && ev.session) ||
        null;
      if (sid) sessionId = sid;
      if (ev.type === "error" || ev.error) {
        error ??= typeof ev.message === "string" ? ev.message : typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error);
      }
      if (typeof ev.result === "string") lastAssistant = ev.result;
      else if (typeof ev.text === "string" && ev.type !== "user") deltas.push(ev.text);
      else if (ev.type === "message_end" || ev.type === "turn_end") {
        const msg = ev.message as { role?: string; content?: unknown } | undefined;
        if (msg?.role === "assistant") {
          if (typeof msg.content === "string") lastAssistant = msg.content;
          else if (Array.isArray(msg.content)) {
            const joined = msg.content
              .map((c) => (typeof c === "object" && c && "text" in c && typeof (c as { text: unknown }).text === "string" ? (c as { text: string }).text : ""))
              .join("");
            if (joined) lastAssistant = joined;
          }
        }
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  const text = sawJson ? (lastAssistant || deltas.join("")).trim() : stdout.trim();
  return { sessionId, text, error };
}

export const piDetector: HarnessDetector = {
  id: "pi",

  async detect(): Promise<Detection> {
    const bin = which("pi");
    if (!bin) return { id: "pi", ok: false, bin: null, version: null, features: {}, error: "pi not on PATH" };
    const version = await run([bin, "--version"], { timeoutMs: 15_000 });
    const help = await run([bin, "--help"], { timeoutMs: 15_000 });
    return {
      id: "pi",
      ok: version.code === 0,
      bin,
      version: parseVersion(version.stdout),
      features: hasFlags(help.stdout + help.stderr, FLAGS),
      error: version.code === 0 ? undefined : version.stderr.trim() || "pi --version failed",
    };
  },

  async probe(model: string, timeoutMs = 90_000): Promise<ProbeResult> {
    const bin = which("pi");
    if (!bin) return { model, ok: false, detail: "pi not on PATH" };
    const args = [bin, "-p", "--mode", "json", "--no-session", ...(model ? ["--model", model] : []), "Reply with only: ok"];
    const result = await run(args, { cwd: tmpdir(), timeoutMs });
    if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
    const parsed = parsePiOutput(result.stdout);
    if (result.code === 0 && !parsed.error && parsed.text) return { model, ok: true, detail: "answered" };
    return { model, ok: false, detail: (parsed.error || result.stderr || result.stdout).trim().slice(0, 200) || `exit ${result.code}` };
  },
};

export const piRunner: HarnessRunner = {
  id: "pi",
  capabilities: { resume: true, inject: false, pin: false, skillDeny: false },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const bin = which("pi", spec.env);
    if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: "pi not on PATH" };
    const systemFile = join(spec.runDir, "system.md");
    writeFileSync(systemFile, spec.systemPrompt);
    const args = [...piArgs(spec, systemFile), spec.prompt];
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
    const parsed = parsePiOutput(result.stdout);
    const sessionId = parsed.sessionId ?? spec.resumeSessionId;
    if (sessionId && !spec.resumeSessionId) spec.onSession?.(sessionId);
    writeFileSync(join(spec.runDir, "last.txt"), parsed.text);
    const ok = result.code === 0 && !parsed.error && parsed.text.length > 0;
    return { ok, sessionId, finalText: parsed.text, exitCode: result.code, error: ok ? undefined : (parsed.error || result.stderr || `exit ${result.code}`).trim().slice(0, 500) };
  },
};
