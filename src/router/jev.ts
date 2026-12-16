// Optional fast classifier client (TypeSafe System One / Jev). Disabled by default; enable in
// policy.yaml with `router.jev.enabled: true` and `TYPESAFE_API_KEY` or `JEV_API_KEY`.
// One attempt, hard timeout, never throws: every failure returns null so callers fall back.

export const JEV_MODEL = "jev-1.13.0";

type Env = Record<string, string | undefined>;

export type JevQuestion =
  | { type: "noul"; instructions: unknown; criteria?: { true?: unknown; false?: unknown } }
  | { type: "choice"; instructions: unknown; criteria: Record<string, unknown> }
  | { type: "score"; instructions: unknown; criteria: unknown[] };

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: "score"; score: number; probabilities: Record<string, number>; legend: Record<string, string>; confidence: number };

export type JevResult = { model: string; answers: Record<string, JevAnswer>; latencyMs: number };

/** Key lookup order: TYPESAFE_API_KEY, then JEV_API_KEY. */
export function jevApiKey(env: Env = process.env): string | null {
  for (const value of [env.TYPESAFE_API_KEY, env.JEV_API_KEY]) if (value?.trim()) return value.trim();
  return null;
}

export async function askJev(
  state: unknown,
  questions: Record<string, JevQuestion>,
  options: { apiKey: string; timeoutMs?: number; model?: string; baseUrl?: string },
): Promise<JevResult | null> {
  const baseUrl = (options.baseUrl ?? process.env.JEV_API_BASE ?? "https://api.typesafe.ai").replace(/\/+$/, "");
  const model = options.model ?? JEV_MODEL;
  const started = performance.now();
  try {
    const response = await fetch(`${baseUrl}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, state, questions }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 2000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { model?: string; answers?: Record<string, JevAnswer> };
    if (!body?.answers) return null;
    for (const id of Object.keys(questions)) if (!body.answers[id]) return null;
    return { model: body.model ?? model, answers: body.answers, latencyMs: Math.round(performance.now() - started) };
  } catch {
    return null;
  }
}

// ---- Sub-plan 04: the context-free routing questions ----

import { EFFORTS, type Effort } from "../core/schema.ts";

export type JevVerdict = {
  kind: "judgment" | "mechanical";
  /** Probabilities, 0 to 1. */
  writes: number;
  needsHuman: number;
  urgent: number;
  machineControl: number;
  effort: Effort;
  latencyMs: number;
};

// Five effort levels map one to one onto heijunka's EFFORTS (low .. max). Wording follows jev-router.
const EFFORT_CRITERIA = [
  "Quick: a short question or answer, a status check, a small mechanical edit such as a rename, a config value, or a git command.",
  "Regular work with a clear goal that someone will review: implement a feature or change, write tests, write or revise documents or plans, or do a focused analysis.",
  "Work where verification decides success: debug or fix a problem, review code, tune performance, do an in-depth investigation, or handle edge cases that must be reproduced and tested.",
  "Edge-case-dense work where a first attempt usually fails: security-sensitive code, parsers, concurrency, storage engines, migrations of live data, or numerical analysis.",
  "Fully autonomous, mission-critical work: build and verify a whole system end to end, audit critical software, or solve a very hard problem with no human in the loop.",
];

export const ROUTING_QUESTIONS: Record<string, JevQuestion> = {
  kind: {
    type: "choice",
    instructions: "Which kind of work does the task in `brief` ask for?",
    criteria: {
      mechanical:
        "Well-scoped work whose result someone will check: implement a specified change, run commands, search or read code, gather facts, or make mechanical edits.",
      judgment:
        "Judgment that others rely on without redoing: review code or plans, verify a change, design or architecture decisions, root-cause debugging, or user-facing copy or UI.",
    },
  },
  writes: {
    type: "noul",
    instructions: "Does the task in `brief` require changing files, data, or systems, rather than only reading, reviewing, researching, or answering?",
  },
  needs_human: {
    type: "noul",
    instructions:
      "Does the task in `brief` need a decision, a credential, an approval, a payment, or a physical action that only a human can give before the work can start?",
  },
  urgent: {
    type: "noul",
    instructions:
      "Does `brief` say the work is urgent or must interrupt other work now, for example a production outage, a broken build that blocks others, or an explicit 'stop' or 'now'?",
  },
  machine_control: {
    type: "noul",
    instructions:
      "Is the task in `brief` mainly operating the machine: running shell commands, simulators or devices, local builds, infrastructure CLIs, or computer use, rather than writing product code, designing, reviewing, or reasoning?",
  },
  effort: {
    type: "score",
    instructions: "How much independent verification and edge-case testing does the work in `brief` need?",
    criteria: EFFORT_CRITERIA,
  },
};

export async function classifyBrief(
  brief: string,
  options: { apiKey?: string | null; timeoutMs?: number } = {},
): Promise<JevVerdict | null> {
  const apiKey = options.apiKey === undefined ? jevApiKey() : options.apiKey;
  if (!apiKey) return null;
  const result = await askJev({ brief: brief.slice(0, 4000) }, ROUTING_QUESTIONS, { apiKey, timeoutMs: options.timeoutMs });
  if (!result) return null;
  const a = result.answers;
  const noul = (key: string) => (a[key]?.type === "noul" ? (a[key] as { noul: number }).noul : 0);
  const kind = a.kind?.type === "choice" && a.kind.choice === "judgment" ? "judgment" : "mechanical";
  // Jev's score is 0-based: 0 is the first criterion (low), 4 the last (max). Verified live 2026-10-13.
  const score = a.effort?.type === "score" ? Math.round(a.effort.score) : 2;
  return {
    kind,
    writes: noul("writes"),
    needsHuman: noul("needs_human"),
    urgent: noul("urgent"),
    machineControl: noul("machine_control"),
    effort: EFFORTS[Math.min(Math.max(score, 0), EFFORTS.length - 1)]!,
    latencyMs: result.latencyMs,
  };
}
