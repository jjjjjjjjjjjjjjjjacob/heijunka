// System-one calls that need context: Haiku 5.5 through `claude -p`. This is the one place heijunka
// uses Haiku (the owner's scoped exception to "never Haiku": the router only).
//
// Each call runs with --safe-mode (no hooks, plugins, MCP servers or CLAUDE.md), no tools, no
// session persistence, and a JSON schema for structured output. Results are validated with zod,
// cached by input hash in hub.db, and audited. A failure returns null; callers fall back.

import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { z } from "zod";
import { run, which } from "../adapters/exec.ts";
import { audit } from "../core/audit.ts";
import { HARNESS_SESSION_VARS } from "../core/identity.ts";
import { resolveModel } from "../core/profile.ts";
import type { Policy } from "../core/schema.ts";
import { harnessEnv } from "../runner/auth.ts";
import type { Db } from "../store/db.ts";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export type S1Result<T> = { value: T; cached: boolean; ms: number };

export type S1Options = { db?: Db | null; policy: Policy; timeoutMs?: number; actor?: string; noCache?: boolean };

export function s1Env(policy: Pick<Policy, "runs">, baseEnv: Record<string, string | undefined> = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined && !HARNESS_SESSION_VARS.includes(k) && !k.startsWith("HEIJUNKA_")) clean[k] = v;
  const resolved = harnessEnv("claude", clean, policy);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(resolved)) if (v !== undefined) out[k] = v;
  return out;
}

export async function askS1<T>(kind: string, system: string, input: unknown, schema: z.ZodType<T>, options: S1Options): Promise<S1Result<T> | null> {
  if (!options.policy.router.s1_enabled) return null;
  const model = resolveModel(options.policy, options.policy.router.s1_model);
  const payload = JSON.stringify(input, null, 1);
  const key = createHash("sha256").update(`${kind}\n${model}\n${system}\n${payload}`).digest("hex");
  const started = performance.now();

  if (options.db && !options.noCache) {
    const row = options.db
      .query<{ output: string; created_at: number }, [string]>("SELECT output, created_at FROM router_cache WHERE key = ?1")
      .get(key);
    if (row && Date.now() - row.created_at < CACHE_TTL_MS) {
      const parsed = schema.safeParse(JSON.parse(row.output));
      if (parsed.success) return { value: parsed.data, cached: true, ms: Math.round(performance.now() - started) };
    }
  }

  const bin = which("claude");
  if (!bin) return null;
  const jsonSchema = JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" }));
  const result = await run(
    [
      bin,
      "-p",
      "--safe-mode",
      "--model",
      model,
      "--effort",
      "low",
      "--output-format",
      "json",
      "--json-schema",
      jsonSchema,
      "--tools",
      "",
      "--no-session-persistence",
      "--system-prompt",
      system,
    ],
    { cwd: tmpdir(), input: payload, env: s1Env(options.policy), replaceEnv: true, timeoutMs: options.timeoutMs ?? options.policy.router.s1_timeout_ms },
  );
  const ms = Math.round(performance.now() - started);
  let value: T | null = null;
  let error: string | undefined;
  try {
    const body = JSON.parse(result.stdout) as { is_error?: boolean; structured_output?: unknown; result?: string };
    if (body.is_error) error = body.result ?? "error";
    else {
      const parsed = schema.safeParse(body.structured_output ?? JSON.parse(body.result ?? "null"));
      if (parsed.success) value = parsed.data;
      else error = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    }
  } catch (e) {
    error = result.timedOut ? "timeout" : (result.stderr || result.stdout || String(e)).trim().slice(0, 300);
  }
  audit(options.actor ?? "router", "router.s1", { kind }, { model, ms, ok: value !== null, error });
  if (value === null) return null;
  if (options.db) {
    options.db
      .query("INSERT INTO router_cache (key, kind, output, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET output = excluded.output, created_at = excluded.created_at")
      .run(key, kind, JSON.stringify(value), Date.now());
  }
  return { value, cached: false, ms };
}
