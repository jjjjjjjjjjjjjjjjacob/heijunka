// Generic custom CLI harness adapter configured via `adapters.<id>` in policy.yaml.
// Lets any command-line coding agent plug into the orchestration loop without writing TypeScript.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomAdapterConfig } from "../../core/schema.ts";
import { parseVersion, run, which } from "../exec.ts";
import type { Detection, HarnessDetector, HarnessRunner, ProbeResult, RunOutcome, RunSpec } from "../types.ts";

function fieldAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (!cur || typeof cur !== "object" || !(seg in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function parseCustomOutput(
  stdout: string,
  cfg: Pick<CustomAdapterConfig, "output_format" | "result_field" | "session_id_field">,
): { sessionId: string | null; text: string } {
  const trimmed = stdout.trim();
  if (!trimmed || cfg.output_format === "text") return { sessionId: null, text: trimmed };
  if (cfg.output_format === "json") {
    try {
      const body = JSON.parse(trimmed);
      const textVal = fieldAt(body, cfg.result_field);
      const sidVal = fieldAt(body, cfg.session_id_field);
      return {
        sessionId: typeof sidVal === "string" && sidVal ? sidVal : null,
        text: typeof textVal === "string" ? textVal.trim() : trimmed,
      };
    } catch {
      return { sessionId: null, text: trimmed };
    }
  }
  // jsonl: scan every JSON object line; last result wins.
  let sessionId: string | null = null;
  const parts: string[] = [];
  let sawJson = false;
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const obj = JSON.parse(s);
      sawJson = true;
      const sid = fieldAt(obj, cfg.session_id_field);
      if (typeof sid === "string" && sid) sessionId = sid;
      const res = fieldAt(obj, cfg.result_field);
      if (typeof res === "string" && res) parts.push(res);
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return { sessionId, text: sawJson ? parts.join("").trim() : trimmed };
}

export function customArgs(
  cfg: CustomAdapterConfig,
  spec: Pick<RunSpec, "model" | "effort" | "resumeSessionId" | "systemPrompt" | "prompt">,
  systemFile: string,
): { args: string[]; stdin?: string } {
  const args = [...cfg.args];
  if (cfg.model_flag && spec.model) args.push(cfg.model_flag, spec.model);
  if (cfg.effort_flag && spec.effort) args.push(cfg.effort_flag, spec.effort);
  if (cfg.resume_flag && spec.resumeSessionId) args.push(cfg.resume_flag, spec.resumeSessionId);
  if (cfg.system_prompt_flag && !spec.resumeSessionId) {
    args.push(cfg.system_prompt_flag, cfg.system_prompt_mode === "text" ? spec.systemPrompt : systemFile);
  }
  const combinedPrompt = cfg.system_prompt_flag || spec.resumeSessionId ? spec.prompt : `${spec.systemPrompt.trim()}\n\n---\n\n${spec.prompt}`;
  if (cfg.prompt_mode === "arg") {
    args.push(combinedPrompt);
    return { args };
  }
  return { args, stdin: combinedPrompt };
}

export function createCustomDetector(id: string, cfg: CustomAdapterConfig): HarnessDetector {
  return {
    id,
    async detect(): Promise<Detection> {
      const bin = which(cfg.command);
      if (!bin) return { id, ok: false, bin: null, version: null, features: {}, error: `${cfg.command} not on PATH` };
      const version = await run([bin, ...cfg.version_args], { timeoutMs: 15_000 });
      return {
        id,
        ok: version.code === 0,
        bin,
        version: parseVersion(version.stdout || version.stderr),
        features: { custom: true, resume: Boolean(cfg.resume_flag), systemPrompt: Boolean(cfg.system_prompt_flag) },
        error: version.code === 0 ? undefined : (version.stderr || version.stdout).trim() || `${cfg.command} failed`,
      };
    },
    async probe(model: string, timeoutMs = 90_000): Promise<ProbeResult> {
      const bin = which(cfg.command);
      if (!bin) return { model, ok: false, detail: `${cfg.command} not on PATH` };
      const built = customArgs(cfg, { model, effort: "low", resumeSessionId: null, systemPrompt: "", prompt: "Reply with only: ok" }, "");
      const result = await run([bin, ...built.args], { cwd: tmpdir(), input: built.stdin, env: { ...process.env, ...cfg.env } as Record<string, string>, timeoutMs });
      if (result.timedOut) return { model, ok: false, detail: `timed out after ${timeoutMs}ms` };
      const parsed = parseCustomOutput(result.stdout, cfg);
      if (result.code === 0 && parsed.text) return { model, ok: true, detail: "answered" };
      return { model, ok: false, detail: (result.stderr || parsed.text || `exit ${result.code}`).trim().slice(0, 200) };
    },
  };
}

export function createCustomRunner(id: string, cfg: CustomAdapterConfig): HarnessRunner {
  return {
    id,
    capabilities: { resume: Boolean(cfg.resume_flag), inject: false, pin: false, skillDeny: false },
    async run(spec: RunSpec): Promise<RunOutcome> {
      const bin = which(cfg.command, spec.env);
      if (!bin) return { ok: false, sessionId: null, finalText: "", exitCode: null, error: `${cfg.command} not on PATH` };
      const systemFile = join(spec.runDir, "system.md");
      writeFileSync(systemFile, spec.systemPrompt);
      const built = customArgs(cfg, spec, systemFile);
      writeFileSync(join(spec.runDir, "command.json"), JSON.stringify([bin, ...built.args]));
      if (spec.resumeSessionId) spec.onSession?.(spec.resumeSessionId);
      const result = await run([bin, ...built.args], {
        cwd: spec.cwd,
        input: built.stdin,
        env: { ...spec.env, ...cfg.env },
        timeoutMs: spec.timeoutMs,
        idleTimeoutMs: spec.idleTimeoutMs,
        replaceEnv: true,
      });
      writeFileSync(join(spec.runDir, "stdout.txt"), result.stdout);
      writeFileSync(join(spec.runDir, "stderr.log"), result.stderr);
      if (result.timedOut) {
        const error = result.idle ? `stopped after ${spec.idleTimeoutMs}ms with no activity` : `timed out after ${spec.timeoutMs}ms`;
        return { ok: false, sessionId: spec.resumeSessionId, finalText: "", exitCode: result.code, error };
      }
      const parsed = parseCustomOutput(result.stdout, cfg);
      const sessionId = parsed.sessionId ?? spec.resumeSessionId;
      if (sessionId && !spec.resumeSessionId) spec.onSession?.(sessionId);
      writeFileSync(join(spec.runDir, "last.txt"), parsed.text);
      const ok = result.code === 0 && parsed.text.length > 0;
      return { ok, sessionId, finalText: parsed.text, exitCode: result.code, error: ok ? undefined : (result.stderr || parsed.text || `exit ${result.code}`).trim().slice(0, 500) };
    },
  };
}
