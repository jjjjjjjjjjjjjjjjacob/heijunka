// Admission by live load. A live lease reserves its kind's cost for its whole life: a task's gates
// run long after the task starts, so a quiet lease still holds its room. A host admits one more
// unit of work when the larger of its measured use (plus the leases still starting) and its
// reserved cost, plus this unit's cost, stays inside its limits. For heavy work, the runs in the
// host's work queues whose ticket names no live heavy lease reserve a heavy run's cost too. A landing
// (a merge train's gates) goes first: only memory pressure, swap and another live landing on the host
// refuse it, and ordinary heavy work waits while a landing runs or waits there. A full gate (a
// project's whole check run) fans out far past a heavy run's cost once it starts, so a
// host runs one gate at a time; a landing is one. Memory-heavy work (heavy, sim) also waits while the
// host's swap grows. Pure: the tests give it literal measurements and leases.

import type { Host } from "../core/schema.ts";
import { LEASE_KINDS, type LandingWait, type LeaseKind, type LeaseRow } from "./leases.ts";
import type { SwapPages } from "./swap.ts";

export const GIB = 1024 ** 3;

/** The kernel's memory pressure level. "unknown": the platform does not report one. */
export type Pressure = "normal" | "warn" | "critical" | "unknown";
const PRESSURE_RANK: Record<Pressure, number> = { unknown: 0, normal: 0, warn: 1, critical: 2 };

export type ProcessUse = { pid: number; command: string; cpu: number; rss: number };

/**
 * The runs that hold or wait in one of the host's work queues (src/hosts/queues.ts). `lease_ids`:
 * the lease each counted ticket names, one entry per ticket that names one. Missing in a probe from
 * an older heijunka.
 */
export type QueueReading = { name: string; queued: number; lease_ids?: string[] };

/** What a platform probe reads from one host. Memory is in bytes; cpu is percent of one core. */
export type Measured = {
  platform: string;
  /** CPU architecture (arm64, x64). Missing in older probes or synthetic test fixtures. */
  arch?: string;
  cores: number;
  load1: number;
  mem_total: number;
  mem_available: number;
  pressure: Pressure;
  swap_used: number;
  sims_booted: string[];
  /** The heaviest processes by CPU, for the refusal notice. */
  top: ProcessUse[];
  /** The host's work queues. Missing in a probe from an older heijunka, or when a queue directory is missing or unreadable. */
  queues?: QueueReading[];
  /** The pages moved to and from swap since boot. Missing when the platform probe cannot read them. */
  swap_pages?: SwapPages;
  /** Those pages per second since a reading 1 to 2 minutes old (src/hosts/swap.ts). Missing: no reading that old, or an older heijunka. */
  swap_rate?: SwapPages;
};

/**
 * Swap pages moved per second, in or out, above which swap is in active use: the default for a host's
 * limits.swap_pages_per_s. A 24-core, 64 GB build
 * host after 11 days and 7 hours up had swapped 89,194,070 pages out and 84,091,768 in: 91 and 86
 * per second on average. Those averages include its quiet stretches, so its swapping ran faster.
 * With 33.6 GB of swap left over from a past overload, both counters stood still for a minute: 0 per
 * second. 64 pages per second (1 MiB a second with 16 KiB pages) is under those averages and far
 * over the quiet reading.
 */
export const SWAP_PAGES_PER_S = 64;

/**
 * Pages written to swap per second at or above which swap grows, for memory-heavy work: the default for
 * a host's limits.swap_growth_pages_per_s. A host with
 * room writes none: over 11 minutes on 2026-11-24, a 24-core, 64 GB host with 1.9 GB of swap left
 * over wrote 0 pages while a gate took its free memory from 81% to 56% (it read up to 107 pages a
 * second back), and a 16-core, 128 GB host had written 16 pages since boot. The same 64 GB host,
 * overloaded an hour before, paged at 3,500 to 53,000 a second. One page a second (about 1 MB a
 * minute with 16 KiB pages) is over the quiet reading and catches swap that grows below
 * SWAP_PAGES_PER_S.
 */
export const SWAP_GROWTH_PAGES_PER_S = 1;

/** The kinds that reserve a heavy run's memory: placement ranks hosts by free memory for them. */
export const MEMORY_HEAVY: ReadonlySet<LeaseKind> = new Set(["heavy", "sim"]);

/** Every run in the host's work queues. */
export const queuedOf = (m: Pick<Measured, "queues">) => (m.queues ?? []).reduce((n, q) => n + q.queued, 0);

/**
 * The host's heavy work: its live heavy leases, and the queued runs whose ticket names no live heavy
 * lease of the host. A queued run is heavy work still to come; a lease that covers no ticket (a
 * build) covers none.
 */
export function heavyOf(m: Pick<Measured, "queues">, leases: LeaseRow[], now: number): { leased: number; unleased: number } {
  const ids = new Set(live(leases, now).filter((l) => l.kind === "heavy").map((l) => l.id));
  const covered = (m.queues ?? []).reduce((n, q) => n + (q.lease_ids ?? []).filter((id) => ids.has(id)).length, 0);
  return { leased: ids.size, unleased: queuedOf(m) - covered };
}

export type Cost = { cores: number; mem: number };
export type Limits = {
  load_per_core: number;
  mem_reserve: number;
  pressure: "normal" | "warn";
  swap: number;
  swap_pages_per_s: number;
  swap_growth_pages_per_s: number;
  sims: number;
};
export type Rules = { limits: Limits; costs: Record<LeaseKind, Cost>; caps: Partial<Record<LeaseKind, number>> };

/** One unit of each kind, before its load shows: heavy build/test, booted simulator, agent loop, lightweight check, long-lived dev runner. */
export const DEFAULT_COSTS: Record<LeaseKind, { cores: number; mem_gib: number }> = {
  heavy: { cores: 5, mem_gib: 8 },
  sim: { cores: 4, mem_gib: 8 },
  agent: { cores: 1, mem_gib: 2 },
  check: { cores: 2, mem_gib: 2 },
  dev: { cores: 1, mem_gib: 2 },
};

/** load1 is a one-minute moving average: after 3 minutes it shows about 95% of a steady load. */
export const WARMUP_MS = 180_000;

/** Limits that fit any machine: they scale with its cores and memory. */
export function defaultLimits(memTotal: number): Limits {
  return {
    load_per_core: 1.0,
    mem_reserve: Math.max(2 * GIB, 0.1 * memTotal),
    pressure: "normal",
    swap: 0.25 * memTotal,
    swap_pages_per_s: SWAP_PAGES_PER_S,
    swap_growth_pages_per_s: SWAP_GROWTH_PAGES_PER_S,
    sims: Math.max(1, Math.floor(memTotal / GIB / 16)),
  };
}

export function rulesFor(host: Pick<Host, "limits" | "costs" | "caps">, memTotal: number): Rules {
  const base = defaultLimits(memTotal);
  const l = host.limits;
  const costs = {} as Record<LeaseKind, Cost>;
  for (const kind of LEASE_KINDS) {
    const c = host.costs[kind] ?? DEFAULT_COSTS[kind];
    costs[kind] = { cores: c.cores, mem: c.mem_gib * GIB };
  }
  return {
    limits: {
      load_per_core: l.load_per_core ?? base.load_per_core,
      mem_reserve: l.mem_reserve_gib !== undefined ? l.mem_reserve_gib * GIB : base.mem_reserve,
      pressure: l.pressure ?? base.pressure,
      swap: l.swap_gib !== undefined ? l.swap_gib * GIB : base.swap,
      swap_pages_per_s: l.swap_pages_per_s ?? base.swap_pages_per_s,
      swap_growth_pages_per_s: l.swap_growth_pages_per_s ?? base.swap_growth_pages_per_s,
      sims: l.sims ?? base.sims,
    },
    costs,
    caps: host.caps,
  };
}

/**
 * Why a host refuses work. "down": the host gave no reading (unreachable, timeout, unsupported platform).
 * "needs": the host lacks capabilities that the work needs (placement judges it, not admit).
 */
export type Cause =
  | { cause: "load"; now: number; after: number; limit: number }
  | { cause: "memory"; after: number; reserve: number }
  | { cause: "pressure"; level: Pressure; limit: "normal" | "warn" }
  | ({ cause: "swap"; used: number; limit: number } & SwapUse)
  | { cause: "sims"; after: number; limit: number }
  | { cause: "cap"; kind: LeaseKind; after: number; cap: number }
  | { cause: "landing"; running: number; waiting: number }
  | { cause: "gate"; running: number }
  | { cause: "exclusive"; running: number }
  | { cause: "needs"; missing: string[] }
  | { cause: "down"; error: string };

/**
 * Why swap refuses: a paging rate over the host's swap_pages_per_s (the faster direction), at any swap
 * size; for memory-heavy work, pages written to swap at its swap_growth_pages_per_s or more (`growing`);
 * or, for swap past its limit, memory pressure that is not normal (unknown included), or no rate yet.
 * `rate_limit`: the rate limit that refused. Missing in refusals that an older heijunka recorded.
 */
export type SwapUse =
  | { why: "pressure"; pressure: Pressure }
  | { why: "paging"; pages_per_s: number; rate_limit?: number }
  | { why: "growing"; pages_per_s: number; rate_limit?: number }
  | { why: "no rate" }
  | { why?: undefined };

export type CauseName = Cause["cause"];

/** The state after the admission: load per core, available memory, booted simulators. */
export type After = { load_per_core: number; mem_available: number; sims: number };

/** `starting`: the cost of leases younger than WARMUP_MS. `reserved`: the cost of every live lease. */
type Committed = { starting: Cost; reserved: Cost };
export type Admission = ({ ok: true; headroom: number } | { ok: false; causes: Cause[] }) & { after: After } & Committed;

const live = (leases: LeaseRow[], now: number) => leases.filter((l) => l.expires_at > now);

/**
 * What holds a full gate back on its host: a landing that runs, a landing that waits (`waits`: none
 * for a landing itself), or another gate that runs. One gate at a time, and a landing is one. A gate
 * under a lease taken for other work (markGate) is judged by this alone: its lease holds its room.
 */
export function gateCauses(leases: LeaseRow[], waits: LandingWait[], now: number): Cause[] {
  const running = live(leases, now).filter((l) => l.landing === 1).length;
  const waiting = waits.filter((w) => w.expires_at > now).length;
  const gates = live(leases, now).filter((l) => l.gate === 1 && l.landing !== 1).length;
  const causes: Cause[] = [];
  if (running + waiting > 0) causes.push({ cause: "landing", running, waiting });
  if (gates > 0) causes.push({ cause: "gate", running: gates });
  return causes;
}

function costOf(leases: LeaseRow[], costs: Record<LeaseKind, Cost>): Cost {
  let cores = 0;
  let mem = 0;
  for (const l of leases) {
    const fallback = costs[l.kind] ?? { cores: 1, mem: 2 * GIB };
    cores += l.cost_cores != null ? l.cost_cores : fallback.cores;
    mem += l.cost_mem_gib != null ? l.cost_mem_gib * GIB : fallback.mem;
  }
  return { cores, mem };
}

export function committedCost(leases: LeaseRow[], costs: Record<LeaseKind, Cost>, now: number): Committed {
  const held = live(leases, now);
  return { starting: costOf(held.filter((l) => now - l.acquired_at < WARMUP_MS), costs), reserved: costOf(held, costs) };
}

/** Leases of a kind; simulators booted outside heijunka count as sim leases. */
export function heldOf(kind: LeaseKind, leases: LeaseRow[], sims: number, now: number): number {
  const n = live(leases, now).filter((l) => l.kind === kind).length;
  return kind === "sim" ? Math.max(n, sims) : n;
}

/**
 * Whether swap refuses work. Paging faster than the host's swap_pages_per_s refuses at any swap size:
 * the host is short of memory now. Swap that grows refuses memory-heavy work at any size. Swap past
 * its limit also refuses while memory pressure is not normal (unknown counts as not normal), and with
 * no rate yet, as before rates existed. Swap that an earlier overload left behind, with no paging and
 * normal pressure, does not refuse.
 */
function swapUse(m: Pick<Measured, "pressure" | "swap_rate">, limits: Limits, pastLimit: boolean, memoryHeavy: boolean): Exclude<SwapUse, { why?: undefined }> | null {
  const pages = m.swap_rate ? Math.max(m.swap_rate.ins, m.swap_rate.outs) : 0;
  if (pages > limits.swap_pages_per_s) return { why: "paging", pages_per_s: pages, rate_limit: limits.swap_pages_per_s };
  if (memoryHeavy && m.swap_rate && m.swap_rate.outs >= limits.swap_growth_pages_per_s) return { why: "growing", pages_per_s: m.swap_rate.outs, rate_limit: limits.swap_growth_pages_per_s };
  if (!pastLimit) return null;
  if (m.pressure !== "normal") return { why: "pressure", pressure: m.pressure };
  return m.swap_rate ? null : { why: "no rate" };
}

/**
 * The causes that can refuse a landing. It goes first past load, memory and caps; never past memory
 * pressure, swap (paging, growth, or swap past its limit with no quiet rate), another live landing or
 * a gate that runs.
 */
const LANDING_CAUSES: ReadonlySet<CauseName> = new Set(["pressure", "swap", "landing", "gate", "exclusive"]);

/**
 * `landing`: judge a landing (kind heavy; a gate too). `gate`: judge a full gate. `waits`:
 * the landings that wait on the host. `cost`: optional workload cost override. `exclusive`:
 * optional exclusivity ("gate" or "host").
 */
export type AdmitOptions = {
  landing?: boolean;
  gate?: boolean;
  waits?: LandingWait[];
  cost?: { cores?: number; mem_gib?: number };
  exclusive?: false | "gate" | "host";
};

export function admit(kind: LeaseKind, m: Measured, leases: LeaseRow[], rules: Rules, now: number, o: AdmitOptions = {}): Admission {
  const { limits } = rules;
  const baseCost = rules.costs[kind];
  const cost: Cost = {
    cores: o.cost?.cores ?? baseCost.cores,
    mem: o.cost?.mem_gib !== undefined ? o.cost.mem_gib * GIB : baseCost.mem,
  };
  const { starting, reserved: leased } = committedCost(leases, rules.costs, now);
  // For heavy work, a queued run whose ticket names no live heavy lease is heavy work to come: it counts
  // as a heavy lease, as a simulator booted outside heijunka counts as a sim lease. The queue runs
  // one at a time and its running holder shows in load1, so other kinds do not count it.
  const held = heavyOf(m, leases, now);
  const unleased = kind === "heavy" ? held.unleased : 0;
  const heavy = rules.costs.heavy;
  const reserved = { cores: leased.cores + unleased * heavy.cores, mem: leased.mem + unleased * heavy.mem };
  const committed = { starting, reserved };
  const cores = Math.max(1, m.cores);
  const nowPerCore = m.load1 / cores;
  // Measured use already holds the older leases' running work; the reservation holds their quiet work.
  const loadAfter = (Math.max(m.load1 + starting.cores, reserved.cores) + cost.cores) / cores;
  const memUsed = m.mem_total - m.mem_available;
  const memAfter = m.mem_total - Math.max(memUsed + starting.mem, reserved.mem) - cost.mem;
  const simsHeld = heldOf("sim", leases, m.sims_booted.length, now);
  const simsAfter = simsHeld + (kind === "sim" ? 1 : 0);
  const after: After = { load_per_core: loadAfter, mem_available: memAfter, sims: simsAfter };

  const causes: Cause[] = [];
  const cap = rules.caps[kind];
  const heldAfter = (kind === "heavy" ? held.leased + unleased : heldOf(kind, leases, m.sims_booted.length, now)) + 1;
  if (cap !== undefined && heldAfter > cap) causes.push({ cause: "cap", kind, after: heldAfter, cap });
  if (loadAfter > limits.load_per_core) causes.push({ cause: "load", now: nowPerCore, after: loadAfter, limit: limits.load_per_core });
  if (memAfter < limits.mem_reserve) causes.push({ cause: "memory", after: memAfter, reserve: limits.mem_reserve });
  if (PRESSURE_RANK[m.pressure] > PRESSURE_RANK[limits.pressure]) causes.push({ cause: "pressure", level: m.pressure, limit: limits.pressure });
  const swap = swapUse(m, limits, m.swap_used > limits.swap, MEMORY_HEAVY.has(kind));
  if (swap) causes.push({ cause: "swap", used: m.swap_used, limit: limits.swap, ...swap });
  if (kind === "sim" && simsAfter > limits.sims) causes.push({ cause: "sims", after: simsAfter, limit: limits.sims });
  const active = live(leases, now);
  const hostExclusiveRunning = active.filter((l) => l.exclusive === "host").length;
  if (hostExclusiveRunning > 0) causes.push({ cause: "exclusive", running: hostExclusiveRunning });
  else if (o.exclusive === "host" && active.length > 0) causes.push({ cause: "exclusive", running: active.length });
  // All heavy work waits for a landing; only a gate or a landing also waits for a gate.
  // Lightweight check, agent, dev, and sim work run alongside a landing when headroom permits.
  const isGate = Boolean(o.gate) || o.exclusive === "gate";
  if (kind === "heavy") causes.push(...gateCauses(leases, o.landing ? [] : (o.waits ?? []), now).filter((c) => c.cause === "landing" || isGate || o.landing));
  else if (isGate) causes.push(...gateCauses(leases, o.waits ?? [], now));
  const refused = o.landing ? causes.filter((c) => LANDING_CAUSES.has(c.cause)) : causes;
  if (refused.length) return { ok: false, causes: refused, after, ...committed };

  const cpuRoom = 1 - loadAfter / limits.load_per_core;
  const memRoom = (memAfter - limits.mem_reserve) / Math.max(1, m.mem_total - limits.mem_reserve);
  return { ok: true, headroom: Math.min(cpuRoom, memRoom), after, ...committed };
}
