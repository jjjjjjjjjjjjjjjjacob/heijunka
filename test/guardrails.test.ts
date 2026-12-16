import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { USER_ID } from "../src/core/identity.ts";
import type { Project } from "../src/core/paths.ts";
import { type MailContext, MailError, reply, resolveRecipient, send } from "../src/mail/mail.ts";
import { drainQueue } from "../src/runner/launch.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { openDb } from "../src/store/db.ts";
import { acquireRunSlot, getInstance, listInbox, listQueue, releaseLock } from "../src/store/repo.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let project: Project;
let notifyLog: string;

beforeEach(() => {
  home = tempHome();
  notifyLog = join(home.dir, "notify.jsonl");
  home.env.HEIJUNKA_NOTIFY_LOG = notifyLog;
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
  const root = join(home.dir, "repo");
  mkdirSync(root, { recursive: true });
  project = { key: "repo-1", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
});
afterEach(() => home.cleanup());

function ctx(id: string, depth = 0, threadId: string | null = null): MailContext {
  return {
    db: openDb(join(home.dir, "state", "hub.db")),
    project,
    env: home.env,
    me: { id, harness: id === USER_ID ? null : "claude", sessionId: null, mode: id === USER_ID ? "user" : "heijunka", depth, threadId, isolation: null },
  };
}

describe("hop limit", () => {
  test("a ping-pong between two agents stops after 12 hops and escalates to the orchestrator in a new thread", () => {
    const a = ctx("backend@repo", 1);
    const b = ctx("frontend@repo", 1);
    resolveRecipient(a, "frontend@repo");
    resolveRecipient(a, "backend@repo");
    let last = send(a, { to: "frontend@repo", body: "Ping." });
    for (let i = 1; i <= 12; i++) last = reply(i % 2 ? b : a, last.message.id, i % 2 ? "Pong." : "Ping.");
    expect(last.message.hop).toBe(12);
    expect(() => reply(a, last.message.id, "Ping.")).toThrow(MailError);
    const escalation = listInbox(a.db, "orchestrator@repo")[0]!;
    expect(escalation.kind).toBe("event");
    expect(escalation.from_id).toBe("heijunka");
    expect(escalation.thread_id).not.toBe(last.message.thread_id);
    expect(escalation.hop).toBe(0);
    expect(escalation.body).toContain("13 hops");
  });

  test("when the orchestrator is in the loop, the owner gets the escalation and a notification", () => {
    const o = ctx("orchestrator@repo", 1);
    const b = ctx("backend@repo", 2);
    resolveRecipient(o, "backend@repo");
    let last = send(o, { to: "backend@repo", body: "Ping." });
    for (let i = 1; i <= 12; i++) last = reply(i % 2 ? b : o, last.message.id, "Ping.");
    expect(() => reply(o, last.message.id, "Ping.")).toThrow(/Hop limit/);
    expect(listInbox(o.db, USER_ID).some((m) => m.kind === "event")).toBe(true);
    expect(readFileSync(notifyLog, "utf8")).toContain("escalation");
  });
});

describe("depth limit", () => {
  test("a depth-4 spawn is refused; a reply from depth 3 is allowed", () => {
    const deep = ctx("architect@repo", 3);
    resolveRecipient(deep, "backend@repo");
    expect(() => send(deep, { to: "backend@repo", body: "Build it.", kind: "task" })).toThrow(/Depth limit/);
    const parent = send(ctx("orchestrator@repo", 2), { to: "architect@repo", body: "Plan it." });
    expect(reply(deep, parent.message.id, "Here is the plan.").message.kind).toBe("reply");
    // Mail to the owner never starts a run, so depth does not limit it.
    expect(send(deep, { to: USER_ID, body: "Status: done." }).recipient).toBe(USER_ID);
  });
});

describe("concurrency caps", () => {
  test("a seventh run queues; a free slot lets it start", () => {
    const db = ctx(USER_ID).db;
    const c = ctx(USER_ID);
    const ids = Array.from({ length: 7 }, (_, i) => resolveRecipient(c, `researcher@repo#${i + 1}`));
    const alive = () => true;
    ids.slice(0, 6).forEach((id, i) => expect(acquireRunSlot(db, id, "claude", 1000 + i, null, { global: 6, claude: 4 }, alive)).toBe(i < 4 ? "ok" : "full"));
    // Claude's own cap (4) filled first. Codex still has room under the global cap.
    expect(acquireRunSlot(db, "operator@repo", "codex", 2000, null, { global: 6, claude: 4, codex: 4 }, alive)).toBe("ok");
    expect(listQueue(db).map((q) => q.instance_id)).toEqual([ids[4]!, ids[5]!]);
    expect(acquireRunSlot(db, ids[6]!, "claude", 1006, null, { global: 6, claude: 4 }, alive)).toBe("full");

    // One run ends. The drain starts the oldest queued instance that has mail.
    releaseLock(db, ids[0]!, 1000);
    send(c, { to: ids[4]!, body: "Find the docs." });
    const previous = process.env.HEIJUNKA_BIN;
    process.env.HEIJUNKA_BIN = "true";
    try {
      const started = drainQueue(db, { ...home.env, HEIJUNKA_BIN: "true" });
      expect(started).toEqual([ids[4]!]);
      // Queued instances with no mail leave the queue without a run.
      expect(listQueue(db)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.HEIJUNKA_BIN;
      else process.env.HEIJUNKA_BIN = previous;
    }
  });
});

describe("questions for the owner", () => {
  test("ask_user fans out to the owner inbox, the orchestrator inbox and a notification; the answer resumes the asker", async () => {
    const asker = ctx("backend@repo", 1);
    resolveRecipient(asker, "backend@repo");
    const q = send(asker, { to: USER_ID, body: "Which region do we deploy to?", kind: "ask_user" });
    expect(q.wake.action).toBe("none");
    expect(getInstance(asker.db, "backend@repo")!.status).toBe("waiting_user");
    const copy = listInbox(asker.db, "orchestrator@repo")[0]!;
    expect(copy.subject).toBe(`ask:${q.message.id}`);
    expect(copy.body).toContain("Do not answer it yourself");
    expect(readFileSync(notifyLog, "utf8")).toContain("Which region");

    const answer = reply(ctx(USER_ID), q.message.id, "Deploy to eu-west-1.", { kind: "answer" });
    expect(answer.recipient).toBe("backend@repo");
    expect(answer.message.kind).toBe("answer");
    expect(answer.wake).toEqual({ action: "spawn", instanceId: "backend@repo" });
  });
});
