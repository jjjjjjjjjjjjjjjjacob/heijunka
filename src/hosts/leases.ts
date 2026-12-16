// Compute leases. A lease holds one unit of work of one kind on one host, and lives in that host's
// own hub. Admission is a real shared invariant (two orchestrators can aim at one host), so a claim
// reads the live leases, judges them and inserts inside one BEGIN IMMEDIATE transaction: each
// claim in a burst sees the cost of the claims before it. An expired lease holds nothing;
// `heijunka watch` deletes it. A landing (a heavy lease with `landing`: a merge train's gates) goes
// first on its host (admission.ts). A landing claim that the host refuses notes the landing as
// waiting there for LANDING_WAIT_MS, in the same transaction, and ordinary heavy work waits
// behind it; a claim that wins removes the note. A gate (a heavy lease with `gate`: a project's whole
// check run) runs one at a time on its host; every landing is a gate. A gate
// that runs under a lease taken for other work (a unit's lease) marks that lease a gate while it runs
// (markGate): the mark ends with the run, and lapses on its own HOLD_RENEW_MS after its holder's
// last beat (hold.ts), so a holder that dies leaves no gate behind.

import { audit } from "../core/audit.ts";
import { ulid } from "../core/ids.ts";
import { processStarted } from "../core/procs.ts";
import type { Db } from "../store/db.ts";
import { isPidAlive } from "../store/repo.ts";
import type { Admission, Cause } from "./admission.ts";

export const CORE_LEASE_KINDS = ["heavy", "sim", "agent"] as const;
export const LEASE_KINDS = ["heavy", "sim", "agent", "check", "dev"] as const;
export type LeaseKind = (typeof LEASE_KINDS)[number];

export type LeaseRow = {
  id: string;
  kind: LeaseKind;
  /** The host name the caller's policy uses for this machine. */
  host: string;
  label: string | null;
  holder: string;
  task_id: string | null;
  acquired_at: number;
  expires_at: number;
  /** 1: a landing, which goes first on its host. Missing in a probe from an older heijunka. */
  landing?: 0 | 1;
  /** 1: a full gate, one per host at a time; a landing counts as one (admission.ts). Missing in a probe from an older heijunka. */
  gate?: 0 | 1;
  /**
   * Set while a gate runs under a lease taken for other work: the mark holds until then (markGate).
   * Null for a lease taken as a gate, or as none. Missing in a probe from an older heijunka.
   */
  gate_until?: number | null;
  /**
   * The hold that runs the gate under the lease now: its pid and start time (processStarted). Set
   * with a mark, or by the gate's hold on a lease taken as a gate or a landing (markGate); a gate
   * nested in that hold's command proves it with them (nestedGate). Missing in a probe from an older heijunka.
   */
  gate_pid?: number | null;
  gate_started?: string | null;
  /** Custom core cost reserved by a workload. Null uses the host's default for `kind`. */
  cost_cores?: number | null;
  /** Custom memory cost (GiB) reserved by a workload. Null uses the host's default for `kind`. */
  cost_mem_gib?: number | null;
  /** Optional host exclusivity mode ("host"). */
  exclusive?: string | null;
  /** Optional port tracked for long-lived `dev` leases. */
  port?: number | null;
};

/** A gate's hold: its pid and its start time (processStarted). */
export type GateHolder = { pid: number; started: string | null };

/** The hold still runs on this machine: its pid has the start time the lease stores (any live pid when none was read). */
const holdAlive = (hold: GateHolder) => (hold.started == null ? isPidAlive(hold.pid) : processStarted(hold.pid) === hold.started);

/** A landing that its host refused in the last LANDING_WAIT_MS: it waits there. `label` "" is none. */
export type LandingWait = { holder: string; label: string; host: string; since: number; expires_at: number };

/** A refused landing counts as waiting this long. A caller that waits asks again every 15 s. */
export const LANDING_WAIT_MS = 60_000;

export type ClaimInput = {
  kind: LeaseKind;
  host: string;
  holder: string;
  ttlMs: number;
  label?: string | null;
  taskId?: string | null;
  /** A landing: kind heavy, judged as one (admission.ts). */
  landing?: boolean;
  /** A full gate: one per host at a time (admission.ts). */
  gate?: boolean;
  /** Custom workload cost overrides. */
  costCores?: number | null;
  costMemGib?: number | null;
  /** Host exclusivity ("host"). */
  exclusive?: "host" | null;
  /** Optional port number for dev runners. */
  port?: number | null;
  now?: number;
};

export type ClaimResult = { ok: true; lease: LeaseRow; admission: Admission } | { ok: false; admission: Admission };

export function isLeaseKind(value: unknown): value is LeaseKind {
  return (LEASE_KINDS as readonly unknown[]).includes(value);
}

/** A gate mark that lapsed (its holder died before it cleared the mark) marks nothing. */
const read = (l: LeaseRow, now: number): LeaseRow => (l.gate_until != null && l.gate_until <= now ? { ...l, gate: 0 } : l);

export function activeLeases(db: Db, now = Date.now()): LeaseRow[] {
  return db
    .query<LeaseRow, [number]>("SELECT * FROM leases WHERE expires_at > ?1 ORDER BY id")
    .all(now)
    .map((l) => read(l, now));
}

export function getLease(db: Db, id: string, now = Date.now()): LeaseRow | null {
  const lease = db.query<LeaseRow, [string]>("SELECT * FROM leases WHERE id = ?1").get(id);
  return lease && read(lease, now);
}

export function activeWaits(db: Db, now = Date.now()): LandingWait[] {
  return db.query<LandingWait, [number]>("SELECT * FROM landing_waits WHERE expires_at > ?1 ORDER BY since").all(now);
}

/**
 * Judge and insert in one transaction. `judge` sees the live leases, this claim not yet among them,
 * and the waiting landings. A refused landing notes its wait (holder and label name it); a landing
 * that wins drops it.
 */
export function claimLease(db: Db, input: ClaimInput, judge: (leases: LeaseRow[], waits: LandingWait[]) => Admission): ClaimResult {
  const now = input.now ?? Date.now();
  const landing = input.landing === true;
  const label = input.label ?? null;
  const result = db
    .transaction((): ClaimResult => {
      const admission = judge(activeLeases(db, now), activeWaits(db, now));
      if (landing) {
        if (!admission.ok) {
          db.query(
            "INSERT INTO landing_waits (holder, label, host, since, expires_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (holder, label) DO UPDATE SET expires_at = ?5, since = CASE WHEN landing_waits.expires_at > ?4 THEN landing_waits.since ELSE ?4 END",
          ).run(input.holder, label ?? "", input.host, now, now + LANDING_WAIT_MS);
        } else {
          db.query("DELETE FROM landing_waits WHERE holder = ?1 AND label = ?2").run(input.holder, label ?? "");
        }
      }
      if (!admission.ok) return { ok: false, admission };
      const lease: LeaseRow = {
        id: ulid(now),
        kind: input.kind,
        host: input.host,
        label,
        holder: input.holder,
        task_id: input.taskId ?? null,
        acquired_at: now,
        expires_at: now + input.ttlMs,
        landing: landing ? 1 : 0,
        gate: input.gate ? 1 : 0,
        gate_until: null,
        gate_pid: null,
        gate_started: null,
        cost_cores: input.costCores ?? null,
        cost_mem_gib: input.costMemGib ?? null,
        exclusive: input.exclusive ?? null,
        port: input.port ?? null,
      };
      db.query(
        "INSERT INTO leases (id, kind, host, label, holder, task_id, acquired_at, expires_at, landing, gate, cost_cores, cost_mem_gib, exclusive, port) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
      ).run(
        lease.id,
        lease.kind,
        lease.host,
        lease.label,
        lease.holder,
        lease.task_id,
        lease.acquired_at,
        lease.expires_at,
        lease.landing!,
        lease.gate!,
        lease.cost_cores!,
        lease.cost_mem_gib!,
        lease.exclusive!,
        lease.port!,
      );
      return { ok: true, lease, admission };
    })
    .immediate();
  audit(input.holder, result.ok ? "lease.acquire" : "lease.refused", { lease: result.ok ? result.lease.id : undefined, task: input.taskId ?? undefined }, {
    kind: input.kind,
    host: input.host,
    landing: landing || undefined,
    gate: input.gate || undefined,
    causes: result.admission.ok ? undefined : result.admission.causes.map((c) => c.cause),
  });
  return result;
}

/** `marked`: this call set the mark, so its run clears it. */
export type GateMark = { ok: true; marked: boolean } | { ok: false; causes: Cause[] };

/**
 * A gate runs under lease `id`: mark the lease a gate until `until`, inside one BEGIN IMMEDIATE, so of
 * two marks at once on this host the second sees the first. `judge` sees the live leases, this one
 * among them, and the waiting landings, and names what holds the gate back: a live mark on this lease
 * (another gate under it) counts as a gate that runs. A lease taken as a gate or a landing holds the
 * host's gate already, so it needs no mark, and it runs one gate at a time: while the hold it stores
 * is another live process (`alive`), a second gate under it is refused, as a gate beside a gate. A
 * stored hold that died holds nothing. Either way, `holder` (the gate's hold) is stored on the lease,
 * for the gates nested in it to prove (nestedGate). Null when the lease is not live.
 */
export function markGate(
  db: Db,
  id: string,
  until: number,
  judge: (leases: LeaseRow[], waits: LandingWait[]) => Cause[],
  now = Date.now(),
  holder: GateHolder | null = null,
  alive: (hold: GateHolder) => boolean = holdAlive,
): GateMark | null {
  return db
    .transaction((): GateMark | null => {
      const lease = getLease(db, id, now);
      if (!lease || lease.expires_at <= now) return null;
      if (lease.landing === 1 || (lease.gate === 1 && lease.gate_until == null)) {
        const stored = lease.gate_pid == null ? null : { pid: lease.gate_pid, started: lease.gate_started ?? null };
        if (stored && stored.pid !== holder?.pid && alive(stored)) return { ok: false, causes: [{ cause: "gate", running: 1 }] };
        if (holder) db.query("UPDATE leases SET gate_pid = ?2, gate_started = ?3 WHERE id = ?1").run(id, holder.pid, holder.started);
        return { ok: true, marked: false };
      }
      const causes = judge(activeLeases(db, now), activeWaits(db, now));
      if (causes.length) return { ok: false, causes };
      db.query("UPDATE leases SET gate = 1, gate_until = ?2, gate_pid = ?3, gate_started = ?4 WHERE id = ?1").run(id, until, holder?.pid ?? null, holder?.started ?? null);
      return { ok: true, marked: true };
    })
    .immediate();
}

/**
 * A mark is its hold's while `gate_until` is the value that hold last wrote (`from`): a hold whose mark
 * lapsed, and was taken again by another gate under the lease, renews and clears nothing of the new one.
 * Keep this hold's mark until `until`; false when the mark is no longer this hold's, or lapsed by `now`.
 */
export function renewGateMark(db: Db, id: string, from: number, until: number, now = Date.now()): boolean {
  return db.query("UPDATE leases SET gate_until = ?3 WHERE id = ?1 AND gate_until = ?2 AND gate_until > ?4").run(id, from, until, now).changes > 0;
}

/** The gate under the lease ended: clear the mark if it is still this hold's (`until`, see renewGateMark). A lease taken as a gate keeps its gate. */
export function clearGateMark(db: Db, id: string, until: number): void {
  db.query("UPDATE leases SET gate = 0, gate_until = NULL, gate_pid = NULL, gate_started = NULL WHERE id = ?1 AND gate_until = ?2").run(id, until);
}

/** The gate's hold `pid` ended: the lease names it no more. */
export function clearGateHolder(db: Db, id: string, pid: number): void {
  db.query("UPDATE leases SET gate_pid = NULL, gate_started = NULL WHERE id = ?1 AND gate_pid = ?2").run(id, pid);
}

/** Clear the gate marks that lapsed: their holders died. Reads already ignore them (`read`). */
export function pruneGateMarks(db: Db, now = Date.now()): void {
  db.query("UPDATE leases SET gate = 0, gate_until = NULL, gate_pid = NULL, gate_started = NULL WHERE gate_until IS NOT NULL AND gate_until <= ?1").run(now);
}

/** Idempotent: false when the lease is already gone. */
export function releaseLease(db: Db, id: string, actor = "heijunka"): boolean {
  const gone = db.query("DELETE FROM leases WHERE id = ?1").run(id).changes > 0;
  if (gone) audit(actor, "lease.release", { lease: id }, {});
  return gone;
}

/**
 * A task created with a lease that was acquired for it (on this machine, maybe by another machine).
 * Null when the lease is not live or another task holds it.
 */
export function attachLease(db: Db, id: string, taskId: string, now = Date.now()): LeaseRow | null {
  db.query("UPDATE leases SET task_id = ?2 WHERE id = ?1 AND expires_at > ?3 AND (task_id IS NULL OR task_id = ?2)").run(id, taskId, now);
  const lease = getLease(db, id);
  return lease && lease.task_id === taskId && lease.expires_at > now ? lease : null;
}

/** Keep a live lease until at least `until`. False when the lease is gone or already expired. */
export function renewLease(db: Db, id: string, until: number, now = Date.now()): boolean {
  return db.query("UPDATE leases SET expires_at = MAX(expires_at, ?2) WHERE id = ?1 AND expires_at > ?3").run(id, until, now).changes > 0;
}

/** A task ended: its leases end with it. */
export function releaseTaskLeases(db: Db, taskId: string, actor = "heijunka"): string[] {
  const ids = db.query<{ id: string }, [string]>("DELETE FROM leases WHERE task_id = ?1 RETURNING id").all(taskId).map((r) => r.id);
  if (ids.length) audit(actor, "lease.release", { task: taskId }, { leases: ids });
  return ids;
}

/** Delete expired leases; their ids come back. */
export function pruneLeases(db: Db, now = Date.now()): string[] {
  return db.query<{ id: string }, [number]>("DELETE FROM leases WHERE expires_at <= ?1 RETURNING id").all(now).map((r) => r.id);
}

/** Delete expired landing waits. */
export function pruneWaits(db: Db, now = Date.now()): void {
  db.query("DELETE FROM landing_waits WHERE expires_at <= ?1").run(now);
}

/** "2h", "30m", "90s" or plain milliseconds. */
export function parseDuration(value: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "ms") as "ms" | "s" | "m" | "h"];
  return n > 0 ? Math.round(n * unit) : null;
}
