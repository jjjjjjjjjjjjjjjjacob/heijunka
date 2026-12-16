import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDb, schemaVersion, migrate } from "../src/store/db.ts";
import {
  acquireLock,
  claimUnread,
  countUnread,
  getLock,
  insertMessage,
  releaseLock,
  upsertInstance,
  upsertProject,
} from "../src/store/repo.ts";
import { MIGRATIONS } from "../src/store/migrations.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let dbFile: string;

beforeEach(() => {
  home = tempHome();
  dbFile = join(home.dir, "state", "hub.db");
});
afterEach(() => home.cleanup());

describe("migrations", () => {
  test("migrate from empty, then again is a no-op", () => {
    const db = openDb(dbFile);
    const latest = MIGRATIONS.at(-1)!.version;
    expect(schemaVersion(db)).toBe(latest);
    expect(migrate(db)).toBe(latest);
    db.close();
    const again = openDb(dbFile);
    expect(schemaVersion(again)).toBe(latest);
    again.close();
  });

  const PROGRAM_TABLES = ["program_decisions", "program_tasks", "program_workstreams", "programs", "task_landings"];
  const PROGRAM_INDEXES = ["program_decisions_message", "program_decisions_open", "program_tasks_task", "task_landings_task"];
  const objects = (db: Database, type: string, names: string[]) =>
    db
      .query<{ name: string }, [string]>(`SELECT name FROM sqlite_master WHERE type = ?1 AND name IN (${names.map((n) => `'${n}'`).join(",")}) ORDER BY name`)
      .all(type)
      .map((r) => r.name);

  test("v8: a fresh db has the program tables and indexes", () => {
    const db = openDb(dbFile);
    expect(schemaVersion(db)).toBeGreaterThanOrEqual(8);
    expect(objects(db, "table", PROGRAM_TABLES)).toEqual(PROGRAM_TABLES);
    expect(objects(db, "index", PROGRAM_INDEXES)).toEqual(PROGRAM_INDEXES);
    db.close();
  });

  test("v8: a v7 db with tasks and messages migrates and keeps every row", () => {
    mkdirSync(dirname(dbFile), { recursive: true });
    const v7 = new Database(dbFile, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 7)) v7.exec(m.sql);
    v7.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    v7.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '7')");
    const msg = insertMessage(v7, { from: "a@p", to: "b@p", kind: "message", body: "Hello." });
    v7.query("INSERT INTO tasks (id, thread_id, owner_id, brief, completion_condition, created_at) VALUES (?1, ?1, 'b@p', 'Brief.', 'Done.', 1)").run(msg.thread_id);
    v7.close();

    const db = openDb(dbFile);
    expect(schemaVersion(db)).toBe(MIGRATIONS.at(-1)!.version);
    expect(objects(db, "table", PROGRAM_TABLES)).toEqual(PROGRAM_TABLES);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM messages").get()!.n).toBe(1);
    expect(db.query<{ id: string; brief: string }, []>("SELECT id, brief FROM tasks").all()).toEqual([{ id: msg.thread_id, brief: "Brief." }]);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM deliveries").get()!.n).toBe(1);
    const latest = MIGRATIONS.at(-1)!.version;
    expect(migrate(db)).toBe(latest);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n).toBe(1);
    db.close();
  });
});

describe("messages and claims", () => {
  test("send creates a thread and an unread delivery; claim takes it once", () => {
    const db = openDb(dbFile);
    upsertProject(db, { key: "p-1", slug: "p", root: "/p", dir: "/p/.agents/heijunka" });
    upsertInstance(db, { id: "reviewer@p", role: "reviewer", harness: "codex", mode: "ephemeral", project_key: "p-1" });
    const msg = insertMessage(db, { from: "orchestrator@p", to: "reviewer@p", kind: "message", body: "Check the diff." });
    expect(msg.thread_id).toBe(msg.id);
    expect(countUnread(db, "reviewer@p")).toBe(1);
    const first = claimUnread(db, "reviewer@p", "run-a");
    const second = claimUnread(db, "reviewer@p", "run-b");
    expect(first.map((m) => m.id)).toEqual([msg.id]);
    expect(second).toEqual([]);
    expect(countUnread(db, "reviewer@p")).toBe(0);
    db.close();
  });

  test("priority filter claims only urgent mail", () => {
    const db = openDb(dbFile);
    insertMessage(db, { from: "a@p", to: "b@p", kind: "message", body: "Normal." });
    const urgent = insertMessage(db, { from: "a@p", to: "b@p", kind: "message", body: "Stop now.", priority: "urgent" });
    expect(countUnread(db, "b@p", "urgent")).toBe(1);
    expect(claimUnread(db, "b@p", "x", { priority: "urgent" }).map((m) => m.id)).toEqual([urgent.id]);
    expect(countUnread(db, "b@p")).toBe(1);
    db.close();
  });

  test("replies keep the thread and stamp hop and depth", () => {
    const db = openDb(dbFile);
    const root = insertMessage(db, { from: "a@p", to: "b@p", kind: "message", body: "One." });
    const reply = insertMessage(db, {
      threadId: root.thread_id,
      parentId: root.id,
      from: "b@p",
      to: "a@p",
      kind: "reply",
      body: "Two.",
      hop: 1,
      depth: 1,
    });
    expect(reply.thread_id).toBe(root.thread_id);
    const thread = db.query<{ hop_count: number; max_depth_seen: number }, [string]>(
      "SELECT hop_count, max_depth_seen FROM threads WHERE id = ?1",
    ).get(root.thread_id)!;
    expect(thread).toEqual({ hop_count: 1, max_depth_seen: 1 });
    db.close();
  });

  test("two processes racing to claim never take the same message", async () => {
    const db = openDb(dbFile);
    const ids = new Set<string>();
    for (let i = 0; i < 300; i++) ids.add(insertMessage(db, { from: "a@p", to: "race@p", kind: "message", body: `m${i}` }).id);
    db.close();
    const worker = join(import.meta.dir, "fixtures", "claim-worker.ts");
    const run = (claimer: string) =>
      Bun.spawn([process.execPath, worker, dbFile, "race@p", claimer], { stdout: "pipe", stderr: "inherit" });
    const [a, b] = [run("A"), run("B")];
    const [outA, outB] = await Promise.all([new Response(a.stdout).text(), new Response(b.stdout).text()]);
    await Promise.all([a.exited, b.exited]);
    const claimedA = JSON.parse(outA) as string[];
    const claimedB = JSON.parse(outB) as string[];
    const overlap = claimedA.filter((id) => claimedB.includes(id));
    expect(overlap).toEqual([]);
    expect(new Set([...claimedA, ...claimedB])).toEqual(ids);
  });
});

describe("locks", () => {
  test("a live holder blocks; a dead holder is stale and replaced", () => {
    const db = openDb(dbFile);
    expect(acquireLock(db, "x@p", 111, "run-1", () => true)).toBe(true);
    expect(acquireLock(db, "x@p", 222, "run-2", () => true)).toBe(false);
    expect(acquireLock(db, "x@p", 222, "run-2", () => false)).toBe(true);
    expect(getLock(db, "x@p")?.pid).toBe(222);
    releaseLock(db, "x@p", 111);
    expect(getLock(db, "x@p")?.pid).toBe(222);
    releaseLock(db, "x@p", 222);
    expect(getLock(db, "x@p")).toBeNull();
    db.close();
  });

  test("the same pid can re-acquire its own lock", () => {
    const db = openDb(dbFile);
    expect(acquireLock(db, "y@p", process.pid)).toBe(true);
    expect(acquireLock(db, "y@p", process.pid)).toBe(true);
    db.close();
  });
});
