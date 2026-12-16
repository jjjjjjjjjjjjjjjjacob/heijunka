// Mail core: send, inbox, claim, reply, thread. The CLI, the MCP shim and the hooks all call
// these functions, so every path stamps hop and depth, lints STE and writes the audit log the
// same way.

import { audit } from "../core/audit.ts";
import { notifyMac } from "../core/notify.ts";
import { loadPolicy, loadRole } from "../core/config.ts";
import { type Identity, USER_ID } from "../core/identity.ts";
import { parseInstanceId } from "../core/ids.ts";
import type { Project } from "../core/paths.ts";
import { launchProfile } from "../core/profile.ts";
import type { Policy } from "../core/schema.ts";
import { lintSte, type SteFinding } from "../core/ste-lint.ts";
import { settleDecisionForMessage } from "../programs/store.ts";
import { isScoutSender } from "../scout/address.ts";
import type { Db } from "../store/db.ts";
import {
  claimUnread,
  ensureInstance,
  getInstance,
  getLock,
  getMessage,
  getThread,
  insertMessage,
  type InboxRow,
  type InstanceRow,
  instancesForRole,
  isPidAlive,
  listInbox,
  type MessageKind,
  type MessageRow,
  markDelivery,
  type Priority,
  projectsBySlug,
  threadMessages,
  updateInstance,
  upsertProject,
} from "../store/repo.ts";

type Env = Record<string, string | undefined>;

export type MailContext = {
  db: Db;
  project: Project;
  me: Identity;
  env?: Env;
  policy?: Policy;
};

export class MailError extends Error {
  constructor(
    message: string,
    readonly findings: SteFinding[] = [],
  ) {
    super(message);
    this.name = "MailError";
  }
}

export type WakeOutcome =
  | { action: "none"; reason: string }
  | { action: "queued"; reason: string }
  | { action: "spawn"; instanceId: string };

export type SendOptions = {
  to: string;
  body: string;
  subject?: string | null;
  kind?: MessageKind;
  priority?: Priority;
  parentId?: string | null;
  /** Continue a thread. Defaults to the caller's HEIJUNKA_THREAD when it has one. */
  threadId?: string | null;
  /** Start a new thread even when the caller runs inside one. */
  newThread?: boolean;
  channel?: string | null;
  /** Override the sender, for schedules and system events. */
  from?: string;
  /** Skip the STE lint (system events, captured run output). */
  skipLint?: boolean;
  /** The router's decision for the recipient's run (sub-plan 04). */
  route?: unknown;
};

export type SendResult = {
  message: MessageRow;
  recipient: string;
  findings: SteFinding[];
  wake: WakeOutcome;
};

export function policyOf(ctx: MailContext): Policy {
  if (!ctx.policy) ctx.policy = loadPolicy({ project: ctx.project, env: ctx.env }).value;
  return ctx.policy;
}

/** Make sure the caller has an instance row, so others can address it and see it in status. */
export function registerSelf(ctx: MailContext, cwd: string = process.cwd()): InstanceRow | null {
  if (ctx.me.mode === "user") return null;
  upsertProject(ctx.db, ctx.project);
  const parsed = parseInstanceId(ctx.me.id);
  return ensureInstance(ctx.db, {
    id: ctx.me.id,
    role: parsed?.role ?? ctx.me.id,
    project_key: ctx.project.key,
    n: parsed?.n ?? 1,
    harness: ctx.me.harness ?? "unknown",
    mode: ctx.me.mode === "adhoc" ? "adhoc" : "ephemeral",
    harness_session_id: ctx.me.sessionId,
    cwd,
  });
}

/**
 * Resolve an address to an instance id, creating the instance row when the address names a
 * role that has no instance yet.
 *   user               the owner
 *   <instance id>      an existing instance
 *   <role>@<project>   that instance; created from the role file when it does not exist
 *   <role>             an idle instance of the role in the caller's project, else the first one
 */
export function resolveRecipient(ctx: MailContext, to: string): string {
  if (to === USER_ID) return USER_ID;
  // A schedule sends on the owner's behalf; replies to it go to the owner.
  if (to.startsWith("schedule:")) return USER_ID;
  // A scout batch comes from the connectors. The scout's replies to it brief the orchestrator.
  if (isScoutSender(to)) {
    const target = escalationTarget(ctx, []);
    return target === USER_ID ? USER_ID : resolveRecipient(ctx, target);
  }
  const existing = getInstance(ctx.db, to);
  if (existing) return existing.id;

  if (!to.includes("@")) {
    const role = to;
    const instances = instancesForRole(ctx.db, role, ctx.project.key);
    const idle = instances.find((i) => i.status === "idle" && !liveLock(ctx.db, i.id));
    if (idle) return idle.id;
    if (instances[0]) return instances[0].id;
    return createInstance(ctx, role, ctx.project, 1);
  }

  const parsed = parseInstanceId(to);
  if (!parsed) throw new MailError(`Bad address "${to}". Use <role>, <role>@<project>[#n], or user.`);
  if (parsed.role.startsWith("adhoc-")) throw new MailError(`No session "${to}". Run \`heijunka status\` to see sessions.`);
  let project: Project;
  if (parsed.project === ctx.project.slug) {
    project = ctx.project;
  } else {
    const rows = projectsBySlug(ctx.db, parsed.project);
    if (rows.length === 0) throw new MailError(`Unknown project "${parsed.project}". Start a session there first.`);
    if (rows.length > 1) throw new MailError(`Project slug "${parsed.project}" is ambiguous (${rows.length} projects).`);
    const row = rows[0]!;
    project = { key: row.key, slug: row.slug, root: row.root, dir: `${row.root}/.agents/heijunka` };
  }
  return createInstance(ctx, parsed.role, project, parsed.n);
}

function createInstance(ctx: MailContext, roleName: string, project: Project, n: number): string {
  const role = loadRole(roleName, { project, env: ctx.env }).value;
  if (role.status === "pending") throw new MailError(`Role "${roleName}" waits for owner approval.`);
  const policy = project.key === ctx.project.key ? policyOf(ctx) : loadPolicy({ project, env: ctx.env }).value;
  const launch = launchProfile(role, policy);
  upsertProject(ctx.db, project);
  const id = `${roleName}@${project.slug}${n > 1 ? `#${n}` : ""}`;
  ensureInstance(ctx.db, {
    id,
    role: roleName,
    project_key: project.key,
    n,
    harness: launch.harness,
    model: launch.model,
    effort: launch.effort,
    mode: role.mode,
    cwd: project.root,
    isolation: role.isolation,
  });
  audit(ctx.me.id, "instance.create", { instance: id, project: project.key }, { harness: launch.harness, model: launch.model });
  return id;
}

export function liveLock(db: Db, instanceId: string): boolean {
  const lock = getLock(db, instanceId);
  return Boolean(lock && isPidAlive(lock.pid));
}

/** Decide what a new message needs to reach its recipient. The caller performs a spawn. */
export function wakeFor(db: Db, recipient: string): WakeOutcome {
  if (recipient === USER_ID) return { action: "none", reason: "the owner reads mail with `heijunka inbox`" };
  const inst = getInstance(db, recipient);
  if (!inst) return { action: "none", reason: "unknown recipient" };
  if (inst.mode === "adhoc") return { action: "queued", reason: "delivered on the session's next prompt" };
  // A pinned agent (heijunka pin) gets mail through its pin: a runner delivers it. A live chat or
  // bound session gets mail through its hooks. When a chat's process is gone, heijunka resumes its
  // saved session headless, like an ephemeral instance.
  if (inst.mode === "pinned" && inst.pin_handle) return { action: "spawn", instanceId: inst.id };
  if (inst.mode === "pinned" && inst.pid && isPidAlive(inst.pid)) return { action: "queued", reason: "delivered by the pinned session's hooks" };
  if (liveLock(db, inst.id)) return { action: "queued", reason: "the running instance drains it" };
  return { action: "spawn", instanceId: inst.id };
}

export function send(ctx: MailContext, options: SendOptions): SendResult {
  const from = options.from ?? ctx.me.id;
  const kind = options.kind ?? "message";
  const recipient = resolveRecipient(ctx, options.to);
  const policy = policyOf(ctx);

  const findings = options.skipLint || policy.messaging.ste === "off" ? [] : lintSte(options.body);
  if (findings.length && policy.messaging.ste === "block") {
    audit(from, "mail.blocked", { to: recipient }, { findings });
    throw new MailError("The message breaks STE rules. Rewrite it and send again.", findings);
  }

  let threadId: string | undefined;
  let hop = 0;
  const parent = options.parentId ? getMessage(ctx.db, options.parentId) : null;
  if (options.parentId && !parent) throw new MailError(`No message ${options.parentId}.`);
  if (parent) {
    threadId = parent.thread_id;
    hop = parent.hop + 1;
  } else {
    const wanted = options.threadId ?? (options.newThread ? null : ctx.me.threadId);
    const thread = wanted ? getThread(ctx.db, wanted) : null;
    if (thread) {
      threadId = thread.id;
      hop = thread.hop_count + 1;
    }
  }

  // Guardrails. Heijunka's own system mail (escalations, verdict notices) is exempt.
  const system = from === "heijunka" || from === "heijunka-triage" || from === USER_ID || from.startsWith("schedule:");
  if (!system && hop > policy.limits.max_hops) {
    const target = escalate(ctx, `Thread ${threadId} reached ${hop} hops (limit ${policy.limits.max_hops}). ${from} tried to send to ${recipient}.`, threadId ?? null);
    throw new MailError(`Hop limit: this thread has ${policy.limits.max_hops} hops. Heijunka stopped it and told ${target}.`);
  }
  const target = recipient === USER_ID ? null : getInstance(ctx.db, recipient);
  const spawnsRun = DOWNWARD.includes(kind) && target && target.mode !== "adhoc";
  if (!system && spawnsRun && ctx.me.depth + 1 > policy.limits.max_depth) {
    const to = escalate(ctx, `${from} at depth ${ctx.me.depth} tried to start ${recipient} at depth ${ctx.me.depth + 1} (limit ${policy.limits.max_depth}).`, threadId ?? null);
    throw new MailError(`Depth limit: a run at depth ${ctx.me.depth + 1} is over the limit of ${policy.limits.max_depth}. Heijunka told ${to}.`);
  }

  const message = insertMessage(ctx.db, {
    threadId,
    parentId: parent?.id ?? null,
    from,
    to: recipient,
    kind,
    subject: options.subject ?? null,
    body: options.body,
    channel: options.channel ?? null,
    priority: options.priority ?? "normal",
    hop,
    depth: ctx.me.depth,
    steFindings: findings,
    projectKey: ctx.project.key,
    route: options.route,
  });
  audit(from, "mail.send", { message: message.id, thread: message.thread_id, to: recipient }, {
    kind,
    hop,
    depth: ctx.me.depth,
    priority: message.priority,
    findings: findings.length,
  });
  if (kind === "ask_user" && recipient === USER_ID) fanOutQuestion(ctx, message, policy);
  return { message, recipient, findings, wake: wakeFor(ctx.db, recipient) };
}

/** Kinds that hand work down a chain and start a deeper run. Replies and results go back up. */
export const DOWNWARD: MessageKind[] = ["task", "message", "ask_user"];

/** The project orchestrator, unless it is the one in trouble; then the owner. */
export function escalationTarget(ctx: MailContext, involved: string[]): string {
  const orchestrator = `orchestrator@${ctx.project.slug}`;
  if (involved.includes(orchestrator)) return USER_ID;
  try {
    loadRole("orchestrator", { project: ctx.project, env: ctx.env });
    return orchestrator;
  } catch {
    return USER_ID;
  }
}

/** Post an escalation event in a new thread, so the receiver's replies start at hop 0. */
export function escalate(ctx: MailContext, reason: string, stuckThread: string | null): string {
  const to = escalationTarget(ctx, [ctx.me.id]);
  const body = `heijunka stopped a thread. ${reason}${stuckThread ? `\nRead it with: heijunka thread ${stuckThread}` : ""}\nDecide the next step. Do not resume the same exchange.`;
  try {
    const result = send({ ...ctx, me: { ...ctx.me, id: "heijunka", mode: "heijunka", depth: 0, threadId: null } }, {
      to,
      body,
      kind: "event",
      priority: "urgent",
      newThread: true,
      skipLint: true,
    });
    audit("heijunka", "escalation", { to, thread: stuckThread, message: result.message.id }, { reason });
    if (to === USER_ID && policyOf(ctx).escalation.macos_notify) notifyMac("heijunka: escalation", reason, ctx.project.slug, ctx.env);
  } catch (error) {
    audit("heijunka", "escalation.failed", { thread: stuckThread }, { reason, error: String(error) });
  }
  return to;
}

/**
 * A question for the owner reaches every channel the owner chose: the owner's inbox (this
 * message), the orchestrator's inbox (a copy it relays in a live chat), and a macOS
 * notification. The phone push comes from the orchestrator's Claude session when it drains
 * the copy. The asking instance waits for the answer.
 */
function fanOutQuestion(ctx: MailContext, question: MessageRow, policy: Policy): void {
  const asker = getInstance(ctx.db, question.from_id);
  if (asker) updateInstance(ctx.db, asker.id, { status: "waiting_user" });
  const orchestrator = escalationTarget(ctx, [question.from_id]);
  if (policy.escalation.inbox && orchestrator !== USER_ID) {
    // No wake: a headless orchestrator run adds nothing; a live chat gets it through its hooks.
    insertMessage(ctx.db, {
      threadId: question.thread_id,
      parentId: question.id,
      from: "heijunka",
      to: orchestrator,
      kind: "event",
      subject: `ask:${question.id}`,
      body: `Question for the owner from ${question.from_id} (${question.id}). Relay it to the owner. Do not answer it yourself.\n\n${question.body}`,
      hop: question.hop,
      depth: question.depth,
      projectKey: ctx.project.key,
    });
  }
  if (policy.escalation.macos_notify) notifyMac(`heijunka: question from ${question.from_id}`, question.body, `heijunka answer ${question.id.slice(-8)}`, ctx.env);
  audit(question.from_id, "ask_user", { message: question.id }, { orchestrator: policy.escalation.inbox ? orchestrator : null });
}

/** Reply to a message: same thread, addressed to its sender. */
export function reply(ctx: MailContext, messageId: string, body: string, options: { kind?: MessageKind } = {}): SendResult {
  const parent = getMessage(ctx.db, messageId);
  if (!parent) throw new MailError(`No message ${messageId}.`);
  const target = parent.from_id === ctx.me.id ? parent.to_id : parent.from_id;
  const result = send(ctx, { to: target, body, parentId: parent.id, kind: options.kind ?? "reply" });
  markDelivery(ctx.db, parent.id, ctx.me.id, "done");
  return result;
}

/** Open questions for the owner: ask_user mail whose delivery is not done, oldest first. */
export function openQuestions(db: Db): { id: string; from_id: string; body: string; created_at: number; state: string }[] {
  return db
    .query<{ id: string; from_id: string; body: string; created_at: number; state: string }, []>(
      `SELECT m.id, m.from_id, m.body, m.created_at, d.state FROM messages m JOIN deliveries d ON d.message_id = m.id
       WHERE m.kind = 'ask_user' AND d.recipient_id = 'user' AND d.state != 'done' ORDER BY m.id`,
    )
    .all();
}

/**
 * Answer an owner question by its id or the end of its id. The answer goes to the asker as the
 * owner; the orchestrator's copy of the question is settled; the asker stops waiting. Returns
 * null when no question matches. The caller acts on the wake.
 */
export function answerQuestion(ctx: MailContext, id: string, text: string): (SendResult & { questionId: string }) | null {
  const question = ctx.db
    .query<{ id: string; from_id: string }, [string]>("SELECT id, from_id FROM messages WHERE kind = 'ask_user' AND to_id = 'user' AND lower(id) LIKE ?1 ORDER BY id DESC")
    .get(`%${id.toLowerCase()}`);
  if (!question) return null;
  const owner: MailContext = { ...ctx, me: { ...ctx.me, id: USER_ID, mode: "user", depth: 0 } };
  // Heijunka itself asks when a task escalates. No agent waits on that question, so the answer goes
  // where the question was relayed: the orchestrator, else the owner.
  const fromHeijunka = question.from_id === "heijunka";
  const result = fromHeijunka
    ? send(owner, { to: escalationTarget(ctx, [question.from_id]), body: text, parentId: question.id, kind: "answer" })
    : reply(owner, question.id, text, { kind: "answer" });
  if (fromHeijunka) markDelivery(ctx.db, question.id, USER_ID, "done");
  // The orchestrator's copy of the question is settled too.
  ctx.db.query("UPDATE deliveries SET state = 'done' WHERE message_id IN (SELECT id FROM messages WHERE subject = ?1)").run(`ask:${question.id}`);
  settleDecisionForMessage(ctx.db, question.id, text, USER_ID);
  const asker = getInstance(ctx.db, question.from_id);
  if (asker?.status === "waiting_user") updateInstance(ctx.db, asker.id, { status: "idle" });
  return { ...result, questionId: question.id };
}

export function inbox(ctx: MailContext, options: { all?: boolean; recipient?: string } = {}): InboxRow[] {
  return listInbox(ctx.db, options.recipient ?? ctx.me.id, { all: options.all });
}

/** Claim unread mail for the caller and mark it read. Used by hooks and `heijunka inbox --claim`. */
export function drain(
  ctx: MailContext,
  options: { priority?: Priority; recipient?: string; claimer?: string } = {},
): MessageRow[] {
  const recipient = options.recipient ?? ctx.me.id;
  const claimed = claimUnread(ctx.db, recipient, options.claimer ?? ctx.me.id, { priority: options.priority });
  for (const m of claimed) markDelivery(ctx.db, m.id, recipient, "read");
  if (claimed.length) audit(ctx.me.id, "mail.drain", { recipient }, { messages: claimed.map((m) => m.id) });
  return claimed;
}

export function thread(ctx: MailContext, id: string): MessageRow[] {
  const message = getMessage(ctx.db, id);
  return threadMessages(ctx.db, message ? message.thread_id : id);
}

export { renderMail } from "./render.ts";
