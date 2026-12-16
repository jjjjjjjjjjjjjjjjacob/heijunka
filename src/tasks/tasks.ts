// The handoff contract (GrokBot model). Every task names an owner, a brief, a completion
// condition and the evidence that proves it. A write task closes only after an independent
// verifier (a fresh reviewer, never the owner, on the other harness when it can) gives a pass.
// A new commit on the task branch after a pass needs a new verdict.
//
// States: open -> in_progress -> awaiting_verification -> closed
//                      ^                  |  fail
//                      +------------------+          3 fails -> escalated

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audit } from "../core/audit.ts";
import { loadPolicy, loadRole } from "../core/config.ts";
import { ulid } from "../core/ids.ts";
import { paths } from "../core/paths.ts";
import { clampEffort, resolveModel } from "../core/profile.ts";
import type { Policy, Role } from "../core/schema.ts";
import { claimHere, refusalOf, selfHost, viewOf } from "../hosts/hosts.ts";
import { attachLease, type LeaseKind, type LeaseRow, releaseLease, releaseTaskLeases, renewLease } from "../hosts/leases.ts";
import { NoRoomError, recordRefusal, refusalError } from "../hosts/refusals.ts";
import { createWorktree, gitHead, type Isolation, resolveIsolation, worktreeDiff } from "../isolation/isolation.ts";
import { liveLock, type MailContext, resolveRecipient, send, type SendResult } from "../mail/mail.ts";
import { addTasks, linearRef, ProgramError, recordEscalation, recordTaskLanding, resolveTaskProgram } from "../programs/programs.ts";
import { hostLabel, type LandingState } from "../programs/store.ts";
import { availabilityFrom } from "../router/policy.ts";
import type { RouteDecision } from "../router/route.ts";
import type { Db } from "../store/db.ts";
import { getInstance, instancesForRole, isPidAlive, listProbes, updateInstance } from "../store/repo.ts";

export const EVIDENCE_KINDS = ["test-output", "screenshot", "diff", "command-log", "url"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export type Evidence = { kind: EvidenceKind; value: string };

export type TaskStatus = "open" | "in_progress" | "awaiting_verification" | "closed" | "failed" | "escalated";

export type TaskRow = {
  id: string;
  thread_id: string;
  owner_id: string;
  verifier_id: string | null;
  brief: string;
  completion_condition: string;
  evidence_required: string;
  evidence: string;
  status: TaskStatus;
  sandbox: string | null;
  isolation: string | null;
  worktree_path: string | null;
  branch: string | null;
  verdict: string | null;
  created_at: number;
  closed_at: number | null;
  project_key: string | null;
  requester_id: string | null;
  message_id: string | null;
  base_head: string | null;
  verified_head: string | null;
  summary: string | null;
  fail_count: number;
};

export class TaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskError";
  }
}

export const MAX_FAILS = 3;

export function getTask(db: Db, id: string): TaskRow | null {
  const exact = db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE id = ?1").get(id);
  if (exact) return exact;
  // Accept the short form that branches and messages show (last 8 characters).
  const rows = db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE lower(id) LIKE ?1").all(`%${id.toLowerCase()}`);
  return rows.length === 1 ? rows[0]! : null;
}

export function listTasks(db: Db, options: { open?: boolean; projectKey?: string } = {}): TaskRow[] {
  const where: string[] = [];
  if (options.open) where.push("status NOT IN ('closed', 'failed')");
  if (options.projectKey) where.push(`project_key = '${options.projectKey.replace(/'/g, "''")}'`);
  return db.query<TaskRow, []>(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id`).all();
}

/** A task in one of these states holds no compute. */
const ENDED: ReadonlySet<TaskStatus> = new Set(["closed", "failed", "escalated"]);

function setTask(db: Db, id: string, fields: Partial<TaskRow>): void {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const values = keys.map((k) => (fields as Record<string, unknown>)[k] as string | number | null);
  db.query(`UPDATE tasks SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")} WHERE id = ?1`).run(id, ...values);
  if (fields.status && ENDED.has(fields.status)) releaseTaskLeases(db, id);
}

/** A write task holds a heavy lease (its gates run builds and tests); a read-only task holds an agent lease. */
export const taskLeaseKind = (role: Pick<Role, "sandbox">): LeaseKind => (role.sandbox === "read-only" ? "agent" : "heavy");

export const TASK_LEASE_TTL_MS = 6 * 3_600_000;
/** How often a running owner renews its task leases (watch renews on every tick). */
export const TASK_LEASE_BEAT_MS = 10 * 60_000;

/** A process of this instance runs now: a runner holds its lock, or its bound session is alive. */
function processAlive(db: Db, instanceId: string | null): boolean {
  if (!instanceId) return false;
  if (liveLock(db, instanceId)) return true;
  const pid = getInstance(db, instanceId)?.pid;
  return Boolean(pid && isPidAlive(pid));
}

/**
 * Task leases follow their task. A lease renews to TASK_LEASE_TTL_MS from now while its task is
 * open and its owner or verifier has a live process, so a long task keeps its compute. `watch`
 * renews on each tick; a runner renews at its start and every TASK_LEASE_BEAT_MS while it runs.
 * When no process of the task lives, the lease is not renewed and expires on its own. A lease
 * whose task ended (closed by a heijunka that did not release it) is released.
 */
export function keepTaskLeases(db: Db, now = Date.now()): { renewed: string[]; released: string[] } {
  const rows = db
    .query<{ id: string; task_id: string; status: TaskStatus | null; owner_id: string | null; verifier_id: string | null }, [number]>(
      "SELECT l.id, l.task_id, t.status, t.owner_id, t.verifier_id FROM leases l LEFT JOIN tasks t ON t.id = l.task_id WHERE l.task_id IS NOT NULL AND l.expires_at > ?1",
    )
    .all(now);
  const out = { renewed: [] as string[], released: [] as string[] };
  for (const row of rows) {
    if (row.status && ENDED.has(row.status)) {
      if (releaseLease(db, row.id)) out.released.push(row.id);
    } else if (row.status && (processAlive(db, row.owner_id) || processAlive(db, row.verifier_id))) {
      if (renewLease(db, row.id, now + TASK_LEASE_TTL_MS, now)) out.renewed.push(row.id);
    }
  }
  return out;
}

/**
 * The task's lease on this machine. A lease given by id (placed by `send --task`) is attached.
 * Without one, a policy with hosts makes the task claim here under the admission rules, and a
 * host without headroom refuses the task loudly instead of piling work on. A policy with no hosts
 * keeps the old behavior: no lease.
 */
function holdTaskLease(ctx: MailContext, policy: Policy, role: Role, taskId: string, brief: string, given: string | undefined): LeaseRow | null {
  if (given) {
    const lease = attachLease(ctx.db, given, taskId);
    if (!lease) throw new TaskError(`Lease ${given} is not live on this machine, or another task holds it. Acquire a new one with heijunka lease acquire.`);
    return lease;
  }
  if (!policy.hosts.length) return null;
  const kind = taskLeaseKind(role);
  const host = selfHost(policy, ctx.env ?? process.env);
  const label = taskLabel(brief);
  const claimed = claimHere(ctx.db, host, { kind, host: host.name, holder: ctx.me.id, ttlMs: TASK_LEASE_TTL_MS, taskId, label }, ctx.env ?? process.env, Date.now(), policy.queues);
  if (claimed.ok) return claimed.lease;
  const hosts = [refusalOf(viewOf(host, claimed.probe), claimed.admission)];
  const { notice } = recordRefusal(ctx, { kind, label, hosts });
  throw new NoRoomError(`${refusalError(kind, label, hosts, notice)}\nPlace the task with heijunka send --task (it places on any host with room). See heijunka hosts.`);
}

/** A lease label from a brief: its first line, short. */
export const taskLabel = (brief: string) => `task: ${brief.split("\n")[0]!.slice(0, 60)}`;

export function parseEvidenceKinds(value: string | string[] | undefined): EvidenceKind[] {
  const list = (Array.isArray(value) ? value : (value ?? "").split(",")).map((v) => v.trim()).filter(Boolean);
  for (const kind of list) if (!(EVIDENCE_KINDS as readonly string[]).includes(kind)) throw new TaskError(`Unknown evidence kind "${kind}". Kinds: ${EVIDENCE_KINDS.join(", ")}.`);
  return [...new Set(list)] as EvidenceKind[];
}

/** One line per contract field, for the owner's and the verifier's mail. */
export function renderContract(task: TaskRow): string {
  const kinds = JSON.parse(task.evidence_required) as string[];
  const lines = [
    `--- heijunka task ${task.id}`,
    `Owner: ${task.owner_id}`,
    `Done when: ${task.completion_condition}`,
    `Evidence required: ${kinds.length ? kinds.join(", ") : "none"}`,
  ];
  if (task.worktree_path) lines.push(`Work tree: ${task.worktree_path} (branch ${task.branch}, base ${task.base_head?.slice(0, 8)})`);
  else lines.push("Work in place.");
  return lines.join("\n");
}

export type CreateTaskInput = {
  to: string;
  brief: string;
  doneWhen: string;
  evidence: EvidenceKind[];
  isolation?: Isolation | null;
  route?: RouteDecision | null;
  priority?: "normal" | "urgent";
  /** The program the task joins. Without it the task joins its parent task's program, then HEIJUNKA_PROGRAM's. */
  program?: string;
  workstream?: string;
  /** The task's own Linear issue in that program, for example ENG-124. */
  linear?: string;
  /** A lease on this machine that was acquired for this task. */
  lease?: string;
};

export async function createTask(ctx: MailContext, input: CreateTaskInput): Promise<{ task: TaskRow; sent: SendResult }> {
  if (!input.brief.trim()) throw new TaskError("A task needs a brief.");
  if (!input.doneWhen.trim()) throw new TaskError("A task needs a completion condition (--done-when).");
  // An unknown program fails the task before the worktree or any row exists.
  const joins = resolveTaskProgram(ctx, { program: input.program, workstream: input.workstream });
  if (input.linear !== undefined) {
    if (!joins) throw new ProgramError("A Linear issue needs a program. Add --program.");
    linearRef(input.linear);
  }
  const policy = ctx.policy ?? loadPolicy({ project: ctx.project, env: ctx.env }).value;
  const owner = resolveRecipient(ctx, input.to);
  const ownerInst = getInstance(ctx.db, owner);
  if (!ownerInst || ownerInst.mode === "adhoc") throw new TaskError(`${owner} cannot own a task. Address a heijunka role.`);
  const role = loadRole(ownerInst.role, { project: ctx.project, env: ctx.env }).value;
  // A read-only role cannot change files, so it never needs a worktree unless asked.
  const roleDefault: Isolation = role.sandbox === "read-only" ? "in-place" : role.isolation;
  const { isolation, reason } = resolveIsolation({ explicit: input.isolation, callerIsolation: ctx.me.isolation, roleDefault });
  const id = ulid();
  const lease = holdTaskLease(ctx, policy, role, id, input.brief, input.lease);
  try {
    return await openTask(ctx, input, { id, owner, role, policy, isolation, reason, joins });
  } catch (error) {
    if (lease && !input.lease) releaseLease(ctx.db, lease.id);
    throw error;
  }
}

async function openTask(
  ctx: MailContext,
  input: CreateTaskInput,
  { id, owner, role, policy, isolation, reason, joins }: { id: string; owner: string; role: Role; policy: Policy; isolation: Isolation; reason: string; joins: ReturnType<typeof resolveTaskProgram> },
): Promise<{ task: TaskRow; sent: SendResult }> {
  let worktree: { path: string; branch: string; base: string } | null = null;
  if (isolation === "worktree") {
    worktree = await createWorktree({
      repoRoot: ctx.project.root,
      worktreeRoot: policy.isolation.worktree_root,
      projectSlug: ctx.project.slug,
      taskId: id,
    });
  }
  const now = Date.now();
  ctx.db.query("INSERT INTO threads (id, root_message_id, project_key, created_at) VALUES (?1, NULL, ?2, ?3) ON CONFLICT(id) DO NOTHING").run(id, ctx.project.key, now);
  ctx.db
    .query(
      `INSERT INTO tasks (id, thread_id, owner_id, brief, completion_condition, evidence_required, status, sandbox, isolation,
                          worktree_path, branch, created_at, project_key, requester_id, base_head)
       VALUES (?1, ?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    )
    .run(
      id,
      owner,
      input.brief.trim(),
      input.doneWhen.trim(),
      JSON.stringify(input.evidence),
      role.sandbox,
      isolation,
      worktree?.path ?? null,
      worktree?.branch ?? null,
      now,
      ctx.project.key,
      ctx.me.id,
      worktree?.base ?? (await gitHead(ctx.project.root)),
    );
  if (joins) addTasks(ctx.db, ctx.me.id, joins.program.name, [id], { workstream: joins.workstream?.name, linear: input.linear });
  const task = getTask(ctx.db, id)!;
  const body = [
    input.brief.trim(),
    "",
    renderContract(task),
    "When the work is done, call the heijunka MCP tool `task_complete` with the task id, a one-line summary, and the evidence.",
    worktree ? "Commit your change on the task branch before you complete the task." : "",
  ]
    .filter((l, i, a) => l || a[i - 1])
    .join("\n")
    .trim();
  const sent = send(ctx, {
    to: owner,
    body,
    kind: "task",
    subject: `task:${id}`,
    threadId: id,
    priority: input.priority,
    route: input.route ?? undefined,
  });
  setTask(ctx.db, id, { message_id: sent.message.id });
  ctx.db.query("UPDATE threads SET root_message_id = ?2 WHERE id = ?1").run(id, sent.message.id);
  audit(ctx.me.id, "task.create", { task: id, owner }, { isolation, reason, worktree: worktree?.path, evidence: input.evidence });
  return { task: getTask(ctx.db, id)!, sent };
}

export function startTask(db: Db, id: string, actor: string): void {
  const task = getTask(db, id);
  if (!task || task.status !== "open") return;
  setTask(db, task.id, { status: "in_progress" });
  audit(actor, "task.start", { task: task.id }, {});
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|mp4|mov)$/i;

/** Check one evidence item. Files must exist; a diff can be "auto" (heijunka computes it). */
export function checkEvidence(item: Evidence): string | null {
  const value = item.value.trim();
  if (!value) return `${item.kind}: empty`;
  switch (item.kind) {
    case "url":
      return /^https?:\/\/\S+$/.test(value) ? null : `url: "${value}" is not an http(s) URL`;
    case "screenshot":
      if (!IMAGE.test(value)) return `screenshot: "${value}" is not an image or video file`;
      return existsSync(value) ? null : `screenshot: no file at ${value}`;
    case "diff":
      return value === "auto" || existsSync(value) || value.includes("diff --git") ? null : `diff: give "auto", a patch file, or the patch text`;
    case "test-output":
    case "command-log":
      // A path that looks like a file must exist. Anything else is inline output.
      if (value.startsWith("/") && !value.includes("\n")) return existsSync(value) ? null : `${item.kind}: no file at ${value}`;
      return null;
  }
}

export type CompleteResult = { task: TaskRow; next: "verification" | "closed"; sent?: SendResult };

export async function completeTask(
  ctx: MailContext,
  id: string,
  input: { summary: string; evidence: Evidence[] },
): Promise<CompleteResult> {
  const task = getTask(ctx.db, id);
  if (!task) throw new TaskError(`No task ${id}.`);
  if (ctx.me.id !== task.owner_id && ctx.me.id !== "user") throw new TaskError(`Only the owner (${task.owner_id}) completes task ${task.id}.`);
  if (task.status !== "open" && task.status !== "in_progress") throw new TaskError(`Task ${task.id} is ${task.status}.`);
  const required = JSON.parse(task.evidence_required) as EvidenceKind[];
  const problems = input.evidence.map(checkEvidence).filter((p): p is string => Boolean(p));
  const given = new Set(input.evidence.filter((e) => !checkEvidence(e)).map((e) => e.kind));
  const missing = required.filter((k) => !given.has(k));
  if (missing.length || problems.length) {
    throw new TaskError(
      [missing.length ? `Missing evidence: ${missing.join(", ")}.` : "", ...problems].filter(Boolean).join(" ") + ` The task stays ${task.status}.`,
    );
  }
  // Store a copy of computed and inline evidence next to the task's runs.
  const dir = join(paths(ctx.env).state, "tasks", task.id);
  mkdirSync(dir, { recursive: true });
  const stored: Evidence[] = [];
  for (const item of input.evidence) {
    if (item.kind === "diff" && item.value.trim() === "auto") {
      const base = task.base_head;
      const cwd = task.worktree_path ?? ctx.project.root;
      if (!base) throw new TaskError("diff: auto needs a base commit. Give the patch instead.");
      const file = join(dir, "diff.patch");
      writeFileSync(file, await worktreeDiff(cwd, base));
      stored.push({ kind: "diff", value: file });
    } else if ((item.kind === "test-output" || item.kind === "command-log") && !item.value.startsWith("/")) {
      const file = join(dir, `${item.kind}-${stored.length}.txt`);
      writeFileSync(file, item.value);
      stored.push({ kind: item.kind, value: file });
    } else stored.push(item);
  }
  const isWrite = task.sandbox === "write" || task.sandbox === "yolo";
  setTask(ctx.db, task.id, { evidence: JSON.stringify(stored), summary: input.summary.trim() });
  audit(ctx.me.id, "task.complete", { task: task.id }, { evidence: stored.map((e) => e.kind), write: isWrite });
  if (isWrite) {
    setTask(ctx.db, task.id, { status: "awaiting_verification", verdict: null });
    recordLanding(ctx, task, "built", { ref: task.branch ? await gitHead(ctx.project.root, task.branch) : null });
    const sent = await startVerification(ctx, task.id);
    return { task: getTask(ctx.db, task.id)!, next: "verification", sent };
  }
  setTask(ctx.db, task.id, { status: "closed", closed_at: Date.now() });
  recordLanding(ctx, task, "built", { note: "read-only: no verifier" });
  const sent = notifyRequester(ctx, getTask(ctx.db, task.id)!, "closed");
  return { task: getTask(ctx.db, task.id)!, next: "closed", sent };
}

/** Pick the verifier: a reviewer instance that is not the owner, idle, on the other harness when possible. */
export function chooseVerifier(
  db: Db,
  policy: Policy,
  reviewer: Role,
  task: TaskRow,
  projectKey: string,
  projectSlug: string,
): { instanceId: string; profileIndex: number; harness: string; model: string; modelAlias: string; effort: RouteDecision["effort"] } {
  const owner = getInstance(db, task.owner_id);
  const availability = availabilityFrom(listProbes(db));
  const usable = reviewer.profiles
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => availability.get(`${p.harness}:${resolveModel(policy, p.model)}`) !== false);
  const other = usable.find(({ p }) => p.harness !== owner?.harness);
  const pick = other ?? usable[0] ?? { p: reviewer.profiles[0]!, i: 0 };
  const instances = instancesForRole(db, reviewer.name, projectKey).filter((i) => i.id !== task.owner_id);
  const idle = instances.find((i) => !liveLock(db, i.id));
  const n = idle ? idle.n : Math.max(0, ...instancesForRole(db, reviewer.name, projectKey).map((i) => i.n)) + 1;
  const instanceId = idle ? idle.id : `${reviewer.name}@${projectSlug}${n > 1 ? `#${n}` : ""}`;
  return {
    instanceId,
    profileIndex: pick.i,
    harness: pick.p.harness,
    model: resolveModel(policy, pick.p.model),
    modelAlias: pick.p.model,
    effort: clampEffort(pick.p, "high"),
  };
}

export async function startVerification(ctx: MailContext, id: string): Promise<SendResult> {
  const task = getTask(ctx.db, id)!;
  const policy = ctx.policy ?? loadPolicy({ project: ctx.project, env: ctx.env }).value;
  let reviewer: Role;
  try {
    reviewer = loadRole("reviewer", { project: ctx.project, env: ctx.env }).value;
  } catch {
    throw new TaskError("No reviewer role. Install it with `heijunka role install reviewer`.");
  }
  const choice = chooseVerifier(ctx.db, policy, reviewer, task, ctx.project.key, ctx.project.slug);
  // A fresh session: the verifier must not carry context from earlier work.
  resolveRecipient(ctx, choice.instanceId);
  updateInstance(ctx.db, choice.instanceId, { harness_session_id: null });
  setTask(ctx.db, task.id, { verifier_id: choice.instanceId });
  const evidence = JSON.parse(task.evidence) as Evidence[];
  const body = [
    `Verify task ${task.id}. You did not do this work. Check it against its contract.`,
    "",
    `Brief: ${task.brief}`,
    renderContract(task),
    `Owner summary: ${task.summary ?? "(none)"}`,
    "Evidence:",
    ...evidence.map((e) => `- ${e.kind}: ${e.value}`),
    "",
    "Check the real artifact: run the tests, read the diff, open the files. Check the behavior that the brief asks for.",
    "Then call the heijunka MCP tool `verdict` with the task id, pass or fail, and the reasons in STE.",
  ].join("\n");
  const route: RouteDecision = {
    role: reviewer.name,
    instance: choice.instanceId,
    profileIndex: choice.profileIndex,
    harness: choice.harness,
    model: choice.model,
    modelAlias: choice.modelAlias,
    effort: choice.effort,
    source: "explicit",
    rationale: "independent verifier on the other harness when available",
    notes: [],
    memoryFiles: [],
    jev: null,
    ms: 0,
  };
  const sent = send({ ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka" } }, {
    to: choice.instanceId,
    body,
    kind: "task",
    subject: `verify:${task.id}`,
    threadId: task.thread_id,
    route,
    skipLint: true,
  });
  audit("heijunka", "task.verify", { task: task.id, verifier: choice.instanceId }, { harness: choice.harness, model: choice.model });
  return sent;
}

function notifyRequester(ctx: MailContext, task: TaskRow, outcome: "closed" | "escalated"): SendResult | undefined {
  if (!task.requester_id) return undefined;
  const lines = [
    outcome === "closed" ? `Task ${task.id} is closed.` : `Task ${task.id} needs the owner. It failed verification ${task.fail_count} times.`,
    `Owner: ${task.owner_id}.${task.verifier_id ? ` Verifier: ${task.verifier_id}.` : ""}`,
    `Summary: ${task.summary ?? "(none)"}`,
  ];
  if (task.branch) lines.push(`Branch: ${task.branch}${task.verified_head ? ` at ${task.verified_head.slice(0, 8)}` : ""}. Work tree: ${task.worktree_path}.`);
  if (task.verdict) lines.push(`Verdict: ${task.verdict}`);
  return send({ ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka" } }, {
    to: task.requester_id,
    body: lines.join("\n"),
    kind: outcome === "closed" ? "result" : "event",
    subject: `task:${task.id}`,
    threadId: task.thread_id,
    skipLint: true,
  });
}

export async function recordVerdict(
  ctx: MailContext,
  id: string,
  verdict: "pass" | "fail",
  reasons: string,
): Promise<{ task: TaskRow; sent?: SendResult }> {
  const task = getTask(ctx.db, id);
  if (!task) throw new TaskError(`No task ${id}.`);
  if (ctx.me.id !== task.verifier_id && ctx.me.id !== "user") throw new TaskError(`Only the verifier (${task.verifier_id ?? "none yet"}) gives the verdict.`);
  if (ctx.me.id === task.owner_id) throw new TaskError("The owner cannot verify its own task.");
  if (task.status !== "awaiting_verification") throw new TaskError(`Task ${task.id} is ${task.status}, not awaiting verification.`);
  const text = `${verdict}: ${reasons.trim()}`;
  audit(ctx.me.id, "task.verdict", { task: task.id }, { verdict, reasons });
  if (verdict === "pass") {
    const head = task.branch ? await gitHead(ctx.project.root, task.branch) : null;
    setTask(ctx.db, task.id, { status: "closed", verdict: text, verified_head: head, closed_at: Date.now() });
    recordLanding(ctx, task, "reviewed", { ref: head, note: text });
    return { task: getTask(ctx.db, task.id)!, sent: notifyRequester(ctx, getTask(ctx.db, task.id)!, "closed") };
  }
  const fails = task.fail_count + 1;
  recordLanding(ctx, task, "built", { undo: true, note: text });
  if (fails >= MAX_FAILS) {
    setTask(ctx.db, task.id, { status: "escalated", verdict: text, fail_count: fails });
    const after = getTask(ctx.db, task.id)!;
    const system: MailContext = { ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka" } };
    const asked = send(system, {
      to: "user",
      body: `Task ${task.id} failed verification ${fails} times. Decide: give more context, change the owner, or drop the task.\nLast verdict: ${text}`,
      kind: "ask_user",
      threadId: task.thread_id,
      skipLint: true,
    });
    recordEscalation(system, task.id, asked.message.id);
    return { task: after, sent: notifyRequester(ctx, after, "escalated") };
  }
  setTask(ctx.db, task.id, { status: "in_progress", verdict: text, fail_count: fails });
  const sent = send({ ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka" } }, {
    to: task.owner_id,
    body: `Task ${task.id} failed verification. Fix it, then call task_complete again.\nVerdict: ${text}\n\n${renderContract(task)}`,
    kind: "task",
    subject: `task:${task.id}`,
    threadId: task.thread_id,
    skipLint: true,
  });
  return { task: getTask(ctx.db, task.id)!, sent };
}

/** A pass belongs to one commit. A new commit on the branch reopens verification. */
export async function recheckVerified(ctx: MailContext, task: TaskRow): Promise<SendResult | null> {
  if (task.status !== "closed" || !task.branch || !task.verified_head || !task.verdict?.startsWith("pass")) return null;
  const head = await gitHead(ctx.project.root, task.branch);
  if (!head || head === task.verified_head) return null;
  setTask(ctx.db, task.id, { status: "awaiting_verification", verdict: null, closed_at: null });
  recordLanding(ctx, task, "reviewed", { undo: true, ref: head, note: "branch moved", actor: "heijunka" });
  audit("heijunka", "task.reverify", { task: task.id }, { was: task.verified_head, now: head });
  return startVerification(ctx, task.id);
}

/** A landing event for the progress report (sub-plan 17). Every task writes them, also a task in no program. */
function recordLanding(
  ctx: MailContext,
  task: TaskRow,
  state: LandingState,
  options: { undo?: boolean; ref?: string | null; note?: string; actor?: string },
): void {
  recordTaskLanding(ctx.db, task.id, state, { target: task.branch, actor: ctx.me.id, host: hostLabel(ctx.env), ...options });
}

export function failTask(db: Db, id: string, actor: string, reason: string): TaskRow {
  const task = getTask(db, id);
  if (!task) throw new TaskError(`No task ${id}.`);
  if (actor !== task.owner_id && actor !== task.requester_id && actor !== "user") throw new TaskError("Only the owner, the requester or the owner fails a task.");
  setTask(db, task.id, { status: "failed", verdict: `failed: ${reason}`, closed_at: Date.now() });
  audit(actor, "task.fail", { task: task.id }, { reason });
  return getTask(db, task.id)!;
}

/** Tasks a message refers to: subject task:<id> or verify:<id>. */
export function taskRef(subject: string | null): { kind: "task" | "verify"; id: string } | null {
  const match = /^(task|verify):([0-9A-Z]{26})$/.exec(subject ?? "");
  return match ? { kind: match[1] as "task" | "verify", id: match[2]! } : null;
}
