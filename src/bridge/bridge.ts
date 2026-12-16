// The iMessage bridge: one chat on the owner's phone maps to the owner's heijunka mail.
//
// One tick:
//   1. Inbound. Read the chat's new chat.db rows after the stored ROWID cursor. Skip rows the
//      bridge sent (marker prefix, or the text of a part it sent), rows from other people, and
//      tapbacks. Map each owner text:
//        answer <id> <text>   answer that question; the asker resumes
//        a: <text>            answer the one open question
//        status               a short status text back
//        anything else        mail from the owner to the project orchestrator, on the bridge thread
//   2. Outbound. Send mail to the owner that `bridge.imessage.forward` selects and that is not
//      in bridge_forwards yet.
//
// Delivery rules, so a restart never sends a text twice:
//   - The cursor moves in the same transaction as the mail an inbound row makes.
//   - A text the bridge sends itself (status, notes) goes out after the cursor moves.
//   - Each outbound part is recorded as 'sending' before the send. A part left in 'sending' by a
//     crash is never sent again (at most once).

import type { Database } from "bun:sqlite";
import { audit } from "../core/audit.ts";
import { expandHome, loadPolicy } from "../core/config.ts";
import { type Identity, USER_ID } from "../core/identity.ts";
import { paths, resolveProject } from "../core/paths.ts";
import type { Policy } from "../core/schema.ts";
import { answerQuestion, type MailContext, openQuestions, send, type WakeOutcome } from "../mail/mail.ts";
import { kickstartAgent } from "../launchd/launchd.ts";
import { performWake } from "../runner/launch.ts";
import { WAKE_LABEL } from "./imessage/install.ts";
import { type Db, openDb } from "../store/db.ts";
import { getThread, type MessageRow } from "../store/repo.ts";
import { statusRows } from "../cli/status.ts";
import { BridgeError, type ChatMessage, chatDbPath, maxRowid, openChatDb, readNewMessages } from "./imessage/chatdb.ts";
import { defaultSender, formatParts, type Sender } from "./imessage/send.ts";

type Env = Record<string, string | undefined>;

export const BRIDGE = "imessage";
export const CHANNEL = "imessage";
/** A failed part is tried this many times, then left as failed. */
export const MAX_ATTEMPTS = 5;

export type ImessageConfig = Policy["bridge"]["imessage"];

export type CursorRow = { bridge: string; chat: string; last_rowid: number; thread_id: string | null; forward_since: number; updated_at: number };

export type InboundAction = { rowid: number; action: "mail" | "answer" | "status" | "note" | "skip"; detail: string };
export type OutboundAction = { message: string; parts: number; state: "sent" | "failed"; detail?: string };
export type TickReport = { chat: string | null; idle?: string; inbound: InboundAction[]; outbound: OutboundAction[]; errors: string[] };

export type TickOptions = {
  db: Db;
  env?: Env;
  policy?: Policy;
  /** Opens chat.db. Default: chat.db read-only (HEIJUNKA_IMESSAGE_DB overrides the path). */
  openChat?: () => Database;
  sender?: Sender;
  wake?: (outcome: WakeOutcome) => string;
  now?: () => number;
};

// ---- cursor ----

export function getCursor(db: Db, chat: string): CursorRow | null {
  return db.query<CursorRow, [string, string]>("SELECT * FROM bridge_cursors WHERE bridge = ?1 AND chat = ?2").get(BRIDGE, chat);
}

function initCursor(db: Db, chat: string, lastRowid: number, now: number): CursorRow {
  db.query(
    `INSERT INTO bridge_cursors (bridge, chat, last_rowid, thread_id, forward_since, updated_at) VALUES (?1, ?2, ?3, NULL, ?4, ?4)
     ON CONFLICT(bridge, chat) DO NOTHING`,
  ).run(BRIDGE, chat, lastRowid, now);
  return getCursor(db, chat)!;
}

function moveCursor(db: Db, chat: string, rowid: number, now: number, threadId?: string): void {
  if (threadId) {
    db.query("UPDATE bridge_cursors SET last_rowid = MAX(last_rowid, ?3), thread_id = ?4, updated_at = ?5 WHERE bridge = ?1 AND chat = ?2").run(
      BRIDGE,
      chat,
      rowid,
      threadId,
      now,
    );
  } else {
    db.query("UPDATE bridge_cursors SET last_rowid = MAX(last_rowid, ?3), updated_at = ?4 WHERE bridge = ?1 AND chat = ?2").run(BRIDGE, chat, rowid, now);
  }
}

/**
 * The bridge thread for the next owner text. Each exchange adds hops, and agents stop at
 * limits.max_hops, so the bridge starts a new thread when the current one is half full.
 */
function bridgeThread(db: Db, cursor: CursorRow, policy: Policy): string | null {
  if (!cursor.thread_id) return null;
  const thread = getThread(db, cursor.thread_id);
  if (!thread || thread.hop_count >= Math.floor(policy.limits.max_hops / 2)) return null;
  return thread.id;
}

// ---- inbound ----

const OWNER: Identity = { id: USER_ID, harness: null, sessionId: null, mode: "user", depth: 0, threadId: null, isolation: null };

export type Command = { kind: "answer"; id: string; text: string } | { kind: "a"; text: string } | { kind: "status" } | { kind: "mail"; text: string };

export function parseCommand(text: string): Command {
  const t = text.trim();
  if (/^status$/i.test(t)) return { kind: "status" };
  // Question ids are ULIDs: Crockford base32, which has no I, L, O or U.
  const answer = /^answer\s+([0-9a-hjkmnp-tv-z]{4,26})\s+([\s\S]+)$/i.exec(t);
  if (answer) return { kind: "answer", id: answer[1]!, text: answer[2]!.trim() };
  const a = /^a:\s*([\s\S]+)$/i.exec(t);
  if (a) return { kind: "a", text: a[1]!.trim() };
  return { kind: "mail", text: t };
}

/** Why the bridge skips a row, or null when the row is an owner text to act on. */
function skipReason(db: Db, chat: string, row: ChatMessage, cfg: ImessageConfig): string | null {
  if (row.system) return "tapback or system row";
  const text = row.text?.trim();
  if (!text) return "no text";
  const sentGuid = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM bridge_forwards WHERE guid = ?1").get(row.guid)!.n;
  if (sentGuid) return "bridge text (guid)";
  const ours = (cfg.marker && row.text!.startsWith(cfg.marker)) || sentPart(db, chat, row.text!);
  if (ours) {
    // Record the guid of the part chat.db now shows, so the row is known even without its marker.
    db.query(
      `UPDATE bridge_forwards SET guid = ?3 WHERE rowid = (
         SELECT rowid FROM bridge_forwards WHERE bridge = ?1 AND chat = ?2 AND text = ?4 AND guid IS NULL ORDER BY created_at LIMIT 1)`,
    ).run(BRIDGE, chat, row.guid, row.text!);
    return "bridge text";
  }
  // Only the owner's own texts drive agents. In a chat with another person, that person's texts
  // never reach the orchestrator.
  if (!row.isFromMe) return "not from the owner";
  return null;
}

function sentPart(db: Db, chat: string, text: string): boolean {
  return Boolean(
    db.query<{ n: number }, [string, string, string]>("SELECT COUNT(*) AS n FROM bridge_forwards WHERE bridge = ?1 AND chat = ?2 AND text = ?3").get(BRIDGE, chat, text)!.n,
  );
}

const short = (id: string) => id.slice(-8);

/** A short status for the phone: who runs, who waits, and the open questions. */
export function statusText(db: Db): string {
  const rows = statusRows(db);
  const running = rows.filter((r) => r.state === "running").map((r) => r.id);
  const waiting = rows.filter((r) => r.state === "waiting_user").map((r) => r.id);
  const questions = openQuestions(db);
  const lines = [`Running: ${running.join(", ") || "none"}.`, `Waiting for you: ${waiting.join(", ") || "none"}.`, `Open questions: ${questions.length}.`];
  for (const q of questions.slice(0, 5)) lines.push(`- ${short(q.id)} from ${q.from_id}: ${q.body.replace(/\s+/g, " ").slice(0, 80)}`);
  if (questions.length) lines.push("Answer with: answer <id> <text>");
  return lines.join("\n");
}

// ---- outbound ----

/** The text the phone shows for one message to the owner. */
export function renderOutbound(m: MessageRow): string {
  if (m.kind === "ask_user") return `Question from ${m.from_id} (${short(m.id)}):\n${m.body.trim()}\n\nAnswer with: answer ${short(m.id)} <text>`;
  return `${m.from_id}:\n${m.body.trim()}`;
}

function forwardFilter(forward: ImessageConfig["forward"]): string {
  if (forward === "questions") return "m.kind = 'ask_user'";
  if (forward === "all") return "1 = 1";
  return `(m.kind = 'ask_user' OR m.thread_id IN (SELECT thread_id FROM messages WHERE channel = '${CHANNEL}'))`;
}

/** Mail to the owner that the bridge still has to send, oldest first. */
export function pendingForwards(db: Db, chat: string, forward: ImessageConfig["forward"], since: number, limit = 20): MessageRow[] {
  return db
    .query<MessageRow, [string, string, number, number, number]>(
      `SELECT m.* FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.recipient_id = 'user' AND m.from_id != 'user' AND m.created_at >= ?3 AND ${forwardFilter(forward)}
         AND NOT EXISTS (
           SELECT 1 FROM bridge_forwards f WHERE f.bridge = ?1 AND f.chat = ?2 AND f.message_id = m.id
             AND (f.state = 'sending' OR (f.state = 'sent' AND f.part = f.parts - 1) OR (f.state = 'failed' AND f.attempts >= ?4)))
       ORDER BY m.id
       LIMIT ?5`,
    )
    .all(BRIDGE, chat, since, MAX_ATTEMPTS, limit);
}

type ForwardRow = { part: number; state: "sending" | "sent" | "failed"; attempts: number };

/** Send one message's parts. Returns false when a send failed, so the tick stops sending. */
async function forwardOne(db: Db, chat: string, m: MessageRow, cfg: ImessageConfig, sender: Sender, now: () => number, report: TickReport): Promise<boolean> {
  const parts = formatParts(renderOutbound(m), cfg.marker);
  const rows = new Map(
    db
      .query<ForwardRow, [string, string, string]>("SELECT part, state, attempts FROM bridge_forwards WHERE bridge = ?1 AND chat = ?2 AND message_id = ?3")
      .all(BRIDGE, chat, m.id)
      .map((r) => [r.part, r]),
  );
  for (let i = 0; i < parts.length; i++) {
    const row = rows.get(i);
    if (row?.state === "sent") continue;
    if (row?.state === "sending" || (row && row.attempts >= MAX_ATTEMPTS)) return true;
    db.query(
      `INSERT INTO bridge_forwards (bridge, chat, message_id, part, parts, state, attempts, text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'sending', 1, ?6, ?7)
       ON CONFLICT(bridge, chat, message_id, part) DO UPDATE SET state = 'sending', attempts = attempts + 1, text = excluded.text, error = NULL`,
    ).run(BRIDGE, chat, m.id, i, parts.length, parts[i]!, now());
    try {
      await sender(parts[i]!, chat);
    } catch (error) {
      const detail = (error as Error).message ?? String(error);
      db.query("UPDATE bridge_forwards SET state = 'failed', error = ?5 WHERE bridge = ?1 AND chat = ?2 AND message_id = ?3 AND part = ?4").run(BRIDGE, chat, m.id, i, detail);
      report.outbound.push({ message: m.id, parts: parts.length, state: "failed", detail });
      audit("bridge", "bridge.forward_failed", { message: m.id }, { chat, part: i, error: detail });
      return false;
    }
    db.query("UPDATE bridge_forwards SET state = 'sent', sent_at = ?5 WHERE bridge = ?1 AND chat = ?2 AND message_id = ?3 AND part = ?4").run(BRIDGE, chat, m.id, i, now());
  }
  report.outbound.push({ message: m.id, parts: parts.length, state: "sent" });
  audit("bridge", "bridge.forward", { message: m.id, thread: m.thread_id }, { chat, parts: parts.length });
  return true;
}

// ---- tick ----

export async function tick(options: TickOptions): Promise<TickReport> {
  const env = options.env ?? process.env;
  const db = options.db;
  const now = options.now ?? Date.now;
  const policy = options.policy ?? loadPolicy({ env }).value;
  const cfg = policy.bridge.imessage;
  const report: TickReport = { chat: cfg.chat || null, inbound: [], outbound: [], errors: [] };
  if (!cfg.enabled) return { ...report, idle: "bridge.imessage.enabled is false" };
  if (!cfg.chat) return { ...report, idle: "bridge.imessage.chat is empty. Run heijunka bridge imessage setup." };
  const chat = cfg.chat;
  const sender = options.sender ?? defaultSender(env);
  // Under launchd the bridge holds Full Disk Access. It must not start agent runs as its own
  // children, so it asks the wake job (ai.heijunka.bridge.wake) to start them.
  const wake =
    options.wake ??
    (env.HEIJUNKA_BRIDGE_WAKE === "launchd"
      ? (o: WakeOutcome) => {
          if (o.action !== "spawn") return `${o.action}: ${o.reason}`;
          void kickstartAgent(WAKE_LABEL, env);
          return `asked ${WAKE_LABEL} to wake ${o.instanceId}`;
        }
      : (o: WakeOutcome) => performWake(o, { env, actor: "bridge" }));

  const chatDb = (options.openChat ?? (() => openChatDb(chatDbPath(env))))();
  try {
    const cursor = getCursor(db, chat) ?? initCursor(db, chat, maxRowid(chatDb, chat), now());
    const rows = readNewMessages(chatDb, chat, cursor.last_rowid);
    let ctx: MailContext | null = null;
    const ownerContext = (): MailContext => {
      if (ctx) return ctx;
      if (!cfg.project) throw new BridgeError("bridge.imessage.project is empty. Run heijunka bridge imessage setup --project <dir>.");
      ctx = { db, project: resolveProject(expandHome(cfg.project)), me: OWNER, env };
      return ctx;
    };
    // Texts the bridge sends itself go out after the cursor moves past their row.
    const notes: string[] = [];
    const wakes: WakeOutcome[] = [];

    for (const row of rows) {
      const skip = skipReason(db, chat, row, cfg);
      if (skip) {
        moveCursor(db, chat, row.rowid, now());
        report.inbound.push({ rowid: row.rowid, action: "skip", detail: skip });
        continue;
      }
      const command = parseCommand(row.text!);
      try {
        if (command.kind === "status") {
          moveCursor(db, chat, row.rowid, now());
          notes.push(statusText(db));
          report.inbound.push({ rowid: row.rowid, action: "status", detail: "status" });
          continue;
        }
        if (command.kind === "answer" || command.kind === "a") {
          let id: string | null = command.kind === "answer" ? command.id : null;
          if (!id) {
            const open = openQuestions(db);
            if (open.length !== 1) {
              moveCursor(db, chat, row.rowid, now());
              notes.push(open.length ? `${open.length} questions are open. Use: answer <id> <text>. Send status to see the ids.` : "No question is open.");
              report.inbound.push({ rowid: row.rowid, action: "note", detail: `${open.length} open questions` });
              continue;
            }
            id = open[0]!.id;
          }
          const answered = db.transaction(() => {
            const result = answerQuestion(ownerContext(), id!, command.text);
            moveCursor(db, chat, row.rowid, now());
            return result;
          })();
          if (answered) {
            wakes.push(answered.wake);
            report.inbound.push({ rowid: row.rowid, action: "answer", detail: answered.questionId });
            continue;
          }
          // An id has digits. "answer them later" is a plain text for the orchestrator.
          if (/\d/.test(id)) {
            notes.push(`No question ${id}. Send status to see the open questions.`);
            report.inbound.push({ rowid: row.rowid, action: "note", detail: `no question ${id}` });
            continue;
          }
        }
        const text = command.kind === "mail" ? command.text : row.text!.trim();
        const sent = db.transaction(() => {
          const c = ownerContext();
          const threadId = bridgeThread(db, getCursor(db, chat)!, policy);
          const result = send(c, {
            to: "orchestrator",
            body: text,
            kind: "message",
            channel: CHANNEL,
            threadId,
            newThread: !threadId,
            from: USER_ID,
            // The owner's own words. The STE lint is for agent prose.
            skipLint: true,
          });
          moveCursor(db, chat, row.rowid, now(), result.message.thread_id);
          return result;
        })();
        wakes.push(sent.wake);
        audit("bridge", "bridge.inbound", { message: sent.message.id, thread: sent.message.thread_id }, { chat, rowid: row.rowid });
        report.inbound.push({ rowid: row.rowid, action: "mail", detail: sent.message.id });
      } catch (error) {
        // The text cannot be delivered. Move past it and tell the owner, so one bad row does not
        // block the chat.
        const detail = (error as Error).message ?? String(error);
        moveCursor(db, chat, row.rowid, now());
        notes.push(`Heijunka could not deliver your text: ${detail}`);
        report.inbound.push({ rowid: row.rowid, action: "note", detail });
        report.errors.push(detail);
      }
    }

    for (const w of wakes) {
      try {
        wake(w);
      } catch (error) {
        report.errors.push(`wake: ${(error as Error).message}`);
      }
    }
    for (const note of notes) {
      try {
        for (const part of formatParts(note, cfg.marker)) await sender(part, chat);
      } catch (error) {
        report.errors.push(`note: ${(error as Error).message}`);
      }
    }

    const since = getCursor(db, chat)!.forward_since;
    for (const m of pendingForwards(db, chat, cfg.forward, since)) {
      if (!(await forwardOne(db, chat, m, cfg, sender, now, report))) break;
    }
    return report;
  } finally {
    chatDb.close();
  }
}

/** One line per event, for the agent log and `heijunka bridge imessage run`. */
export function formatTick(report: TickReport): string[] {
  const lines: string[] = [];
  if (report.idle) lines.push(`idle: ${report.idle}`);
  for (const i of report.inbound) lines.push(`in  ${i.rowid} ${i.action}: ${i.detail}`);
  for (const o of report.outbound) lines.push(`out ${o.message} ${o.state} (${o.parts} part${o.parts === 1 ? "" : "s"})${o.detail ? `: ${o.detail}` : ""}`);
  for (const e of report.errors) lines.push(`error: ${e}`);
  return lines;
}

/**
 * Run ticks every poll_ms until stopped. The policy is read again on each tick, so `setup` takes
 * effect without a restart. A tick error is logged and the loop goes on; the same error is
 * logged once, not on every tick.
 */
export async function runLoop(options: { env?: Env; once?: boolean; log?: (line: string) => void; sender?: Sender } = {}): Promise<TickReport | null> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stdout.write(`${new Date().toISOString().slice(0, 19)} ${line}\n`));
  const db = openDb(paths(env).db);
  let lastError = "";
  let lastIdle = "";
  for (;;) {
    let pollMs = 3000;
    let report: TickReport | null = null;
    try {
      const policy = loadPolicy({ env }).value;
      pollMs = policy.bridge.imessage.poll_ms;
      report = await tick({ db, env, policy, sender: options.sender });
      lastError = "";
      const lines = formatTick(report).filter((l) => {
        if (!l.startsWith("idle:")) return true;
        if (l === lastIdle && !options.once) return false;
        lastIdle = l;
        return true;
      });
      for (const line of lines) log(line);
    } catch (error) {
      const text = (error as Error).message ?? String(error);
      if (text !== lastError || options.once) log(`error: ${text}`);
      lastError = text;
      if (options.once) throw error;
    }
    if (options.once) return report;
    await Bun.sleep(pollMs);
  }
}
