// The routed send: what the CLI and the MCP `send` tool call. It adds the router to the mail
// core's send:
//   - `to: auto` lets the router pick the role and the instance;
//   - an explicit agent recipient still gets a routed profile and effort;
//   - mail to a busy agent goes through triage (wake now, batch, or answer from memory);
//   - Jev's urgency marks a message urgent unless the sender set the priority.
// Replies, results and events skip routing: the recipient resumes at its current settings.

import { audit } from "../core/audit.ts";
import { loadPolicy } from "../core/config.ts";
import type { Effort } from "../core/schema.ts";
import { liveLock, type MailContext, resolveRecipient, send, type SendOptions, type SendResult } from "../mail/mail.ts";
import { getInstance, markDelivery, type MessageRow } from "../store/repo.ts";
import { type RouteDecision, routeBrief, type TriageDecision, triageMessage } from "./route.ts";

/** Jev's needs_human probability at or over which agent mail goes to the owner. */
export const NEEDS_HUMAN = 0.85;

export type RoutedSendOptions = SendOptions & {
  /** false skips the router (no Jev, no Haiku). */
  route?: boolean;
  /** A fixed effort. The router still clamps it to the role's profile. */
  effort?: Effort;
  /** Send to the agent even when Jev says only a human can do it. */
  noEscalate?: boolean;
};

export type RoutedSendResult = SendResult & {
  route: RouteDecision | null;
  /** Jev found that only a human can do it: heijunka asked the owner instead. */
  escalated: boolean;
  triage: TriageDecision | null;
  /** Triage answered the question from memory. */
  memoryAnswer: MessageRow | null;
};

export async function sendRouted(ctx: MailContext, options: RoutedSendOptions): Promise<RoutedSendResult> {
  const policy = ctx.policy ?? loadPolicy({ project: ctx.project, env: ctx.env }).value;
  ctx.policy = policy;
  const kind = options.kind ?? "message";
  const routable = options.route !== false && (kind === "task" || kind === "message");
  let to = options.to;
  let route: RouteDecision | null = null;

  if (to === "auto") {
    route = await routeBrief({
      db: ctx.db,
      project: ctx.project,
      policy,
      brief: options.body,
      effort: options.effort,
      threadId: options.threadId ?? ctx.me.threadId,
      env: ctx.env,
      actor: ctx.me.id,
      noJev: options.route === false,
      noS1: options.route === false,
    });
    to = route.instance !== "new" ? route.instance : route.role;
  }

  const recipient = resolveRecipient(ctx, to);
  const inst = getInstance(ctx.db, recipient);
  const agent = inst && inst.mode !== "adhoc";
  if (!route && routable && agent) {
    route = await routeBrief({
      db: ctx.db,
      project: ctx.project,
      policy,
      brief: options.body,
      role: inst.role,
      effort: options.effort,
      threadId: options.threadId ?? ctx.me.threadId,
      env: ctx.env,
      actor: ctx.me.id,
    });
  }

  // Agent mail that needs a human decision, credential or approval becomes a question for the owner.
  if (route?.jev && route.jev.needsHuman >= NEEDS_HUMAN && ctx.me.mode !== "user" && !options.noEscalate && recipient !== "user") {
    const asked = send(ctx, {
      to: "user",
      kind: "ask_user",
      body: `${options.body}\n\n(${ctx.me.id} addressed this to ${recipient}. Heijunka asks you because only a human can decide it. Answer with heijunka answer.)`,
      threadId: options.threadId,
      newThread: options.newThread,
      skipLint: true,
    });
    audit(ctx.me.id, "mail.needs_human", { message: asked.message.id, to: recipient }, { needsHuman: route.jev.needsHuman });
    return { ...asked, route, triage: null, memoryAnswer: null, escalated: true };
  }

  let priority = options.priority;
  if (!priority && route?.jev && route.jev.urgent >= 0.7) priority = "urgent";

  let triage: TriageDecision | null = null;
  if (routable && agent && liveLock(ctx.db, inst.id)) {
    triage = await triageMessage({
      db: ctx.db,
      policy,
      project: ctx.project,
      recipientRole: inst.role,
      body: options.body,
      kind,
      env: ctx.env,
      actor: ctx.me.id,
    });
    if (triage?.action === "wake_now" && !options.priority) priority = "urgent";
  }

  const result = send(ctx, { ...options, to: recipient, priority, route: route ?? undefined });
  let memoryAnswer: MessageRow | null = null;
  if (triage?.action === "answer_from_memory") {
    // The busy recipient never sees the question. Triage answers for it and cites the entry.
    markDelivery(ctx.db, result.message.id, recipient, "done");
    const answer = send(
      { ...ctx, me: { ...ctx.me, id: "heijunka-triage", mode: "heijunka", depth: ctx.me.depth } },
      {
        to: result.message.from_id,
        body: `${triage.answer.trim()}\n\n(Answered from ${inst!.role} memory "${triage.memory_file}". ${recipient} was busy.)`,
        parentId: result.message.id,
        kind: "reply",
        skipLint: true,
      },
    );
    memoryAnswer = answer.message;
    audit("heijunka-triage", "mail.triage_answer", { message: result.message.id, memory: triage.memory_file }, {});
    // The wake goes to the original sender, which now has an answer to read.
    return { ...result, wake: answer.wake, route, triage, memoryAnswer, escalated: false };
  }
  return { ...result, route, triage, memoryAnswer, escalated: false };
}
