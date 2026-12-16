// iMessage bridge units: the chat.db reader, the attributedBody decoder and the sender.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appleDateToUnixMs,
  BridgeError,
  decodeAttributedBody,
  listChats,
  maxRowid,
  openChatDb,
  readNewMessages,
} from "../src/bridge/imessage/chatdb.ts";
import { defaultSender, formatParts, MAX_PART, osascriptArgv, osascriptSender, SEND_SCRIPT, sendTarget, splitText } from "../src/bridge/imessage/send.ts";
import { attributedBody, FakeChatDb } from "./fixtures/chatdb.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
});
afterEach(() => home.cleanup());

/** The offset of the length byte: after the 84 01 2B type string. */
function lengthAt(blob: Uint8Array): number {
  for (let i = 2; i < blob.length; i++) if (blob[i - 2] === 0x84 && blob[i - 1] === 0x01 && blob[i] === 0x2b) return i + 1;
  return -1;
}

describe("attributedBody decoder", () => {
  test("short text with a one-byte length", () => {
    expect(decodeAttributedBody(attributedBody("Hello from the phone"))).toBe("Hello from the phone");
  });

  test("0x81 length (int16) and multi-byte UTF-8", () => {
    const text = `${"é".repeat(100)} ◆ 🚀 ${"x".repeat(90)}`;
    const blob = attributedBody(text);
    // 200 bytes of é plus the rest: over 127, under 65536.
    expect(blob[lengthAt(blob)]).toBe(0x81);
    expect(decodeAttributedBody(blob)).toBe(text);
  });

  test("0x82 length (int32)", () => {
    const text = "long ".repeat(14_000);
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(65_535);
    expect(attributedBody(text)[lengthAt(attributedBody(text))]).toBe(0x82);
    expect(decodeAttributedBody(attributedBody(text))).toBe(text);
  });

  test("no text, garbage and truncated blobs give null", () => {
    expect(decodeAttributedBody(null)).toBeNull();
    expect(decodeAttributedBody(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    const blob = attributedBody("truncated text here");
    expect(decodeAttributedBody(blob.subarray(0, blob.length - 120))).toBeNull();
  });
});

describe("chat.db reader", () => {
  const OWNER = "owner@example.com";

  function fixture() {
    const fake = new FakeChatDb(join(home.dir, "chat.db"));
    fake.chat(OWNER);
    fake.chat("+15555550199", "Sam");
    return fake;
  }

  test("reads new rows for one chat after the cursor, with the attributedBody fallback", () => {
    const fake = fixture();
    const first = fake.add(OWNER, { text: "old", caller: OWNER });
    fake.add("+15555550199", { text: "other chat", fromMe: false });
    const second = fake.add(OWNER, { text: null, body: "only in attributedBody", at: Date.UTC(2026, 9, 13, 12, 0, 0) });
    fake.add(OWNER, { text: "Loved “x”", assoc: 2000 });
    fake.add(OWNER, { text: "from them", fromMe: false });

    const db = openChatDb(fake.file);
    const rows = readNewMessages(db, OWNER, first.rowid);
    expect(rows.map((r) => r.text)).toEqual(["only in attributedBody", "Loved “x”", "from them"]);
    expect(rows[0]!.rowid).toBe(second.rowid);
    expect(rows[0]!.guid).toBe(second.guid);
    expect(rows[0]!.isFromMe).toBe(true);
    expect(rows[0]!.at).toBe(Date.UTC(2026, 9, 13, 12, 0, 0));
    expect(rows[1]!.system).toBe(true);
    expect(rows[2]!.isFromMe).toBe(false);
    expect(rows[2]!.handle).toBe(OWNER);
    expect(maxRowid(db, OWNER)).toBe(rows[2]!.rowid);
    expect(maxRowid(db, "nobody")).toBe(0);
    db.close();
    fake.close();
  });

  test("lists chats newest first and marks the chat with yourself", () => {
    const fake = fixture();
    fake.add("+15555550199", { text: "hi", fromMe: false, at: Date.UTC(2026, 9, 1) });
    fake.add(OWNER, { text: "note to self", caller: OWNER, at: Date.UTC(2026, 9, 12) });
    const db = openChatDb(fake.file);
    const chats = listChats(db);
    expect(chats.map((c) => c.identifier)).toEqual([OWNER, "+15555550199"]);
    expect(chats[0]!.self).toBe(true);
    expect(chats[1]!.self).toBe(false);
    expect(chats[1]!.displayName).toBe("Sam");
    db.close();
    fake.close();
  });

  test("the connection is read-only and a missing file is a clear error", () => {
    const fake = fixture();
    const db = openChatDb(fake.file);
    expect(() => db.exec("DELETE FROM message")).toThrow(/readonly/);
    db.close();
    fake.close();
    expect(() => openChatDb(join(home.dir, "missing.db"))).toThrow(BridgeError);
  });

  test("Apple dates in seconds and in nanoseconds", () => {
    expect(appleDateToUnixMs(0)).toBe(0);
    expect(appleDateToUnixMs(700_000_000)).toBe((700_000_000 + 978_307_200) * 1000);
    expect(appleDateToUnixMs(700_000_000 * 1e9)).toBe((700_000_000 + 978_307_200) * 1000);
  });
});

describe("sending", () => {
  test("splitText keeps every part at or under the limit and prefers line breaks", () => {
    const text = `${"a".repeat(1200)}\n${"b".repeat(1200)}`;
    const parts = splitText(text, 1500);
    expect(parts).toEqual(["a".repeat(1200), "b".repeat(1200)]);
    const words = "word ".repeat(1000).trim();
    const split = splitText(words, 1500);
    expect(split.every((p) => p.length <= 1500)).toBe(true);
    expect(split.join(" ")).toBe(words);
    const solid = "x".repeat(3100);
    expect(splitText(solid, 1500).map((p) => p.length)).toEqual([1500, 1500, 100]);
    // Code points, not UTF-16 units: an emoji is never cut in half.
    expect(splitText("🚀".repeat(1600), 1500).map((p) => Array.from(p).length)).toEqual([1500, 100]);
  });

  test("formatParts puts the marker first and numbers the parts", () => {
    expect(formatParts("short", "◆ ")).toEqual(["◆ short"]);
    const parts = formatParts("y".repeat(4000), "◆ ");
    expect(parts.length).toBe(3);
    expect(parts.every((p) => p.startsWith("◆ (") && Array.from(p).length <= MAX_PART)).toBe(true);
    expect(parts[0]!.startsWith("◆ (1/3) ")).toBe(true);
    expect(parts.map((p) => p.replace(/^◆ \(\d\/3\) /, "")).join("")).toBe("y".repeat(4000));
  });

  test("the text and the recipient go to osascript as argv, never into the script", async () => {
    const text = '-e "quote" end tell\ndo shell script "rm -rf ~"';
    expect(osascriptArgv(text, "+15555550140")).toEqual(["osascript", "-", text, "+15555550140", "participant"]);
    expect(sendTarget("chat123456789")).toEqual({ mode: "chat", id: "iMessage;+;chat123456789" });
    expect(sendTarget("iMessage;+;chat42")).toEqual({ mode: "chat", id: "iMessage;+;chat42" });
    expect(sendTarget("chatty@example.com").mode).toBe("participant");
    expect(SEND_SCRIPT).toContain("on run argv");
    expect(SEND_SCRIPT).toContain("send theText to participant theTarget of (1st account whose service type = iMessage)");

    const calls: { cmd: string[]; input?: string }[] = [];
    const ok = osascriptSender(async (cmd, opts) => {
      calls.push({ cmd, input: opts?.input });
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });
    await ok(text, "owner@example.com");
    expect(calls[0]!.cmd).toEqual(["osascript", "-", text, "owner@example.com", "participant"]);
    expect(calls[0]!.input).toBe(SEND_SCRIPT);
    expect(calls[0]!.input).not.toContain("rm -rf");

    const failing = osascriptSender(async () => ({ code: 1, stdout: "", stderr: "Not authorized to send Apple events", timedOut: false }));
    await expect(failing("hi", "owner@example.com")).rejects.toThrow(/Not authorized/);
  });

  test("HEIJUNKA_IMESSAGE_SEND_LOG records sends instead of sending", async () => {
    const log = join(home.dir, "sent.jsonl");
    await defaultSender({ HEIJUNKA_IMESSAGE_SEND_LOG: log })("◆ hi", "owner@example.com");
    expect(JSON.parse(readFileSync(log, "utf8").trim())).toMatchObject({ chat: "owner@example.com", text: "◆ hi" });
  });
});
