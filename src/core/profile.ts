// Turn a role's first profile into concrete launch settings. Sub-plan 04's router chooses among
// profiles and efforts; until then the first profile and the policy default effort apply.

import { EFFORTS, type Effort, type Policy, type Profile, type Role } from "./schema.ts";

export type LaunchProfile = { harness: string; model: string; modelAlias: string; effort: Effort };

export function resolveModel(policy: Policy, name: string): string {
  return policy.models.aliases[name] ?? name;
}

/** Clamp an effort into a profile's range. A single-level profile always wins. */
export function clampEffort(profile: Profile, wanted: Effort): Effort {
  if (typeof profile.effort === "string") return profile.effort;
  const [min, max] = profile.effort;
  const i = EFFORTS.indexOf(wanted);
  const lo = EFFORTS.indexOf(min);
  const hi = EFFORTS.indexOf(max);
  return EFFORTS[Math.min(Math.max(i, lo), hi)]!;
}

export function launchProfile(role: Role, policy: Policy, wantedEffort?: Effort): LaunchProfile {
  const profile = role.profiles[0]!;
  return {
    harness: profile.harness,
    model: resolveModel(policy, profile.model),
    modelAlias: profile.model,
    effort: clampEffort(profile, wantedEffort ?? policy.models.default.effort),
  };
}
