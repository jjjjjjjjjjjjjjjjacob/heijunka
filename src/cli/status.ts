// `heijunka status`: every instance and session, its state, its lock and its unread mail.

import type { Db } from "../store/db.ts";
import { isPidAlive, listInstances, listLocks, unreadCounts } from "../store/repo.ts";

export type StatusRow = {
  id: string;
  harness: string;
  mode: string;
  state: string;
  model: string | null;
  unread: number;
  lastSeen: string;
  session: string | null;
};

export function statusRows(db: Db, options: { all?: boolean } = {}): StatusRow[] {
  const unread = unreadCounts(db);
  const locks = new Map(listLocks(db).map((l) => [l.instance_id, l]));
  const rows: StatusRow[] = [];
  for (const inst of listInstances(db)) {
    const lock = locks.get(inst.id);
    let state: string = inst.status;
    if (lock) state = isPidAlive(lock.pid) ? "running" : "stale-lock";
    else if (inst.mode === "adhoc") state = inst.pid && isPidAlive(inst.pid) ? "live" : "gone";
    else if (state === "running") state = "idle";
    if (!options.all && state === "gone" && !unread[inst.id]) continue;
    rows.push({
      id: inst.id,
      harness: inst.harness,
      mode: inst.mode,
      state,
      model: inst.model,
      unread: unread[inst.id] ?? 0,
      lastSeen: new Date(inst.last_seen).toISOString().replace("T", " ").slice(0, 19),
      session: inst.harness_session_id,
    });
  }
  if (unread.user) rows.push({ id: "user", harness: "-", mode: "owner", state: "-", model: null, unread: unread.user, lastSeen: "-", session: null });
  return rows;
}

export function formatStatus(rows: StatusRow[]): string {
  if (rows.length === 0) return "No instances or sessions yet.";
  const header = ["INSTANCE", "HARNESS", "MODE", "STATE", "UNREAD", "MODEL", "LAST SEEN"];
  const body = rows.map((r) => [r.id, r.harness, r.mode, r.state, String(r.unread), r.model ?? "-", r.lastSeen]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)));
  return [header, ...body].map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}
