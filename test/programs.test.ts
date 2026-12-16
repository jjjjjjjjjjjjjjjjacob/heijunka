// Programs (sub-plan 17, tests 2 to 5): the verbs, the automatic join, the task event map and the
// owner decisions. Migration v8 is in store.test.ts. Every role runs on the fake harness and the
// tests call the task functions directly, so nothing calls a model.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Identity, USER_ID } from "../src/core/identity.ts";
import { ulid } from "../src/core/ids.ts";
import { resolveProject } from "../src/core/paths.ts";
import { gitHead } from "../src/isolation/isolation.ts";
import { answerQuestion, type MailContext, openQuestions, resolveRecipient, send } from "../src/mail/mail.ts";
import {
  addTasks,
  answerDecision,
  createProgram,
  decide,
  land,
  listPrograms,
  ProgramError,
  removeTask,
  setProgram,
  upsertWorkstream,
} from "../src/programs/programs.ts";
import { getDecision, landingsForTask, type ProgramStatus, programsForTask } from "../src/programs/store.ts";
import { type Db, openDb } from "../src/store/db.ts";
import { getInstance, getMessage } from "../src/store/repo.ts";
import { completeTask, createTask, getTask, recheckVerified, recordVerdict } from "../src/tasks/tasks.ts";
import { tempHome } from "./helpers.ts";

const HOST = "mac-a";
const ROLES: [name: string, sandbox: string, isolation: string][] = [
  ["orchestrator", "read-only", "in-place"],
  ["backend", "write", "worktree"],
  ["researcher", "read-only", "in-place"],
  ["reviewer", "read-only", "in-place"],
];

let home: ReturnType<typeof tempHome>;
let env: Record<string, string>;
let repo: string;
let db: Db;

const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString();

beforeEach(() => {
  home = tempHome();
  env = { ...home.env, HEIJUNKA_HOST_LABEL: HOST, HEIJUNKA_NO_NOTIFY: "1" };
  // land() has no env: it labels its events from process.env.
  process.env.HEIJUNKA_HOST_LABEL = HOST;
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
  for (const [name, sandbox, isolation] of ROLES) {
    writeFileSync(
      join(home.dir, "config", "roles", `${name}.yaml`),
      `name: ${name}\njob: "Do ${name} work."\nanti_jobs: [nothing]\nsandbox: ${sandbox}\nisolation: ${isolation}\nprofiles:\n  - { harness: fake, model: none, effort: low }\n`,
    );
  }
  repo = join(home.dir, "app");
  mkdirSync(repo, { recursive: true });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
  db = openDb(join(home.dir, "state", "hub.db"));
});

afterEach(() => {
  db.close();
  delete process.env.HEIJUNKA_HOST_LABEL;
  home.cleanup();
});

function ctx(id: string, me: Partial<Identity> = {}, extraEnv: Record<string, string> = {}): MailContext {
  const user = id === USER_ID;
  return {
    db,
    project: resolveProject(repo),
    env: { ...env, ...extraEnv },
    me: { id, harness: user ? null : "fake", sessionId: null, mode: user ? "user" : "heijunka", depth: 0, threadId: null, isolation: null, ...me },
  };
}

const research = async (from: MailContext, input: { program?: string; workstream?: string } = {}) =>
  (await createTask(from, { to: "researcher", brief: "Find the SDK version.", doneWhen: "The reply names it.", evidence: [], ...input })).task;

const count = (table: string) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;

const events = (taskId: string) => landingsForTask(db, taskId).map(({ state, undo, target, ref, note, source, actor, host }) => ({ state, undo, target, ref, note, source, actor, host }));

describe("program verbs", () => {
  test("create, ls, set, workstream, add, rm; bad names and short foreign ids fail", async () => {
    const v3 = createProgram(db, USER_ID, { name: "v3", title: "Version 3", integration: "integration/v3" });
    expect(v3).toMatchObject({ name: "v3", title: "Version 3", goal: null, integration_branch: "integration/v3", status: "active", created_by: USER_ID });
    expect(() => createProgram(db, USER_ID, { name: "v3" })).toThrow(/Program "v3" exists/);
    for (const bad of ["V3", "-v3", "v 3", "", "a".repeat(65)]) expect(() => createProgram(db, USER_ID, { name: bad })).toThrow(ProgramError);
    expect(() => createProgram(db, USER_ID, { name: "copy", id: "not-a-ulid" })).toThrow(/Bad program id/);
    const copied = ulid();
    expect(createProgram(db, USER_ID, { name: "copy", id: copied }).id).toBe(copied);

    setProgram(db, "copy", { status: "archived" });
    expect(listPrograms(db).map((p) => p.name)).toEqual(["v3"]);
    expect(listPrograms(db, { all: true }).map((p) => p.name)).toEqual(["copy", "v3"]);
    expect(setProgram(db, "v3", { goal: "Ship v3.", artifact_ref: "artifact-1" })).toMatchObject({ title: "Version 3", goal: "Ship v3.", artifact_ref: "artifact-1" });
    expect(() => setProgram(db, "v3", { status: "gone" as ProgramStatus })).toThrow(/Bad status "gone"/);
    expect(() => setProgram(db, "v4", { title: "x" })).toThrow(/No program "v4". Create it with `heijunka program create v4`/);

    // A second upsert of the same workstream changes only the fields it gives.
    const api = upsertWorkstream(db, "v3", { name: "api", title: "API", position: 2 });
    expect(upsertWorkstream(db, "v3", { name: "api", integration: "integration/api" })).toEqual({ ...api, integration_branch: "integration/api" });
    expect(count("program_workstreams")).toBe(1);
    expect(() => upsertWorkstream(db, "v3", { name: "API" })).toThrow(/Bad workstream name/);

    const local = await research(ctx("orchestrator@app"));
    const [member] = addTasks(db, USER_ID, "v3", [local.id.slice(-8).toLowerCase()], { workstream: "api" });
    expect(member).toEqual({ program_id: v3.id, task_id: local.id, workstream_id: api.id, task_host: null, added_by: USER_ID, added_at: member!.added_at, linear_ref: null });
    expect(programsForTask(db, local.id)).toMatchObject([{ program_name: "v3", workstream_name: "api" }]);

    // A task on the other Mac: full id and host only.
    const foreign = ulid();
    expect(addTasks(db, USER_ID, "v3", [foreign.toLowerCase()], { host: "mac-b" })).toMatchObject([{ task_id: foreign, task_host: "mac-b", workstream_id: null }]);
    expect(() => addTasks(db, USER_ID, "v3", [foreign.slice(-8)], { host: "mac-b" })).toThrow(/full task id/);
    expect(() => addTasks(db, USER_ID, "v3", [local.id], { host: "mac-b" })).toThrow(/is in this hub/);
    expect(() => addTasks(db, USER_ID, "v3", [foreign], { host: "-oProxyCommand=x" })).toThrow(/Bad host/);
    expect(() => addTasks(db, USER_ID, "v3", ["zzzzzzzz"])).toThrow(/No task zzzzzzzz in this hub/);
    expect(() => addTasks(db, USER_ID, "v3", [local.id], { workstream: "web" })).toThrow(/No workstream "web" in program "v3"/);

    expect(removeTask(db, "v3", foreign.slice(-8))).toBe(true);
    expect(removeTask(db, "v3", foreign.slice(-8))).toBe(false);
    expect(programsForTask(db, foreign)).toEqual([]);
    expect(programsForTask(db, local.id)).toHaveLength(1);
  });

  test("land records manual events for local and referenced foreign tasks", async () => {
    createProgram(db, USER_ID, { name: "v3" });
    const local = await research(ctx("orchestrator@app"));
    const foreign = ulid();
    addTasks(db, USER_ID, "v3", [foreign], { host: "mac-b" });

    const rows = land(db, USER_ID, [local.id.slice(-8), foreign], "live", { target: "prod", ref: "https://example.com/r/1", note: "Deployed." });
    expect(rows.map((r) => r.task_id)).toEqual([local.id, foreign]);
    expect(events(foreign)).toEqual([{ state: "live", undo: 0, target: "prod", ref: "https://example.com/r/1", note: "Deployed.", source: "manual", actor: USER_ID, host: HOST }]);
    expect(land(db, USER_ID, [foreign], "live", { undo: true })[0]).toMatchObject({ state: "live", undo: 1 });

    expect(() => land(db, USER_ID, [ulid()], "live")).toThrow(/No task/);
    expect(() => land(db, USER_ID, [local.id], "shipped" as "live")).toThrow(/Bad state "shipped"/);
    expect(landingsForTask(db, local.id).filter((e) => e.source === "manual")).toHaveLength(1);
  });
});

describe("automatic join", () => {
  test("explicit program, the parent task's program, HEIJUNKA_PROGRAM, or none", async () => {
    createProgram(db, USER_ID, { name: "v3" });
    upsertWorkstream(db, "v3", { name: "api" });
    createProgram(db, USER_ID, { name: "other" });
    const orch = ctx("orchestrator@app");

    const parent = (await createTask(orch, { to: "backend", brief: "Build the API.", doneWhen: "Tests pass.", evidence: [], program: "v3", workstream: "api" })).task;
    expect(programsForTask(db, parent.id)).toMatchObject([{ program_name: "v3", workstream_name: "api", added_by: "orchestrator@app", task_host: null }]);

    // The owner of the parent task delegates from inside the parent's thread.
    const owner = ctx("backend@app", { threadId: parent.id });
    expect(programsForTask(db, (await research(owner)).id)).toMatchObject([{ program_name: "v3", workstream_name: "api" }]);
    expect(programsForTask(db, (await research(owner, { program: "other" })).id)).toMatchObject([{ program_name: "other", workstream_name: null }]);

    const session = ctx("orchestrator@app", {}, { HEIJUNKA_PROGRAM: "v3", HEIJUNKA_WORKSTREAM: "api" });
    expect(programsForTask(db, (await research(session)).id)).toMatchObject([{ program_name: "v3", workstream_name: "api" }]);

    expect(programsForTask(db, (await research(orch)).id)).toEqual([]);
  });

  test("an unknown program or workstream fails the create before the worktree or any row exists", async () => {
    createProgram(db, USER_ID, { name: "v3" });
    const orch = ctx("orchestrator@app");
    const worktrees = git("worktree", "list", "--porcelain");
    const write = { to: "backend", brief: "Build the API.", doneWhen: "Tests pass.", evidence: [] };

    await expect(createTask(orch, { ...write, program: "v4" })).rejects.toThrow(ProgramError);
    await expect(createTask(orch, { ...write, program: "v4" })).rejects.toThrow(/No program "v4". Create it with `heijunka program create v4`/);
    await expect(createTask(orch, { ...write, program: "v3", workstream: "web" })).rejects.toThrow(/heijunka program workstream v3 web/);
    await expect(createTask(orch, { ...write, workstream: "web" })).rejects.toThrow(/needs a program/);
    await expect(createTask(ctx("orchestrator@app", {}, { HEIJUNKA_PROGRAM: "typo" }), write)).rejects.toThrow(ProgramError);

    expect(git("worktree", "list", "--porcelain")).toBe(worktrees);
    expect(count("tasks")).toBe(0);
    expect(count("program_tasks")).toBe(0);
  });
});

describe("task events", () => {
  test("a write task in no program: complete, fail, complete, pass, new commit", async () => {
    const orch = ctx("orchestrator@app");
    const { task } = await createTask(orch, { to: "backend", brief: "Change a.txt.", doneWhen: "a.txt says two.", evidence: ["diff"] });
    expect(programsForTask(db, task.id)).toEqual([]);
    const owner = ctx("backend@app");
    writeFileSync(join(task.worktree_path!, "a.txt"), "two\n");
    Bun.spawnSync(["git", "-C", task.worktree_path!, "commit", "-qam", "two"]);
    const built = (await gitHead(repo, task.branch!))!;
    const done = { summary: "a.txt says two.", evidence: [{ kind: "diff" as const, value: "auto" }] };

    const first = await completeTask(owner, task.id, done);
    const verifier = first.task.verifier_id!;
    await recordVerdict(ctx(verifier), task.id, "fail", "No test.");
    await completeTask(owner, task.id, done);
    await recordVerdict(ctx(verifier), task.id, "pass", "a.txt says two.");
    expect(getTask(db, task.id)!.verified_head).toBe(built);

    writeFileSync(join(task.worktree_path!, "a.txt"), "three\n");
    Bun.spawnSync(["git", "-C", task.worktree_path!, "commit", "-qam", "three"]);
    const moved = (await gitHead(repo, task.branch!))!;
    expect(await recheckVerified(orch, getTask(db, task.id)!)).not.toBeNull();

    const base = { target: task.branch, source: "task" as const, host: HOST };
    expect(events(task.id)).toEqual([
      { ...base, state: "built", undo: 0, ref: built, note: null, actor: "backend@app" },
      { ...base, state: "built", undo: 1, ref: null, note: "fail: No test.", actor: verifier },
      { ...base, state: "built", undo: 0, ref: built, note: null, actor: "backend@app" },
      { ...base, state: "reviewed", undo: 0, ref: built, note: "pass: a.txt says two.", actor: verifier },
      { ...base, state: "reviewed", undo: 1, ref: moved, note: "branch moved", actor: "heijunka" },
    ]);
  });

  test("a read-only task is built on completion and never reviewed", async () => {
    const task = await research(ctx("orchestrator@app"));
    const done = await completeTask(ctx("researcher@app"), task.id, { summary: "SDK 56.", evidence: [] });
    expect(done.next).toBe("closed");
    expect(events(task.id)).toEqual([{ state: "built", undo: 0, target: null, ref: null, note: "read-only: no verifier", source: "task", actor: "researcher@app", host: HOST }]);
  });

  test("three fails escalate, with one open decision per program linked to the owner question", async () => {
    const v3 = createProgram(db, USER_ID, { name: "v3" });
    const api = upsertWorkstream(db, "v3", { name: "api" });
    const other = createProgram(db, USER_ID, { name: "other" });
    const orch = ctx("orchestrator@app");
    const { task } = await createTask(orch, { to: "backend", brief: "Change a.txt.", doneWhen: "a.txt changed.", evidence: [], isolation: "in-place", program: "v3", workstream: "api" });
    addTasks(db, USER_ID, "other", [task.id]);

    const owner = ctx("backend@app");
    for (let i = 0; i < 3; i++) {
      const r = await completeTask(owner, task.id, { summary: "Done.", evidence: [] });
      await recordVerdict(ctx(r.task.verifier_id!), task.id, "fail", "No change.");
    }
    expect(getTask(db, task.id)!.status).toBe("escalated");
    expect(events(task.id).map((e) => `${e.state}:${e.undo}`)).toEqual(["built:0", "built:1", "built:0", "built:1", "built:0", "built:1"]);

    const ask = openQuestions(db).find((q) => q.body.startsWith(`Task ${task.id} failed verification 3 times.`))!;
    const decisions = db.query<{ program_id: string; workstream_id: string | null; task_id: string; status: string; recommended: string | null; asked_by: string; message_id: string; question: string }, []>(
      "SELECT program_id, workstream_id, task_id, status, recommended, asked_by, message_id, question FROM program_decisions ORDER BY program_id",
    ).all();
    const linked = { task_id: task.id, status: "open", recommended: null, asked_by: "heijunka", message_id: ask.id, question: ask.body };
    expect(decisions).toEqual(
      [
        { program_id: v3.id, workstream_id: api.id, ...linked },
        { program_id: other.id, workstream_id: null, ...linked },
      ].sort((a, b) => a.program_id.localeCompare(b.program_id)),
    );

    // `heijunka answer` settles the decision in every program. No agent asked, so the orchestrator gets the answer.
    const answer = answerQuestion(ctx(USER_ID), ask.id.slice(-8), "Drop the task.")!;
    expect(answer.message).toMatchObject({ kind: "answer", from_id: USER_ID, to_id: "orchestrator@app", parent_id: ask.id, body: "Drop the task." });
    expect(openQuestions(db)).toEqual([]);
    expect(db.query<{ status: string; answer: string; answered_by: string }, []>("SELECT status, answer, answered_by FROM program_decisions").all()).toEqual([
      { status: "answered", answer: "Drop the task.", answered_by: USER_ID },
      { status: "answered", answer: "Drop the task.", answered_by: USER_ID },
    ]);
  });
});

describe("decisions", () => {
  test("decide --ask sends an owner question; heijunka answer settles the decision", () => {
    createProgram(db, USER_ID, { name: "v3" });
    const api = upsertWorkstream(db, "v3", { name: "api" });
    const orch = ctx("orchestrator@app");

    const d = decide(orch, "v3", { question: "Ship the API on Friday?", recommend: "Yes.", workstream: "api", ask: true });
    expect(d).toMatchObject({ status: "open", question: "Ship the API on Friday?", recommended: "Yes.", workstream_id: api.id, asked_by: "orchestrator@app" });
    expect(getMessage(db, d.message_id!)).toMatchObject({
      kind: "ask_user",
      from_id: "orchestrator@app",
      to_id: USER_ID,
      body: "Program v3: Ship the API on Friday?\nRecommended answer: Yes.",
    });
    expect(openQuestions(db).map((q) => q.id)).toEqual([d.message_id!]);

    expect(answerQuestion(ctx(USER_ID), d.message_id!.slice(-8), "Yes. Ship it.")).not.toBeNull();
    expect(getDecision(db, d.id)).toMatchObject({ status: "answered", answer: "Yes. Ship it.", answered_by: USER_ID });
    expect(getDecision(db, d.id)!.answered_at).toBeNumber();
    expect(() => answerDecision(ctx(USER_ID), d.id, { answer: "No." })).toThrow(/is answered/);
  });

  test("program answer on a linked decision answers the asker; drop; only the owner or the orchestrator answers", () => {
    createProgram(db, USER_ID, { name: "v3" });
    const orch = ctx("orchestrator@app");
    const backend = ctx("backend@app");
    resolveRecipient(orch, "backend@app");
    const question = send(backend, { to: USER_ID, body: "Use Postgres or SQLite?", kind: "ask_user" }).message;
    expect(getInstance(db, "backend@app")!.status).toBe("waiting_user");

    // The orchestrator links the question and adds its recommendation; a second link updates it.
    const linked = decide(orch, "v3", { messageId: question.id.slice(-8), recommend: "SQLite." });
    expect(linked).toMatchObject({ question: "Use Postgres or SQLite?", recommended: "SQLite.", message_id: question.id, status: "open" });
    expect(decide(orch, "v3", { messageId: question.id, recommend: "SQLite for now." })).toMatchObject({ id: linked.id, recommended: "SQLite for now." });
    expect(count("program_decisions")).toBe(1);

    expect(() => answerDecision(backend, linked.id, { answer: "SQLite." })).toThrow(/Only the owner or the orchestrator/);
    expect(getDecision(db, linked.id)!.status).toBe("open");

    const answered = answerDecision(orch, linked.id.slice(-8), { answer: "SQLite." });
    expect(answered).toMatchObject({ id: linked.id, status: "answered", answer: "SQLite.", answered_by: USER_ID });
    expect(answered.sent!.message).toMatchObject({ kind: "answer", from_id: USER_ID, to_id: "backend@app", parent_id: question.id, body: "SQLite." });
    expect(answered.sent!.wake).toEqual({ action: "spawn", instanceId: "backend@app" });
    expect(getInstance(db, "backend@app")!.status).toBe("idle");
    expect(openQuestions(db)).toEqual([]);

    const plain = decide(orch, "v3", { question: "Keep the old API?" });
    expect(plain.message_id).toBeNull();
    expect(() => answerDecision(orch, plain.id, { drop: " " })).toThrow(/reason/);
    expect(answerDecision(ctx(USER_ID), plain.id, { drop: "The old API is gone." })).toMatchObject({ status: "dropped", answer: "The old API is gone.", answered_by: USER_ID });
    const named = decide(orch, "v3", { question: "Which name?" });
    const result = answerDecision(orch, named.id, { answer: "heijunka." });
    expect(result).toMatchObject({ status: "answered", answer: "heijunka.", answered_by: "orchestrator@app" });
    expect(result.sent).toBeUndefined();

    expect(() => decide(orch, "v3", { question: "x", ask: true, messageId: question.id })).toThrow(/Not both/);
    expect(() => decide(orch, "v3", { messageId: "ZZZZZZZZ" })).toThrow(/No owner question ZZZZZZZZ/);
    expect(() => decide(orch, "v3", {})).toThrow(/needs a question/);
    expect(() => decide(orch, "v4", { question: "x" })).toThrow(/No program "v4"/);
  });

  test("a question linked after the owner answered it starts answered", () => {
    createProgram(db, USER_ID, { name: "v3" });
    const question = send(ctx("backend@app"), { to: USER_ID, body: "Deploy tonight?", kind: "ask_user" }).message;
    answerQuestion(ctx(USER_ID), question.id, "No.");
    expect(decide(ctx("orchestrator@app"), "v3", { messageId: question.id })).toMatchObject({ status: "answered", answer: "No.", answered_by: USER_ID });
  });
});
