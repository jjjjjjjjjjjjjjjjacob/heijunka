// Process-tree lookups. An MCP server or a hook does not always see the harness session id in
// its env, but its ancestor is the harness process. Heijunka finds that pid and maps it to a session.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type Proc = { pid: number; ppid: number; comm: string };

export function processTable(): Map<number, Proc> {
  const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,comm="], { stdout: "pipe", stderr: "ignore" });
  const table = new Map<number, Proc>();
  for (const line of result.stdout.toString().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    table.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), comm: match[3]!.trim() });
  }
  return table;
}

const KNOWN_HARNESSES = new Set(["claude", "codex", "agy", "opencode", "pi"]);

/** The nearest ancestor whose executable is a known harness. */
export function harnessAncestor(pid: number = process.pid, table: Map<number, Proc> = processTable()): { harness: string; pid: number } | null {
  let current = table.get(pid)?.ppid;
  for (let i = 0; current && current > 1 && i < 32; i++) {
    const proc = table.get(current);
    if (!proc) return null;
    const name = basename(proc.comm);
    if (KNOWN_HARNESSES.has(name)) return { harness: name, pid: proc.pid };
    current = proc.ppid;
  }
  return null;
}

/** True when `ancestor` is a parent, grandparent, and so on, of `pid`. */
export function isAncestor(ancestor: number, pid: number = process.pid, table: Map<number, Proc> = processTable()): boolean {
  let current = table.get(pid)?.ppid;
  for (let i = 0; current && current > 1 && i < 64; i++) {
    if (current === ancestor) return true;
    current = table.get(current)?.ppid;
  }
  return false;
}

/**
 * When the process started, as `TZ=UTC LC_ALL=C ps -o lstart=` prints it (as queues.ts reads it); null
 * when it is gone or ps cannot run. With the pid, it names one process: a reused pid has a later start.
 * A holder and a reaper can run with other TZ and locale values, and the two must print one start the
 * same way.
 */
export function processStarted(pid: number): string | null {
  try {
    const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    return (r.exitCode === 0 && r.stdout.toString().trim()) || null;
  } catch {
    return null;
  }
}

/** Claude Code writes ~/.claude/sessions/<pid>.json with the live session id. */
export function claudeSessionForPid(pid: number, env: Record<string, string | undefined> = process.env): string | null {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "sessions", `${pid}.json`), "utf8")) as { sessionId?: string };
    return parsed.sessionId ?? null;
  } catch {
    return null;
  }
}
