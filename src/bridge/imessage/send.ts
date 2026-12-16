// Send iMessages through Messages.app with AppleScript.
//
// The text and the recipient go to osascript as argv. They are never put into the script source,
// so a text with quotes or AppleScript cannot change what the script does. The script comes in on
// stdin (`osascript - <args>`): osascript then stops option parsing, and a text that starts with
// "-" stays an argument.
//
// HEIJUNKA_IMESSAGE_SEND_LOG writes each send to a JSONL file instead (tests and dry runs).

import { appendFileSync } from "node:fs";
import { run } from "../../adapters/exec.ts";

type Env = Record<string, string | undefined>;

/** Long texts are split into parts of at most this many characters. */
export const MAX_PART = 1500;

/** argv: 1 text, 2 recipient (a handle or a chat id), 3 "chat" or "participant". */
export const SEND_SCRIPT = `on run argv
  set theText to item 1 of argv
  set theTarget to item 2 of argv
  tell application "Messages"
    if (item 3 of argv) is "chat" then
      send theText to chat id theTarget
    else
      send theText to participant theTarget of (1st account whose service type = iMessage)
    end if
  end tell
end run
`;

/** Sends one text to the configured chat. Throws when the send fails. */
export type Sender = (text: string, chat: string) => Promise<void>;

export type SendTarget = { mode: "chat" | "participant"; id: string };

/**
 * A group chat's identifier is chat<digits>; Messages addresses it by its chat id
 * (iMessage;+;chat<digits>). A full chat id passes through. Anything else is a handle.
 */
export function sendTarget(chat: string): SendTarget {
  if (chat.includes(";")) return { mode: "chat", id: chat };
  if (/^chat\d+$/i.test(chat)) return { mode: "chat", id: `iMessage;+;${chat}` };
  return { mode: "participant", id: chat };
}

export function osascriptArgv(text: string, chat: string): string[] {
  const target = sendTarget(chat);
  return ["osascript", "-", text, target.id, target.mode];
}

/** Split a text into parts of at most `max` characters. Prefer a break at a newline, then at a space. */
export function splitText(text: string, max = MAX_PART): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  let start = 0;
  while (chars.length - start > max) {
    let end = start + max;
    const window = chars.slice(start, end).join("");
    const newline = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    // Break only in the second half of the window, so a part never gets too short.
    const cut = newline > max / 2 ? newline : space > max / 2 ? space : -1;
    if (cut > 0) end = start + Array.from(window.slice(0, cut)).length + 1;
    parts.push(chars.slice(start, end).join("").trimEnd());
    start = end;
  }
  parts.push(chars.slice(start).join(""));
  return parts.filter((p, i) => p.length > 0 || i === 0);
}

/** The texts to send for one body: each part starts with the marker; more than one part gets "(i/n)". */
export function formatParts(body: string, marker: string, max = MAX_PART): string[] {
  const room = max - Array.from(marker).length - 8;
  const parts = splitText(body.trim(), Math.max(room, 100));
  if (parts.length === 1) return [`${marker}${parts[0]}`];
  return parts.map((p, i) => `${marker}(${i + 1}/${parts.length}) ${p}`);
}

export function osascriptSender(exec: typeof run = run): Sender {
  return async (text, chat) => {
    const [cmd, ...args] = osascriptArgv(text, chat);
    const r = await exec([cmd!, ...args], { input: SEND_SCRIPT, timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`osascript failed (${r.code ?? "no exit code"}): ${(r.stderr || r.stdout).trim()}`);
  };
}

function logSender(file: string): Sender {
  return async (text, chat) => {
    appendFileSync(file, `${JSON.stringify({ chat, text, at: Date.now() })}\n`);
  };
}

export function defaultSender(env: Env = process.env): Sender {
  return env.HEIJUNKA_IMESSAGE_SEND_LOG ? logSender(env.HEIJUNKA_IMESSAGE_SEND_LOG) : osascriptSender();
}
