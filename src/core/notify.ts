// macOS notifications for questions and escalations. Fire and forget: a notification must never
// block or fail a send. HEIJUNKA_NOTIFY_LOG redirects notifications to a file (tests, headless runs).

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

type Env = Record<string, string | undefined>;

function escapeAppleScript(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\s+/g, " ").slice(0, 240);
}

export function notifyMac(title: string, body: string, subtitle = "", env: Env = process.env): boolean {
  try {
    if (env.HEIJUNKA_NOTIFY_LOG) {
      appendFileSync(env.HEIJUNKA_NOTIFY_LOG, `${JSON.stringify({ title, subtitle, body })}\n`);
      return true;
    }
    if (process.platform !== "darwin" || env.HEIJUNKA_NO_NOTIFY) return false;
    const script = `display notification "${escapeAppleScript(body)}" with title "${escapeAppleScript(title)}"${subtitle ? ` subtitle "${escapeAppleScript(subtitle)}"` : ""}`;
    const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
