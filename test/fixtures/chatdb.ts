// A small chat.db with the real Messages column names, for the iMessage bridge tests.

import { Database } from "bun:sqlite";

const enc = new TextEncoder();
const bytes = (s: string) => Array.from(enc.encode(s));

/** A typedstream length: one byte up to 127, 0x81 + int16 LE, or 0x82 + int32 LE. */
function lengthBytes(n: number): number[] {
  if (n < 0x80) return [n];
  if (n < 0x10000) return [0x81, n & 0xff, (n >> 8) & 0xff];
  return [0x82, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

/** An attributedBody blob in the layout Messages writes (NSAttributedString in a typedstream). */
export function attributedBody(text: string): Uint8Array {
  const utf8 = bytes(text);
  return new Uint8Array([
    0x04, 0x0b, ...bytes("streamtyped"), 0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12,
    ...bytes("NSAttributedString"), 0x00, 0x84, 0x84, 0x08, ...bytes("NSObject"), 0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08,
    ...bytes("NSString"), 0x01, 0x94, 0x84, 0x01, 0x2b, ...lengthBytes(utf8.length), ...utf8,
    0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x01, 0x92, 0x84, 0x84, 0x84, 0x0c, ...bytes("NSDictionary"), 0x00, 0x94, 0x84, 0x01, 0x69, 0x01,
    0x92, 0x84, 0x96, 0x96, 0x1d, ...bytes("__kIMMessagePartAttributeName"), 0x86, 0x92, 0x84, 0x84, 0x84, 0x08, ...bytes("NSNumber"),
    0x00, 0x84, 0x84, 0x07, ...bytes("NSValue"), 0x00, 0x94, 0x84, 0x01, 0x2a, 0x84, 0x99, 0x99, 0x00, 0x86, 0x86, 0x86,
  ]);
}

/** Seconds since 2001-01-01 in nanoseconds, as macOS 10.13+ stores message.date. */
export function appleDate(unixMs: number): number {
  return (unixMs / 1000 - 978_307_200) * 1e9;
}

export class FakeChatDb {
  readonly db: Database;
  private guid = 0;

  constructor(readonly file: string) {
    this.db = new Database(file, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT, display_name TEXT, service_name TEXT);
CREATE TABLE message (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB,
  handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, date INTEGER DEFAULT 0,
  associated_message_type INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
  destination_caller_id TEXT, account TEXT
);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
`);
  }

  chat(identifier: string, displayName = ""): number {
    this.db.query("INSERT INTO handle (id, service) VALUES (?1, 'iMessage')").run(identifier);
    return this.db
      .query<{ ROWID: number }, [string, string, string]>(
        "INSERT INTO chat (guid, chat_identifier, display_name, service_name) VALUES (?1, ?2, ?3, 'iMessage') RETURNING ROWID",
      )
      .get(`iMessage;-;${identifier}`, identifier, displayName)!.ROWID;
  }

  /** Add a message. Without `text`, only attributedBody holds the text (as on newer macOS). */
  add(
    chat: string,
    options: { text?: string | null; body?: string; fromMe?: boolean; handle?: string; at?: number; assoc?: number; caller?: string } = {},
  ): { rowid: number; guid: string } {
    const chatRow = this.db.query<{ ROWID: number }, [string]>("SELECT ROWID FROM chat WHERE chat_identifier = ?1").get(chat)!;
    const handle = this.db.query<{ ROWID: number }, [string]>("SELECT ROWID FROM handle WHERE id = ?1").get(options.handle ?? chat)?.ROWID ?? 0;
    const guid = `GUID-${++this.guid}-${Math.random().toString(16).slice(2, 8)}`;
    const rowid = this.db
      .query<{ ROWID: number }, (string | number | Uint8Array | null)[]>(
        `INSERT INTO message (guid, text, attributedBody, handle_id, is_from_me, date, associated_message_type, destination_caller_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING ROWID`,
      )
      .get(
        guid,
        options.text === undefined ? null : options.text,
        options.body !== undefined ? attributedBody(options.body) : options.text ? attributedBody(options.text) : null,
        options.fromMe === false ? handle : 0,
        options.fromMe === false ? 0 : 1,
        appleDate(options.at ?? Date.now()),
        options.assoc ?? 0,
        options.caller ?? null,
      )!.ROWID;
    this.db.query("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?1, ?2)").run(chatRow.ROWID, rowid);
    return { rowid, guid };
  }

  close(): void {
    this.db.close();
  }
}
