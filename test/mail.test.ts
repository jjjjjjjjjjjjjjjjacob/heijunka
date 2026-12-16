import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentIdentity, USER_ID } from "../src/core/identity.ts";
import type { Project } from "../src/core/paths.ts";
import { drain, type MailContext, MailError, registerSelf, reply, resolveRecipient, send, thread, wakeFor } from "../src/mail/mail.ts";
import { openDb } from "../src/store/db.ts";
import { acquireLock, getInstance, listInbox, updateInstance } from "../src/store/repo.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let project: Project;

const ROLE = (name: string, harness = "codex", model = "astra") => `name: ${name}
job: Test role.
anti_jobs: []
sandbox: read-only
isolation: in-place
profiles:
  - { harness: ${harness}, model: ${model}, effort: [low, high] }
`;

function ctx(id: string, extra: Partial<MailContext["me"]> = {}): MailContext {
  const db = openDb(join(home.dir, "state", "hub.db"));
  return {
    db,
    project,
    env: home.env,
    me: { id, harness: "claude", sessionId: null, mode: id === USER_ID ? "user" : "heijunka", depth: 0, threadId: null, isolation: null, ...extra },
  };
}

beforeEach(() => {
  home = tempHome();
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  writeFileSync(join(home.dir, "config", "roles", "peer.yaml"), ROLE("peer"));
  writeFileSync(join(home.dir, "config", "roles", "pend.yaml"), `${ROLE("pend")}status: pending\n`);
  const root = join(home.dir, "repo");
  mkdirSync(root, { recursive: true });
  project = { key: "repo-12345678", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
});
afterEach(() => home.cleanup());

describe("identity", () => {
  test("heijunka run, adhoc session, nested harness, owner", () => {
    expect(currentIdentity(project, { HEIJUNKA_INSTANCE: "peer@repo", HEIJUNKA_HARNESS: "codex", CODEX_THREAD_ID: "t1" }).mode).toBe("heijunka");
    const nested = currentIdentity(project, { HEIJUNKA_INSTANCE: "peer@repo", HEIJUNKA_HARNESS: "claude", CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "abcdef1234" });
    expect(nested.mode).toBe("adhoc");
    expect(nested.id).toBe("adhoc-codex-abcdef12@repo");
    expect(currentIdentity(project, { CLAUDE_CODE_SESSION_ID: "1470200a-16cc" }).id).toBe("adhoc-claude-1470200a@repo");
    expect(currentIdentity(project, {}).id).toBe(USER_ID);
  });
});

describe("recipient resolution", () => {
  test("role@project creates the instance from the role file with clamped effort", () => {
    const c = ctx(USER_ID);
    const id = resolveRecipient(c, "peer@repo");
    expect(id).toBe("peer@repo");
    const inst = getInstance(c.db, id)!;
    expect(inst.harness).toBe("codex");
    expect(inst.model).toBe("gpt-6-astra");
    expect(inst.effort).toBe("high");
    expect(inst.mode).toBe("ephemeral");
  });

  test("bare role picks an idle instance, #n addresses a numbered one", () => {
    const c = ctx(USER_ID);
    expect(resolveRecipient(c, "peer")).toBe("peer@repo");
    expect(resolveRecipient(c, "peer@repo#2")).toBe("peer@repo#2");
    updateInstance(c.db, "peer@repo", { status: "running" });
    expect(resolveRecipient(c, "peer")).toBe("peer@repo#2");
  });

  test("errors: unknown role, pending role, unknown project, bad address", () => {
    const c = ctx(USER_ID);
    expect(() => resolveRecipient(c, "nope@repo")).toThrow(/not found/);
    expect(() => resolveRecipient(c, "pend@repo")).toThrow(MailError);
    expect(() => resolveRecipient(c, "peer@elsewhere")).toThrow(/Unknown project/);
    expect(() => resolveRecipient(c, "Peer@@x")).toThrow(/Bad address/);
    expect(() => resolveRecipient(c, "adhoc-claude-xx@repo")).toThrow(/No session/);
  });
});

describe("send, reply, drain", () => {
  test("send stamps hop and depth; reply goes back in the same thread", () => {
    const owner = ctx(USER_ID);
    const first = send(owner, { to: "peer@repo", body: "What is 2 plus 3?" });
    expect(first.message.hop).toBe(0);
    expect(first.wake).toEqual({ action: "spawn", instanceId: "peer@repo" });

    const peer = ctx("peer@repo", { harness: "codex", depth: 1, threadId: first.message.thread_id });
    const answer = reply(peer, first.message.id, "The answer is 5.");
    expect(answer.recipient).toBe(USER_ID);
    expect(answer.message.thread_id).toBe(first.message.thread_id);
    expect(answer.message.hop).toBe(1);
    expect(answer.message.depth).toBe(1);
    expect(answer.wake.action).toBe("none");

    // A new send from inside the run continues the run's thread.
    const follow = send(peer, { to: "user", body: "I am done." });
    expect(follow.message.thread_id).toBe(first.message.thread_id);
    expect(follow.message.hop).toBe(2);
    expect(thread(owner, first.message.id).map((m) => m.id)).toEqual([first.message.id, answer.message.id, follow.message.id]);
  });

  test("STE findings are stored in warn mode and refuse the send in block mode", () => {
    const owner = ctx(USER_ID);
    const warned = send(owner, { to: "peer@repo", body: "The file was deleted." });
    expect(warned.findings.map((f) => f.rule)).toContain("passive-voice");
    expect(warned.message.ste_findings).toContain("passive-voice");

    writeFileSync(join(home.dir, "config", "policy.yaml"), "messaging: { ste: block }\n");
    const strict = ctx(USER_ID);
    expect(() => send(strict, { to: "peer@repo", body: "The file was deleted." })).toThrow(MailError);
    expect(send(strict, { to: "peer@repo", body: "Someone deleted the file." }).findings).toEqual([]);
  });

  test("drain claims once and marks read", () => {
    const owner = ctx(USER_ID);
    send(owner, { to: "peer@repo", body: "One." });
    send(owner, { to: "peer@repo", body: "Two.", priority: "urgent" });
    const peer = ctx("peer@repo");
    expect(drain(peer, { priority: "urgent" }).map((m) => m.body)).toEqual(["Two."]);
    expect(drain(peer).map((m) => m.body)).toEqual(["One."]);
    expect(drain(peer)).toEqual([]);
    expect(listInbox(peer.db, "peer@repo", { all: true }).every((m) => m.state === "read")).toBe(true);
  });

  test("wake rules: live lock queues, adhoc queues, owner gets none", () => {
    const owner = ctx(USER_ID);
    resolveRecipient(owner, "peer@repo");
    expect(wakeFor(owner.db, "peer@repo").action).toBe("spawn");
    acquireLock(owner.db, "peer@repo", process.pid, "run1");
    expect(wakeFor(owner.db, "peer@repo").action).toBe("queued");
    acquireLock(owner.db, "peer@repo", 2 ** 22 + 7, "run2", () => false);
    expect(wakeFor(owner.db, "peer@repo").action).toBe("spawn");

    const adhoc = ctx("adhoc-claude-abcd1234@repo", { mode: "adhoc", sessionId: "abcd1234" });
    registerSelf(adhoc, project.root);
    expect(getInstance(adhoc.db, adhoc.me.id)?.mode).toBe("adhoc");
    expect(wakeFor(owner.db, adhoc.me.id).action).toBe("queued");
    expect(wakeFor(owner.db, USER_ID).action).toBe("none");
  });
});
