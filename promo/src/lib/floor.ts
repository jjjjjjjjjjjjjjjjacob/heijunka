// Copied verbatim from site/src/lib/floor.ts (heijunka admission and placement rules) so the video
// computes every score, refusal and headroom number it shows. Keep it in step with the site copy.

// A browser port of heijunka's admission and placement rules (src/hosts/admission.ts and
// src/hosts/hosts.ts `place`) for the landing-page simulator. Memory is in GiB here, not bytes;
// the formulas, defaults, cause order and refusal wording match the CLI. Queues, governor caps,
// host-exclusive workloads and landing waits are left out: the sample floor uses none of them.

export type LeaseKind = "heavy" | "sim" | "agent" | "check" | "dev";
export type Pressure = "normal" | "warn" | "critical" | "unknown";
export type Role = "worker" | "build" | "interactive" | "general";
export type Cost = { cores: number; mem: number };

/** One unit of each kind, before its load shows (admission.ts DEFAULT_COSTS). */
export const DEFAULT_COSTS: Record<LeaseKind, Cost> = {
  heavy: { cores: 5, mem: 8 },
  sim: { cores: 4, mem: 8 },
  agent: { cores: 1, mem: 2 },
  check: { cores: 2, mem: 2 },
  dev: { cores: 1, mem: 2 },
};

export const SWAP_PAGES_PER_S = 64;
export const SWAP_GROWTH_PAGES_PER_S = 1;
export const ROLE_WEIGHT = 0.15;
const MEMORY_HEAVY: ReadonlySet<LeaseKind> = new Set(["heavy", "sim"]);
const PRESSURE_RANK: Record<Pressure, number> = { unknown: 0, normal: 0, warn: 1, critical: 2 };

export type Lease = {
  id: string;
  kind: LeaseKind;
  label: string;
  holder: string;
  /** Younger than the 3-minute warmup: its load is not in load1 yet. */
  starting: boolean;
  gate?: boolean;
  landing?: boolean;
};

export type Reading = {
  load1: number;
  memAvailable: number;
  pressure: Pressure;
  swapUsed: number;
  /** Pages per second to and from swap. */
  swapRate: { ins: number; outs: number };
  simsBooted: number;
};

export type FloorHost = {
  name: string;
  role: Role;
  platform: "darwin" | "linux";
  arch: "arm64" | "x64";
  cores: number;
  memTotal: number;
  caps: Partial<Record<LeaseKind, number>>;
  /** Live capability checks that pass on this host now. */
  capabilities: readonly string[];
  reading: Reading;
  leases: Lease[];
};

export type Limits = {
  load_per_core: number;
  mem_reserve: number;
  pressure: "normal" | "warn";
  swap: number;
  swap_pages_per_s: number;
  swap_growth_pages_per_s: number;
  sims: number;
};

/** admission.ts defaultLimits: limits that scale with the host's memory. */
export function limitsFor(memTotal: number): Limits {
  return {
    load_per_core: 1.0,
    mem_reserve: Math.max(2, 0.1 * memTotal),
    pressure: "normal",
    swap: 0.25 * memTotal,
    swap_pages_per_s: SWAP_PAGES_PER_S,
    swap_growth_pages_per_s: SWAP_GROWTH_PAGES_PER_S,
    sims: Math.max(1, Math.floor(memTotal / 16)),
  };
}

export type Cause =
  | { cause: "load"; now: number; after: number; limit: number }
  | { cause: "memory"; after: number; reserve: number }
  | { cause: "pressure"; level: Pressure; limit: "normal" | "warn" }
  | { cause: "swap"; used: number; limit: number; why: "paging"; pages_per_s: number; rate_limit: number }
  | { cause: "swap"; used: number; limit: number; why: "growing"; pages_per_s: number; rate_limit: number }
  | { cause: "swap"; used: number; limit: number; why: "pressure"; pressure: Pressure }
  | { cause: "sims"; after: number; limit: number }
  | { cause: "cap"; kind: LeaseKind; after: number; cap: number }
  | { cause: "landing"; running: number; waiting: number }
  | { cause: "gate"; running: number }
  | { cause: "needs"; missing: string[] };

export type Job = {
  kind: LeaseKind;
  gate: boolean;
  label: string;
  holder: string;
  /** Capabilities that the command needs (from a capabilities rule). */
  needs: readonly string[];
};

/** The numbers behind the admission formula, for display. */
export type Terms = {
  load1: number;
  startingCores: number;
  reservedCores: number;
  costCores: number;
  cores: number;
  loadAfter: number;
  loadLimit: number;
  memTotal: number;
  memUsed: number;
  startingMem: number;
  reservedMem: number;
  costMem: number;
  memAfter: number;
  memReserve: number;
};

export type Evaluation = {
  host: FloorHost;
  ok: boolean;
  causes: Cause[];
  headroom: number;
  score: number;
  terms: Terms;
};

const sum = (leases: Lease[]): Cost =>
  leases.reduce((acc, l) => ({ cores: acc.cores + DEFAULT_COSTS[l.kind].cores, mem: acc.mem + DEFAULT_COSTS[l.kind].mem }), { cores: 0, mem: 0 });

function swapCause(r: Reading, limits: Limits, memoryHeavy: boolean): Cause | null {
  const pages = Math.max(r.swapRate.ins, r.swapRate.outs);
  const base = { cause: "swap" as const, used: r.swapUsed, limit: limits.swap };
  if (pages > limits.swap_pages_per_s) return { ...base, why: "paging", pages_per_s: pages, rate_limit: limits.swap_pages_per_s };
  if (memoryHeavy && r.swapRate.outs >= limits.swap_growth_pages_per_s)
    return { ...base, why: "growing", pages_per_s: r.swapRate.outs, rate_limit: limits.swap_growth_pages_per_s };
  // Swap past its limit refuses only while pressure is not normal. Leftover swap with no paging does not.
  if (r.swapUsed > limits.swap && r.pressure !== "normal") return { ...base, why: "pressure", pressure: r.pressure };
  return null;
}

/** hosts.ts roleAffinityBonus with `prefer: any`. */
export function roleBonus(role: Role, kind: LeaseKind, gate: boolean): number {
  const w = ROLE_WEIGHT;
  const strong = role === "worker" || role === "build";
  if (kind === "heavy" || kind === "check" || gate) return strong ? w : role === "interactive" ? -w : 0;
  if (kind === "sim") return strong ? w * 0.5 : role === "interactive" ? -w * 0.5 : 0;
  return strong ? w * 0.25 : 0;
}

/** admission.ts admit, plus the `needs` refusal that placement adds. */
export function evaluate(host: FloorHost, job: Job): Evaluation {
  const { kind, gate } = job;
  const r = host.reading;
  const limits = limitsFor(host.memTotal);
  const cost = DEFAULT_COSTS[kind];
  const starting = sum(host.leases.filter((l) => l.starting));
  const reserved = sum(host.leases);
  const cores = Math.max(1, host.cores);
  const loadAfter = (Math.max(r.load1 + starting.cores, reserved.cores) + cost.cores) / cores;
  const memUsed = host.memTotal - r.memAvailable;
  const memAfter = host.memTotal - Math.max(memUsed + starting.mem, reserved.mem) - cost.mem;
  const simLeases = host.leases.filter((l) => l.kind === "sim").length;
  const simsHeld = Math.max(simLeases, r.simsBooted);
  const simsAfter = simsHeld + (kind === "sim" ? 1 : 0);

  const causes: Cause[] = [];
  const cap = host.caps[kind];
  const heldAfter = (kind === "sim" ? simsHeld : host.leases.filter((l) => l.kind === kind).length) + 1;
  if (cap !== undefined && heldAfter > cap) causes.push({ cause: "cap", kind, after: heldAfter, cap });
  if (loadAfter > limits.load_per_core) causes.push({ cause: "load", now: r.load1 / cores, after: loadAfter, limit: limits.load_per_core });
  if (memAfter < limits.mem_reserve) causes.push({ cause: "memory", after: memAfter, reserve: limits.mem_reserve });
  if (PRESSURE_RANK[r.pressure] > PRESSURE_RANK[limits.pressure]) causes.push({ cause: "pressure", level: r.pressure, limit: limits.pressure });
  const swap = swapCause(r, limits, MEMORY_HEAVY.has(kind));
  if (swap) causes.push(swap);
  if (kind === "sim" && simsAfter > limits.sims) causes.push({ cause: "sims", after: simsAfter, limit: limits.sims });

  // All heavy work waits for a landing; only a gate also waits for another gate.
  const landings = host.leases.filter((l) => l.landing).length;
  const gates = host.leases.filter((l) => l.gate && !l.landing).length;
  if (kind === "heavy" || gate) {
    if (landings > 0) causes.push({ cause: "landing", running: landings, waiting: 0 });
    if (gate && gates > 0) causes.push({ cause: "gate", running: gates });
  }
  const missing = job.needs.filter((n) => !host.capabilities.includes(n));
  if (missing.length) causes.push({ cause: "needs", missing });

  const cpuRoom = 1 - loadAfter / limits.load_per_core;
  const memRoom = (memAfter - limits.mem_reserve) / Math.max(1, host.memTotal - limits.mem_reserve);
  const headroom = Math.min(cpuRoom, memRoom);
  return {
    host,
    ok: causes.length === 0,
    causes,
    headroom,
    score: headroom + roleBonus(host.role, kind, gate),
    terms: {
      load1: r.load1,
      startingCores: starting.cores,
      reservedCores: reserved.cores,
      costCores: cost.cores,
      cores,
      loadAfter,
      loadLimit: limits.load_per_core,
      memTotal: host.memTotal,
      memUsed,
      startingMem: starting.mem,
      reservedMem: reserved.mem,
      costMem: cost.mem,
      memAfter,
      memReserve: limits.mem_reserve,
    },
  };
}

export type Placement = { ok: true; host: string; evaluations: Evaluation[] } | { ok: false; evaluations: Evaluation[] };

/** hosts.ts place: the admitted host with the best headroom plus role bias. Ties keep policy order. */
export function place(hosts: FloorHost[], job: Job): Placement {
  const evaluations = hosts.map((h) => evaluate(h, job));
  let best: Evaluation | null = null;
  for (const e of evaluations) if (e.ok && (!best || e.score > best.score)) best = e;
  return best ? { ok: true, host: best.host.name, evaluations } : { ok: false, evaluations };
}

// Refusal wording, from src/hosts/refusals.ts.

const gb = (n: number) => n.toFixed(1);

export function describeCause(c: Cause): string {
  switch (c.cause) {
    case "load":
      return `load ${c.now.toFixed(2)} per core, ${c.after.toFixed(2)} with this work (limit ${c.limit.toFixed(2)})`;
    case "memory":
      return `${gb(Math.max(0, c.after))} GB memory available with this work (reserve ${gb(c.reserve)} GB)`;
    case "pressure":
      return `memory pressure ${c.level} (limit ${c.limit})`;
    case "swap":
      if (c.why === "paging") return `paging ${Math.round(c.pages_per_s)} pages/s (limit ${c.rate_limit}), with swap ${gb(c.used)} GB in use`;
      if (c.why === "growing")
        return `swap grows: ${c.pages_per_s.toFixed(1)} pages/s to swap (limit ${c.rate_limit} for heavy and sim work), with swap ${gb(c.used)} GB in use`;
      return `swap ${gb(c.used)} GB in use (limit ${gb(c.limit)} GB) with memory pressure ${c.pressure}`;
    case "sims":
      return `${c.after} simulators with this one (limit ${c.limit})`;
    case "cap":
      return `${c.after} ${c.kind} leases with this one (cap ${c.cap})`;
    case "landing":
      return `a landing runs here (landings go first, one at a time)`;
    case "gate":
      return `${c.running === 1 ? "a full gate runs" : `${c.running} full gates run`} here (one full gate per host at a time)`;
    case "needs":
      return `lacks ${c.missing.join(", ")}: the capability check${c.missing.length === 1 ? "" : "s"} failed there`;
  }
}

export function describeLeases(leases: Lease[]): string {
  const byKind = new Map<LeaseKind, Lease[]>();
  for (const l of leases) byKind.set(l.kind, [...(byKind.get(l.kind) ?? []), l]);
  return [...byKind]
    .map(([kind, rows]) => {
      const shown = rows.map((l) => `${l.label} (${l.landing ? "landing, " : l.gate ? "gate, " : ""}${l.holder})`);
      return `${rows.length} ${kind} lease${rows.length === 1 ? "" : "s"}: ${shown.join(", ")}`;
    })
    .join("; ");
}

export function describeHost(e: Evaluation): string {
  const parts = e.causes.map(describeCause);
  if (e.host.leases.length) parts.push(describeLeases(e.host.leases));
  return `${e.host.name}: ${parts.join("; ")}`;
}

/** The lines `heijunka run` prints on stderr when no host admits the work (exit 75). */
export function refusalLines(job: Job, evaluations: Evaluation[], orchestrator: string): string[] {
  return [
    `heijunka: no host can admit ${job.kind} work "${job.label}".`,
    ...evaluations.map(describeHost),
    `Heijunka told ${orchestrator}. Try again later, or add --wait.`,
  ];
}

/** The line `heijunka run` prints on stderr when a host takes the lease. */
export function leaseLine(lease: Lease, host: string, headroom: number, expires: string): string {
  const kind = lease.landing
    ? `${lease.kind}, a landing (it goes first)`
    : lease.gate
      ? `${lease.kind}, a full gate (one per host at a time)`
      : lease.kind;
  const room = headroom < 0 ? ", no headroom left" : `, ${Math.round(headroom * 100)}% headroom left`;
  return `heijunka: lease ${lease.id}@${host} on ${host}: ${kind}${room}, expires ${expires}`;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID, the id format heijunka gives leases. */
export function ulid(now: number): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD[Math.floor(Math.random() * 32)];
  return time + rand;
}
