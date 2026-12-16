// Readings that macOS and Linux share: the process list and running Android emulators.

import type { ProcessUse } from "../admission.ts";

export type Env = Record<string, string | undefined>;

export const TOP_PROCESSES = 5;

export function spawnText(argv: string[], env: Env = process.env, timeoutMs = 4_000): string | null {
  try {
    const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore", env: { ...process.env, ...env }, timeout: timeoutMs });
    return r.exitCode === 0 ? r.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** `ps -Ao pid=,pcpu=,rss=,comm=` output (rss in KiB), heaviest CPU first. */
export function parsePs(text: string, limit = TOP_PROCESSES): ProcessUse[] {
  const rows: ProcessUse[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const command = m[4]!.split("/").at(-1)!;
    rows.push({ pid: Number(m[1]), cpu: Number(m[2]), rss: Number(m[3]) * 1024, command });
  }
  return rows.sort((a, b) => b.cpu - a.cpu || b.rss - a.rss).slice(0, limit);
}

export function topProcesses(env: Env = process.env): ProcessUse[] {
  const text = spawnText(["ps", "-Ao", "pid=,pcpu=,rss=,comm="], env);
  return text ? parsePs(text) : [];
}

/** `ps -Ao args=` output: each running Android emulator's AVD, as "android:<avd>". */
export function parseEmulators(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split("\n")) {
    const m = /\bqemu-system-\S*.*?\s-avd\s+(\S+)/.exec(line);
    if (m) names.push(`android:${m[1]}`);
  }
  return names;
}

export function androidEmulators(env: Env = process.env): string[] {
  const text = spawnText(["ps", "-Ao", "args="], env);
  return text ? parseEmulators(text) : [];
}
