// Antigravity CLI (agy) detection, probes, and headless runs.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasFlags, parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, HarnessRunner, ProbeResult, RunOutcome, RunSpec, Sandbox } from "../types.ts";

const FLAGS = ["--print", "--output-format", "--model", "--effort", "--mode", "--sandbox", "--resume", "--settings", "--dangerously-skip-permissions"];
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function agySandboxArgs(sandbox: Sandbox): string[] {
  if (sandbox === "yolo") return ["--dangerously-skip-permissions"];
  if (sandbox === "read-only") return ["--mode", "plan", "--sandbox"];
  return ["--mode", "auto"];
}

export function agyArgs(spec: Pick<RunSpec, "model" | "effort" | "sandbox" | "resumeSessionId">): string[] {
  const args = ["-p", "--output-format", "json", ...agySandboxArgs(spec.sandbox)];
  if (spec.model) args.push("--model", spec.model);
  if (spec.effort && VALID_EFFORTS.has(spec.effort)) args.push("--effort", spec.effort);
  if (spec.resumeSessionId) args.push("--resume", spec.resumeSessionId);
  return args;
}

export function parseAgyOutput(stdout: string): { sessionId: string | null; text: string; isError: boolean } {
  const trimmed = stdout.trim();
  if (!trimmed) return { sessionId: null, text: "", isError: false };
  try {
    const body = JSON.parse(trimmed) as Record<string, unknown>;
    const sessionId =
      (typeof body.conversation_id === "string" && body.conversation_id) ||
      (typeof body.session_id === "string" && body.session_id) ||
      (typeof body.conversationId === "string" && body.conversationId) ||
      null;
    const text =
      (typeof body.result === "string" && body.result) ||
      (typeof body.response === "string" && body.response) ||
      (typeof body.text === "string" && body.text) ||
      "";
    return { sessionId, text: text.trim(), isError: Boolean(body.is_error || body.error) };
  } catch {
    return { sessionId: null, text: trimmed, isError: false };
  }
}

export const agyDetector: HarnessDetector = {
  id: "agy",

  async detect(): Promise<Detection> {
    const bin = which("agy");
    if (!bin) return { id: "agy", ok: false, bin: null, version: null, features: {}, error: "agy not on PATH" };
    const version = await run([bin, "--version"], { timeoutMs: 15_000 });
    const help = await run([bin, "--help"], { timeoutMs: 15_000 });
    const text = help.stdout + help.stderr;
    const features = hasFlags(text, FLAGS);
    features.plugin = /^\s+plugin\s/m.test(text);
    features.mcp = /^\s+mcp\s/m.test(text);
    return {
      id: "agy",
      ok: version.code === 0,
      bin,
      version: parseVersion(version.stdout),
      features,
      error: version.code === 0 ? undefined : version.stderr.trim() || "agy --version failed",
    };
  },

  async probe(model: string, timeoutMs = 90_000): Promise<ProbeResult> {
    const bin = which("agy");
    if (!bin) return { model, ok: false, detail: "agy not on PATH" };
    const args = [bin, "-p", "--output-format", "json", "--mode", "plan", ...(model ? ["--model", model] : []), "Reply with only: ok"];
    const result = await run(args, { cwd: tmpdir(), timeoutMs });
    if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
    const parsed = parseAgyOutput(result.stdout);
    if (result.code === 0 && !parsed.isError && parsed.text) return { model, ok: true, detail: "answered" };
    return { model, ok: false, detail: (parsed.text || result.stderr || result.stdout).trim().slice(0, 200) || `exit ${result.code}` };
  },
};

export const agyRunner: HarnessRunner = {
  id: "agy",
  capabilities: { resume: true, inject: false, pin: false, skillDeny: false },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const bin = which("agy", spec.env);
    if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: "agy not on PATH" };
    writeFileSync(join(spec.runDir, "system.md"), spec.systemPrompt);
    const args = agyArgs(spec);
    writeFileSync(join(spec.runDir, "command.json"), JSON.stringify([bin, ...args]));
    if (spec.resumeSessionId) spec.onSession?.(spec.resumeSessionId);
    const input = spec.resumeSessionId ? spec.prompt : `${spec.systemPrompt.trim()}\n\n---\n\n${spec.prompt}`;
    const result = await run([bin, ...args], {
      cwd: spec.cwd,
      input,
      env: spec.env,
      timeoutMs: spec.timeoutMs,
      idleTimeoutMs: spec.idleTimeoutMs,
      replaceEnv: true,
    });
    writeFileSync(join(spec.runDir, "stdout.json"), result.stdout);
    writeFileSync(join(spec.runDir, "stderr.log"), result.stderr);
    if (result.timedOut) {
      const error = result.idle ? `stopped after ${spec.idleTimeoutMs}ms with no activity` : `timed out after ${spec.timeoutMs}ms`;
      return { ok: false, sessionId: spec.resumeSessionId, finalText: "", exitCode: result.code, error };
    }
    const parsed = parseAgyOutput(result.stdout);
    const sessionId = parsed.sessionId ?? spec.resumeSessionId;
    if (sessionId && !spec.resumeSessionId) spec.onSession?.(sessionId);
    writeFileSync(join(spec.runDir, "last.txt"), parsed.text);
    const ok = result.code === 0 && !parsed.isError && parsed.text.length > 0;
    return { ok, sessionId, finalText: parsed.text, exitCode: result.code, error: ok ? undefined : (result.stderr || parsed.text || `exit ${result.code}`).trim().slice(0, 500) };
  },
};
