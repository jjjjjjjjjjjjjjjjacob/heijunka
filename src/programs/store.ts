// Programs: rows and data access (migration v8). No zod, no yaml: the task functions and the
// report load this module. Rules and verbs live in programs.ts.

import { hostname } from "node:os";
import { ulid } from "../core/ids.ts";
import type { Db } from "../store/db.ts";

type Env = Record<string, string | undefined>;

/** Program and workstream names. The name is the merge key between two Macs. */
export const PROGRAM_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A full task, program or event id. */
export const ULID = /^[0-9A-Z]{26}$/;
/** A Linear issue identifier, for example ENG-123. */
export const LINEAR_ISSUE = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
/** An ssh host for a foreign task or a report. No leading "-": ssh would read it as an option. */
export const SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

export const LANDING_STATES = ["built", "reviewed", "merged", "dev", "live"] as const;
export type LandingState = (typeof LANDING_STATES)[number];
export type ProgramStatus = "active" | "done" | "archived";
export type DecisionStatus = "open" | "answered" | "dropped";

export type ProgramRow = {
  id: string;
  name: string;
  title: string | null;
  goal: string | null;
  integration_branch: string | null;
  status: ProgramStatus;
  artifact_ref: string | null;
  /** The Linear issue that tracks the program (v9), for example ENG-123. */
  linear_ref: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
};

export type WorkstreamRow = {
  id: string;
  program_id: string;
  name: string;
  title: string | null;
  position: number;
  integration_branch: string | null;
  created_at: number;
};

export type MemberRow = {
  program_id: string;
  task_id: string;
  workstream_id: string | null;
  task_host: string | null;
  added_by: string;
  added_at: number;
  /** The task's own Linear issue (v9), for example ENG-124. */
  linear_ref: string | null;
};

export type LandingRow = {
  id: string;
  task_id: string;
  state: LandingState;
  undo: 0 | 1;
  target: string | null;
  ref: string | null;
  note: string | null;
  source: "task" | "manual";
  actor: string;
  host: string;
  created_at: number;
};

export type DecisionRow = {
  id: string;
  program_id: string;
  workstream_id: string | null;
  task_id: string | null;
  question: string;
  recommended: string | null;
  status: DecisionStatus;
  answer: string | null;
  asked_by: string;
  answered_by: string | null;
  message_id: string | null;
  created_at: number;
  updated_at: number;
  answered_at: number | null;
};

/** The label of this hub in landing events and reports: HEIJUNKA_HOST_LABEL, else the short hostname. */
export function hostLabel(env: Env = process.env): string {
  const label = env.HEIJUNKA_HOST_LABEL?.trim();
  if (label) return label;
  return hostname().split(".")[0]!.toLowerCase();
}

export function getProgram(db: Db, name: string): ProgramRow | null {
  return db.query<ProgramRow, [string]>("SELECT * FROM programs WHERE name = ?1").get(name);
}

export function getWorkstream(db: Db, programId: string, name: string): WorkstreamRow | null {
  return db.query<WorkstreamRow, [string, string]>("SELECT * FROM program_workstreams WHERE program_id = ?1 AND name = ?2").get(programId, name);
}

export function programsForTask(db: Db, taskId: string): (MemberRow & { program_name: string; workstream_name: string | null })[] {
  return db
    .query<MemberRow & { program_name: string; workstream_name: string | null }, [string]>(
      `SELECT m.*, p.name AS program_name, w.name AS workstream_name
       FROM program_tasks m JOIN programs p ON p.id = m.program_id LEFT JOIN program_workstreams w ON w.id = m.workstream_id
       WHERE m.task_id = ?1 ORDER BY p.name`,
    )
    .all(taskId);
}

/** A task row in this hub by its full id or the last characters of it, like getTask. */
export function findLocalTaskId(db: Db, id: string): string | null {
  const exact = db.query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id = ?1").get(id);
  if (exact) return exact.id;
  const rows = db.query<{ id: string }, [string]>("SELECT id FROM tasks WHERE lower(id) LIKE ?1").all(`%${id.toLowerCase()}`);
  return rows.length === 1 ? rows[0]!.id : null;
}

export function insertLanding(db: Db, input: Omit<LandingRow, "id" | "created_at" | "host"> & { host?: string }): LandingRow {
  return db
    .query<LandingRow, [string, string, string, number, string | null, string | null, string | null, string, string, string, number]>(
      `INSERT INTO task_landings (id, task_id, state, undo, target, ref, note, source, actor, host, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) RETURNING *`,
    )
    .get(
      ulid(),
      input.task_id,
      input.state,
      input.undo,
      input.target,
      input.ref,
      input.note,
      input.source,
      input.actor,
      input.host ?? hostLabel(),
      Date.now(),
    )!;
}

/** Every landing event for a task, oldest first. */
export function landingsForTask(db: Db, taskId: string): LandingRow[] {
  return db.query<LandingRow, [string]>("SELECT * FROM task_landings WHERE task_id = ?1 ORDER BY id").all(taskId);
}

export function getDecision(db: Db, id: string): DecisionRow | null {
  const exact = db.query<DecisionRow, [string]>("SELECT * FROM program_decisions WHERE id = ?1").get(id);
  if (exact) return exact;
  const rows = db.query<DecisionRow, [string]>("SELECT * FROM program_decisions WHERE lower(id) LIKE ?1").all(`%${id.toLowerCase()}`);
  return rows.length === 1 ? rows[0]! : null;
}

/**
 * The owner answered an ask_user message: every open decision linked to it is answered.
 * `heijunka answer` and `program answer` both end here. Returns the first settled decision.
 */
export function settleDecisionForMessage(db: Db, messageId: string, answer: string, actor: string): DecisionRow | null {
  const now = Date.now();
  const rows = db
    .query<DecisionRow, [string, string, string, number]>(
      `UPDATE program_decisions SET status = 'answered', answer = ?2, answered_by = ?3, answered_at = ?4, updated_at = ?4
       WHERE message_id = ?1 AND status = 'open' RETURNING *`,
    )
    .all(messageId, answer, actor, now);
  return rows[0] ?? null;
}
