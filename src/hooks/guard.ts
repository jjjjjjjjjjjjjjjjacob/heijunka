// `heijunka hook guard`: dynamic PreToolUse / command guard driven entirely by the repo's
// `heijunka.yml` / `policy.yaml` (`workloads`, `gates.commands`, `capabilities.rules`).
// Zero hardcoded repository script names. Accepts Claude Code / Codex / agy PreToolUse JSON on
// stdin, or `--command "<cmd>" [--dir <dir>] [--mode advise|block] [--json]`.

import { resolve } from "node:path";
import { flagString, parseArgs } from "../cli/args.ts";
import { isGateCommand } from "../cli/host-commands.ts";
import { loadPolicy } from "../core/config.ts";
import { resolveProject } from "../core/paths.ts";
import type { Policy } from "../core/schema.ts";
import { matchWorkload, workloadSpec } from "../hosts/hosts.ts";
import type { HookInput } from "./hook.ts";

type Env = Record<string, string | undefined>;

export type GuardMode = "advise" | "block";

export type GuardDecision = {
  decision: "allow" | "advise" | "block";
  matched: boolean;
  command: string;
  workload: string | null;
  kind: string | null;
  gate: boolean;
  needs: string[];
  suggestedCommand: string | null;
  reason: string | null;
};

/** Extract a shell command string from Claude / Codex / agy PreToolUse tool_input. */
export function extractHookCommand(input: HookInput): string | null {
  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== "object") return null;
  for (const key of ["command", "cmd", "CommandLine", "command_line"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

const shellSingleQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const HAS_SHELL_OPERATORS = /[;&|\n\r<>]/;

/**
 * True when the shell command's leading invocation (after optional `cd ... &&`, env assignments,
 * or `exec`) is `heijunka run`. Commands that merely mention `heijunka run` later
 * (e.g. `echo heijunka run; bun run test`) return false.
 */
export function alreadyWrapped(command: string): boolean {
  let rest = command.trim();
  const cdPrefix = /^cd(?:\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+))?\s*&&\s*/;
  while (cdPrefix.test(rest)) {
    rest = rest.replace(cdPrefix, "");
  }
  const envAssign = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s;&|]*)\s+)*/;
  rest = rest.replace(envAssign, "");
  rest = rest.replace(/^exec\s+/, "");
  return /^(?:[^\s;&|]*\/)?heijunka\s+run(?:\s|$)/.test(rest);
}

/** Split a shell string into tokens for matching without executing anything. */
function tokenize(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Evaluate one shell command against the project's resolved policy (`workloads`, `gates.commands`,
 * `capabilities.rules`). Pure: tests can call this directly with any Policy.
 */
export function evaluateGuard(
  command: string,
  policy: Pick<Policy, "workloads" | "gates" | "capabilities" | "runs">,
  options: { mode?: GuardMode; env?: Env } = {},
): GuardDecision {
  const mode: GuardMode = options.mode ?? "advise";
  const trimmed = command.trim();
  if (!trimmed || alreadyWrapped(trimmed) || options.env?.HEIJUNKA_LEASE) {
    return { decision: "allow", matched: false, command: trimmed, workload: null, kind: null, gate: false, needs: [], suggestedCommand: null, reason: null };
  }
  const tokens = tokenize(trimmed);
  const workload = matchWorkload(tokens, policy.workloads);
  const spec = workload ? workloadSpec(workload) : null;
  const isGate = Boolean(spec?.gate) || isGateCommand(tokens, policy.gates.commands);
  const ruleNeeds = policy.capabilities.rules.filter((r) => isGateCommand(tokens, [r.when])).flatMap((r) => r.needs);
  const needs = [...new Set([...(workload?.needs ?? []), ...ruleNeeds])];
  const matched = Boolean(workload) || isGate || needs.length > 0;
  if (!matched) {
    return { decision: "allow", matched: false, command: trimmed, workload: null, kind: null, gate: false, needs: [], suggestedCommand: null, reason: null };
  }

  const parts = ["heijunka", "run"];
  if (workload) {
    parts.push("--workload", workload.name);
  } else {
    parts.push("--kind", "heavy");
    if (isGate) parts.push("--gate");
  }
  if (needs.length && !workload) parts.push("--needs", needs.join(","));
  else if (needs.length && workload) {
    const extraNeeds = needs.filter((n) => !(workload.needs ?? []).includes(n));
    if (extraNeeds.length) parts.push("--needs", extraNeeds.join(","));
  }
  const wait = workload?.wait || policy.runs.default_wait;
  if (wait) parts.push(`--wait=${wait}`);
  if (HAS_SHELL_OPERATORS.test(trimmed)) {
    parts.push("--", "sh", "-c", shellSingleQuote(trimmed));
  } else {
    parts.push("--", trimmed);
  }
  const suggestedCommand = parts.join(" ");

  const reasons: string[] = [];
  if (workload) reasons.push(`matches workload "${workload.name}" (${workload.kind})`);
  if (isGate) reasons.push("matches a full gate command (one per host at a time)");
  if (needs.length) reasons.push(`requires host capabilities: ${needs.join(", ")}`);
  const reason = `Run via heijunka so placement routes this safely across the fleet (${reasons.join("; ")}). Suggested: ${suggestedCommand}`;

  return {
    decision: mode,
    matched: true,
    command: trimmed,
    workload: workload?.name ?? null,
    kind: spec?.kind ?? (isGate || needs.length ? "heavy" : null),
    gate: isGate,
    needs,
    suggestedCommand,
    reason,
  };
}

/** Format a GuardDecision as Claude Code / Codex / agy PreToolUse hook JSON, or null to allow silently. */
export function formatGuardHookOutput(result: GuardDecision): Record<string, unknown> | null {
  if (!result.matched || result.decision === "allow") return null;
  if (result.decision === "block") {
    return {
      decision: "block",
      reason: result.reason,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: result.reason,
        additionalContext: result.reason,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: result.reason,
    },
  };
}

export async function guardCommand(argv: string[], env: Env = process.env): Promise<number> {
  const args = parseArgs(argv, ["command", "dir", "mode", "harness"]);
  const explicitCommand = flagString(args, "command");
  const modeRaw = flagString(args, "mode");
  const mode: GuardMode = modeRaw === "block" ? "block" : "advise";
  let command = explicitCommand ?? "";
  let cwd = flagString(args, "dir") ?? "";
  const fromStdin = explicitCommand === undefined;

  if (fromStdin) {
    try {
      const raw = await Bun.stdin.text();
      if (raw.trim()) {
        const input = JSON.parse(raw) as HookInput;
        command = extractHookCommand(input) ?? "";
        if (!cwd && input.cwd) cwd = input.cwd;
      }
    } catch {
      // Malformed stdin in hook mode: never fail the harness.
      return 0;
    }
  }

  const projectDir = resolve(cwd || process.cwd());
  const policy = loadPolicy({ project: resolveProject(projectDir), env }).value;
  const result = evaluateGuard(command, policy, { mode, env });

  if (args.flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.decision === "block" && !fromStdin ? 2 : 0;
  }

  if (!fromStdin) {
    if (!result.matched) {
      process.stdout.write("allow\n");
      return 0;
    }
    process.stdout.write(`${result.decision}: ${result.reason}\n`);
    return result.decision === "block" ? 2 : 0;
  }

  const hookOut = formatGuardHookOutput(result);
  if (hookOut) process.stdout.write(`${JSON.stringify(hookOut)}\n`);
  return 0;
}
