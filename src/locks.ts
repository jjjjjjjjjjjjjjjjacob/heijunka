// Per-instance run lock. One runner per instance at a time. The lock row stores the runner pid;
// a lock whose pid is dead is stale, and the next runner replaces it. The lock is released on
// normal exit and on SIGINT, SIGTERM and SIGHUP.

import { audit } from "./core/audit.ts";
import type { Db } from "./store/db.ts";
import { acquireLock, acquireRunSlot, releaseLock, type SlotCaps } from "./store/repo.ts";

export type HeldLock = { instanceId: string; pid: number; release: () => void };

export function takeLock(db: Db, instanceId: string, runId: string | null, pid: number = process.pid): HeldLock | null {
  if (!acquireLock(db, instanceId, pid, runId)) return null;
  return held(db, instanceId, runId, pid);
}

/** Take the instance lock inside the concurrency caps. "full" means heijunka queued the spawn. */
export function takeRunSlot(
  db: Db,
  instanceId: string,
  harness: string,
  runId: string | null,
  caps: SlotCaps,
  pid: number = process.pid,
): HeldLock | "held" | "full" {
  const result = acquireRunSlot(db, instanceId, harness, pid, runId, caps);
  if (result !== "ok") {
    if (result === "full") audit(`runner:${pid}`, "spawn.queued", { instance: instanceId, run: runId }, { caps });
    return result;
  }
  return held(db, instanceId, runId, pid);
}

function held(db: Db, instanceId: string, runId: string | null, pid: number): HeldLock {
  audit(`runner:${pid}`, "lock.acquire", { instance: instanceId, run: runId });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      releaseLock(db, instanceId, pid);
      audit(`runner:${pid}`, "lock.release", { instance: instanceId, run: runId });
    } catch {
      // The db may already be closed during shutdown. The stale-pid rule covers it.
    }
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  const handlers: [NodeJS.Signals, () => void][] = (["SIGINT", "SIGTERM", "SIGHUP"] as NodeJS.Signals[]).map((signal) => [
    signal,
    () => {
      release();
      process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
    },
  ]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  process.once("exit", release);
  return { instanceId, pid, release };
}
