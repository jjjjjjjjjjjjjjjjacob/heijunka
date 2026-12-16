// Loud refusals. When no host admits the work, the call fails, and heijunka also:
//   - names the bottleneck host and its causes in the caller's error;
//   - sends one notice to the project's orchestrator (the owner when the orchestrator asked),
//     at most once per recipient, host and cause per 10 minutes;
//   - keeps the event, for `heijunka hosts` and `heijunka report`.

import { audit } from "../core/audit.ts";
import { ulid } from "../core/ids.ts";
import { notifyMac } from "../core/notify.ts";
import { USER_ID } from "../core/identity.ts";
import { escalationTarget, type MailContext, policyOf, send } from "../mail/mail.ts";
import type { Db } from "../store/db.ts";
import { type Cause, GIB, type ProcessUse, SWAP_GROWTH_PAGES_PER_S, SWAP_PAGES_PER_S } from "./admission.ts";
import type { HostRefusal } from "./hosts.ts";
import type { LandingWait, LeaseKind, LeaseRow } from "./leases.ts";

export const NOTICE_EVERY_MS = 10 * 60_000;
const KEEP_MS = 7 * 24 * 3_600_000;
const LISTED_LEASES = 8;

export type RefusalRow = {
  id: string;
  at: number;
  kind: LeaseKind;
  requester: string;
  project_key: string | null;
  label: string | null;
  hosts: HostRefusal[];
  /** The "host:cause" keys whose notice this event sent. */
  notified: string[];
  notice_to: string | null;
};

export type Notice = { to: string; state: "sent" } | { to: string; state: "throttled"; agoMs: number } | { to: string; state: "failed"; error: string };

const gb = (bytes: number) => (bytes / GIB).toFixed(1);
const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))} min`;

export function describeCause(c: Cause): string {
  switch (c.cause) {
    case "load":
      return `load ${c.now.toFixed(2)} per core, ${c.after.toFixed(2)} with this work (limit ${c.limit.toFixed(2)})`;
    case "memory":
      return `${gb(Math.max(0, c.after))} GB memory available with this work (reserve ${gb(c.reserve)} GB)`;
    case "pressure":
      return `memory pressure ${c.level} (limit ${c.limit})`;
    case "swap": {
      // Paging refuses at any swap size, so its limit is the cause, not swap's.
      if (c.why === "paging") return `paging ${Math.round(c.pages_per_s)} pages/s (limit ${c.rate_limit ?? SWAP_PAGES_PER_S}), with swap ${gb(c.used)} GB in use`;
      if (c.why === "growing") return `swap grows: ${c.pages_per_s.toFixed(1)} pages/s to swap (limit ${c.rate_limit ?? SWAP_GROWTH_PAGES_PER_S} for heavy and sim work), with swap ${gb(c.used)} GB in use`;
      const used = `swap ${gb(c.used)} GB in use (limit ${gb(c.limit)} GB)`;
      if (c.why === "pressure") return `${used} with memory pressure ${c.pressure}`;
      if (c.why === "no rate") return `${used}; no paging rate yet (it needs a reading 1 to 2 minutes old)`;
      return used;
    }
    case "sims":
      return `${c.after} simulators with this one (limit ${c.limit})`;
    case "cap":
      return `${c.after} ${c.kind} leases with this one (cap ${c.cap})`;
    case "landing": {
      const what = [c.running ? "a landing runs here" : "", c.waiting ? `${c.waiting === 1 ? "a landing waits" : `${c.waiting} landings wait`} for room here` : ""].filter(Boolean).join(" and ");
      return `${what} (landings go first, one at a time)`;
    }
    case "gate":
      return `${c.running === 1 ? "a full gate runs" : `${c.running} full gates run`} here (one full gate per host at a time)`;
    case "exclusive":
      return `${c.running === 1 ? "a host-exclusive run holds" : `${c.running} leases hold`} this host (exclusive workload needs an idle host)`;
    case "needs":
      return `lacks ${c.missing.join(", ")}: the capability check${c.missing.length === 1 ? "" : "s"} failed there`;
    case "down":
      return c.error;
  }
}

/** "6 heavy leases: unit-a (orchestrator@app on laptop), ...; 1 agent lease: ..." */
export function describeLeases(leases: HostRefusal["leases"], now?: number): string {
  const byKind = new Map<string, HostRefusal["leases"]>();
  for (const l of leases) byKind.set(l.kind, [...(byKind.get(l.kind) ?? []), l]);
  return [...byKind]
    .map(([kind, rows]) => {
      const shown = rows.slice(0, LISTED_LEASES).map((l) => `${l.label ?? "no label"} (${l.landing ? "landing, " : l.gate ? "gate, " : ""}${l.holder}${now === undefined ? "" : `, ${minutes(now - l.acquired_at)}`})`);
      const more = rows.length > LISTED_LEASES ? `, and ${rows.length - LISTED_LEASES} more` : "";
      return `${rows.length} ${kind} lease${rows.length === 1 ? "" : "s"}: ${shown.join(", ")}${more}`;
    })
    .join("; ");
}

/** "a landing runs: train 3 (holder, 4 min); a landing waits: train 4 (holder, 1 min)", or "" for none. */
export function describeLanding(leases: Pick<LeaseRow, "label" | "holder" | "acquired_at" | "expires_at" | "landing">[], waits: LandingWait[], now: number): string {
  const running = leases.filter((l) => l.landing && l.expires_at > now).map((l) => `a landing runs: ${l.label ?? "no label"} (${l.holder}, ${minutes(now - l.acquired_at)})`);
  const waiting = waits.filter((w) => w.expires_at > now).map((w) => `a landing waits: ${w.label || "no label"} (${w.holder}, ${minutes(now - w.since)})`);
  return [...running, ...waiting].join("; ");
}

/** "a full gate runs: check (holder, 4 min)", or "" for none. Landings say so in describeLanding. */
export function describeGates(leases: Pick<LeaseRow, "label" | "holder" | "acquired_at" | "expires_at" | "landing" | "gate">[], now: number): string {
  return leases
    .filter((l) => l.gate && !l.landing && l.expires_at > now)
    .map((l) => `a full gate runs: ${l.label ?? "no label"} (${l.holder}, ${minutes(now - l.acquired_at)})`)
    .join("; ");
}

export const describeTop = (top: ProcessUse[]) => top.map((p) => `${p.command} ${Math.round(p.cpu)}% CPU ${gb(p.rss)} GB`).join(", ");

/** One line per host: "build-box: load ...; memory pressure warn (limit normal); 6 heavy leases: ..." */
export function describeHost(r: HostRefusal): string {
  const parts = r.causes.map(describeCause);
  if (r.state?.queued) parts.push(`${r.state.queued} queued run${r.state.queued === 1 ? "" : "s"} in its work queues`);
  if (r.leases.length) parts.push(describeLeases(r.leases));
  return `${r.host}: ${parts.join("; ")}`;
}

const keysOf = (hosts: HostRefusal[]) => hosts.flatMap((h) => h.causes.map((c) => `${h.host}:${c.cause}`));

function noticeText(row: Omit<RefusalRow, "notified" | "notice_to">, waiting: boolean): string {
  const lines = [
    `Placement refused: no host can admit ${row.kind} work.`,
    `Asked by: ${row.requester}${row.label ? `. Label: ${row.label}` : ""}.${waiting ? " It waits for room." : " The call failed with exit 75."}`,
  ];
  for (const h of row.hosts) {
    lines.push(`${h.host}: ${h.causes.map(describeCause).join("; ")}.`);
    if (h.leases.length) lines.push(`  ${describeLeases(h.leases, row.at)}.`);
    if (h.top.length) lines.push(`  Top processes: ${describeTop(h.top)}.`);
  }
  lines.push("Tell the owner which host is the bottleneck and why. Free a host, or wait.");
  lines.push(`Heijunka sends this notice once per host and cause per ${NOTICE_EVERY_MS / 60_000} minutes.`);
  return lines.join("\n");
}

/** Keep the event and notify the orchestrator, unless it got a notice for every host and cause in the last 10 minutes. */
export function recordRefusal(
  ctx: MailContext,
  input: { kind: LeaseKind; label: string | null; hosts: HostRefusal[]; waiting?: boolean },
  now = Date.now(),
): { id: string; notice: Notice } {
  const { db } = ctx;
  db.query("DELETE FROM placement_refusals WHERE at < ?1").run(now - KEEP_MS);
  // The throttle is per recipient: one project's notice never silences another project's.
  const to = escalationTarget(ctx, [ctx.me.id]);
  const recent = db
    .query<{ at: number; notified: string }, [number, string]>("SELECT at, notified FROM placement_refusals WHERE at > ?1 AND notice_to = ?2 ORDER BY at DESC")
    .all(now - NOTICE_EVERY_MS, to);
  const told = new Set(recent.flatMap((r) => JSON.parse(r.notified) as string[]));
  const keys = keysOf(input.hosts);
  const fresh = keys.filter((k) => !told.has(k));
  const row = { id: ulid(now), at: now, kind: input.kind, requester: ctx.me.id, project_key: ctx.project.key, label: input.label, hosts: input.hosts };
  let notice: Notice;
  const last = recent.find((r) => keys.some((k) => (JSON.parse(r.notified) as string[]).includes(k)));
  if (fresh.length || !last) {
    try {
      send({ ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka", depth: 0, threadId: null } }, {
        to,
        body: noticeText(row, Boolean(input.waiting)),
        subject: `placement:${input.kind}`,
        kind: "event",
        newThread: true,
        skipLint: true,
      });
      if (to === USER_ID && policyOf(ctx).escalation.macos_notify) notifyMac("heijunka: no host has room", input.hosts.map(describeHost).join("\n"), ctx.project.slug, ctx.env);
      notice = { to, state: "sent" };
    } catch (error) {
      audit("heijunka", "placement.notice_failed", {}, { error: String(error) });
      notice = { to, state: "failed", error: (error as Error).message };
    }
  } else {
    notice = { to, state: "throttled", agoMs: now - last.at };
  }
  const toldTo = notice.state === "sent" ? to : null;
  db.query(
    "INSERT INTO placement_refusals (id, at, kind, requester, project_key, label, hosts, notified, notice_to) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
  ).run(row.id, now, row.kind, row.requester, row.project_key, row.label, JSON.stringify(row.hosts), JSON.stringify(toldTo ? keys : []), toldTo);
  audit(ctx.me.id, "placement.refused", {}, { kind: input.kind, keys, notice: toldTo });
  return { id: row.id, notice };
}

function noticeLine(n: Notice): string {
  switch (n.state) {
    case "sent":
      return `Heijunka told ${n.to}.`;
    case "throttled":
      return `${n.to} got this notice ${minutes(n.agoMs)} ago; repeats wait ${NOTICE_EVERY_MS / 60_000} minutes.`;
    case "failed":
      return `Heijunka could not tell ${n.to}: ${n.error}`;
  }
}

/** What the caller sees once when no host admits its work and it waits for room. */
export function waitNotice(kind: LeaseKind, label: string | null, hosts: HostRefusal[], waitMs: number): string {
  const head = `no host has room for ${kind} work${label ? ` "${label}"` : ""} now. It waits up to ${Math.round(waitMs / 60_000)} min and starts on the first host with room.`;
  return [head, ...hosts.map(describeHost)].join("\n");
}

/** The caller's error: which host is the bottleneck and why, and who knows. */
export function refusalError(kind: LeaseKind, label: string | null, hosts: HostRefusal[], notice: Notice): string {
  const lines = [`no host can admit ${kind} work${label ? ` "${label}"` : ""}.`, ...hosts.map(describeHost)];
  lines.push(`${noticeLine(notice)} Try again later, or add --wait.`);
  return lines.join("\n");
}

/** Refusals since `since`, newest first. A hub before schema 11 has none. */
export function recentRefusals(db: Db, since: number): RefusalRow[] {
  try {
    return db
      .query<Omit<RefusalRow, "hosts" | "notified"> & { hosts: string; notified: string }, [number]>("SELECT * FROM placement_refusals WHERE at >= ?1 ORDER BY at DESC, id DESC")
      .all(since)
      .map((r) => ({ ...r, hosts: JSON.parse(r.hosts) as HostRefusal[], notified: JSON.parse(r.notified) as string[] }));
  } catch {
    return [];
  }
}

/** "15:20  heavy for backend@app "gate": build-box load, pressure; laptop down" */
export function refusalLine(r: Pick<RefusalRow, "at" | "kind" | "requester" | "label" | "hosts">): string {
  const clock = new Date(r.at).toTimeString().slice(0, 5);
  const hosts = r.hosts.map((h) => `${h.host} ${h.causes.map((c) => c.cause).join(", ")}`).join("; ");
  return `${clock}  ${r.kind} for ${r.requester}${r.label ? ` "${r.label}"` : ""}: ${hosts}`;
}

/** No host admits the work. The CLI exits 75 (EX_TEMPFAIL); MCP returns the text as an error. */
export class NoRoomError extends Error {
  readonly exitCode = 75;
  constructor(message: string) {
    super(message);
    this.name = "NoRoomError";
  }
}
