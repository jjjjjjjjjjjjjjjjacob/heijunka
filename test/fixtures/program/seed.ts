// Hand-built program snapshots with fixed ids and times, so a merge and a rendered page are
// deterministic (sub-plan 17, tests 7 and 9).

import type { HostStatus } from "../../../src/programs/remote.ts";
import type { ProgramSnapshot, SnapshotTask } from "../../../src/programs/snapshot.ts";
import type { DecisionRow, LandingRow, LandingState, MemberRow, ProgramRow, WorkstreamRow } from "../../../src/programs/store.ts";

/** 2026-10-19 09:00 UTC. */
export const T0 = Date.UTC(2026, 9, 19, 9, 0);
export const HOUR = 3_600_000;

/** A fixed 26-character id: "01M5" + a kind letter + the number, zero-padded. */
export const fid = (kind: "P" | "W" | "T" | "E" | "D" | "M", n: number) => `01M5${kind}${String(n).padStart(21, "0")}`;

export function snapshot(host: string, parts: Partial<ProgramSnapshot> = {}): ProgramSnapshot {
  return {
    version: 1,
    host,
    generated_at: T0 + 8 * HOUR,
    schema_version: 8,
    program: null,
    workstreams: [],
    members: [],
    tasks: [],
    landings: [],
    derived: [],
    decisions: [],
    refs: [],
    ...parts,
  };
}

export function program(over: Partial<ProgramRow> = {}): ProgramRow {
  return {
    id: fid("P", 1),
    name: "v3",
    title: null,
    goal: null,
    integration_branch: null,
    status: "active",
    artifact_ref: null,
    linear_ref: null,
    created_by: "user",
    created_at: T0,
    updated_at: T0,
    ...over,
  };
}

export function workstream(n: number, name: string, position: number, over: Partial<WorkstreamRow> = {}): WorkstreamRow {
  return { id: fid("W", n), program_id: fid("P", 1), name, title: null, position, integration_branch: null, created_at: T0, ...over };
}

export function task(n: number, over: Partial<SnapshotTask> = {}): SnapshotTask {
  return {
    id: fid("T", n),
    owner_id: "backend@heijunka",
    verifier_id: null,
    brief: `Task ${n}.`,
    status: "open",
    sandbox: "write",
    branch: null,
    verdict: null,
    verified_head: null,
    summary: null,
    fail_count: 0,
    created_at: T0 + n * 60_000,
    closed_at: null,
    project_slug: "heijunka",
    ...over,
  };
}

export function member(taskN: number, workstreamName: string | null, over: Partial<MemberRow> = {}): MemberRow & { workstream_name: string | null } {
  return {
    program_id: fid("P", 1),
    task_id: fid("T", taskN),
    workstream_id: null,
    task_host: null,
    added_by: "orchestrator@heijunka",
    added_at: T0,
    linear_ref: null,
    workstream_name: workstreamName,
    ...over,
  };
}

export function event(n: number, taskN: number, state: LandingState, over: Partial<LandingRow> = {}): LandingRow {
  return {
    id: fid("E", n),
    task_id: fid("T", taskN),
    state,
    undo: 0,
    target: null,
    ref: null,
    note: null,
    source: "task",
    actor: "backend@heijunka",
    host: "mac-a",
    created_at: T0 + n * HOUR,
    ...over,
  };
}

export function decision(n: number, over: Partial<DecisionRow> = {}): DecisionRow {
  return {
    id: fid("D", n),
    program_id: fid("P", 1),
    workstream_id: null,
    task_id: null,
    question: `Question ${n}?`,
    recommended: null,
    status: "open",
    answer: null,
    asked_by: "orchestrator@heijunka",
    answered_by: null,
    message_id: null,
    created_at: T0 + n * HOUR,
    updated_at: T0 + n * HOUR,
    answered_at: null,
    ...over,
  };
}

const SHA = (c: string) => c.repeat(40);

/**
 * The report fixture: program v3 with 2 workstreams and 7 tasks, one in each board column. Task 3
 * lives on mac-b (reachable); task 7 lives on mac-c (unreachable). Task 2's brief carries a
 * <script> tag that the page must escape. 2 open decisions and 1 answered. Task 5 is merged,
 * on dev (staging) and live (prod).
 */
export function reportSeed(): { local: ProgramSnapshot; remotes: { status: HostStatus; snapshot?: ProgramSnapshot }[] } {
  const api = workstream(1, "api", 0, { title: "API", integration_branch: "integration/api" });
  const web = workstream(2, "web", 1, { title: "Web" });
  const local = snapshot("mac-a", {
    program: program({ title: "Version 3", goal: "Ship programs and progress reports.", integration_branch: "integration/v3" }),
    workstreams: [api, web],
    members: [
      member(1, "api", { workstream_id: api.id }),
      member(2, "api", { workstream_id: api.id }),
      member(3, "web", { workstream_id: web.id, task_host: "mac-b" }),
      member(4, "api", { workstream_id: api.id }),
      member(5, "api", { workstream_id: api.id }),
      member(6, "web", { workstream_id: web.id }),
      member(7, "web", { workstream_id: web.id, task_host: "mac-c" }),
    ],
    tasks: [
      task(1, { owner_id: "researcher@heijunka", brief: "Find the Bun SQLite read-only flags.", sandbox: "read-only" }),
      task(2, { status: "in_progress", brief: "Write the snapshot <script>alert(1)</script> builder.\nSecond line.", fail_count: 1, branch: "heijunka/t2" }),
      task(4, { status: "escalated", brief: "Merge two hubs.", fail_count: 3, branch: "heijunka/t4", verdict: "fail: The merge drops events." }),
      task(5, {
        status: "closed",
        brief: "Add migration v8.",
        branch: "heijunka/t5",
        verifier_id: "reviewer@heijunka",
        verdict: "pass: The tables match the plan.",
        verified_head: SHA("a"),
        closed_at: T0 + 5 * HOUR,
      }),
      task(6, { status: "failed", owner_id: "frontend@heijunka", brief: "Draw the page in React.", verdict: "failed: Out of scope." }),
    ],
    landings: [
      event(1, 2, "built", { target: "heijunka/t2", ref: SHA("b") }),
      event(2, 2, "built", { undo: 1, note: "fail: No test.", actor: "reviewer@heijunka" }),
      event(3, 5, "built", { target: "heijunka/t5", ref: SHA("a") }),
      event(4, 5, "reviewed", { target: "heijunka/t5", ref: SHA("a"), note: "pass: The tables match the plan.", actor: "reviewer@heijunka" }),
      event(5, 5, "dev", { target: "staging", source: "manual", actor: "user" }),
      event(6, 5, "live", { target: "prod", ref: "https://example.com/deploys/42", source: "manual", actor: "user" }),
      event(7, 4, "built", { target: "heijunka/t4" }),
      event(8, 4, "built", { undo: 1, note: "fail: The merge drops events.", actor: "reviewer@heijunka" }),
    ],
    derived: [{ task_id: fid("T", 5), target: "integration/api", ref: SHA("a") }],
    decisions: [
      decision(1, { workstream_id: api.id, task_id: fid("T", 4), asked_by: "heijunka", message_id: fid("M", 1), question: "Task 4 failed verification 3 times. Decide: give more context, change the owner, or drop the task." }),
      decision(2, { workstream_id: web.id, question: "Ship the web page before the API?", recommended: "No. Ship the API first." }),
      decision(3, { question: "Use SQLite for the hub?", status: "answered", answer: "Yes.", answered_by: "user", answered_at: T0 + 4 * HOUR, updated_at: T0 + 4 * HOUR }),
    ],
    refs: [
      { project: "heijunka", ref: "integration/api", sha: SHA("c") },
      { project: "heijunka", ref: "integration/v3", sha: SHA("d") },
    ],
  });
  const macB = snapshot("mac-b", {
    tasks: [task(3, { status: "awaiting_verification", brief: "Render the board.", owner_id: "frontend@heijunka", verifier_id: "reviewer@heijunka", branch: "heijunka/t3", project_slug: "web" })],
    landings: [event(9, 3, "built", { target: "heijunka/t3", ref: SHA("e"), host: "mac-b", actor: "frontend@heijunka" })],
  });
  return {
    local,
    remotes: [
      { status: { host: "mac-b", ok: true, generated_at: macB.generated_at, schema_version: 8 }, snapshot: macB },
      { status: { host: "mac-c", ok: false, error: "unreachable (ssh exit 255)" } },
    ],
  };
}
