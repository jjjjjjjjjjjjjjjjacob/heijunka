// Work queues on a host. A project's own tool can make its heavy runs wait in line for something
// only one run on a machine may use at a time (a repo's pinned test ports, a device). Such a tool
// keeps one ticket file per run in a directory: a JSON object that names the run's `pid` and,
// optionally, its process's start time (`started`, as `TZ=UTC LC_ALL=C ps -o lstart=` prints it),
// its `state` ("waiting" or "holding") and the heijunka lease it runs under (`lease`, the
// `<id>@<host>` that `heijunka lease hold` gives its command as HEIJUNKA_LEASE). A waiting run renews
// its file's mtime at each poll. Policy `queues` lists those directories, and each host reads its
// own. A ticket counts while its process lives: not when it is gone, when its pid now names a
// process that started at another time, when it waits and has not renewed for HUNG_MS, or when it
// waits and is stopped (the runs behind it go ahead). A stopped holder counts: it keeps the resource,
// so every waiter waits for it. Heavy admission counts the queued runs that no live heavy lease
// covers as heavy leases, and placement sends work that waits in a queue to the host with the least
// heavy work (admission.ts, hosts.ts).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../core/config.ts";
import type { Policy } from "../core/schema.ts";
import { isPidAlive } from "../store/repo.ts";
import type { QueueReading } from "./admission.ts";

/** A waiting ticket not renewed for this long is hung. */
export const HUNG_MS = 5 * 60_000;

type Ticket = { pid: number; started?: string; state?: "waiting" | "holding"; renewed: number; lease?: string };

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The tickets of live pids in a directory; [] when it does not exist yet (0 waiters); null when unreadable or not a directory. */
function tickets(dir: string): Ticket[] | null {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return null;
  }
  return files.flatMap((file) => {
    try {
      const path = join(dir, file);
      const t = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (typeof t.pid !== "number" || !isPidAlive(t.pid)) return [];
      const state = t.state === "waiting" || t.state === "holding" ? t.state : undefined;
      return [{ pid: t.pid, started: text(t.started), state, renewed: statSync(path).mtimeMs, lease: text(t.lease) }];
    } catch {
      // A ticket that its owner removed under the read, or not a ticket.
      return [];
    }
  });
}

/** `ps -o pid=,stat=,lstart=` output: each pid's state and start time. */
export function parseProcessStarts(text: string): Map<number, { stat: string; started: string }> {
  const rows = new Map<number, { stat: string; started: string }>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.set(Number(m[1]), { stat: m[2]!, started: m[3]! });
  }
  return rows;
}

/** ps for these pids; ps exits 1 when none of them lives. Null when ps cannot run. */
function processStarts(pids: number[], env: Record<string, string | undefined>) {
  if (!pids.length) return new Map<number, { stat: string; started: string }>();
  try {
    const r = Bun.spawnSync(["ps", "-o", "pid=,stat=,lstart=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore", env: { ...process.env, ...env, TZ: "UTC", LC_ALL: "C" } });
    return r.exitCode === 0 || r.exitCode === 1 ? parseProcessStarts(r.stdout.toString()) : null;
  } catch {
    return null;
  }
}

/**
 * The host's queued runs per queue, with the lease id each counted ticket names. Null when a queue's
 * directory cannot be read or does not exist: the host's queues are then unknown.
 */
export function readQueues(queues: Policy["queues"], env: Record<string, string | undefined> = process.env, now = Date.now()): QueueReading[] | null {
  const found = queues.map((q) => ({ name: q.name, tickets: tickets(expandHome(q.dir)) }));
  if (found.some((q) => q.tickets === null)) return null;
  const read = found as { name: string; tickets: Ticket[] }[];
  // Without ps, a live pid is all there is to go on.
  const procs = processStarts([...new Set(read.flatMap((q) => q.tickets.map((t) => t.pid)))], env);
  const counts = (t: Ticket) => {
    if (t.state === "waiting" && now - t.renewed > HUNG_MS) return false;
    if (!procs) return true;
    const p = procs.get(t.pid);
    // Z is a zombie, T a stopped process; Linux prints a traced stop as t.
    const stoppedWaiter = /^[Tt]/.test(p?.stat ?? "") && t.state !== "holding";
    return !!p && !/^Z/.test(p.stat) && !stoppedWaiter && (!t.started || t.started === p.started);
  };
  return read.map((q) => {
    const counted = q.tickets.filter(counts);
    return { name: q.name, queued: counted.length, lease_ids: counted.flatMap((t) => (t.lease ? [t.lease.split("@")[0]!] : [])) };
  });
}
