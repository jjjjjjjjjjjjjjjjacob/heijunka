// `heijunka watch`: an optional watcher. No resident daemon by default; run it in a terminal, or
// install it as a launchd KeepAlive agent. Every 5 seconds it:
//   - clears locks whose process died;
//   - wakes ephemeral and pinned agents whose unread mail sits undelivered (a failed spawn);
//   - starts queued spawns while concurrency slots are free;
//   - renews the leases of tasks that still run, and deletes expired landing waits;
//   - every minute, re-opens verification for closed tasks whose branch moved;
//   - every minute, removes the trees and refs that commit runs left behind (commit-runs.ts), then
//     deletes expired compute leases: the reaper knows a sent ref by its lease, live or expired.

import { audit } from "../core/audit.ts";
import { selfCommand } from "../core/self.ts";
import { installAgent, jobEnv, removeAgent } from "../launchd/launchd.ts";
import { ensureLinuxLinger, installSystemdService, removeSystemdService } from "../launchd/systemd.ts";
import { openContext } from "../mail/context.ts";
import { drainQueue, launchRunner, performWake } from "../runner/launch.ts";
import type { Db } from "../store/db.ts";
import { getProject, isPidAlive, listInstances, listLocks, listQueue, releaseLock } from "../store/repo.ts";
import { keepTaskLeases, listTasks, recheckVerified } from "../tasks/tasks.ts";
import { pruneGateMarks, pruneLeases, pruneWaits } from "../hosts/leases.ts";
import { notedRepos, reapRuns } from "../hosts/commit-runs.ts";
import { probeSelf, selfHost } from "../hosts/hosts.ts";
import { stepHostGovernor } from "../hosts/autotune.ts";
import { buildHostSample, countAgentProcesses, inspectWarmPool, pruneTelemetry, recordHostSample } from "../hosts/telemetry.ts";
import { loadPolicy } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { join } from "node:path";
import { flagString, parseArgs } from "./args.ts";

type Env = Record<string, string | undefined>;

const STRANDED_AFTER_MS = 10_000;
const RETRY_WINDOW_MS = 10 * 60_000;
const MAX_RETRIES = 3;
export const WATCH_LABEL = "ai.heijunka.watch";

export type WatchState = { retries: Map<string, number[]>; lastReverify: number; lastReap?: number; lastSample?: number; lastPrune?: number };

export type WatchReport = { cleared: string[]; woke: string[]; dequeued: string[]; reverified: string[]; gaveUp: string[]; renewed: string[]; pruned: string[]; reaped: string[] };

export async function watchOnce(db: Db, env: Env, state: WatchState, now = Date.now()): Promise<WatchReport> {
  const report: WatchReport = { cleared: [], woke: [], dequeued: [], reverified: [], gaveUp: [], renewed: [], pruned: [], reaped: [] };
  for (const lock of listLocks(db)) {
    if (isPidAlive(lock.pid)) continue;
    releaseLock(db, lock.instance_id, lock.pid);
    report.cleared.push(lock.instance_id);
  }
  // A dead owner's lock is gone by now, so its task lease does not renew.
  const kept = keepTaskLeases(db, now);
  report.renewed = kept.renewed;
  report.pruned = kept.released;
  pruneWaits(db, now);
  pruneGateMarks(db, now);
  const locked = new Set(listLocks(db).map((l) => l.instance_id));
  const queued = new Set(listQueue(db).map((q) => q.instance_id));
  const stranded = db
    .query<{ recipient_id: string; oldest: number }, [number]>(
      `SELECT d.recipient_id, MIN(m.created_at) AS oldest FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.state = 'unread' AND m.created_at < ?1 GROUP BY d.recipient_id`,
    )
    .all(now - (Number(env.HEIJUNKA_WATCH_STRANDED_MS) || STRANDED_AFTER_MS));
  const instances = new Map(listInstances(db).map((i) => [i.id, i]));
  for (const { recipient_id: id } of stranded) {
    const inst = instances.get(id);
    if (!inst || inst.mode === "adhoc" || locked.has(id) || queued.has(id)) continue;
    // A live chat or bound session reads its mail through hooks.
    if (inst.mode === "pinned" && !inst.pin_handle && inst.pid && isPidAlive(inst.pid)) continue;
    const recent = (state.retries.get(id) ?? []).filter((t) => now - t < RETRY_WINDOW_MS);
    if (recent.length >= MAX_RETRIES) {
      if (recent.length === MAX_RETRIES) report.gaveUp.push(id);
      state.retries.set(id, [...recent, now]);
      continue;
    }
    state.retries.set(id, [...recent, now]);
    launchRunner(id, { env, actor: "watch" });
    report.woke.push(id);
  }
  report.dequeued = drainQueue(db, env);
  if (now - (state.lastReap ?? 0) > 60_000) {
    state.lastReap = now;
    report.reaped = await reapRuns(db, env, notedRepos(env), now);
    report.pruned = [...report.pruned, ...pruneLeases(db, now)];
  }
  if (!env.HEIJUNKA_WATCH_NO_TELEMETRY && now - (state.lastSample ?? 0) >= 30_000) {
    state.lastSample = now;
    try {
      const policy = loadPolicy({ env }).value;
      const me = selfHost(policy, env);
      const probe = await probeSelf(db, env, now, policy.queues);
      const sample = buildHostSample(me.name, probe, probe.leases, now, {
        agentProcs: countAgentProcesses(),
        warmPool: inspectWarmPool(env),
      });
      recordHostSample(db, sample);
      if (policy.runs.governor !== false) {
        stepHostGovernor(db, me.name, me, probe, now, { activePlacedLeases: probe.leases.length });
      }
      if (now - (state.lastPrune ?? 0) >= 3_600_000) {
        state.lastPrune = now;
        pruneTelemetry(db, now);
      }
    } catch {
      // Never abort watch loop if a telemetry sample fails.
    }
  }
  if (now - state.lastReverify > 60_000) {
    state.lastReverify = now;
    for (const task of listTasks(db).filter((t) => t.status === "closed" && t.branch)) {
      const row = task.project_key ? getProject(db, task.project_key) : null;
      if (!row) continue;
      const ctx = openContext({ db, project: { key: row.key, slug: row.slug, root: row.root, dir: `${row.root}/.agents/heijunka` }, env });
      const sent = await recheckVerified(ctx, task);
      if (sent) {
        performWake(sent.wake, { env, actor: "watch" });
        report.reverified.push(task.id);
      }
    }
  }
  if (Object.values(report).some((v) => v.length)) audit("watch", "watch.tick", {}, report);
  return report;
}

/** Install the watch daemon on macOS (launchd) or Linux (systemd --user). */
export async function installWatchDaemon(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<string> {
  const log = join(paths(env).state, "watch.log");
  const spec = { label: WATCH_LABEL, program: [...selfCommand(), "watch"], env: jobEnv(env), keepAlive: true, stdout: log, stderr: log };
  if (platform === "linux") return installSystemdService(spec, env);
  return installAgent(spec, env);
}

/** Uninstall the watch daemon on macOS (launchd) or Linux (systemd --user). */
export async function uninstallWatchDaemon(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform === "linux") return removeSystemdService(WATCH_LABEL, env);
  return removeAgent(WATCH_LABEL, env);
}

export async function watchCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["interval"]);
  if (args.flags.install) {
    const file = await installWatchDaemon(process.env);
    const kind = process.platform === "linux" ? "systemd --user" : "KeepAlive";
    process.stdout.write(`installed ${file} (${kind}). Remove it with heijunka watch --uninstall.\n`);
    if (process.platform === "linux" && !process.env.HEIJUNKA_NO_SYSTEMCTL) {
      const linger = await ensureLinuxLinger(process.env);
      if (linger.status === "enabled") {
        process.stdout.write("enabled systemd user linger so watch stays running after SSH logout.\n");
      } else if (linger.warning) {
        process.stderr.write(`heijunka: warning: ${linger.warning}\n`);
      }
    }
    return 0;
  }
  if (args.flags.uninstall) {
    process.stdout.write((await uninstallWatchDaemon(process.env)) ? "removed the watch agent\n" : "no watch agent installed\n");
    return 0;
  }
  const ctx = openContext({});
  const state: WatchState = { retries: new Map(), lastReverify: 0 };
  const interval = (Number(flagString(args, "interval")) || 5) * 1000;
  for (;;) {
    const report = await watchOnce(ctx.db, process.env, state);
    const parts = Object.entries(report)
      .filter(([, v]) => v.length)
      .map(([k, v]) => `${k}: ${v.join(", ")}`);
    if (parts.length) process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${parts.join("; ")}\n`);
    if (args.flags.once) return 0;
    await Bun.sleep(interval);
  }
}
