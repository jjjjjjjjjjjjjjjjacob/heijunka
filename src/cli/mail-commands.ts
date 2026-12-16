// CLI verbs for mail: send, inbox, reply, thread, status, spawn.

import { formatFindings } from "../core/ste-lint.ts";
import { openContext } from "../mail/context.ts";
import { answerQuestion, drain, inbox, type MailContext, registerSelf, renderMail, reply, resolveRecipient, send, thread, wakeFor } from "../mail/mail.ts";
import { performWake } from "../runner/launch.ts";
import { type RoutedSendResult, sendRouted } from "../router/send.ts";
import type { Effort } from "../core/schema.ts";
import type { MessageKind } from "../store/repo.ts";
import { type Args, flagString, parseArgs } from "./args.ts";
import { formatStatus, statusRows } from "./status.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

async function bodyFrom(args: Args, skip: number): Promise<string> {
  const words = args.positional.slice(skip);
  if (words.length === 1 && words[0] === "-") return (await Bun.stdin.text()).trim();
  if (words.length) return words.join(" ");
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  return "";
}

function context(args: Args): MailContext {
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const as = flagString(args, "as");
  if (as) ctx.me = { ...ctx.me, id: as, mode: as === "user" ? "user" : "heijunka" };
  registerSelf(ctx);
  return ctx;
}

function printSend(ctx: MailContext, result: ReturnType<typeof send> & Partial<RoutedSendResult>, args: Args): void {
  const wake = performWake(result.wake, { env: ctx.env, actor: ctx.me.id, noWake: Boolean(args.flags["no-wake"]) });
  if (args.flags.json) {
    out(JSON.stringify({ message: result.message, recipient: result.recipient, wake, findings: result.findings, route: result.route, triage: result.triage }, null, 2));
    return;
  }
  out(`sent ${result.message.id} to ${result.recipient} (thread ${result.message.thread_id}); ${wake}`);
  if (result.route) {
    const r = result.route;
    out(`route: ${r.role} on ${r.harness}/${r.modelAlias} @${r.effort} [${r.source}]${r.rationale ? ` ${r.rationale}` : ""}${r.notes.length ? ` (${r.notes.join("; ")})` : ""}`);
  }
  if (result.escalated) out("only a human can decide this: heijunka sent it to the owner as a question (use --no-escalate to override)");
  if (result.memoryAnswer) out(`triage answered from memory: ${result.memoryAnswer.body.split("\n")[0]}`);
  else if (result.triage) out(`triage: ${result.triage.action}`);
  if (result.findings.length) {
    process.stderr.write(`STE findings (mode warn). Fix them in your next message:\n${formatFindings(result.findings)}\n`);
  }
}

export async function sendCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["subject", "kind", "thread", "as", "dir", "from", "effort"]);
  const to = args.positional[0];
  const body = await bodyFrom(args, 1);
  if (!to || !body) {
    process.stderr.write(
      'usage: heijunka send <to|auto> "<text>" [--subject s] [--urgent] [--kind task|message] [--effort e] [--no-route] [--thread id] [--new-thread] [--no-wake]\n',
    );
    return 2;
  }
  const ctx = context(args);
  const result = await sendRouted(ctx, {
    route: !args.flags["no-route"],
    effort: flagString(args, "effort") as Effort | undefined,
    noEscalate: Boolean(args.flags["no-escalate"]),
    to,
    body,
    subject: flagString(args, "subject") ?? null,
    kind: (flagString(args, "kind") as MessageKind | undefined) ?? "message",
    priority: args.flags.urgent ? "urgent" : undefined,
    threadId: flagString(args, "thread") ?? null,
    newThread: Boolean(args.flags["new-thread"]),
    from: flagString(args, "from"),
  });
  printSend(ctx, result, args);
  return 0;
}

export async function replyCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["as", "dir"]);
  const id = args.positional[0];
  const body = await bodyFrom(args, 1);
  if (!id || !body) {
    process.stderr.write('usage: heijunka reply <message-id> "<text>"\n');
    return 2;
  }
  const ctx = context(args);
  printSend(ctx, reply(ctx, id, body), args);
  return 0;
}

export async function inboxCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["as", "dir"]);
  const ctx = context(args);
  if (args.flags.claim) {
    const mail = drain(ctx);
    out(args.flags.json ? JSON.stringify(mail, null, 2) : mail.length ? renderMail(mail) : "No new mail.");
    return 0;
  }
  const rows = inbox(ctx, { all: Boolean(args.flags.all) });
  if (args.flags.json) {
    out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    out(`No mail for ${ctx.me.id}.`);
    return 0;
  }
  for (const m of rows) {
    out(`--- ${m.id} [${m.state}] ${m.kind} from ${m.from_id}${m.subject ? `: ${m.subject}` : ""}`);
    out(m.body.trim());
  }
  return 0;
}

export async function threadCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["dir"]);
  const id = args.positional[0];
  if (!id) {
    process.stderr.write("usage: heijunka thread <thread-or-message-id>\n");
    return 2;
  }
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const messages = thread(ctx, id);
  if (args.flags.json) out(JSON.stringify(messages, null, 2));
  else out(messages.length ? messages.map((m) => `--- ${m.id} ${m.from_id} -> ${m.to_id} (${m.kind}, hop ${m.hop}, depth ${m.depth})\n${m.body.trim()}`).join("\n") : "No such thread.");
  return 0;
}

export async function statusCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const ctx = openContext({});
  const rows = statusRows(ctx.db, { all: Boolean(args.flags.all) });
  const { listTasks } = await import("../tasks/tasks.ts");
  const { formatTasks } = await import("../tasks/format.ts");
  const tasks = listTasks(ctx.db, { open: !args.flags.all });
  if (args.flags.json) {
    out(JSON.stringify({ instances: rows, tasks, threads: openThreads(ctx) }, null, 2));
    return 0;
  }
  out(formatStatus(rows));
  out(`\nTasks${args.flags.all ? "" : " (open)"}`);
  out(tasks.length ? formatTasks(tasks).replace(/^/gm, "  ") : "  none");
  const threads = openThreads(ctx);
  out("\nThreads with unread mail");
  if (!threads.length) out("  none");
  for (const t of threads) {
    out(`  ${t.id} (hop ${t.hop_count}, depth ${t.max_depth_seen})`);
    for (const m of t.messages) out(`    ${m.state === "unread" ? "*" : " "} ${m.from_id} -> ${m.to_id} (${m.kind}): ${m.body.replace(/\s+/g, " ").slice(0, 70)}`);
  }
  return 0;
}

/** `heijunka spawn <role|instance> [--brief "<task>"]`: make sure the instance exists and wake it. */
export async function spawnCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["brief", "as", "dir"]);
  const target = args.positional[0];
  if (!target) {
    process.stderr.write('usage: heijunka spawn <role>[@project][#n] [--brief "<task>"]\n');
    return 2;
  }
  const ctx = context(args);
  const brief = flagString(args, "brief");
  if (brief) {
    printSend(ctx, await sendRouted(ctx, { to: target, body: brief, kind: "task", route: !args.flags["no-route"] }), args);
    return 0;
  }
  const id = resolveRecipient(ctx, target);
  out(`${id}: ${performWake(wakeFor(ctx.db, id), { env: ctx.env, actor: ctx.me.id })}`);
  return 0;
}

/** Hidden: run one instance in the foreground. The detached launcher calls this. */
export async function runCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["run", "max-rounds"]);
  const id = args.positional[0];
  if (!id) return 2;
  const { runInstance } = await import("../runner/run.ts");
  const report = await runInstance(id, {
    runId: flagString(args, "run"),
    maxRounds: Number(flagString(args, "max-rounds")) || undefined,
  });
  out(JSON.stringify(report));
  return report.errors.length ? 1 : 0;
}

/** Threads that still hold unread mail, each with its last messages. */
function openThreads(ctx: MailContext) {
  const threads = ctx.db
    .query<{ id: string; hop_count: number; max_depth_seen: number }, []>(
      `SELECT DISTINCT t.id, t.hop_count, t.max_depth_seen FROM threads t
       JOIN messages m ON m.thread_id = t.id JOIN deliveries d ON d.message_id = m.id
       WHERE d.state = 'unread' ORDER BY t.id DESC LIMIT 10`,
    )
    .all();
  return threads.map((t) => ({
    ...t,
    messages: ctx.db
      .query<{ from_id: string; to_id: string; kind: string; body: string; state: string }, [string]>(
        `SELECT m.from_id, m.to_id, m.kind, m.body, d.state FROM messages m JOIN deliveries d ON d.message_id = m.id
         WHERE m.thread_id = ?1 ORDER BY m.id DESC LIMIT 5`,
      )
      .all(t.id)
      .reverse(),
  }));
}

/** `heijunka ask`: open questions for the owner. */
export async function askCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const ctx = openContext({});
  const rows = ctx.db
    .query<{ id: string; from_id: string; body: string; created_at: number; state: string }, []>(
      `SELECT m.id, m.from_id, m.body, m.created_at, d.state FROM messages m JOIN deliveries d ON d.message_id = m.id
       WHERE m.kind = 'ask_user' AND d.recipient_id = 'user' AND d.state != 'done' ORDER BY m.id`,
    )
    .all();
  if (args.flags.json) {
    out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (!rows.length) {
    out("No open questions.");
    return 0;
  }
  for (const q of rows) out(`--- ${q.id} from ${q.from_id} (${new Date(q.created_at).toISOString().slice(0, 16)})\n${q.body.trim()}\n    answer: heijunka answer ${q.id.slice(-8)} "<text>"`);
  return 0;
}

/** `heijunka answer <question-id> "<text>"`: answer the owner's question and resume the asker. */
export async function answerCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [id, ...words] = args.positional;
  const text = words.join(" ").trim();
  if (!id || !text) {
    process.stderr.write('usage: heijunka answer <question-id> "<answer>"\n');
    return 2;
  }
  const ctx = openContext({});
  ctx.me = { ...ctx.me, id: "user", mode: "user", depth: 0 };
  const result = answerQuestion(ctx, id, text);
  if (!result) {
    process.stderr.write(`No question ${id}. Run heijunka ask.\n`);
    return 1;
  }
  out(`answered ${result.questionId}; ${performWake(result.wake, { env: ctx.env, actor: "user" })}`);
  return 0;
}

/** `heijunka audit --thread <id>`: rebuild a thread's timeline from the audit log. */
export async function auditCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["thread", "days"]);
  const threadId = flagString(args, "thread");
  if (!threadId) {
    process.stderr.write("usage: heijunka audit --thread <thread-or-message-id> [--days 7]\n");
    return 2;
  }
  const ctx = openContext({});
  const { readAudit } = await import("../core/audit.ts");
  const messages = thread(ctx, threadId);
  const tid = messages[0]?.thread_id ?? threadId;
  const ids = new Set([tid, ...messages.map((m) => m.id)]);
  const records = readAudit({ days: Number(flagString(args, "days")) || 7 }).filter((r) =>
    Object.values(r.refs ?? {}).some((v) => typeof v === "string" && ids.has(v)),
  );
  // Runs belong to the thread when a run.start names it.
  const runs = new Set(records.filter((r) => r.action === "run.start").map((r) => r.refs?.run).filter(Boolean) as string[]);
  const all = readAudit({ days: Number(flagString(args, "days")) || 7 }).filter(
    (r) => records.includes(r) || (r.refs?.run && runs.has(r.refs.run)),
  );
  if (args.flags.json) {
    out(JSON.stringify(all, null, 2));
    return 0;
  }
  if (!all.length) {
    out(`No audit records for ${threadId}.`);
    return 0;
  }
  for (const r of all) {
    const refs = Object.entries(r.refs ?? {})
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${String(v).length > 26 ? String(v).slice(-8) : v}`)
      .join(" ");
    out(`${r.ts.slice(11, 19)}  ${r.actor.padEnd(26)} ${r.action.padEnd(18)} ${refs}`);
  }
  return 0;
}
