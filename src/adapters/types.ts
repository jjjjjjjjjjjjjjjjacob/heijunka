// Harness adapter contract. One folder per harness under src/adapters/.
// Sub-plan 01 implements detect() and model probes. Spawn, resume, inject and pin arrive in
// sub-plans 02 and 07.

export type Detection = {
  id: string;
  ok: boolean;
  bin: string | null;
  version: string | null;
  features: Record<string, boolean>;
  error?: string;
};

export type ProbeResult = { model: string; ok: boolean; detail: string };

export interface HarnessDetector {
  id: string;
  detect(): Promise<Detection>;
  /** Send a tiny prompt to one model and report whether it answered. Costs one short call. */
  probe(model: string, timeoutMs?: number): Promise<ProbeResult>;
}

// ---- Sub-plan 02: headless runs ----

export type Sandbox = "read-only" | "write" | "yolo";

export type RunSpec = {
  runId: string;
  runDir: string;
  cwd: string;
  instanceId: string;
  model: string;
  effort: string;
  sandbox: Sandbox;
  /** Role, memory and protocol text, appended to the harness system prompt. */
  systemPrompt: string;
  prompt: string;
  /** Resume this harness session instead of starting a new one. */
  resumeSessionId: string | null;
  /** Full child env (already scrubbed of the parent's harness session variables). */
  env: Record<string, string>;
  /** The heijunka command for the MCP server, for example ["/path/heijunka"]. */
  heijunkaCommand: string[];
  /** Env the heijunka MCP server needs to identify the run. */
  mcpEnv: Record<string, string>;
  skillsDeny: string[];
  /** The hard cap on one run. */
  timeoutMs: number;
  /** Stop a run only after this long with no activity. Adapters that can see activity use it. */
  idleTimeoutMs?: number;
  /** Called as soon as the harness session id is known. */
  onSession?: (sessionId: string) => void;
};

export type RunOutcome = {
  ok: boolean;
  sessionId: string | null;
  finalText: string;
  exitCode: number | null;
  error?: string;
};

export interface HarnessRunner {
  id: string;
  capabilities: { resume: boolean; inject: boolean; pin: boolean; skillDeny: boolean };
  run(spec: RunSpec): Promise<RunOutcome>;
}
