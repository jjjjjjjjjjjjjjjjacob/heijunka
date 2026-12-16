// Start a runner for an instance as a detached background process. The sender returns at once;
// the runner takes the instance lock, so a second launch for the same instance exits quietly.

import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { audit } from "../core/audit.ts";
import { ulid } from "../core/ids.ts";
import { paths } from "../core/paths.ts";
import { selfCommand } from "../core/self.ts";
import type { WakeOutcome } from "../mail/mail.ts";
import type { Db } from "../store/db.ts";
import { countUnread, dequeue, getLock, isPidAlive, listQueue } from "../store/repo.ts";

type Env = Record<string, string | undefined>;

export function launchRunner(instanceId: string, options: { env?: Env; actor?: string } = {}): { runId: string; pid: number | undefined } {
  const env = options.env ?? process.env;
  const runId = ulid();
  const dir = paths(env).run(runId);
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "runner.log"), "a");
  const [cmd, ...args] = selfCommand("__run", instanceId, "--run", runId);
  const child = spawn(cmd!, args, {
    detached: true,
    stdio: ["ignore", log, log],
    env: env as NodeJS.ProcessEnv,
  });
  child.unref();
  audit(options.actor ?? "heijunka", "runner.launch", { instance: instanceId, run: runId }, { pid: child.pid });
  return { runId, pid: child.pid };
}

/** Act on a send's wake decision. Returns a short status line for the sender. */
export function performWake(wake: WakeOutcome, options: { env?: Env; actor?: string; noWake?: boolean } = {}): string {
  if (wake.action === "spawn") {
    if (options.noWake) return "queued (wake skipped)";
    const { runId } = launchRunner(wake.instanceId, options);
    return `woke ${wake.instanceId} (run ${runId})`;
  }
  return `${wake.action}: ${wake.reason}`;
}

/**
 * Start queued spawns while slots are free. Each started runner checks the caps again, so an
 * over-eager drain only re-queues. Called when a run ends, by `heijunka watch`, and on each send.
 */
export function drainQueue(db: Db, env: Env = process.env, max = 6): string[] {
  const started: string[] = [];
  for (const entry of listQueue(db).slice(0, max)) {
    const lock = getLock(db, entry.instance_id);
    if (lock && isPidAlive(lock.pid)) {
      dequeue(db, entry.instance_id);
      continue;
    }
    if (countUnread(db, entry.instance_id) === 0) {
      dequeue(db, entry.instance_id);
      continue;
    }
    dequeue(db, entry.instance_id);
    launchRunner(entry.instance_id, { env, actor: "queue" });
    started.push(entry.instance_id);
  }
  return started;
}
