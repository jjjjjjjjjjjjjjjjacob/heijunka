// Codex CLI detection and model probes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasFlags, parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, ProbeResult } from "../types.ts";

const EXEC_FLAGS = ["--json", "--output-last-message", "--output-schema", "--ephemeral", "--sandbox", "--profile", "--worktree"];

export const codexDetector: HarnessDetector = {
  id: "codex",

  async detect(): Promise<Detection> {
    const bin = which("codex");
    if (!bin) return { id: "codex", ok: false, bin: null, version: null, features: {}, error: "codex not on PATH" };
    const version = await run([bin, "--version"], { timeoutMs: 15_000 });
    const execHelp = await run([bin, "exec", "--help"], { timeoutMs: 15_000 });
    const topHelp = await run([bin, "--help"], { timeoutMs: 15_000 });
    const top = topHelp.stdout + topHelp.stderr;
    const features = hasFlags(execHelp.stdout + execHelp.stderr, EXEC_FLAGS);
    features["exec resume"] = /\bresume\b/.test(execHelp.stdout + execHelp.stderr);
    features.queue = /^\s+queue\s/m.test(top);
    features.plugin = /^\s+plugin\s/m.test(top);
    return {
      id: "codex",
      ok: version.code === 0,
      bin,
      version: parseVersion(version.stdout),
      features,
      error: version.code === 0 ? undefined : version.stderr.trim() || "codex --version failed",
    };
  },

  async probe(model: string, timeoutMs = 120_000): Promise<ProbeResult> {
    const bin = which("codex");
    if (!bin) return { model, ok: false, detail: "codex not on PATH" };
    const dir = mkdtempSync(join(tmpdir(), "heijunka-probe-"));
    const out = join(dir, "last.txt");
    try {
      const result = await run(
        [bin, "exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", dir, "-m", model, "-o", out, "Reply with only: ok"],
        { timeoutMs },
      );
      if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
      const last = await Bun.file(out)
        .text()
        .catch(() => "");
      // Judge by exit code and the last message. Codex also prints ERROR lines for unrelated
      // MCP servers (for example one that is not running), which do not mean the model failed.
      if (result.code === 0 && last.trim()) return { model, ok: true, detail: "answered" };
      const errors = (result.stderr + result.stdout).split("\n").filter((line) => /\bERROR\b|error/i.test(line));
      const relevant = errors.find((line) => !/rmcp|mcp/i.test(line)) ?? errors[0] ?? result.stderr.trim();
      return { model, ok: false, detail: relevant.slice(0, 200) || `exit ${result.code}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};
