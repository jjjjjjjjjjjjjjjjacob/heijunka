// One hub's view of a program (sub-plan 17): the JSON contract that `heijunka report --json`
// prints, also over ssh for the other Mac. It reads the hub only. The git check for "merged" runs
// here, on the Mac that holds the task's repo, against local refs: no fetch.

import { run } from "../adapters/exec.ts";
import { gitHead } from "../isolation/isolation.ts";
import { recentRefusals, type RefusalRow } from "../hosts/refusals.ts";
import { type Db, readSchemaVersion } from "../store/db.ts";
import type { TaskRow } from "../tasks/tasks.ts";
import { type DecisionRow, getProgram, type LandingRow, type MemberRow, type ProgramRow, type WorkstreamRow } from "./store.ts";

export const SNAPSHOT_VERSION = 1;
/** The first schema with the program tables. */
const PROGRAMS_SCHEMA = 8;

export type SnapshotTask = Pick<
  TaskRow,
  "id" | "owner_id" | "verifier_id" | "brief" | "status" | "sandbox" | "branch" | "verdict" | "verified_head" | "summary" | "fail_count" | "created_at" | "closed_at"
> & { project_slug: string | null };

export type DerivedMerge = { task_id: string; target: string; ref: string };

/** An integration ref and the commit it names in one project on this Mac. */
export type SnapshotRef = { project: string | null; ref: string; sha: string | null };

export type ProgramSnapshot = {
  version: 1;
  host: string;
  generated_at: number;
  schema_version: number;
  /** Null: this hub has no program of that name. */
  program: ProgramRow | null;
  workstreams: WorkstreamRow[];
  members: (MemberRow & { workstream_name: string | null })[];
  /** Task rows this hub holds: its members plus the ids asked for with --include-tasks. */
  tasks: SnapshotTask[];
  /** Every landing event for those task ids, from any writer host. */
  landings: LandingRow[];
  /** The git check, for tasks this hub holds. */
  derived: DerivedMerge[];
  decisions: DecisionRow[];
  refs: SnapshotRef[];
  /** Placement refusals on this hub in the hour before generated_at. Older hubs omit it. */
  refusals?: RefusalRow[];
};

export const REFUSALS_WINDOW_MS = 3_600_000;

const TASK_COLUMNS = "t.id, t.owner_id, t.verifier_id, t.brief, t.status, t.sandbox, t.branch, t.verdict, t.verified_head, t.summary, t.fail_count, t.created_at, t.closed_at";

export async function buildSnapshot(
  db: Db | null,
  name: string,
  options: { host: string; includeTasks?: string[]; now?: number },
): Promise<ProgramSnapshot> {
  const schema = db ? readSchemaVersion(db) : 0;
  const snapshot: ProgramSnapshot = {
    version: SNAPSHOT_VERSION,
    host: options.host,
    generated_at: options.now ?? Date.now(),
    schema_version: schema,
    program: null,
    workstreams: [],
    members: [],
    tasks: [],
    landings: [],
    derived: [],
    decisions: [],
    refs: [],
  };
  if (!db || schema < PROGRAMS_SCHEMA) return snapshot;
  snapshot.refusals = recentRefusals(db, snapshot.generated_at - REFUSALS_WINDOW_MS);

  const program = getProgram(db, name);
  if (program) {
    snapshot.program = program;
    snapshot.workstreams = db.query<WorkstreamRow, [string]>("SELECT * FROM program_workstreams WHERE program_id = ?1 ORDER BY position, id").all(program.id);
    snapshot.members = db
      .query<MemberRow & { workstream_name: string | null }, [string]>(
        `SELECT m.*, w.name AS workstream_name FROM program_tasks m LEFT JOIN program_workstreams w ON w.id = m.workstream_id
         WHERE m.program_id = ?1 ORDER BY m.task_id`,
      )
      .all(program.id);
    snapshot.decisions = db.query<DecisionRow, [string]>("SELECT * FROM program_decisions WHERE program_id = ?1 ORDER BY created_at, id").all(program.id);
  }
  const ids = JSON.stringify([...new Set([...snapshot.members.map((m) => m.task_id), ...(options.includeTasks ?? [])])]);
  const rows = db
    .query<SnapshotTask & { project_root: string | null }, [string]>(
      `SELECT ${TASK_COLUMNS}, p.slug AS project_slug, p.root AS project_root FROM tasks t LEFT JOIN projects p ON p.key = t.project_key
       WHERE t.id IN (SELECT value FROM json_each(?1)) ORDER BY t.id`,
    )
    .all(ids);
  snapshot.tasks = rows.map(({ project_root: _, ...task }) => task);
  snapshot.landings = db.query<LandingRow, [string]>("SELECT * FROM task_landings WHERE task_id IN (SELECT value FROM json_each(?1)) ORDER BY id").all(ids);
  if (program) Object.assign(snapshot, await gitCheck(program, snapshot, rows));
  return snapshot;
}

/** Git refs are argv, never shell. A ref that starts with "-" would read as an option. */
const usableRef = (ref: string | null | undefined): ref is string => Boolean(ref) && !ref!.startsWith("-");

/**
 * A closed task whose verified head is an ancestor of its integration ref is merged. The ref is
 * the workstream's, else the program's. Local refs only: a stale ref shows merged late, never early.
 */
async function gitCheck(
  program: ProgramRow,
  snapshot: ProgramSnapshot,
  rows: (SnapshotTask & { project_root: string | null })[],
): Promise<Pick<ProgramSnapshot, "derived" | "refs">> {
  const streamRef = new Map(snapshot.workstreams.map((w) => [w.id, w.integration_branch]));
  const memberRef = new Map(snapshot.members.map((m) => [m.task_id, (m.workstream_id ? streamRef.get(m.workstream_id) : null) || program.integration_branch]));
  const checks = rows.flatMap((t) => {
    const ref = memberRef.get(t.id);
    return t.status === "closed" && t.branch && t.verified_head && t.project_root && usableRef(ref) ? [{ task: t, root: t.project_root, ref }] : [];
  });
  const merged = await Promise.all(
    checks.map(async ({ task, root, ref }) => {
      const r = await run(["git", "-C", root, "merge-base", "--is-ancestor", task.verified_head!, ref], { timeoutMs: 10_000 });
      return r.code === 0 ? [{ task_id: task.id, target: ref, ref: task.verified_head! }] : [];
    }),
  );
  const roots = new Map(rows.flatMap((t) => (t.project_root ? [[t.project_root, t.project_slug] as const] : [])));
  const refNames = [...new Set([program.integration_branch, ...snapshot.workstreams.map((w) => w.integration_branch)].filter(usableRef))].sort();
  const refs = await Promise.all(
    [...roots].flatMap(([root, slug]) => refNames.map(async (ref) => ({ project: slug, ref, sha: await gitHead(root, ref) }))),
  );
  return { derived: merged.flat(), refs };
}
