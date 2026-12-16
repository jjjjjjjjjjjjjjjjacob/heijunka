// Merge the snapshots of one program from several hubs into one view (sub-plan 17, §6b). Pure:
// the same snapshots always give the same view. Task ids and event ids are ULIDs, so they are
// global: events merge by id, tasks by id, workstreams and the program by name.

import type { RefusalRow } from "../hosts/refusals.ts";
import type { HostStatus } from "./remote.ts";
import type { DerivedMerge, ProgramSnapshot, SnapshotRef, SnapshotTask } from "./snapshot.ts";
import { type DecisionRow, LANDING_STATES, type LandingRow, type LandingState, type ProgramRow, type WorkstreamRow } from "./store.ts";

export type BoardColumn = "queued" | "working" | "in_review" | "blocked" | "done" | "dropped" | "unknown";
export const BOARD_COLUMNS: BoardColumn[] = ["queued", "working", "in_review", "blocked", "done", "dropped", "unknown"];

export type LandingCell = { on: boolean; at: number; target: string | null; ref: string | null; note: string | null; source: "task" | "manual" | "git"; host: string };

export type TaskView = {
  id: string;
  /** Null: no reachable hub holds the task row. */
  host: string | null;
  task: SnapshotTask | null;
  workstream: string | null;
  /** The task's own Linear issue: the home hub's membership first, else any hub's. */
  linear: string | null;
  column: BoardColumn;
  landing: Record<LandingState, LandingCell | null>;
  stage: LandingState | null;
  warnings: string[];
};

export type ProgramView = {
  program: ProgramRow;
  hosts: HostStatus[];
  /** For example: program ids differ between hosts. A failed host shows in `hosts`, not here. */
  warnings: string[];
  workstreams: (WorkstreamRow & { hosts: string[] })[];
  tasks: TaskView[];
  decisions: (DecisionRow & { host: string; workstream: string | null })[];
  live: { state: "dev" | "live" | "merged"; target: string; tasks: string[] }[];
  refs: (SnapshotRef & { host: string })[];
  /** Placement refusals of the last hour on every reachable hub, newest first. */
  refusals: (RefusalRow & { hub: string })[];
};

const COLUMN_OF: Record<SnapshotTask["status"], BoardColumn> = {
  open: "queued",
  in_progress: "working",
  awaiting_verification: "in_review",
  escalated: "blocked",
  closed: "done",
  failed: "dropped",
};

/**
 * The landing cells of one task. Per state, the newest event by id decides: undo takes the state
 * back. A git-derived merge fills `merged` only when no event names it. The stage is the
 * furthest state that is on. An earlier state that is off is a gap (a read-only task is never
 * reviewed, so its reviewed cell does not count).
 */
export function deriveLanding(
  events: LandingRow[],
  derived: (DerivedMerge & { at: number; host: string }) | null = null,
  options: { readOnly?: boolean } = {},
): { landing: Record<LandingState, LandingCell | null>; stage: LandingState | null; warnings: string[] } {
  const landing = Object.fromEntries(LANDING_STATES.map((s) => [s, null])) as Record<LandingState, LandingCell | null>;
  for (const e of [...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    landing[e.state] = { on: e.undo === 0, at: e.created_at, target: e.target, ref: e.ref, note: e.note, source: e.source, host: e.host };
  }
  if (derived && !landing.merged) landing.merged = { on: true, at: derived.at, target: derived.target, ref: derived.ref, note: null, source: "git", host: derived.host };
  const on = LANDING_STATES.filter((s) => landing[s]?.on);
  const stage = on.at(-1) ?? null;
  const warnings: string[] = [];
  if (stage) {
    const missing = LANDING_STATES.slice(0, LANDING_STATES.indexOf(stage)).filter((s) => !landing[s]?.on && !(s === "reviewed" && options.readOnly));
    if (missing.length) warnings.push(`${stage} without ${missing.join(", ")}`);
  }
  return { landing, stage, warnings };
}

const FILLABLE = ["title", "goal", "integration_branch", "artifact_ref", "linear_ref"] as const;

export function mergeSnapshots(local: ProgramSnapshot, remotes: { status: HostStatus; snapshot?: ProgramSnapshot }[]): ProgramView {
  const hosts: HostStatus[] = [{ host: local.host, ok: true, generated_at: local.generated_at, schema_version: local.schema_version }, ...remotes.map((r) => r.status)];
  const reachable = [local, ...remotes.flatMap((r) => (r.status.ok && r.snapshot ? [r.snapshot] : []))];
  const warnings: string[] = [];

  // 1. Program: the first hub that has it (this one, when it does) wins; others fill its nulls.
  const holders = reachable.filter((s) => s.program);
  if (!holders.length) throw new Error("No reachable hub holds the program.");
  // A hub before v9 has no linear_ref: read it as null.
  const program: ProgramRow = { ...holders[0]!.program!, linear_ref: holders[0]!.program!.linear_ref ?? null };
  for (const s of holders.slice(1)) {
    for (const key of FILLABLE) if (program[key] === null) program[key] = s.program![key] ?? null;
    if (s.program!.id !== program.id) warnings.push(`program ids differ on ${s.host}; run \`heijunka program create ${program.name} --from <host>\` there`);
  }
  for (const s of reachable) if (s.schema_version < 8) warnings.push(`${s.host} has hub schema v${s.schema_version}; update heijunka there`);

  // 2. Workstreams: union by name. This hub's order, then streams only another hub has.
  const streams = new Map<string, WorkstreamRow & { hosts: string[] }>();
  for (const s of reachable) {
    for (const w of [...s.workstreams].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))) {
      const seen = streams.get(w.name);
      if (!seen) streams.set(w.name, { ...w, hosts: [s.host] });
      else {
        seen.hosts.push(s.host);
        seen.title ??= w.title;
        seen.integration_branch ??= w.integration_branch;
      }
    }
  }

  // 3. Tasks: the hub that holds the row is the task's home; its membership wins.
  const homes = new Map<string, { task: SnapshotTask; snapshot: ProgramSnapshot }>();
  for (const s of reachable) for (const t of s.tasks) if (!homes.has(t.id)) homes.set(t.id, { task: t, snapshot: s });
  const events = new Map<string, LandingRow>();
  for (const s of reachable) for (const e of s.landings) events.set(e.id, e);
  const asked = new Set(remotes.map((r) => r.status.host));
  const failed = new Set(remotes.filter((r) => !r.status.ok).map((r) => r.status.host));
  const members = reachable.flatMap((s) => s.members.map((m) => ({ ...m, snapshot: s })));
  const taskIds = [...new Set(members.map((m) => m.task_id))];

  const tasks: TaskView[] = taskIds.map((id) => {
    const home = homes.get(id) ?? null;
    const own = members.filter((m) => m.task_id === id);
    const membership = own.find((m) => home && m.snapshot === home.snapshot && m.task_host === null) ?? own.find((m) => m.workstream_name) ?? own[0]!;
    const derived = home?.snapshot.derived.find((d) => d.task_id === id);
    const derivation = deriveLanding(
      [...events.values()].filter((e) => e.task_id === id),
      derived ? { ...derived, at: home!.snapshot.generated_at, host: home!.snapshot.host } : null,
      { readOnly: home?.task.sandbox === "read-only" },
    );
    const warnings = [...derivation.warnings];
    if (!home) {
      const foreign = own.find((m) => m.task_host)?.task_host;
      if (!foreign) warnings.push("no hub holds this task");
      else if (failed.has(foreign)) warnings.push(`${foreign} is unreachable`);
      else if (!asked.has(foreign)) warnings.push(`${foreign} was not asked (add --remote ${foreign})`);
      else warnings.push(`${foreign} has no task ${id}`);
    }
    return {
      id,
      host: home?.snapshot.host ?? null,
      task: home?.task ?? null,
      workstream: membership.workstream_name,
      linear: membership.linear_ref ?? own.find((m) => m.linear_ref)?.linear_ref ?? null,
      column: home ? COLUMN_OF[home.task.status] : "unknown",
      landing: derivation.landing,
      stage: derivation.stage,
      warnings,
    };
  });
  tasks.sort((a, b) => BOARD_COLUMNS.indexOf(a.column) - BOARD_COLUMNS.indexOf(b.column) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 5. Decisions: union by id. The same decision on two hubs takes the newer row.
  const decisions = new Map<string, DecisionRow & { host: string; workstream: string | null }>();
  for (const s of reachable) {
    const names = new Map(s.workstreams.map((w) => [w.id, w.name]));
    for (const d of s.decisions) {
      const seen = decisions.get(d.id);
      if (!seen || d.updated_at > seen.updated_at) decisions.set(d.id, { ...d, host: s.host, workstream: d.workstream_id ? (names.get(d.workstream_id) ?? null) : null });
    }
  }

  // 6. What is live where: on cells grouped by state and target.
  const groups = new Map<string, { state: "dev" | "live" | "merged"; target: string; tasks: string[] }>();
  for (const state of ["live", "dev", "merged"] as const) {
    for (const t of tasks) {
      const cell = t.landing[state];
      if (!cell?.on) continue;
      const target = cell.target ?? "(no target)";
      const key = `${state}\u0000${target}`;
      if (!groups.has(key)) groups.set(key, { state, target, tasks: [] });
      groups.get(key)!.tasks.push(t.id);
    }
  }
  const order = { live: 0, dev: 1, merged: 2 };
  const live = [...groups.values()]
    .map((g) => ({ ...g, tasks: g.tasks.sort() }))
    .sort((a, b) => order[a.state] - order[b.state] || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));

  return {
    program,
    hosts,
    warnings,
    workstreams: [...streams.values()],
    tasks,
    decisions: [...decisions.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)),
    live,
    refs: reachable.flatMap((s) => s.refs.map((r) => ({ ...r, host: s.host }))),
    refusals: reachable.flatMap((s) => (s.refusals ?? []).map((r) => ({ ...r, hub: s.host }))).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)),
  };
}
