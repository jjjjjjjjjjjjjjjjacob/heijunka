import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { USER_ID } from "../src/core/identity.ts";
import { resolveProject } from "../src/core/paths.ts";
import { gitHead, resolveIsolation } from "../src/isolation/isolation.ts";
import type { MailContext } from "../src/mail/mail.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { openDb } from "../src/store/db.ts";
import { getInstance, listInbox } from "../src/store/repo.ts";
import { completeTask, createTask, getTask, recheckVerified, recordVerdict, startTask, TaskError, taskRef } from "../src/tasks/tasks.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let repo: string;

const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });

beforeEach(() => {
  home = tempHome();
  mkdirSync(join(home.dir, "config"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
  repo = join(home.dir, "app");
  mkdirSync(repo, { recursive: true });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
});
afterEach(() => home.cleanup());

function ctx(id: string, isolation: string | null = null): MailContext {
  const project = resolveProject(repo);
  return {
    db: openDb(join(home.dir, "state", "hub.db")),
    project,
    env: home.env,
    me: { id, harness: id === USER_ID ? null : "claude", sessionId: null, mode: id === USER_ID ? "user" : "heijunka", depth: 0, threadId: null, isolation },
  };
}

describe("isolation precedence", () => {
  test("explicit, then caller in place, then role default", () => {
    expect(resolveIsolation({ explicit: "worktree", callerIsolation: "in-place", roleDefault: "in-place" }).isolation).toBe("worktree");
    expect(resolveIsolation({ callerIsolation: "in-place", roleDefault: "worktree" }).isolation).toBe("in-place");
    expect(resolveIsolation({ callerIsolation: "worktree", roleDefault: "worktree" }).isolation).toBe("worktree");
    expect(resolveIsolation({ roleDefault: "in-place" }).isolation).toBe("in-place");
  });
});

describe("task contract", () => {
  test("a write task: worktree, evidence gate, independent verifier, fail, pass, reverify on a new commit", async () => {
    const orch = ctx("orchestrator@app");
    const { task, sent } = await createTask(orch, { to: "backend", brief: "Change a.txt to say two.", doneWhen: "a.txt says two.", evidence: ["diff", "test-output"] });
    expect(task.isolation).toBe("worktree");
    expect(task.branch).toBe(`heijunka/${task.id.slice(-8).toLowerCase()}`);
    expect(existsSync(join(task.worktree_path!, "a.txt"))).toBe(true);
    expect(sent.message.subject).toBe(`task:${task.id}`);
    expect(sent.message.body).toContain("Done when: a.txt says two.");
    expect(taskRef(sent.message.subject)).toEqual({ kind: "task", id: task.id });
    // The shared checkout never moves.
    expect(git("rev-parse", "--abbrev-ref", "HEAD").stdout.toString().trim()).not.toStartWith("heijunka/");

    const owner = ctx("backend@app");
    startTask(owner.db, task.id, owner.me.id);
    expect(getTask(owner.db, task.id)!.status).toBe("in_progress");
    await expect(completeTask(owner, task.id, { summary: "Done.", evidence: [{ kind: "diff", value: "auto" }] })).rejects.toThrow(/Missing evidence: test-output/);
    await expect(completeTask(ctx("frontend@app"), task.id, { summary: "x", evidence: [] })).rejects.toThrow(TaskError);

    writeFileSync(join(task.worktree_path!, "a.txt"), "two\n");
    Bun.spawnSync(["git", "-C", task.worktree_path!, "commit", "-qam", "two"]);
    const done = await completeTask(owner, task.id, { summary: "a.txt says two.", evidence: [{ kind: "diff", value: "auto" }, { kind: "test-output", value: "1 pass, 0 fail" }] });
    expect(done.next).toBe("verification");
    expect(done.task.status).toBe("awaiting_verification");
    // The owner runs on Claude, so the verifier takes the reviewer's Codex profile, fresh.
    const verifierId = done.task.verifier_id!;
    expect(verifierId).toBe("reviewer@app");
    const verifyMail = listInbox(owner.db, verifierId)[0]!;
    expect(verifyMail.subject).toBe(`verify:${task.id}`);
    expect(JSON.parse(verifyMail.route!)).toMatchObject({ harness: "codex", modelAlias: "astra" });
    expect(getInstance(owner.db, verifierId)!.harness_session_id).toBeNull();

    await expect(recordVerdict(owner, task.id, "pass", "I like it.")).rejects.toThrow(/Only the verifier/);
    const verifier = ctx(verifierId);
    const failed = await recordVerdict(verifier, task.id, "fail", "The test output does not name the test.");
    expect(failed.task).toMatchObject({ status: "in_progress", fail_count: 1 });
    expect(failed.sent!.recipient).toBe("backend@app");

    await completeTask(owner, task.id, { summary: "a.txt says two.", evidence: [{ kind: "diff", value: "auto" }, { kind: "test-output", value: "a.test: 1 pass" }] });
    const passed = await recordVerdict(ctx(getTask(owner.db, task.id)!.verifier_id!), task.id, "pass", "a.txt says two. The test passes.");
    expect(passed.task.status).toBe("closed");
    expect(passed.task.verified_head).toBe((await gitHead(repo, task.branch!))!);
    expect(passed.sent!.recipient).toBe("orchestrator@app");
    expect(passed.sent!.message.body).toContain(task.branch!);

    // A new commit on the branch after the pass reopens verification.
    writeFileSync(join(task.worktree_path!, "a.txt"), "three\n");
    Bun.spawnSync(["git", "-C", task.worktree_path!, "commit", "-qam", "three"]);
    const again = await recheckVerified(orch, getTask(orch.db, task.id)!);
    expect(again).not.toBeNull();
    expect(getTask(orch.db, task.id)!.status).toBe("awaiting_verification");
  });

  test("a read-only task closes on completion; three fails escalate to the owner", async () => {
    const orch = ctx("orchestrator@app");
    const { task } = await createTask(orch, { to: "researcher", brief: "Find the Expo SDK version.", doneWhen: "The reply names the version.", evidence: ["url"] });
    expect(task.isolation).toBe("in-place");
    await expect(completeTask(ctx("researcher@app"), task.id, { summary: "SDK 56.", evidence: [{ kind: "url", value: "not a url" }] })).rejects.toThrow(/http/);
    const done = await completeTask(ctx("researcher@app"), task.id, { summary: "SDK 56.", evidence: [{ kind: "url", value: "https://expo.dev/changelog" }] });
    expect(done).toMatchObject({ next: "closed" });

    const write = await createTask(orch, { to: "backend", brief: "Change a.txt.", doneWhen: "a.txt changed.", evidence: ["diff"], isolation: "in-place" });
    expect(write.task.isolation).toBe("in-place");
    const owner = ctx("backend@app");
    for (let i = 0; i < 3; i++) {
      const r = await completeTask(owner, write.task.id, { summary: "Done.", evidence: [{ kind: "diff", value: "diff --git a/a.txt b/a.txt" }] });
      await recordVerdict(ctx(r.task.verifier_id!), write.task.id, "fail", "No change.");
    }
    expect(getTask(owner.db, write.task.id)!.status).toBe("escalated");
    expect(listInbox(owner.db, USER_ID).some((m) => m.kind === "ask_user")).toBe(true);
  });

  test("a caller that works in place hands off in place", async () => {
    const inPlace = ctx("orchestrator@app", "in-place");
    const { task } = await createTask(inPlace, { to: "frontend", brief: "Tweak.", doneWhen: "Done.", evidence: [] });
    expect(task.isolation).toBe("in-place");
    expect(task.worktree_path).toBeNull();
  });
});
