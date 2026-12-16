// Read-only access to Messages' chat.db: new rows in one chat after a ROWID cursor, the recent
// chats for `heijunka bridge imessage setup`, and the attributedBody decoder.
//
// macOS guards ~/Library/Messages with TCC. Only a process with Full Disk Access can open chat.db;
// other processes get "authorization denied". Heijunka never writes to chat.db: it opens the file
// with `?mode=ro` and the read-only flag. HEIJUNKA_IMESSAGE_DB points at another file (tests).

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly code: "no_access" | "config" | "build" = "config",
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export type ChatMessage = {
  rowid: number;
  guid: string;
  /** message.text, else the text decoded from attributedBody. Null for rows with no text. */
  text: string | null;
  isFromMe: boolean;
  /** Unix milliseconds. */
  at: number;
  handle: string | null;
  /** A tapback, an edit notice or a group event: not a text the owner typed. */
  system: boolean;
};

export type ChatSummary = {
  identifier: string;
  displayName: string | null;
  lastAt: number;
  /** The owner's own address: the chat with themselves. */
  self: boolean;
};

export function chatDbPath(env: Env = process.env): string {
  return env.HEIJUNKA_IMESSAGE_DB || join(env.HOME || homedir(), "Library", "Messages", "chat.db");
}

const ACCESS_TEXT =
  "Heijunka cannot read chat.db. macOS lets only a process with Full Disk Access read it. Run `heijunka bridge imessage install` and follow the steps it prints.";

/** Open chat.db read-only. Throws a BridgeError with code no_access when TCC blocks the read. */
export function openChatDb(file: string): Database {
  let db: Database;
  try {
    db = new Database(`file:${encodeURI(file)}?mode=ro`, { readonly: true });
    // TCC can let the open through and fail the first read, so read once here.
    db.query("SELECT 1 FROM message LIMIT 1").get();
  } catch (error) {
    const text = (error as Error).message ?? String(error);
    if (/authoriz|not permitted|unable to open|SQLITE_AUTH|SQLITE_CANTOPEN|SQLITE_PERM/i.test(text)) {
      if (!existsSync(file)) throw new BridgeError(`No chat.db at ${file}. Sign in to Messages on this Mac first.`, "no_access");
      throw new BridgeError(`${ACCESS_TEXT} (${text})`, "no_access");
    }
    throw error;
  }
  return db;
}

/** chat.db stores time as seconds (old macOS) or nanoseconds (10.13+) since 2001-01-01 UTC. */
export function appleDateToUnixMs(date: number | bigint | null): number {
  const n = Number(date ?? 0);
  if (!n) return 0;
  const seconds = n > 1e11 ? n / 1e9 : n;
  return Math.round((seconds + 978_307_200) * 1000);
}

function columns(db: Database, table: string): Set<string> {
  return new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

type RawRow = {
  rowid: number;
  guid: string;
  text: string | null;
  body: Uint8Array | null;
  is_from_me: number;
  date: number | null;
  handle: string | null;
  assoc: number | null;
  item_type: number | null;
};

/** Rows in the chat with ROWID > afterRowid, oldest first. A chat identifier can map to more than one chat row. */
export function readNewMessages(db: Database, chat: string, afterRowid: number, limit = 100): ChatMessage[] {
  const cols = columns(db, "message");
  const assoc = cols.has("associated_message_type") ? "m.associated_message_type" : "0";
  const itemType = cols.has("item_type") ? "m.item_type" : "0";
  const rows = db
    .query<RawRow, [string, number, number]>(
      `SELECT m.ROWID AS rowid, m.guid AS guid, m.text AS text, m.attributedBody AS body, m.is_from_me AS is_from_me,
              m.date AS date, h.id AS handle, ${assoc} AS assoc, ${itemType} AS item_type
       FROM chat c
       JOIN chat_message_join j ON j.chat_id = c.ROWID
       JOIN message m ON m.ROWID = j.message_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE c.chat_identifier = ?1 AND m.ROWID > ?2
       ORDER BY m.ROWID
       LIMIT ?3`,
    )
    .all(chat, afterRowid, limit);
  const seen = new Set<number>();
  const out: ChatMessage[] = [];
  for (const r of rows) {
    if (seen.has(r.rowid)) continue;
    seen.add(r.rowid);
    const text = r.text?.length ? r.text : decodeAttributedBody(r.body);
    out.push({
      rowid: r.rowid,
      guid: r.guid,
      text: text ?? null,
      isFromMe: r.is_from_me === 1,
      at: appleDateToUnixMs(r.date),
      handle: r.handle,
      system: Boolean(r.assoc) || Boolean(r.item_type),
    });
  }
  return out;
}

/** The newest ROWID in the chat, or 0. A new cursor starts here, so old history is never replayed. */
export function maxRowid(db: Database, chat: string): number {
  const row = db
    .query<{ n: number | null }, [string]>(
      `SELECT MAX(j.message_id) AS n FROM chat c JOIN chat_message_join j ON j.chat_id = c.ROWID WHERE c.chat_identifier = ?1`,
    )
    .get(chat);
  return row?.n ?? 0;
}

/** The owner's own addresses: the caller ids that the owner's sent messages used. */
function ownAddresses(db: Database): Set<string> {
  const cols = columns(db, "message");
  const own = new Set<string>();
  if (cols.has("destination_caller_id")) {
    for (const r of db.query<{ id: string | null }, []>("SELECT DISTINCT destination_caller_id AS id FROM message WHERE is_from_me = 1").all()) {
      if (r.id) own.add(r.id);
    }
  }
  if (cols.has("account")) {
    for (const r of db.query<{ id: string | null }, []>("SELECT DISTINCT account AS id FROM message WHERE is_from_me = 1").all()) {
      if (r.id) own.add(r.id.replace(/^[a-z]:/i, ""));
    }
  }
  return own;
}

/** Recent chats, newest first. The chat with the owner's own address is marked self. */
export function listChats(db: Database, limit = 20): ChatSummary[] {
  const own = ownAddresses(db);
  return db
    .query<{ identifier: string; display_name: string | null; last_date: number | null }, [number]>(
      `SELECT c.chat_identifier AS identifier, MAX(NULLIF(c.display_name, '')) AS display_name, MAX(m.date) AS last_date
       FROM chat c
       JOIN chat_message_join j ON j.chat_id = c.ROWID
       JOIN message m ON m.ROWID = j.message_id
       GROUP BY c.chat_identifier
       ORDER BY last_date DESC
       LIMIT ?1`,
    )
    .all(limit)
    .map((r) => ({ identifier: r.identifier, displayName: r.display_name, lastAt: appleDateToUnixMs(r.last_date), self: own.has(r.identifier) }));
}

// ---- attributedBody ----
//
// Newer macOS versions often leave message.text empty and keep the text only in attributedBody:
// an NSAttributedString archived as a typedstream (NSArchiver). The layout around the text is:
//   04 0B "streamtyped" 81 E8 03 84 01 40 84 84 84 12 "NSAttributedString" 00 84 84 08 "NSObject" 00
//   85 92 84 84 84 08 "NSString" 01 94 84 01 2B <length> <UTF-8 bytes> 86 ...
// 84 01 2B is a one-character type string "+" (a C string of bytes). The length is a typedstream
// integer: one byte for 0..127, 0x81 then a little-endian int16, or 0x82 then a little-endian int32.

const NS_STRING = new TextEncoder().encode("NSString");

function indexOf(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Read a typedstream integer at `at`. Returns the value and the offset after it. */
function readLength(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  const tag = bytes[at];
  if (tag === undefined) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (tag === 0x81) return at + 3 <= bytes.length ? { value: view.getUint16(at + 1, true), next: at + 3 } : null;
  if (tag === 0x82) return at + 5 <= bytes.length ? { value: view.getUint32(at + 1, true), next: at + 5 } : null;
  if (tag < 0x80) return { value: tag, next: at + 1 };
  return null;
}

/** Extract the NSString text from an attributedBody blob. Returns null when the blob has no text. */
export function decodeAttributedBody(blob: Uint8Array | ArrayBuffer | null | undefined): string | null {
  if (!blob) return null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  let from = 0;
  for (;;) {
    const at = indexOf(bytes, NS_STRING, from);
    if (at < 0) return null;
    from = at + NS_STRING.length;
    // The "+" type marker follows the class chain within a few bytes.
    for (let i = from; i < Math.min(from + 16, bytes.length - 1); i++) {
      if (bytes[i] !== 0x2b || bytes[i - 1] !== 0x01) continue;
      const len = readLength(bytes, i + 1);
      if (!len || len.next + len.value > bytes.length) break;
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(len.next, len.next + len.value));
    }
  }
}
