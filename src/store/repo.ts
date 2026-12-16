// Typed data access. Concurrency-sensitive writes (claims, locks) run in one statement or
// one IMMEDIATE transaction, so two heijunka processes never take the same work.

import type { Project } from "../core/paths.ts";
import { ulid } from "../core/ids.ts";
import type { Db } from "./db.ts";

export type InstanceMode = "ephemeral" | "pinned" | "adhoc";
export type InstanceStatus = "idle" | "running" | "waiting_user" | "dead";
export type MessageKind = "task" | "message" | "reply" | "ask_user" | "answer" | "event" | "result" | "verdict";
export type Priority = "normal" | "urgent";

export type InstanceRow = {
  id: string;
  role: string;
  project_key: string | null;
  n: number;
  harness: string;
  model: string | null;
  effort: string | null;
  mode: InstanceMode;
  status: InstanceStatus;
  pid: number | null;
  harness_session_id: string | null;
  pin_handle: string | null;
  cwd: string | null;
  isolation: string | null;
  created_at: number;
  last_seen: number;
};

export type MessageRow = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  from_id: string;
  to_id: string;
  kind: MessageKind;
  subject: string | null;
  body: string;
  channel: string | null;
  priority: Priority;
  hop: number;
  depth: number;
  ste_findings: string | null;
  created_at: number;
  /** JSON RouteDecision from the router, when one chose the recipient's profile and effort. */
  route?: string | null;
};

export function upsertProject(db: Db, project: Project, now = Date.now()): void {
  db.query(
    `INSERT INTO projects (key, slug, root, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(key) DO UPDATE SET slug = excluded.slug, root = excluded.root`,
  ).run(project.key, project.slug, project.root, now);
}

export type InstanceInput = Pick<InstanceRow, "id" | "role" | "harness" | "mode"> &
  Partial<Omit<InstanceRow, "id" | "role" | "harness" | "mode" | "created_at" | "last_seen">>;

export function upsertInstance(db: Db, input: InstanceInput, now = Date.now()): InstanceRow {
  db.query(
    `INSERT INTO instances (id, role, project_key, n, harness, model, effort, mode, status, pid,
                            harness_session_id, pin_handle, cwd, isolation, created_at, last_seen)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
     ON CONFLICT(id) DO UPDATE SET
       harness = excluded.harness,
       model = COALESCE(excluded.model, instances.model),
       effort = COALESCE(excluded.effort, instances.effort),
       mode = excluded.mode,
       status = excluded.status,
       pid = COALESCE(excluded.pid, instances.pid),
       harness_session_id = COALESCE(excluded.harness_session_id, instances.harness_session_id),
       pin_handle = COALESCE(excluded.pin_handle, instances.pin_handle),
       cwd = COALESCE(excluded.cwd, instances.cwd),
       isolation = COALESCE(excluded.isolation, instances.isolation),
       last_seen = excluded.last_seen`,
  ).run(
    input.id,
    input.role,
    input.project_key ?? null,
    input.n ?? 1,
    input.harness,
    input.model ?? null,
    input.effort ?? null,
    input.mode,
    input.status ?? "idle",
    input.pid ?? null,
    input.harness_session_id ?? null,
    input.pin_handle ?? null,
    input.cwd ?? null,
    input.isolation ?? null,
    now,
  );
  return getInstance(db, input.id)!;
}

export function getInstance(db: Db, id: string): InstanceRow | null {
  return db.query<InstanceRow, [string]>("SELECT * FROM instances WHERE id = ?1").get(id);
}

export function listInstances(db: Db): InstanceRow[] {
  return db.query<InstanceRow, []>("SELECT * FROM instances ORDER BY last_seen DESC").all();
}

export type SendInput = {
  threadId?: string;
  parentId?: string | null;
  from: string;
  to: string;
  kind: MessageKind;
  subject?: string | null;
  body: string;
  channel?: string | null;
  priority?: Priority;
  hop?: number;
  depth?: number;
  steFindings?: unknown[] | null;
  projectKey?: string | null;
  route?: unknown;
};

/** Insert one message and its delivery row in one transaction. Creates the thread if needed. */
export function insertMessage(db: Db, input: SendInput, now = Date.now()): MessageRow {
  const id = ulid(now);
  const threadId = input.threadId ?? id;
  const tx = db.transaction(() => {
    db.query(
      `INSERT INTO threads (id, root_message_id, project_key, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO NOTHING`,
    ).run(threadId, id, input.projectKey ?? null, now);
    db.query(
      `INSERT INTO messages (id, thread_id, parent_id, from_id, to_id, kind, subject, body, channel,
                             priority, hop, depth, ste_findings, created_at, route)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
    ).run(
      id,
      threadId,
      input.parentId ?? null,
      input.from,
      input.to,
      input.kind,
      input.subject ?? null,
      input.body,
      input.channel ?? null,
      input.priority ?? "normal",
      input.hop ?? 0,
      input.depth ?? 0,
      input.steFindings?.length ? JSON.stringify(input.steFindings) : null,
      now,
      input.route ? JSON.stringify(input.route) : null,
    );
    db.query("INSERT INTO deliveries (message_id, recipient_id) VALUES (?1, ?2)").run(id, input.to);
    db.query(
      `UPDATE threads SET hop_count = MAX(hop_count, ?2), max_depth_seen = MAX(max_depth_seen, ?3) WHERE id = ?1`,
    ).run(threadId, input.hop ?? 0, input.depth ?? 0);
  });
  tx();
  return getMessage(db, id)!;
}

export function getMessage(db: Db, id: string): MessageRow | null {
  return db.query<MessageRow, [string]>("SELECT * FROM messages WHERE id = ?1").get(id);
}

export function countUnread(db: Db, recipient: string, priority?: Priority): number {
  const row = priority
    ? db
        .query<{ c: number }, [string, string]>(
          `SELECT COUNT(*) AS c FROM deliveries d JOIN messages m ON m.id = d.message_id
           WHERE d.recipient_id = ?1 AND d.state = 'unread' AND m.priority = ?2`,
        )
        .get(recipient, priority)
    : db
        .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM deliveries WHERE recipient_id = ?1 AND state = 'unread'")
        .get(recipient);
  return row?.c ?? 0;
}

/**
 * Claim unread mail for a recipient. A single UPDATE ... RETURNING is atomic in SQLite,
 * so a message is claimed by exactly one caller.
 */
export function claimUnread(
  db: Db,
  recipient: string,
  claimer: string,
  options: { priority?: Priority } = {},
  now = Date.now(),
): MessageRow[] {
  const ids = options.priority
    ? db
        .query<{ message_id: string }, [string, string, number, string]>(
          `UPDATE deliveries SET state = 'claimed', claimed_by = ?2, claimed_at = ?3
           WHERE recipient_id = ?1 AND state = 'unread'
             AND message_id IN (SELECT id FROM messages WHERE priority = ?4)
           RETURNING message_id`,
        )
        .all(recipient, claimer, now, options.priority)
    : db
        .query<{ message_id: string }, [string, string, number]>(
          `UPDATE deliveries SET state = 'claimed', claimed_by = ?2, claimed_at = ?3
           WHERE recipient_id = ?1 AND state = 'unread'
           RETURNING message_id`,
        )
        .all(recipient, claimer, now);
  if (ids.length === 0) return [];
  const placeholders = ids.map((_, i) => `?${i + 1}`).join(", ");
  return db
    .query<MessageRow, string[]>(`SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY id`)
    .all(...ids.map((row) => row.message_id));
}

export function markDelivery(db: Db, messageId: string, recipient: string, state: "read" | "done"): void {
  db.query("UPDATE deliveries SET state = ?3 WHERE message_id = ?1 AND recipient_id = ?2").run(
    messageId,
    recipient,
    state,
  );
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the per-instance lock. Returns false when a live process holds it.
 * A lock whose pid is dead is stale and is replaced.
 */
export function acquireLock(
  db: Db,
  instanceId: string,
  pid: number,
  runId: string | null = null,
  alive: (pid: number) => boolean = isPidAlive,
  now = Date.now(),
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    const held = db
      .query<{ pid: number }, [string]>("SELECT pid FROM locks WHERE instance_id = ?1")
      .get(instanceId);
    if (held && held.pid !== pid && alive(held.pid)) {
      db.exec("COMMIT");
      return false;
    }
    db.query(
      `INSERT INTO locks (instance_id, pid, run_id, acquired_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(instance_id) DO UPDATE SET pid = excluded.pid, run_id = excluded.run_id, acquired_at = excluded.acquired_at`,
    ).run(instanceId, pid, runId, now);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function releaseLock(db: Db, instanceId: string, pid: number): void {
  db.query("DELETE FROM locks WHERE instance_id = ?1 AND pid = ?2").run(instanceId, pid);
}

export function getLock(db: Db, instanceId: string): { pid: number; run_id: string | null; acquired_at: number } | null {
  return db
    .query<{ pid: number; run_id: string | null; acquired_at: number }, [string]>(
      "SELECT pid, run_id, acquired_at FROM locks WHERE instance_id = ?1",
    )
    .get(instanceId);
}

export type ProbeRow = { harness: string; model: string; ok: number; detail: string | null; checked_at: number };

export function recordProbe(db: Db, harness: string, model: string, ok: boolean, detail: string | null, now = Date.now()): void {
  db.query(
    `INSERT INTO model_probes (harness, model, ok, detail, checked_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(harness, model) DO UPDATE SET ok = excluded.ok, detail = excluded.detail, checked_at = excluded.checked_at`,
  ).run(harness, model, ok ? 1 : 0, detail, now);
}

export function listProbes(db: Db): ProbeRow[] {
  return db.query<ProbeRow, []>("SELECT * FROM model_probes ORDER BY harness, model").all();
}

// ---- Sub-plan 02: mail and runner access ----

/** Insert an instance if it is new. An existing row keeps its status; only last_seen and empty fields change. */
export function ensureInstance(db: Db, input: InstanceInput, now = Date.now()): InstanceRow {
  db.query(
    `INSERT INTO instances (id, role, project_key, n, harness, model, effort, mode, status, pid,
                            harness_session_id, pin_handle, cwd, isolation, created_at, last_seen)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
     ON CONFLICT(id) DO UPDATE SET
       model = COALESCE(instances.model, excluded.model),
       effort = COALESCE(instances.effort, excluded.effort),
       harness_session_id = COALESCE(excluded.harness_session_id, instances.harness_session_id),
       cwd = COALESCE(instances.cwd, excluded.cwd),
       last_seen = excluded.last_seen`,
  ).run(
    input.id,
    input.role,
    input.project_key ?? null,
    input.n ?? 1,
    input.harness,
    input.model ?? null,
    input.effort ?? null,
    input.mode,
    input.status ?? "idle",
    input.pid ?? null,
    input.harness_session_id ?? null,
    input.pin_handle ?? null,
    input.cwd ?? null,
    input.isolation ?? null,
    now,
  );
  return getInstance(db, input.id)!;
}

export function updateInstance(
  db: Db,
  id: string,
  fields: Partial<Pick<InstanceRow, "status" | "pid" | "harness_session_id" | "harness" | "model" | "effort" | "cwd" | "mode" | "pin_handle">>,
  now = Date.now(),
): void {
  const sets: string[] = ["last_seen = ?2"];
  const values: (string | number | null)[] = [id, now];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    values.push(value as string | number | null);
    sets.push(`${key} = ?${values.length}`);
  }
  db.query(`UPDATE instances SET ${sets.join(", ")} WHERE id = ?1`).run(...values);
}

export function instancesForRole(db: Db, role: string, projectKey: string): InstanceRow[] {
  return db
    .query<InstanceRow, [string, string]>("SELECT * FROM instances WHERE role = ?1 AND project_key = ?2 ORDER BY n")
    .all(role, projectKey);
}

export type ProjectRow = { key: string; slug: string; root: string; created_at: number };

export function projectsBySlug(db: Db, slug: string): ProjectRow[] {
  return db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE slug = ?1").all(slug);
}

export function getProject(db: Db, key: string): ProjectRow | null {
  return db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE key = ?1").get(key);
}

export type ThreadRow = {
  id: string;
  root_message_id: string | null;
  project_key: string | null;
  hop_count: number;
  max_depth_seen: number;
  created_at: number;
};

export function getThread(db: Db, id: string): ThreadRow | null {
  return db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ?1").get(id);
}

export function threadMessages(db: Db, threadId: string): MessageRow[] {
  return db.query<MessageRow, [string]>("SELECT * FROM messages WHERE thread_id = ?1 ORDER BY id").all(threadId);
}

export type InboxRow = MessageRow & { state: string; claimed_by: string | null };

/** Mail for a recipient, oldest first. Without `all`, only unread and claimed-but-unfinished mail. */
export function listInbox(db: Db, recipient: string, options: { all?: boolean; limit?: number } = {}): InboxRow[] {
  const where = options.all ? "" : "AND d.state IN ('unread', 'claimed')";
  return db
    .query<InboxRow, [string, number]>(
      `SELECT m.*, d.state, d.claimed_by FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = ?1 ${where} ORDER BY m.id DESC LIMIT ?2`,
    )
    .all(recipient, options.limit ?? 50)
    .reverse();
}

/** Messages an instance sent at or after a time, in the given threads. */
export function sentSince(db: Db, from: string, since: number): MessageRow[] {
  return db
    .query<MessageRow, [string, number]>("SELECT * FROM messages WHERE from_id = ?1 AND created_at >= ?2 ORDER BY id")
    .all(from, since);
}

/** Unread mail across every recipient, grouped by recipient. Used by `heijunka status`. */
export function unreadCounts(db: Db): Record<string, number> {
  const rows = db
    .query<{ recipient_id: string; c: number }, []>(
      "SELECT recipient_id, COUNT(*) AS c FROM deliveries WHERE state = 'unread' GROUP BY recipient_id",
    )
    .all();
  return Object.fromEntries(rows.map((r) => [r.recipient_id, r.c]));
}

export function listLocks(db: Db): { instance_id: string; pid: number; run_id: string | null; acquired_at: number }[] {
  return db
    .query<{ instance_id: string; pid: number; run_id: string | null; acquired_at: number }, []>("SELECT * FROM locks")
    .all();
}

/** Mail that one claimer (a run id) took for a recipient. */
export function claimedBy(db: Db, recipient: string, claimer: string): MessageRow[] {
  return db
    .query<MessageRow, [string, string]>(
      `SELECT m.* FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = ?1 AND d.claimed_by = ?2 ORDER BY m.id`,
    )
    .all(recipient, claimer);
}

export function instanceBySession(db: Db, harness: string, sessionId: string): InstanceRow | null {
  return db
    .query<InstanceRow, [string, string]>(
      "SELECT * FROM instances WHERE harness = ?1 AND harness_session_id = ?2 ORDER BY last_seen DESC LIMIT 1",
    )
    .get(harness, sessionId);
}

// ---- Sub-plan 06: concurrency slots and the spawn queue ----

export type SlotCaps = Record<string, number>;

/**
 * Take the instance lock only when a run slot is free. One IMMEDIATE transaction counts the live
 * locks (in total and for this harness) and inserts the lock, so two runners cannot both take
 * the last slot. Returns "held" when another live process holds this instance's lock.
 */
export function acquireRunSlot(
  db: Db,
  instanceId: string,
  harness: string,
  pid: number,
  runId: string | null,
  caps: SlotCaps,
  alive: (pid: number) => boolean = isPidAlive,
  now = Date.now(),
): "ok" | "held" | "full" {
  db.exec("BEGIN IMMEDIATE");
  try {
    const held = db.query<{ pid: number }, [string]>("SELECT pid FROM locks WHERE instance_id = ?1").get(instanceId);
    if (held && held.pid !== pid && alive(held.pid)) {
      db.exec("COMMIT");
      return "held";
    }
    const live = db
      .query<{ instance_id: string; pid: number; harness: string | null }, []>(
        "SELECT l.instance_id, l.pid, i.harness FROM locks l LEFT JOIN instances i ON i.id = l.instance_id",
      )
      .all()
      .filter((l) => l.instance_id !== instanceId && alive(l.pid));
    const global = caps.global ?? Number.POSITIVE_INFINITY;
    const perHarness = caps[harness] ?? Number.POSITIVE_INFINITY;
    if (live.length >= global || live.filter((l) => l.harness === harness).length >= perHarness) {
      db.query(
        "INSERT INTO spawn_queue (instance_id, harness, reason, enqueued_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(instance_id) DO NOTHING",
      ).run(instanceId, harness, live.length >= global ? "global cap" : `${harness} cap`, now);
      db.exec("COMMIT");
      return "full";
    }
    db.query(
      `INSERT INTO locks (instance_id, pid, run_id, acquired_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(instance_id) DO UPDATE SET pid = excluded.pid, run_id = excluded.run_id, acquired_at = excluded.acquired_at`,
    ).run(instanceId, pid, runId, now);
    db.query("DELETE FROM spawn_queue WHERE instance_id = ?1").run(instanceId);
    db.exec("COMMIT");
    return "ok";
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function listQueue(db: Db): { instance_id: string; harness: string; reason: string | null; enqueued_at: number }[] {
  return db
    .query<{ instance_id: string; harness: string; reason: string | null; enqueued_at: number }, []>(
      "SELECT * FROM spawn_queue ORDER BY enqueued_at",
    )
    .all();
}

export function dequeue(db: Db, instanceId: string): void {
  db.query("DELETE FROM spawn_queue WHERE instance_id = ?1").run(instanceId);
}
