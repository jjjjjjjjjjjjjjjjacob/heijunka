// Closed-loop auto-tuning:
//   1. Learned workload right-sizing: down-classifies repeated sub-2.5GB/<2.5c heavy checks to
//      `check` (so they run beside landings and stop over-reserving RAM), and promotes learned
//      costs for checks that repeatedly spike above their nominal budget.
//   2. AIMD per-host concurrency governor: halves a host's dynamic cap on swap paging, memory
//      pressure, or sustained CPU overload, then additively recovers (+1) after 15 minutes of
//      clean headroom back toward the configured `fleet.yaml` ceiling.

import type { Host, Workload } from "../core/schema.ts";
import type { Db } from "../store/db.ts";
import { DEFAULT_COSTS, defaultLimits, GIB, type Measured, rulesFor, SWAP_PAGES_PER_S } from "./admission.ts";
import type { LeaseKind } from "./leases.ts";
import { normalizeCommandKey, recordTuneEvent, statsForCommand } from "./telemetry.ts";

export const LEARN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const MIN_LEARN_SAMPLES = 3;
export const DOWNGRADE_MAX_RSS_MB = 2560;
export const DOWNGRADE_MAX_CPU_PCT = 250;
export const DOWNGRADE_MAX_EXEC_MS = 120_000;
export const PROMOTE_MIN_RSS_MB = 4096;
export const PROMOTE_MIN_CPU_PCT = 450;

export const GOVERNOR_COOLDOWN_MS = 5 * 60 * 1000;
export const GOVERNOR_RECOVER_MS = 15 * 60 * 1000;
export const GOVERNOR_LOAD_TRIGGER = 1.25;

export type WorkloadTuningDecision = {
  cmdKey: string;
  requestedKind: LeaseKind;
  effectiveKind: LeaseKind;
  costCores?: number;
  costMemGib?: number;
  adjusted: boolean;
  reason: string | null;
};

export type GovernorRow = {
  host: string;
  kind: LeaseKind;
  dynamic_cap: number;
  max_cap: number;
  cooldown_until: number;
  clean_since: number;
  last_backoff_reason: string | null;
  updated_at: number;
};

export type GovernorStepResult = {
  host: string;
  stressed: boolean;
  stressReason: string | null;
  changes: Array<{ kind: LeaseKind; action: "backoff" | "recover"; from: number; to: number; reason: string }>;
  caps: Partial<Record<LeaseKind, number>>;
};

/**
 * Evaluate learned telemetry for `command` and right-size its lease kind / cost when safe.
 * Never downgrades full gates, landings, exclusive runs, or explicit `gate`/`sim` workloads.
 */
export function evaluateWorkloadTuning(
  db: Db,
  input: {
    command: readonly string[];
    requestedKind: LeaseKind;
    hostLabel?: string;
    gate?: boolean;
    landing?: boolean;
    exclusive?: false | "gate" | "host";
    workload?: Workload | null;
    enabled?: boolean;
    now?: number;
  },
): WorkloadTuningDecision {
  const now = input.now ?? Date.now();
  const cmdKey = normalizeCommandKey(input.command);
  const unchanged: WorkloadTuningDecision = {
    cmdKey,
    requestedKind: input.requestedKind,
    effectiveKind: input.requestedKind,
    adjusted: false,
    reason: null,
  };
  if (input.enabled === false) return unchanged;
  if (input.gate || input.landing || input.exclusive) return unchanged;
  if (input.workload && (input.workload.kind === "gate" || input.workload.kind === "sim")) return unchanged;

  const stats = statsForCommand(db, cmdKey, now - LEARN_WINDOW_MS);
  if (!stats || stats.success_count < MIN_LEARN_SAMPLES) return unchanged;

  // Case 1: Heavy requested, but learned p90 RSS/CPU/duration clearly fit lightweight `check`.
  if (
    input.requestedKind === "heavy" &&
    stats.p90_rss_mb !== null &&
    stats.p90_cpu_pct !== null &&
    stats.p90_rss_mb < DOWNGRADE_MAX_RSS_MB &&
    stats.p90_cpu_pct < DOWNGRADE_MAX_CPU_PCT &&
    stats.p90_exec_ms < DOWNGRADE_MAX_EXEC_MS
  ) {
    const reason = `auto-tuned heavy -> check (${stats.success_count} runs, p90 ${Math.round(stats.p90_rss_mb)}MB / ${(stats.p90_cpu_pct / 100).toFixed(1)}c / ${Math.round(stats.p90_exec_ms / 1000)}s)`;
    recordTuneEvent(db, {
      ts: now,
      host: input.hostLabel ?? "local",
      category: "workload",
      action: "downgrade_heavy_to_check",
      reason,
      details: { cmd_key: cmdKey, stats },
    });
    return {
      cmdKey,
      requestedKind: input.requestedKind,
      effectiveKind: "check",
      adjusted: true,
      reason,
    };
  }

  // Case 2: Check requested, but learned p90 RSS or CPU exceeds nominal check budget.
  if (
    input.requestedKind === "check" &&
    ((stats.p90_rss_mb !== null && stats.p90_rss_mb >= PROMOTE_MIN_RSS_MB) ||
      (stats.p90_cpu_pct !== null && stats.p90_cpu_pct >= PROMOTE_MIN_CPU_PCT))
  ) {
    const costCores = stats.p90_cpu_pct !== null ? Math.min(8, Math.max(2, Math.ceil(stats.p90_cpu_pct / 100))) : undefined;
    const costMemGib = stats.p90_rss_mb !== null ? Math.min(16, Math.max(2, Math.ceil(stats.p90_rss_mb / 1024))) : undefined;
    const reason = `auto-tuned check cost -> ${costCores ?? 2}c/${costMemGib ?? 2}G (${stats.success_count} runs, p90 ${Math.round(stats.p90_rss_mb ?? 0)}MB / ${((stats.p90_cpu_pct ?? 0) / 100).toFixed(1)}c)`;
    recordTuneEvent(db, {
      ts: now,
      host: input.hostLabel ?? "local",
      category: "workload",
      action: "elevate_check_cost",
      reason,
      details: { cmd_key: cmdKey, costCores, costMemGib, stats },
    });
    return {
      cmdKey,
      requestedKind: input.requestedKind,
      effectiveKind: "check",
      costCores,
      costMemGib,
      adjusted: true,
      reason,
    };
  }

  return unchanged;
}

export function listGovernorRows(db: Db, host?: string): GovernorRow[] {
  if (host) {
    return db.query<GovernorRow, [string]>(`SELECT * FROM host_governor WHERE host = ?1 ORDER BY kind`).all(host);
  }
  return db.query<GovernorRow, []>(`SELECT * FROM host_governor ORDER BY host, kind`).all();
}

function upsertGovernorRow(db: Db, row: GovernorRow): void {
  db.run(
    `INSERT INTO host_governor (host, kind, dynamic_cap, max_cap, cooldown_until, clean_since, last_backoff_reason, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(host, kind) DO UPDATE SET
       dynamic_cap = excluded.dynamic_cap,
       max_cap = excluded.max_cap,
       cooldown_until = excluded.cooldown_until,
       clean_since = excluded.clean_since,
       last_backoff_reason = excluded.last_backoff_reason,
       updated_at = excluded.updated_at`,
    [row.host, row.kind, row.dynamic_cap, row.max_cap, row.cooldown_until, row.clean_since, row.last_backoff_reason, row.updated_at],
  );
}

/**
 * Derive a host's natural concurrency ceiling for `kind` from both its CPU cores and usable RAM
 * (after the memory reserve). Used by the AIMD governor when manual `caps` are omitted (recommended)
 * and by `heijunka diagnose` to detect static overrides that over- or under-allocate a machine.
 */
export function autoCap(
  kind: LeaseKind,
  measured: Pick<Measured, "cores" | "mem_total">,
  hostPolicy: Pick<Host, "limits" | "caps"> & { costs?: Host["costs"] } = { limits: {}, caps: {} },
): number {
  const rules = rulesFor({ limits: hostPolicy.limits, costs: hostPolicy.costs ?? {}, caps: hostPolicy.caps }, measured.mem_total);
  const cost = rules.costs[kind] ?? { cores: DEFAULT_COSTS[kind].cores, mem: DEFAULT_COSTS[kind].mem_gib * GIB };
  const cpuFit = cost.cores > 0 ? Math.floor((measured.cores * rules.limits.load_per_core) / cost.cores) : Number.POSITIVE_INFINITY;
  const usableMem = Math.max(0, measured.mem_total - rules.limits.mem_reserve);
  const memFit = cost.mem > 0 ? Math.floor(usableMem / cost.mem) : Number.POSITIVE_INFINITY;
  return Math.max(1, Math.min(cpuFit, memFit));
}

/**
 * Step the AIMD concurrency governor for one host based on its live `Measured` telemetry.
 * Multiplicative decrease (halve cap, floor 1) on swap paging / memory pressure / sustained overload;
 * additive recovery (+1) after GOVERNOR_RECOVER_MS of clean samples back up to the dynamic hardware
 * ceiling (or configured `caps` if explicitly set).
 * When `options.activePlacedLeases === 0`, skips backoff because reducing scheduler caps cannot
 * relieve load that placed jobs are not causing.
 */
export function stepHostGovernor(
  db: Db,
  hostName: string,
  hostPolicy: Pick<Host, "caps" | "limits"> & { costs?: Host["costs"] },
  measured: Measured,
  now = Date.now(),
  options: { activePlacedLeases?: number } = {},
): GovernorStepResult {
  const defaults = defaultLimits(measured.mem_total);
  const swapRateLimit = hostPolicy.limits.swap_pages_per_s ?? SWAP_PAGES_PER_S;
  const loadLimit = hostPolicy.limits.load_per_core ?? defaults.load_per_core;
  const swapPages = measured.swap_rate ? Math.max(measured.swap_rate.ins, measured.swap_rate.outs) : 0;
  const loadPerCore = measured.load1 / Math.max(1, measured.cores);

  const stressReasons: string[] = [];
  if (swapPages > swapRateLimit) stressReasons.push(`swap paging ${Math.round(swapPages)}/s (limit ${swapRateLimit})`);
  if (measured.pressure === "warn" || measured.pressure === "critical") stressReasons.push(`memory pressure ${measured.pressure}`);
  if (loadPerCore > loadLimit * GOVERNOR_LOAD_TRIGGER) {
    stressReasons.push(`load ${loadPerCore.toFixed(2)}/core (trigger ${(loadLimit * GOVERNOR_LOAD_TRIGGER).toFixed(2)})`);
  }
  const hasPlacedWork = options.activePlacedLeases === undefined || options.activePlacedLeases > 0;
  const stressed = stressReasons.length > 0 && hasPlacedWork;
  const stressReason = stressed ? stressReasons.join("; ") : null;

  const governedKinds: Array<{ kind: LeaseKind; maxCap: number }> = [
    { kind: "heavy", maxCap: hostPolicy.caps.heavy ?? autoCap("heavy", measured, hostPolicy) },
    { kind: "check", maxCap: hostPolicy.caps.check ?? autoCap("check", measured, hostPolicy) },
  ];

  const existing = new Map(listGovernorRows(db, hostName).map((r) => [r.kind, r]));
  const changes: GovernorStepResult["changes"] = [];
  const caps: Partial<Record<LeaseKind, number>> = {};

  for (const { kind, maxCap } of governedKinds) {
    const prev = existing.get(kind);
    // If the host was already healthy at its previous ceiling (or never actually backed off),
    // let an increased ceiling take effect immediately when stale manual caps are removed.
    const wasBackedOff = prev ? prev.dynamic_cap < prev.max_cap && Boolean(prev.last_backoff_reason) : false;
    const curCap = prev ? (wasBackedOff ? Math.min(prev.dynamic_cap, maxCap) : maxCap) : maxCap;

    if (stressed) {
      if (prev && now < prev.cooldown_until) {
        const nextRow: GovernorRow = { ...prev, dynamic_cap: curCap, max_cap: maxCap, clean_since: 0, updated_at: now };
        upsertGovernorRow(db, nextRow);
        if (curCap < maxCap) caps[kind] = curCap;
        continue;
      }
      const nextCap = Math.max(1, Math.floor(curCap / 2));
      const row: GovernorRow = {
        host: hostName,
        kind,
        dynamic_cap: nextCap,
        max_cap: maxCap,
        cooldown_until: now + GOVERNOR_COOLDOWN_MS,
        clean_since: 0,
        last_backoff_reason: stressReason,
        updated_at: now,
      };
      upsertGovernorRow(db, row);
      if (nextCap < curCap) {
        changes.push({ kind, action: "backoff", from: curCap, to: nextCap, reason: stressReason! });
        recordTuneEvent(db, {
          ts: now,
          host: hostName,
          category: "governor",
          action: "backoff",
          reason: `${hostName} ${kind} cap ${curCap} -> ${nextCap}: ${stressReason}`,
          details: { host: hostName, kind, from: curCap, to: nextCap, maxCap, stressReason },
        });
      }
      if (nextCap < maxCap) caps[kind] = nextCap;
    } else if (prev && curCap < maxCap) {
      if (now < prev.cooldown_until) {
        upsertGovernorRow(db, { ...prev, dynamic_cap: curCap, max_cap: maxCap, updated_at: now });
        caps[kind] = curCap;
      } else {
        const cleanSince = prev.clean_since > 0 ? prev.clean_since : now;
        if (now - cleanSince >= GOVERNOR_RECOVER_MS) {
          const nextCap = Math.min(maxCap, curCap + 1);
          const row: GovernorRow = {
            host: hostName,
            kind,
            dynamic_cap: nextCap,
            max_cap: maxCap,
            cooldown_until: 0,
            clean_since: nextCap < maxCap ? now : 0,
            last_backoff_reason: nextCap < maxCap ? prev.last_backoff_reason : null,
            updated_at: now,
          };
          upsertGovernorRow(db, row);
          const reason = `${hostName} ${kind} cap ${curCap} -> ${nextCap}: 15m clean headroom recovery`;
          changes.push({ kind, action: "recover", from: curCap, to: nextCap, reason });
          recordTuneEvent(db, {
            ts: now,
            host: hostName,
            category: "governor",
            action: "recover",
            reason,
            details: { host: hostName, kind, from: curCap, to: nextCap, maxCap },
          });
          if (nextCap < maxCap) caps[kind] = nextCap;
        } else {
          upsertGovernorRow(db, { ...prev, dynamic_cap: curCap, max_cap: maxCap, clean_since: cleanSince, updated_at: now });
          caps[kind] = curCap;
        }
      }
    } else if (prev && curCap >= maxCap) {
      upsertGovernorRow(db, { ...prev, dynamic_cap: maxCap, max_cap: maxCap, cooldown_until: 0, clean_since: 0, last_backoff_reason: null, updated_at: now });
    }
  }

  return { host: hostName, stressed, stressReason, changes, caps };
}

/** Return effective reduced governor caps for `hostName` (always <= configured `caps`). */
export function effectiveGovernorCaps(
  db: Db,
  hostName: string,
  configured: Partial<Record<LeaseKind, number>> = {},
): Partial<Record<LeaseKind, number>> {
  const out: Partial<Record<LeaseKind, number>> = { ...configured };
  for (const row of listGovernorRows(db, hostName)) {
    const ceiling = configured[row.kind];
    const effective = ceiling !== undefined ? Math.min(ceiling, row.dynamic_cap) : row.dynamic_cap;
    if (effective < row.max_cap || ceiling !== undefined) out[row.kind] = effective;
  }
  return out;
}
