// Programs: verbs and rules (sub-plan 17). A program groups tasks, also tasks on another Mac, into
// workstreams. Landing events record how far each task got: built, reviewed, merged, dev, live.
// Decisions are the owner's open questions about the program.
//
// tasks.ts imports this module, so this module never imports tasks.ts.

import { audit } from "../core/audit.ts";
import { USER_ID } from "../core/identity.ts";
import { parseInstanceId, ulid } from "../core/ids.ts";
import { answerQuestion, type MailContext, send, type SendResult } from "../mail/mail.ts";
import type { Db } from "../store/db.ts";
import {
  type DecisionRow,
  findLocalTaskId,
  getDecision,
  getProgram,
  getWorkstream,
  insertLanding,
  LANDING_STATES,
  type LandingRow,
  type LandingState,
  type MemberRow,
  PROGRAM_NAME,
  type ProgramRow,
  type ProgramStatus,
  programsForTask,
  LINEAR_ISSUE,
  SSH_HOST,
  ULID,
  type WorkstreamRow,
} from "./store.ts";

export { PROGRAM_NAME, settleDecisionForMessage } from "./store.ts";

export class ProgramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProgramError";
  }
}

const STATUSES: ProgramStatus[] = ["active", "done", "archived"];
const SETTABLE = ["title", "goal", "integration_branch", "status", "artifact_ref", "linear_ref"] as const;
const LINEAR_URL = /^https?:\/\/linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9_]*-[0-9]+)(?:[/?#]\S*)?$/;

/**
 * A Linear target: an issue identifier (ENG-123) or a linear.app issue URL, stored as the
 * identifier. "none" or "" clears it (null).
 */
export function linearRef(value: string): string | null {
  const raw = value.trim();
  if (!raw || raw.toLowerCase() === "none") return null;
  const id = (LINEAR_URL.exec(raw)?.[1] ?? raw).toUpperCase();
  if (!LINEAR_ISSUE.test(id)) throw new ProgramError(`Bad Linear issue "${raw}". Give an issue id like ENG-123, a linear.app issue URL, or none.`);
  return id;
}

function checkName(kind: "program" | "workstream", name: string): void {
  if (!PROGRAM_NAME.test(name)) throw new ProgramError(`Bad ${kind} name "${name}". Use lowercase letters, digits and -, up to 64 characters.`);
}

function programOrThrow(db: Db, name: string): ProgramRow {
  const program = getProgram(db, name);
  if (!program) throw new ProgramError(`No program "${name}". Create it with \`heijunka program create ${name}\`.`);
  return program;
}

function workstreamOrThrow(db: Db, program: ProgramRow, name: string): WorkstreamRow {
  const workstream = getWorkstream(db, program.id, name);
  if (!workstream) {
    throw new ProgramError(`No workstream "${name}" in program "${program.name}". Create it with \`heijunka program workstream ${program.name} ${name}\`.`);
  }
  return workstream;
}

/** A local task by its full or short id, or a task on another Mac that a program references by full id. */
function taskRefOrThrow(db: Db, id: string): string {
  const local = findLocalTaskId(db, id);
  if (local) return local;
  const full = id.toUpperCase();
  if (ULID.test(full) && db.query("SELECT 1 FROM program_tasks WHERE task_id = ?1 AND task_host IS NOT NULL").get(full)) return full;
  throw new ProgramError(`No task ${id}. For a task on another Mac, add it first: \`heijunka program add <program> <full-id> --host <host>\`.`);
}

export function createProgram(
  db: Db,
  actor: string,
  input: { name: string; title?: string; goal?: string; integration?: string; id?: string },
): ProgramRow {
  checkName("program", input.name);
  if (input.id !== undefined && !ULID.test(input.id)) throw new ProgramError(`Bad program id "${input.id}". A program id is a ULID.`);
  if (getProgram(db, input.name)) throw new ProgramError(`Program "${input.name}" exists. Change it with \`heijunka program set ${input.name}\`.`);
  const now = Date.now();
  const program = db
    .query<ProgramRow, [string, string, string | null, string | null, string | null, string, number]>(
      `INSERT INTO programs (id, name, title, goal, integration_branch, created_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) RETURNING *`,
    )
    .get(input.id ?? ulid(), input.name, input.title ?? null, input.goal ?? null, input.integration ?? null, actor, now)!;
  audit(actor, "program.create", { program: program.id }, { name: program.name });
  return program;
}

/** Programs by name. Archived programs show only with `all`. */
export function listPrograms(db: Db, options: { all?: boolean } = {}): ProgramRow[] {
  return db.query<ProgramRow, []>(`SELECT * FROM programs ${options.all ? "" : "WHERE status != 'archived'"} ORDER BY name`).all();
}

export function setProgram(
  db: Db,
  name: string,
  given: Partial<Pick<ProgramRow, "title" | "goal" | "integration_branch" | "status" | "artifact_ref" | "linear_ref">>,
): ProgramRow {
  const program = programOrThrow(db, name);
  if (given.status !== undefined && !STATUSES.includes(given.status)) throw new ProgramError(`Bad status "${given.status}". Use ${STATUSES.join(", ")}.`);
  const fields = given.linear_ref === undefined ? given : { ...given, linear_ref: linearRef(given.linear_ref ?? "") };
  const keys = SETTABLE.filter((k) => fields[k] !== undefined);
  if (!keys.length) return program;
  const values = keys.map((k) => fields[k] ?? null);
  return db
    .query<ProgramRow, (string | number | null)[]>(
      `UPDATE programs SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}, updated_at = ?${keys.length + 2} WHERE id = ?1 RETURNING *`,
    )
    .get(program.id, ...values, Date.now())!;
}

/** Create a workstream, or update the fields given. Idempotent. */
export function upsertWorkstream(
  db: Db,
  program: string,
  input: { name: string; title?: string; position?: number; integration?: string },
): WorkstreamRow {
  const p = programOrThrow(db, program);
  checkName("workstream", input.name);
  if (input.position !== undefined && !Number.isInteger(input.position)) throw new ProgramError(`Bad position "${input.position}". Give a whole number.`);
  return db
    .query<WorkstreamRow, [string, string, string, string | null, number | null, string | null, number]>(
      `INSERT INTO program_workstreams (id, program_id, name, title, position, integration_branch, created_at)
       VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 0), ?6, ?7)
       ON CONFLICT(program_id, name) DO UPDATE SET
         title = COALESCE(?4, title),
         position = COALESCE(?5, position),
         integration_branch = COALESCE(?6, integration_branch)
       RETURNING *`,
    )
    .get(ulid(), p.id, input.name, input.title ?? null, input.position ?? null, input.integration ?? null, Date.now())!;
}

/**
 * Add tasks to a program. A local task accepts its short id. A task on another Mac needs its
 * full id and `host`: no row here can resolve a short one. Adding a member again moves it to
 * the workstream given.
 */
export function addTasks(
  db: Db,
  actor: string,
  program: string,
  taskIds: string[],
  options: { workstream?: string; host?: string; linear?: string } = {},
): MemberRow[] {
  const p = programOrThrow(db, program);
  // --linear sets (or with "none" clears) the task's own issue; without it the stored one stays.
  const linear = options.linear === undefined ? null : linearRef(options.linear);
  const workstream = options.workstream ? workstreamOrThrow(db, p, options.workstream) : null;
  const host = options.host?.trim() || null;
  if (host && !SSH_HOST.test(host)) throw new ProgramError(`Bad host "${host}". Give an ssh host name.`);
  if (!taskIds.length) throw new ProgramError("Give at least one task id.");
  const ids = taskIds.map((id) => {
    if (!host) {
      const local = findLocalTaskId(db, id);
      if (!local) throw new ProgramError(`No task ${id} in this hub. For a task on another Mac, give the full id and --host.`);
      return local;
    }
    const full = id.toUpperCase();
    if (!ULID.test(full)) throw new ProgramError(`Give the full task id (26 characters) for a task on ${host}. No row here can resolve "${id}".`);
    if (findLocalTaskId(db, full)) throw new ProgramError(`Task ${full} is in this hub. Add it without --host.`);
    return full;
  });
  const insert = db.query<MemberRow, [string, string, string | null, string | null, string, number, string | null, number]>(
    `INSERT INTO program_tasks (program_id, task_id, workstream_id, task_host, added_by, added_at, linear_ref) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(program_id, task_id) DO UPDATE SET workstream_id = COALESCE(excluded.workstream_id, workstream_id), task_host = excluded.task_host,
       linear_ref = CASE WHEN ?8 THEN excluded.linear_ref ELSE linear_ref END
     RETURNING *`,
  );
  const now = Date.now();
  const setLinear = options.linear === undefined ? 0 : 1;
  const members = db.transaction(() => ids.map((id) => insert.get(p.id, id, workstream?.id ?? null, host, actor, now, linear, setLinear)!))();
  audit(actor, "program.add", { program: p.id }, { tasks: ids, workstream: workstream?.name ?? null, host, linear });
  return members;
}

/** Remove a member by its full id or the end of it. False when the program has no such member. */
export function removeTask(db: Db, program: string, taskId: string): boolean {
  const p = programOrThrow(db, program);
  if (!taskId.trim()) throw new ProgramError("Give a task id.");
  const rows = db
    .query<{ task_id: string }, [string, string]>("SELECT task_id FROM program_tasks WHERE program_id = ?1 AND lower(task_id) LIKE ?2")
    .all(p.id, `%${taskId.trim().toLowerCase()}`);
  if (rows.length > 1) throw new ProgramError(`"${taskId}" matches ${rows.length} tasks in program "${p.name}". Give more of the id.`);
  if (!rows[0]) return false;
  db.query("DELETE FROM program_tasks WHERE program_id = ?1 AND task_id = ?2").run(p.id, rows[0].task_id);
  return true;
}

/** Record landing events by hand: dev and live, a squash merge, or an undo. */
export function land(
  db: Db,
  actor: string,
  taskIds: string[],
  state: LandingState,
  options: { target?: string; ref?: string; note?: string; undo?: boolean } = {},
): LandingRow[] {
  if (!(LANDING_STATES as readonly string[]).includes(state)) throw new ProgramError(`Bad state "${state}". Use ${LANDING_STATES.join(", ")}.`);
  if (!taskIds.length) throw new ProgramError("Give at least one task id.");
  const ids = taskIds.map((id) => taskRefOrThrow(db, id));
  const rows = db.transaction(() =>
    ids.map((id) =>
      insertLanding(db, {
        task_id: id,
        state,
        undo: options.undo ? 1 : 0,
        target: options.target ?? null,
        ref: options.ref ?? null,
        note: options.note ?? null,
        source: "manual",
        actor,
      }),
    ),
  )();
  audit(actor, "program.land", { tasks: ids.join(",") }, { state, undo: Boolean(options.undo), target: options.target, ref: options.ref });
  return rows;
}

const insertDecisionSql = `INSERT INTO program_decisions (id, program_id, workstream_id, task_id, question, recommended, status, answer,
                                                          asked_by, answered_by, message_id, created_at, updated_at, answered_at)
                           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13) RETURNING *`;

type DecisionParams = [string, string, string | null, string | null, string, string | null, string, string | null, string, string | null, string | null, number, number | null];

/**
 * Record a decision the owner must make. `ask` also sends it to the owner as an ask_user
 * message. `messageId` links an existing owner question instead; a second call for the same
 * question and program updates the decision (the orchestrator adds its recommendation).
 */
export function decide(
  ctx: MailContext,
  program: string,
  input: { question?: string; recommend?: string; workstream?: string; taskId?: string; ask?: boolean; messageId?: string },
): DecisionRow {
  const p = programOrThrow(ctx.db, program);
  if (input.ask && input.messageId) throw new ProgramError("Use --ask to send a new question, or --message to link one. Not both.");
  const workstream = input.workstream ? workstreamOrThrow(ctx.db, p, input.workstream) : null;
  const taskId = input.taskId ? taskRefOrThrow(ctx.db, input.taskId) : null;
  const recommended = input.recommend?.trim() || null;
  const question = input.question?.trim() || null;
  const now = Date.now();

  if (input.messageId) {
    const message = ctx.db
      .query<{ id: string; body: string }, [string]>("SELECT id, body FROM messages WHERE kind = 'ask_user' AND to_id = 'user' AND lower(id) LIKE ?1 ORDER BY id DESC")
      .get(`%${input.messageId.toLowerCase()}`);
    if (!message) throw new ProgramError(`No owner question ${input.messageId}. Run \`heijunka ask\` to list them.`);
    const linked = ctx.db.query<DecisionRow, [string, string]>("SELECT * FROM program_decisions WHERE message_id = ?1 AND program_id = ?2").get(message.id, p.id);
    if (linked) {
      return ctx.db
        .query<DecisionRow, [string, string | null, string | null, string | null, string | null, number]>(
          `UPDATE program_decisions SET question = COALESCE(?2, question), recommended = COALESCE(?3, recommended),
             workstream_id = COALESCE(?4, workstream_id), task_id = COALESCE(?5, task_id), updated_at = ?6
           WHERE id = ?1 RETURNING *`,
        )
        .get(linked.id, question, recommended, workstream?.id ?? null, taskId, now)!;
    }
    // The owner can answer before the question is linked. Then the decision starts answered.
    const answer = ctx.db
      .query<{ body: string; created_at: number }, [string]>("SELECT body, created_at FROM messages WHERE parent_id = ?1 AND kind = 'answer' ORDER BY id LIMIT 1")
      .get(message.id);
    const row = ctx.db
      .query<DecisionRow, DecisionParams>(insertDecisionSql)
      .get(
        ulid(),
        p.id,
        workstream?.id ?? null,
        taskId,
        question ?? message.body,
        recommended,
        answer ? "answered" : "open",
        answer?.body ?? null,
        ctx.me.id,
        answer ? USER_ID : null,
        message.id,
        now,
        answer?.created_at ?? null,
      )!;
    audit(ctx.me.id, "program.decide", { program: p.id, decision: row.id, message: message.id }, { linked: true });
    return row;
  }

  if (!question) throw new ProgramError("A decision needs a question.");
  const id = ulid();
  let messageId: string | null = null;
  if (input.ask) {
    const body = `Program ${p.name}: ${question}${recommended ? `\nRecommended answer: ${recommended}` : ""}`;
    messageId = send(ctx, { to: USER_ID, body, kind: "ask_user", subject: `decision:${id}` }).message.id;
  }
  const row = ctx.db
    .query<DecisionRow, DecisionParams>(insertDecisionSql)
    .get(id, p.id, workstream?.id ?? null, taskId, question, recommended, "open", null, ctx.me.id, null, messageId, now, null)!;
  audit(ctx.me.id, "program.decide", { program: p.id, decision: row.id, message: messageId }, { ask: Boolean(input.ask) });
  return row;
}

/**
 * Answer or drop an open decision. Only the owner or an orchestrator, which relays the owner's
 * words, answers. A decision linked to an owner question is answered through that question, so
 * the asking agent resumes: the caller acts on `sent.wake`.
 */
export function answerDecision(
  ctx: MailContext,
  id: string,
  input: { answer: string } | { drop: string },
): DecisionRow & { sent?: SendResult } {
  if (ctx.me.id !== USER_ID && parseInstanceId(ctx.me.id)?.role !== "orchestrator") {
    throw new ProgramError("Only the owner or the orchestrator answers a decision. The orchestrator relays the owner's words.");
  }
  const decision = getDecision(ctx.db, id);
  if (!decision) throw new ProgramError(`No decision ${id}.`);
  if (decision.status !== "open") throw new ProgramError(`Decision ${decision.id} is ${decision.status}.`);
  const settle = (status: "answered" | "dropped", text: string) =>
    ctx.db
      .query<DecisionRow, [string, string, string, string, number]>(
        `UPDATE program_decisions SET status = ?2, answer = ?3, answered_by = ?4, answered_at = ?5, updated_at = ?5 WHERE id = ?1 RETURNING *`,
      )
      .get(decision.id, status, text, ctx.me.id, Date.now())!;

  if ("drop" in input) {
    const reason = input.drop.trim();
    if (!reason) throw new ProgramError("Give the reason to drop the decision.");
    audit(ctx.me.id, "program.drop", { decision: decision.id }, { reason });
    return settle("dropped", reason);
  }
  const answer = input.answer.trim();
  if (!answer) throw new ProgramError("Give the answer.");
  // answerQuestion settles every decision linked to the question.
  const sent = decision.message_id ? answerQuestion(ctx, decision.message_id, answer) : null;
  audit(ctx.me.id, "program.answer", { decision: decision.id, message: decision.message_id }, { answer });
  return sent ? { ...getDecision(ctx.db, decision.id)!, sent } : settle("answered", answer);
}

/**
 * The program a new task joins. The first match wins: the explicit name, the program of the
 * caller's task thread (a sub-task stays in its parent's program and workstream), then
 * HEIJUNKA_PROGRAM and HEIJUNKA_WORKSTREAM. createTask calls this before any side effect.
 * An unknown name throws: a typo must not split a program.
 */
export function resolveTaskProgram(
  ctx: MailContext,
  input: { program?: string; workstream?: string },
): { program: ProgramRow; workstream: WorkstreamRow | null } | null {
  const env = ctx.env ?? process.env;
  const parent = !input.program && ctx.me.threadId ? programsForTask(ctx.db, ctx.me.threadId)[0] : undefined;
  let program: ProgramRow | null = null;
  let workstream: string | null = null;
  if (input.program) program = programOrThrow(ctx.db, input.program);
  else if (parent) {
    program = programOrThrow(ctx.db, parent.program_name);
    workstream = parent.workstream_name;
  } else if (env.HEIJUNKA_PROGRAM) {
    program = programOrThrow(ctx.db, env.HEIJUNKA_PROGRAM);
    workstream = env.HEIJUNKA_WORKSTREAM || null;
  }
  if (input.workstream) workstream = input.workstream;
  if (!program) {
    if (input.workstream) throw new ProgramError("A workstream needs a program. Add --program.");
    return null;
  }
  return { program, workstream: workstream ? workstreamOrThrow(ctx.db, program, workstream) : null };
}

/** The task functions call this. One insert, no throw: a landing write never fails a task. */
export function recordTaskLanding(
  db: Db,
  taskId: string,
  state: LandingState,
  options: { undo?: boolean; target?: string | null; ref?: string | null; note?: string; actor?: string; host?: string } = {},
): void {
  try {
    insertLanding(db, {
      task_id: taskId,
      state,
      undo: options.undo ? 1 : 0,
      target: options.target ?? null,
      ref: options.ref ?? null,
      note: options.note ?? null,
      source: "task",
      actor: options.actor ?? "heijunka",
      host: options.host,
    });
  } catch (error) {
    audit("heijunka", "landing.failed", { task: taskId }, { state, error: String(error) });
  }
}

/** A task escalated to the owner: one open decision per program of the task, linked to the question. No throw. */
export function recordEscalation(ctx: MailContext, taskId: string, messageId: string): void {
  for (const member of programsForTask(ctx.db, taskId)) {
    try {
      decide(ctx, member.program_name, { messageId, taskId, workstream: member.workstream_name ?? undefined });
    } catch (error) {
      audit("heijunka", "decision.failed", { task: taskId, program: member.program_id }, { error: String(error) });
    }
  }
}
