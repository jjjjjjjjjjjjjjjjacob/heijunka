// Claude Code detection and model probes.

import { tmpdir } from "node:os";
import { hasFlags, parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, ProbeResult } from "../types.ts";

const FLAGS = [
  "--append-system-prompt-file",
  "--plugin-dir",
  "--mcp-config",
  "--output-format",
  "--resume",
  "--effort",
  "--permission-mode",
  "--disallowedTools",
  "--bg",
];

export const claudeDetector: HarnessDetector = {
  id: "claude",

  async detect(): Promise<Detection> {
    const bin = which("claude");
    if (!bin) return { id: "claude", ok: false, bin: null, version: null, features: {}, error: "claude not on PATH" };
    const version = await run([bin, "--version"], { timeoutMs: 15_000 });
    const help = await run([bin, "--help"], { timeoutMs: 15_000 });
    const text = help.stdout + help.stderr;
    const features = hasFlags(text, FLAGS);
    // Help documents this flag only inside another entry, as --append-system-prompt[-file].
    features["--append-system-prompt-file"] ||= text.includes("--append-system-prompt[-file]");
    return {
      id: "claude",
      ok: version.code === 0,
      bin,
      version: parseVersion(version.stdout),
      features,
      error: version.code === 0 ? undefined : version.stderr.trim() || "claude --version failed",
    };
  },

  async probe(model: string, timeoutMs = 90_000): Promise<ProbeResult> {
    const bin = which("claude");
    if (!bin) return { model, ok: false, detail: "claude not on PATH" };
    const result = await run([bin, "-p", "--model", model, "--max-turns", "1", "--output-format", "json", "Reply with only: ok"], {
      cwd: tmpdir(),
      timeoutMs,
    });
    if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
    try {
      const body = JSON.parse(result.stdout) as { is_error?: boolean; result?: string; modelUsage?: Record<string, unknown> };
      const used = body.modelUsage ? Object.keys(body.modelUsage).join(",") : "";
      if (body.is_error || result.code !== 0) return { model, ok: false, detail: (body.result ?? result.stderr).trim().slice(0, 200) };
      return { model, ok: true, detail: used || "answered" };
    } catch {
      return { model, ok: false, detail: (result.stderr || result.stdout).trim().slice(0, 200) || `exit ${result.code}` };
    }
  },
};
