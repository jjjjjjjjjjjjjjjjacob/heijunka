// The policy clamp. Whatever the router proposes, heijunka enforces:
//   - effort stays inside the chosen profile's range;
//   - Fable runs only when a role profile, the task, or the policy names it;
//   - a model that doctor's probe found unavailable falls back (sol -> astra, then the table);
//   - a machine-control task goes to the operator role when one exists.

import { clampEffort, resolveModel } from "../core/profile.ts";
import { EFFORTS, type Effort, type Policy, type Role } from "../core/schema.ts";

export type Availability = Map<string, boolean>;

export type Clamped = {
  profileIndex: number;
  harness: string;
  modelAlias: string;
  model: string;
  effort: Effort;
  notes: string[];
};

export function availabilityFrom(probes: { harness: string; model: string; ok: number | boolean }[]): Availability {
  return new Map(probes.map((p) => [`${p.harness}:${p.model}`, Boolean(p.ok)]));
}

function isFable(policy: Policy, alias: string): boolean {
  return alias === "fable" || resolveModel(policy, alias) === resolveModel(policy, "fable");
}

/** True when the brief or task names Fable explicitly. */
export function namesFable(text: string): boolean {
  return /\bfable\b/i.test(text);
}

export function clampProfile(
  policy: Policy,
  role: Role,
  proposal: { profileIndex?: number; effort?: Effort | null; fableNamed?: boolean },
  availability: Availability = new Map(),
): Clamped {
  const notes: string[] = [];
  let index = proposal.profileIndex ?? 0;
  if (!role.profiles[index]) {
    notes.push(`profile ${index} does not exist; used profile 0`);
    index = 0;
  }
  const profile = role.profiles[index]!;
  let harness = profile.harness;
  let alias = profile.model;
  let effort = clampEffort(profile, proposal.effort ?? policy.models.default.effort);
  if (proposal.effort && effort !== proposal.effort) notes.push(`effort ${proposal.effort} clamped to ${effort}`);

  // Fable: a role profile that lists it names it; so does the task text or policy "allowed".
  // A router can only pick among role profiles, so this guards the policy default path.
  const roleNamesFable = role.profiles.some((p) => isFable(policy, p.model));
  if (isFable(policy, alias) && policy.models.fable === "explicit_only" && !roleNamesFable && !proposal.fableNamed) {
    notes.push("Fable is explicit-only; used opus");
    alias = "opus";
  }
  // The task named Fable: a Claude profile runs on it.
  if (proposal.fableNamed && harness === "claude" && !isFable(policy, alias)) {
    notes.push("the task names Fable");
    alias = "fable";
  }

  // Availability from doctor's probe cache. Unknown means available.
  const available = (h: string, a: string) => availability.get(`${h}:${resolveModel(policy, a)}`) !== false;
  if (!available(harness, alias)) {
    const machine = policy.models.machine_control;
    if (harness === "codex" && alias !== machine.model && available(machine.harness, machine.model)) {
      notes.push(`${alias} is unavailable; used ${machine.model}`);
      harness = machine.harness;
      alias = machine.model;
    } else {
      const fallback = policy.models.fallback[`${alias}@${effort}`] ?? policy.models.fallback[alias];
      if (fallback) {
        notes.push(`${alias} is unavailable; fallback ${fallback.model}`);
        alias = fallback.model;
        harness = alias === "opus" || alias === "fable" || resolveModel(policy, alias).startsWith("claude-") ? "claude" : harness;
        if (fallback.effort !== "same") effort = fallback.effort;
      }
    }
  }
  return { profileIndex: index, harness, modelAlias: alias, model: resolveModel(policy, alias), effort, notes };
}

export function effortFromIndex(i: number): Effort {
  return EFFORTS[Math.min(Math.max(i, 0), EFFORTS.length - 1)]!;
}

const STOP = new Set(
  "a an and are as at be by do for from in into is it of on or our that the this to with we you your not no new one all any each".split(" "),
);

/** Deterministic fallback when Haiku is down: score role names and jobs against the brief. */
export function keywordRole(brief: string, roles: Pick<Role, "name" | "job">[]): { role: string; score: number } | null {
  const words = new Set(
    brief
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map((w) => w.replace(/(ing|ed|es|s)$/, "")),
  );
  let best: { role: string; score: number } | null = null;
  for (const role of roles) {
    const terms = `${role.name} ${role.job}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map((w) => w.replace(/(ing|ed|es|s)$/, ""));
    // The role name counts most, with its agent suffix dropped: reviewer -> review.
    const nameForms = new Set([role.name, role.name.replace(/(er|or)$/, ""), role.name.replace(/r$/, "")]);
    let score = 0;
    for (const t of new Set(terms)) if (words.has(t) && !nameForms.has(t)) score += 1;
    for (const form of nameForms) if (words.has(form)) score += 3;
    if (!best || score > best.score) best = { role: role.name, score };
  }
  return best && best.score > 0 ? best : null;
}
