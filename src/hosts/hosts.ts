// Hosts and placement. Each host reports itself (HostProbe), in process or over ssh. The caller
// turns a probe and its policy entry into a HostView, and `place` picks the host for one unit of
// work: work that waits in a work queue first goes to the host with the least heavy work when every
// candidate reads its queues; then eligible hosts are scored by normalized headroom
// `min(cpu_headroom_ratio, mem_headroom_ratio)` plus role affinity and host priority. Work that
// needs capabilities goes only to a host whose effective capabilities (built-in OS/arch/role/tags
// merged with live shell checks) satisfy all needs. `place` is pure: tests give it literal probes.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../adapters/exec.ts";
import { stateHome } from "../core/paths.ts";
import { BUILTIN_CAPABILITY_NAMES, type Checks, type Host, HOST_ROLES, type Policy, type PreferRole, type Workload } from "../core/schema.ts";
import { hostLabel } from "../programs/store.ts";
import type { Db } from "../store/db.ts";
import { type Admission, admit, type AdmitOptions, type Cause, heavyOf, type Measured, type ProcessUse, queuedOf, type Rules, rulesFor } from "./admission.ts";
import { activeLeases, activeWaits, type ClaimInput, type ClaimResult, claimLease, type LandingWait, type LeaseKind, type LeaseRow } from "./leases.ts";
import { listGovernorRows } from "./autotune.ts";
import { measure } from "./probe/index.ts";
import { readQueues } from "./queues.ts";
import { recordSwap } from "./swap.ts";

type Env = Record<string, string | undefined>;

export const PROBE_VERSION = 2;
export const DEFAULT_ROLE_WEIGHT = 0.15;

/**
 * What one host reports about itself: `heijunka hosts --self --json`. `landing_waits`: missing in a
 * probe from an older heijunka. `capabilities`: the result of each check the caller sent
 * (`--checks`); missing when it sent none, or from an older heijunka.
 */
export type HostProbe = Measured & {
  version: typeof PROBE_VERSION;
  label: string;
  leases: LeaseRow[];
  landing_waits?: LandingWait[];
  capabilities?: Record<string, boolean>;
  /** Active reduced caps from the host's AIMD governor, if any. */
  governor_caps?: Partial<Record<LeaseKind, number>>;
  at: number;
};

export type LiveHost = { name: string; host: Host; reachable: true; probe: HostProbe; rules: Rules };
export type HostView = LiveHost | { name: string; host: Host; reachable: false; error: string };

/** One host's part of a refusal: why it said no, and what holds it. */
export type HostRefusal = {
  host: string;
  causes: Cause[];
  state: { load_per_core: number; pressure: string; mem_available: number; mem_total: number; swap_used: number; sims: number; queued?: number } | null;
  leases: Pick<LeaseRow, "kind" | "label" | "holder" | "acquired_at" | "landing" | "gate">[];
  top: ProcessUse[];
};

export type Placement = { ok: true; host: string; headroom: number; view: LiveHost } | { ok: false; refusals: HostRefusal[] };

function mergeGovernorCaps(configured: Partial<Record<LeaseKind, number>>, governor?: Partial<Record<LeaseKind, number>>): Partial<Record<LeaseKind, number>> {
  if (!governor) return configured;
  const out: Partial<Record<LeaseKind, number>> = { ...configured };
  for (const [k, v] of Object.entries(governor) as Array<[LeaseKind, number | undefined]>) {
    if (v === undefined) continue;
    out[k] = out[k] !== undefined ? Math.min(out[k]!, v) : v;
  }
  return out;
}

function localGovernorCaps(db: Db): Partial<Record<LeaseKind, number>> | undefined {
  try {
    const out: Partial<Record<LeaseKind, number>> = {};
    for (const row of listGovernorRows(db)) {
      if (row.dynamic_cap < row.max_cap) {
        out[row.kind] = out[row.kind] !== undefined ? Math.min(out[row.kind]!, row.dynamic_cap) : row.dynamic_cap;
      }
    }
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

export function viewOf(host: Host, probe: HostProbe): LiveHost {
  const base = rulesFor(host, probe.mem_total);
  return { name: host.name, host, reachable: true, probe, rules: { ...base, caps: mergeGovernorCaps(base.caps, probe.governor_caps) } };
}

export const loadPerCore = (m: Pick<Measured, "load1" | "cores">) => m.load1 / Math.max(1, m.cores);

export const admissionOf = (
  kind: LeaseKind,
  v: LiveHost,
  landing = false,
  gate = false,
  extra: Pick<AdmitOptions, "cost" | "exclusive"> = {},
): Admission => admit(kind, v.probe, v.probe.leases, v.rules, v.probe.at, { landing, gate, waits: v.probe.landing_waits, ...extra });

/**
 * Built-in host capabilities derived from host facts (OS, architecture, role, tags) without
 * spawning any shell commands.
 */
export function builtinCapabilities(host: Host, probe: Pick<HostProbe, "platform" | "arch">): Record<string, boolean> {
  const platform = probe.platform || host.match?.os || "";
  const arch = probe.arch || host.match?.arch || "";
  const role = host.role ?? "general";
  const caps: Record<string, boolean> = {
    darwin: platform === "darwin",
    macos: platform === "darwin",
    linux: platform === "linux",
  };
  if (arch) {
    caps.arm64 = arch === "arm64";
    caps.x64 = arch === "x64";
    caps.amd64 = arch === "x64";
  }
  for (const r of HOST_ROLES) caps[r] = role === r;
  for (const tag of host.tags ?? []) caps[tag] = true;
  return caps;
}

/** Built-in host capabilities merged with live shell capability check results (live checks win). */
export function effectiveCapabilities(v: LiveHost): Record<string, boolean> {
  return { ...builtinCapabilities(v.host, v.probe), ...(v.probe.capabilities ?? {}) };
}

/** All known capability names across live checks, built-ins, and configured host tags. */
export function knownCapabilityNames(policy: Pick<Policy, "capabilities" | "hosts">): Set<string> {
  const names = new Set<string>([...BUILTIN_CAPABILITY_NAMES, ...Object.keys(policy.capabilities.checks)]);
  for (const h of policy.hosts) for (const tag of h.tags ?? []) names.add(tag);
  return names;
}

/** The capabilities in `needs` that the host does not report present (built-in + live checks). */
export const missingOf = (v: LiveHost, needs: readonly string[]) => {
  if (!needs.length) return [];
  const caps = effectiveCapabilities(v);
  return needs.filter((n) => caps[n] !== true);
};

export function refusalOf(v: HostView, admission?: Admission, missing: string[] = []): HostRefusal {
  if (!v.reachable) return { host: v.name, causes: [{ cause: "down", error: v.error }], state: null, leases: [], top: [] };
  const p = v.probe;
  const live = p.leases.filter((l) => l.expires_at > p.at);
  return {
    host: v.name,
    causes: [...(admission && !admission.ok ? admission.causes : []), ...(missing.length ? [{ cause: "needs" as const, missing }] : [])],
    state: {
      load_per_core: loadPerCore(p),
      pressure: p.pressure,
      mem_available: p.mem_available,
      mem_total: p.mem_total,
      swap_used: p.swap_used,
      sims: p.sims_booted.length,
      queued: queuedOf(p),
    },
    leases: live.map(({ kind, label, holder, acquired_at, landing, gate }) => ({ kind, label, holder, acquired_at, ...(landing ? { landing } : {}), ...(gate ? { gate } : {}) })),
    top: p.top,
  };
}

/**
 * Role affinity bonus for placement scoring. Worker/build hosts are preferred over interactive
 * hosts for background compute (heavy, check, gate) unless `prefer` says otherwise.
 */
export function roleAffinityBonus(
  host: Host,
  kind: LeaseKind,
  { gate = false, prefer = "any", roleWeight = DEFAULT_ROLE_WEIGHT }: { gate?: boolean; prefer?: PreferRole; roleWeight?: number } = {},
): number {
  if (roleWeight <= 0) return 0;
  const role = host.role ?? "general";
  if (prefer === "local") return host.ssh === null ? roleWeight : 0;
  if (prefer === "interactive") return role === "interactive" ? roleWeight : 0;
  if (prefer === "worker") return role === "worker" ? roleWeight : role === "build" ? roleWeight * 0.75 : role === "interactive" ? -roleWeight * 0.5 : 0;
  if (prefer === "build") return role === "build" ? roleWeight : role === "worker" ? roleWeight * 0.75 : role === "interactive" ? -roleWeight * 0.5 : 0;
  if (kind === "heavy" || kind === "check" || gate) {
    if (role === "worker" || role === "build") return roleWeight;
    if (role === "interactive") return -roleWeight;
    return 0;
  }
  if (kind === "sim") {
    if (role === "worker" || role === "build") return roleWeight * 0.5;
    if (role === "interactive") return -roleWeight * 0.5;
    return 0;
  }
  if (role === "worker" || role === "build") return roleWeight * 0.25;
  return 0;
}

export type PlaceOptions = {
  inQueue?: boolean;
  gate?: boolean;
  needs?: readonly string[];
  cost?: { cores?: number; mem_gib?: number };
  exclusive?: false | "gate" | "host";
  prefer?: PreferRole;
  roleWeight?: number;
};

/**
 * Pick the best reachable host that admits the work:
 *   1. Work waiting in a work queue (`inQueue`) goes first to the host with the least heavy work
 *      when every admitted candidate reads its queues.
 *   2. Normalized headroom `min(cpu_headroom_ratio, mem_headroom_ratio)` plus role affinity bonus
 *      and optional host priority bias. Ties keep policy order.
 */
export function place(kind: LeaseKind, views: HostView[], opts: PlaceOptions = {}): Placement {
  const { inQueue = false, gate = false, needs = [], cost, exclusive, prefer = "any", roleWeight = DEFAULT_ROLE_WEIGHT } = opts;
  const admitted: { view: LiveHost; headroom: number; score: number }[] = [];
  const refusals: HostRefusal[] = [];
  for (const v of views) {
    if (!v.reachable) {
      refusals.push(refusalOf(v));
      continue;
    }
    const a = admissionOf(kind, v, false, gate, { cost, exclusive });
    const missing = missingOf(v, needs);
    if (!a.ok || missing.length) refusals.push(refusalOf(v, a, missing));
    else {
      const bonus = roleAffinityBonus(v.host, kind, { gate: gate || exclusive === "gate", prefer, roleWeight });
      const priorityBias = (v.host.priority ?? 0) * 0.01;
      admitted.push({ view: v, headroom: a.headroom, score: a.headroom + bonus + priorityBias });
    }
  }
  const byQueue = inQueue && admitted.every((c) => c.view.probe.queues !== undefined);
  const queued = (c: (typeof admitted)[number]) => {
    if (!byQueue) return 0;
    const { leased, unleased } = heavyOf(c.view.probe, c.view.probe.leases, c.view.probe.at);
    return leased + unleased;
  };
  // Negative when a ranks before b.
  const rank = (a: (typeof admitted)[number], b: (typeof admitted)[number]) => queued(a) - queued(b) || b.score - a.score;
  let best: (typeof admitted)[number] | null = null;
  for (const c of admitted) if (!best || rank(c, best) < 0) best = c;
  if (!best) return { ok: false, refusals };
  return { ok: true, host: best.view.name, headroom: best.headroom, view: best.view };
}

/**
 * Match a command against configured workloads using each workload's `match` patterns.
 * A pattern wrapped in `/.../` (with optional flags) is treated as a RegExp; a plain pattern
 * matches as a command word or `<word>:<suite>` (or phrase with spaces at word boundaries).
 */
export function matchWorkload(command: string[], workloads: readonly Workload[]): Workload | null {
  if (!command.length || !workloads.length) return null;
  const joined = command.join(" ");
  for (const w of workloads) {
    if (!w.match?.length) continue;
    for (const pattern of w.match) {
      const rx = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
      if (rx) {
        try {
          if (new RegExp(rx[1]!, rx[2]).test(joined)) return w;
        } catch {
          // Invalid regex in config: skip rather than crashing placement.
        }
        continue;
      }
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = /\s/.test(pattern)
        ? new RegExp(`(?:^|[^\\w:-])${escaped}(?![\\w:-])`)
        : new RegExp(`(?:^|[^\\w:-])${escaped}(?::[\\w:-]+)?(?![\\w:-])`);
      if (re.test(joined)) return w;
    }
  }
  return null;
}

/** Resolve the effective lease kind and gate/exclusive flags for a workload. */
export function workloadSpec(w: Workload): {
  kind: LeaseKind;
  gate: boolean;
  exclusive: false | "gate" | "host";
  cost?: { cores?: number; mem_gib?: number };
} {
  const kind: LeaseKind = w.kind === "gate" ? "heavy" : w.kind;
  const exclusive: false | "gate" | "host" = w.exclusive !== false ? w.exclusive : w.kind === "gate" ? "gate" : false;
  const gate = w.kind === "gate" || exclusive === "gate";
  const cost = w.cores !== undefined || w.mem_gib !== undefined ? { cores: w.cores, mem_gib: w.mem_gib } : undefined;
  return { kind, gate, exclusive, cost };
}

/**
 * A landing goes to its one host whenever that host answers, whatever its load says: the host judges
 * the claim, and a refusal there notes the landing as waiting, which holds ordinary heavy work back.
 * A host that lacks a capability the landing needs cannot run it at all, so that refuses it here.
 */
export function placeLanding(views: HostView[], needs: readonly string[] = []): Placement {
  const v = views.find((x): x is LiveHost => x.reachable);
  if (!v) return { ok: false, refusals: views.map((x) => refusalOf(x)) };
  const missing = missingOf(v, needs);
  if (missing.length) return { ok: false, refusals: [refusalOf(v, undefined, missing)] };
  const a = admissionOf("heavy", v, true);
  return { ok: true, host: v.name, headroom: a.ok ? a.headroom : 0, view: v };
}

/** The hosts in policy, or this machine alone when the policy names none. */
export function configuredHosts(policy: Pick<Policy, "hosts">, env: Env = process.env): Host[] {
  if (policy.hosts.length) return policy.hosts;
  return [{ name: hostLabel(env), ssh: null, heijunka: "", limits: {}, costs: {}, caps: {} }];
}

export function selfHost(policy: Pick<Policy, "hosts">, env: Env = process.env): Host {
  return configuredHosts(policy, env).find((h) => h.ssh === null) ?? { name: hostLabel(env), ssh: null, heijunka: "", limits: {}, costs: {}, caps: {} };
}

/** This machine's own reading, with its swap paging rate and the work queues its policy lists. */
function measureHere(env: Env, queues: Policy["queues"], now: number): Measured {
  const m = measure(env);
  const rate = m.swap_pages ? recordSwap(env, m.swap_pages, now) : undefined;
  const read = queues.length ? readQueues(queues, env) : null;
  return { ...m, ...(rate ? { swap_rate: rate } : {}), ...(read ? { queues: read } : {}) };
}

/** This machine's probe. `checks`: the caller's capability checks, run here (checkHere). */
export async function probeSelf(db: Db, env: Env = process.env, now = Date.now(), queues: Policy["queues"] = [], checks?: Checks): Promise<HostProbe> {
  const gov = localGovernorCaps(db);
  const probe: HostProbe = {
    version: PROBE_VERSION,
    label: hostLabel(env),
    ...measureHere(env, queues, now),
    leases: activeLeases(db, now),
    landing_waits: activeWaits(db, now),
    ...(gov ? { governor_caps: gov } : {}),
    at: now,
  };
  return checks ? { ...probe, capabilities: await checkHere(env, checks, now) } : probe;
}

/** A check that runs longer than this fails. */
export const CHECK_TIMEOUT_MS = 10_000;
/** A check's result holds this long: a burst of probes, or the rounds of a wait, run `docker info` once a minute at most. */
const CHECK_KEEP_MS = 60_000;

/**
 * Run capability checks on this machine, all at once: a capability is present when its command exits
 * 0 within CHECK_TIMEOUT_MS. Each result is kept in the state directory for CHECK_KEEP_MS, keyed by
 * the name and the command, so a check whose command changed runs again. A result that cannot be
 * read or kept runs the check again next time.
 */
export async function checkHere(env: Env, checks: Checks, now = Date.now()): Promise<Record<string, boolean>> {
  const dir = join(stateHome(env), "capability-checks");
  mkdirSync(dir, { recursive: true });
  const results = await Promise.all(
    Object.entries(checks).map(async ([name, command]) => {
      const file = join(dir, `${createHash("sha256").update(`${name}\0${command}`).digest("hex").slice(0, 16)}.json`);
      try {
        const kept = JSON.parse(readFileSync(file, "utf8")) as { at: number; ok: boolean };
        if (Math.abs(now - kept.at) < CHECK_KEEP_MS && typeof kept.ok === "boolean") return [name, kept.ok] as const;
      } catch {
        // No result kept yet, or one that is not a result.
      }
      const r = await run(["sh", "-c", command], { timeoutMs: CHECK_TIMEOUT_MS, env });
      const ok = r.code === 0 && !r.timedOut;
      try {
        writeFileSync(`${file}.${process.pid}.part`, JSON.stringify({ at: now, ok }));
        renameSync(`${file}.${process.pid}.part`, file);
      } catch {
        // Not kept: the next probe runs the check again.
      }
      return [name, ok] as const;
    }),
  );
  return Object.fromEntries(results);
}

export type HereClaim = ClaimResult & { probe: HostProbe };

/**
 * Claim on this machine under the rules the caller's policy gives it. The reading comes first;
 * the lease count and the insert run in one transaction, so a burst of claims sees the cost of
 * each claim before it, even before load shows it.
 */
export function claimHere(
  db: Db,
  host: Pick<Host, "limits" | "costs" | "caps">,
  input: Omit<ClaimInput, "now">,
  env: Env = process.env,
  now = Date.now(),
  queues: Policy["queues"] = [],
): HereClaim {
  const m = measureHere(env, queues, now);
  const gov = localGovernorCaps(db);
  const baseRules = rulesFor(host, m.mem_total);
  const rules = { ...baseRules, caps: mergeGovernorCaps(baseRules.caps, gov) };
  const cost = input.costCores != null || input.costMemGib != null ? { cores: input.costCores ?? undefined, mem_gib: input.costMemGib ?? undefined } : undefined;
  const exclusive = input.exclusive ?? (input.gate ? "gate" : false);
  const result = claimLease(db, { ...input, now }, (leases, waits) =>
    admit(input.kind, m, leases, rules, now, { landing: input.landing, gate: input.gate, waits, cost, exclusive }),
  );
  return { ...result, probe: { version: PROBE_VERSION, label: hostLabel(env), ...m, leases: activeLeases(db, now), landing_waits: activeWaits(db, now), ...(gov ? { governor_caps: gov } : {}), at: now } };
}
