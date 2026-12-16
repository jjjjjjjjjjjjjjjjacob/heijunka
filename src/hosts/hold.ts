// Hold a lease while one command runs, on the machine whose hub holds the lease. The command runs
// in its own process group. The holder renews the lease while the command runs, and removes the
// tree and releases the lease only after every process group of the run is gone (groups.ts: a
// group that the command starts is the run's too), so a lease never ends before its work. The
// holder is always a child of `heijunka run` (here, or at the far end of ssh) with a pipe on its
// stdin: when the pipe ends because the caller died or stopped, it stops the groups the same way a
// signal does.
// With `keep`, the command runs under a lease that something else holds (a task's or a unit's):
// the holder renews it while the command runs and leaves it live after. With `commit`, `dir` is the
// repository: the command runs in a clean tree of that commit, which the holder removes before the
// lease ends (commit-runs.ts). Before it makes the tree, it notes the run in its hub and removes what
// earlier runs of the repository left behind. A tree with a bun.lock gets its dependencies
// (bun install --frozen-lockfile) before the command, in a process group that a stop ends. The
// command sees its lease as HEIJUNKA_LEASE, so a `heijunka run` inside it runs under the same lease
// instead of waiting for a second one, and a work-queue ticket it writes can name the lease that
// covers it (queues.ts). With `gate`, the command is a full gate: a lease taken for other work is
// marked a gate before the command starts (markGate), and the mark clears when the hold ends; the
// command sees the lease as HEIJUNKA_GATE (and this hold's pid as HEIJUNKA_GATE_HOLDER) too, so a
// gate it nests, at any depth, runs under the same mark.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { which } from "../adapters/exec.ts";
import { processStarted } from "../core/procs.ts";
import type { Db } from "../store/db.ts";
import {
  acquirePoolSlot,
  addRunTree,
  clearDepsHash,
  computeLockfileState,
  forgetRun,
  isDepsWarm,
  noteRun,
  type PoolSlot,
  preparePoolTree,
  reapRuns,
  releasePoolSlot,
  removeRunRef,
  removeRunTree,
  runTree,
  writeDepsHash,
} from "./commit-runs.ts";
import { waitDelay } from "./access.ts";
import { normalizeCommandKey, recordRunMetric, sampleProcessGroup } from "./telemetry.ts";
import { gateCauses } from "./admission.ts";
import { endGroup, KILL_GRACE_MS, LOOK_RUN_MS, lookGroups, STOP_GRACE_MS } from "./groups.ts";
import { clearGateHolder, clearGateMark, getLease, markGate, releaseLease, renewGateMark, renewLease } from "./leases.ts";
import { describeCause } from "./refusals.ts";

/** A held lease stays live this long past the last heartbeat; a dead holder's lease expires then. */
export const HOLD_RENEW_MS = 10 * 60_000;
const HOLD_BEAT_MS = 60_000;
/**
 * A hold writes this to stderr before it starts the command: from then on, it owns the lease. A hold
 * of a commit names the commit and its tree after it (holdMark), so `heijunka run` can tell a holder
 * that runs commits from an older one that would run the command in `dir` itself.
 */
export const HOLD_MARK = "heijunka: holding lease";

/**
 * EX_UNAVAILABLE: heijunka could not start the command, and nothing of it ran. The host does not
 * answer, the lease is not live there, the commit did not reach it, its tree could not be made, or
 * its heijunka is too old. None of these is the command's fault, so a caller can try again later.
 * A commit run whose tree was removed while its command ran also ends with it: the command ran, but
 * not on the commit.
 */
export const EXIT_NOT_STARTED = 69;

/** EX_TEMPFAIL: no room for the work now (no host, or no gate on the lease's host); try later. */
export const EXIT_NO_ROOM = 75;

/** A hold asked for a gate says `gate` after the lease, so an older holder, which ignores --gate, shows. */
export const holdMark = (leaseId: string, commit?: { sha: string; tree: string }, gate = false) =>
  `${HOLD_MARK} ${leaseId}${gate ? " gate" : ""}${commit ? ` commit ${commit.sha} tree ${commit.tree}` : ""}`;

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type StopSignal = (typeof STOP_SIGNALS)[number];

export type HoldOptions = {
  db: Db;
  leaseId: string;
  dir: string;
  command: string[];
  actor: string;
  /** Run under a lease that another holder owns: renew it, never release it. */
  keep: boolean;
  /**
   * Run in a clean tree of this commit of the repository at `dir`; `run` names the tree and the ref;
   * `subdir`: the command starts there in the tree.
   */
  commit?: { sha: string; run: string; subdir?: string };
  /**
   * The command is a full gate: before it starts, mark the lease a gate (markGate), waiting up to
   * `waitMs` while another gate or a landing holds this host; exit EXIT_NO_ROOM when the wait ends.
   */
  gate?: { waitMs: number };
  /** Warm worktree pool size for commit runs (0 = ephemeral tree per run). */
  warmPool?: number;
  /** Locates this hub's notes of commit runs (HEIJUNKA_HOME and the like). */
  env?: Record<string, string | undefined>;
};

const say = (text: string) => {
  try {
    process.stderr.write(`${text}\n`);
  } catch {
    // The channel can be gone; the hold still cleans up.
  }
};

const exitFor = (signal: NodeJS.Signals) => 128 + (constants.signals[signal] ?? 0);

/**
 * The shell that holds the command at a gate: it reads one line from its stdin, a pipe that only the
 * holder holds, then becomes the command (exec keeps the pid, so the group stays the command's), with
 * stdin from /dev/null. When the pipe ends with no line, the shell exits and the command never runs.
 */
const GATE = 'read -r _ || exit 125; exec "$@" </dev/null';

/**
 * Start the command in its own process group, held at the gate until `ready(group)` returns. So what
 * `ready` records about the group (the run's note) is written before any of the command runs, and a
 * holder killed before that leaves no command running. A `ready` that throws keeps the gate shut.
 */
export function spawnGated(command: string[], o: { cwd: string; env: Record<string, string | undefined> }, ready: (group: number) => void): ChildProcess {
  const child = spawn("/bin/sh", ["-c", GATE, "heijunka-hold", ...command], { cwd: o.cwd, env: o.env, stdio: ["pipe", "inherit", "inherit"], detached: true });
  let open = false;
  try {
    if (child.pid) {
      ready(child.pid);
      open = true;
    }
  } finally {
    child.stdin!.end(open ? "\n" : undefined);
  }
  return child;
}

/** A program that exists: a path from `cwd`, on PATH, or in standard user bin dirs. */
const found = (bin: string, cwd: string) =>
  bin.includes("/") ? existsSync(resolve(cwd, bin)) : Bun.which(bin, { PATH: process.env.PATH ?? "", cwd }) !== null || which(bin) !== null;

/** After the install exits, its output gets this long to drain. */
const INSTALL_DRAIN_MS = 500;
/** On a failed install, this many of its last lines are shown. */
const INSTALL_TAIL_LINES = 20;

/**
 * Install the commit's dependencies in its tree, in a process group of its own (`started`
 * gets it, so a stop ends it). Its output goes to the holder's stderr only when it fails: the
 * command's stdout stays the command's. Returns its exit code (128 + n for a stop by signal n) when
 * the install exits, even while a process it left behind still holds its output.
 */
async function installDeps(tree: string, installer: readonly string[], started: (group: number) => void): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    let output = "";
    const child = spawn(installer[0]!, installer.slice(1), { cwd: tree, env: { ...process.env, PWD: tree }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    if (child.pid) started(child.pid);
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.once("error", (error) => done({ code: 126, output: error.message }));
    // Output can still arrive after exit, so close gets a short wait; a process left behind can hold it open.
    child.once("exit", (code, signal) => {
      const end = () => done({ code: code ?? exitFor(signal ?? "SIGTERM"), output });
      child.once("close", end);
      setTimeout(end, INSTALL_DRAIN_MS);
    });
  });
}

/**
 * One heartbeat of a hold: the lease stays live HOLD_RENEW_MS past it, and so does the gate mark
 * that the hold set (`mark`, the mark's last `gate_until`), so a gate that runs for hours keeps its
 * mark and a dead holder's mark lapses. Returns the mark's new `gate_until`, or null when the hold has
 * no mark (any more).
 */
export function holdBeat(db: Db, leaseId: string, mark: number | null, now = Date.now()): number | null {
  renewLease(db, leaseId, now + HOLD_RENEW_MS, now);
  return mark !== null && renewGateMark(db, leaseId, mark, now + HOLD_RENEW_MS, now) ? now + HOLD_RENEW_MS : null;
}

/** Run the command under the lease; returns its exit code (128 + n for a stop by signal n). */
export async function holdLease(o: HoldOptions): Promise<number> {
  const lease = getLease(o.db, o.leaseId);
  if (!lease || lease.expires_at <= Date.now()) {
    say(`heijunka: lease ${o.leaseId} is not live on this machine (unknown, expired or released). Nothing ran.`);
    return EXIT_NOT_STARTED;
  }
  let stopped: StopSignal | null = null;
  // The groups of the running step (the install, then the command): its own group, and each group of
  // the run that a look found (groups.ts). A look every LOOK_RUN_MS keeps a group that a process of
  // the run started, also after that process exits.
  const groups = new Set<number>();
  // The end of the running step's groups. A stop starts it, and each later end of the same step waits
  // for that one, so nothing after it runs while the run's processes still do.
  let ending: Promise<void> | null = null;
  const end = (signal: NodeJS.Signals, graceMs: number) => (groups.size ? (ending ??= endGroup(groups, signal, graceMs)) : Promise.resolve());
  const stop = (signal: StopSignal) => {
    if (stopped) return;
    stopped = signal;
    if (groups.size) void end(signal, STOP_GRACE_MS);
  };
  const onSignal = STOP_SIGNALS.map((signal) => [signal, () => stop(signal)] as const);
  for (const [signal, handler] of onSignal) process.on(signal, handler);
  const onEnd = () => stop("SIGHUP");
  // The `gate_until` of the mark this hold set: the beat keeps the mark, and the end clears it.
  let marked: number | null = null;
  const env = o.env ?? process.env;
  // HEIJUNKA_HOLD_BEAT_MS shortens the beat for tests.
  const beat = setInterval(() => {
    const kept = holdBeat(o.db, o.leaseId, marked);
    // A beat that came too late (the hold stalled past HOLD_RENEW_MS), or a lease that ended under the gate.
    if (marked !== null && kept === null) say(`heijunka: lease ${o.leaseId} lost its gate mark (it lapsed, or the lease ended); the gate runs on, but this host no longer counts it, so another gate can start here.`);
    marked = kept;
  }, Number(env.HEIJUNKA_HOLD_BEAT_MS) || HOLD_BEAT_MS);
  let tree: string | null = null;
  let poolSlot: PoolSlot | null = null;
  let cwd = o.dir;
  // Only an ephemeral tree this hold made is removed: a warm pool slot stays warm for the next run.
  let made = false;
  let noted = false;
  let warmHit = false;
  let installMs = 0;
  // Each group's leader start, read once, for the note.
  const starts = new Map<number, string | undefined>();
  /** Note the run's groups, so a reaper can end them when this holder dies. */
  const noteGroups = () => {
    if (!noted || !o.commit) return;
    for (const g of groups) if (!starts.has(g)) starts.set(g, processStarted(g) ?? undefined);
    noteRun(env, o.commit.run, { repo: o.dir, holder: process.pid, groups: [...groups].map((group) => ({ group, started: starts.get(group) })) });
  };
  /** A step's own group replaces the last step's groups. A note that throws keeps the step from running. */
  const begin = (group: number) => {
    groups.clear();
    starts.clear();
    groups.add(group);
    noteGroups();
  };
  const look = setInterval(() => {
    if (groups.size && !ending && lookGroups(groups)) noteGroups();
  }, LOOK_RUN_MS);
  try {
    holdBeat(o.db, o.leaseId, null);
    if (o.commit) {
      try {
        const maxSlots = o.warmPool ?? 0;
        if (maxSlots > 0) poolSlot = acquirePoolSlot(env, o.dir, maxSlots);
        tree = poolSlot ? poolSlot.tree : runTree(env, o.commit.run);
      } catch (error) {
        say(`heijunka: cannot make a clean tree of ${o.commit.sha.slice(0, 12)} from ${o.dir}: ${(error as Error).message}`);
        return EXIT_NOT_STARTED;
      }
      cwd = join(tree, o.commit.subdir ?? "");
    }
    say(holdMark(o.leaseId, tree && o.commit ? { sha: o.commit.sha, tree } : undefined, Boolean(o.gate)));
    if (!existsSync(o.dir)) {
      say(`heijunka: cannot run ${o.command[0]}: ${o.dir} does not exist on this machine.`);
      return EXIT_NOT_STARTED;
    }
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.resume();
    if (o.gate) {
      const deadline = Date.now() + o.gate.waitMs;
      const self = { pid: process.pid, started: processStarted(process.pid) };
      for (let attempt = 0; ; attempt++) {
        const now = Date.now();
        const until = now + HOLD_RENEW_MS;
        // The lease names this hold as its gate's: a gate nested in the command proves it runs inside it (nestedGate).
        const mark = markGate(o.db, o.leaseId, until, (leases, waits) => gateCauses(leases, waits, now), now, self);
        if (!mark) {
          say(`heijunka: lease ${o.leaseId} is not live on this machine (expired or released). Nothing ran.`);
          return EXIT_NOT_STARTED;
        }
        if (mark.ok) {
          marked = mark.marked ? until : null;
          break;
        }
        const step = waitDelay(attempt, env);
        const why = mark.causes.map(describeCause).join("; ");
        if (now + step > deadline) {
          say(`heijunka: no room for a full gate under lease ${o.leaseId}: ${why}. Nothing ran; give --wait to wait for it.`);
          return EXIT_NO_ROOM;
        }
        if (attempt === 0) say(`heijunka: a full gate under lease ${o.leaseId} waits up to ${Math.round(o.gate.waitMs / 60_000)} min: ${why}.`);
        for (const untilSleep = Date.now() + step; Date.now() < untilSleep && !stopped; ) await Bun.sleep(Math.min(250, step));
        if (stopped) return exitFor(stopped);
      }
    }
    if (tree && o.commit) {
      noteRun(env, o.commit.run, { repo: o.dir, holder: process.pid });
      noted = true;
      const reaped = await reapRuns(o.db, env, [o.dir]);
      if (reaped.length) say(`heijunka: removed what ${reaped.length} earlier commit run(s) of ${o.dir} left: ${reaped.join(", ")}`);
      const failed = poolSlot ? await preparePoolTree(o.dir, o.commit.sha, tree) : await addRunTree(o.dir, o.commit.sha, tree);
      if (failed) {
        say(`heijunka: cannot make a clean tree of ${o.commit.sha.slice(0, 12)} from ${o.dir}: ${failed}`);
        return EXIT_NOT_STARTED;
      }
      made = !poolSlot;
      if (!existsSync(cwd)) {
        say(`heijunka: cannot run ${o.command[0]}: ${o.commit.subdir} is not a directory in ${o.commit.sha.slice(0, 12)}.`);
        return 1;
      }
      // Dependencies: in a warm pool slot whose lockfile hash matches and node_modules is intact,
      // skip installation completely. Otherwise install from the commit's lockfile and record hash.
      const lockState = stopped ? null : computeLockfileState(tree);
      if (lockState) {
        if (poolSlot && isDepsWarm(tree, lockState.hash)) {
          warmHit = true;
          say(`heijunka: warm pool slot-${poolSlot.slot} deps up to date (${lockState.lockfile}, skipped install)`);
        } else if (!poolSlot && existsSync(join(tree, "node_modules"))) {
          // Clean tree already had committed node_modules; leave as-is.
        } else if (!found(lockState.installer[0]!, tree)) {
          say(`heijunka: the clean tree has ${lockState.lockfile}, but ${lockState.installer[0]} is not on PATH here; ${o.command[0]} runs without its dependencies.`);
        } else {
          // Clear any prior deps hash BEFORE mutating node_modules so a killed, interrupted, or
          // failed install can never leave a stale hash matching an earlier commit's lockfile.
          clearDepsHash(tree);
          const from = Date.now();
          const installed = await installDeps(tree, lockState.installer, begin);
          installMs = Date.now() - from;
          await end(stopped ?? "SIGTERM", KILL_GRACE_MS);
          groups.clear();
          ending = null;
          if (stopped) return exitFor(stopped);
          if (installed.code !== 0) {
            const tail = installed.output.trimEnd().split("\n").slice(-INSTALL_TAIL_LINES).join("\n");
            if (tail) say(tail);
            say(`heijunka: ${lockState.installer.join(" ")} failed in the clean tree (exit ${installed.code}); ${o.command[0]} did not run.`);
            return installed.code;
          }
          if (poolSlot) writeDepsHash(tree, lockState.hash);
          say(`heijunka: installed the dependencies of ${lockState.lockfile} (${lockState.installer.join(" ")}, ${(installMs / 1000).toFixed(1)} s)`);
        }
      }
    }
    if (stopped) return exitFor(stopped);
    if (!found(o.command[0]!, cwd)) {
      say(`heijunka: cannot run ${o.command[0]} in ${cwd}: command not found`);
      return 127;
    }
    const execStart = Date.now();
    let peakRssMb: number | null = null;
    let peakCpuPct: number | null = null;
    let childPgid: number | null = null;
    const sampleResources = () => {
      if (!childPgid) return;
      const reading = sampleProcessGroup(childPgid);
      if (!reading) return;
      if (peakRssMb === null || reading.rssMb > peakRssMb) peakRssMb = reading.rssMb;
      if (peakCpuPct === null || reading.cpuPct > peakCpuPct) peakCpuPct = reading.cpuPct;
    };
    const resSampler = setInterval(sampleResources, 2000);
    resSampler.unref?.();
    const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { error: Error }>((done) => {
      // PWD keeps the path as given (the shell's pwd prints it, as after a cd).
      const ref = `${lease.id}@${lease.host}`;
      // HEIJUNKA_GATE_HOLDER: a nested run checks that it names the hold the lease stores, and that this
      // hold is its ancestor (nestedGate), so a caller that sets the two itself still waits for the host's gate.
      // Strip SSH_CLIENT / SSH_CONNECTION / SSH_TTY so Debian/Ubuntu bash (compiled with SSH_SOURCE_BASHRC)
      // does not re-source ~/.bashrc inside non-interactive `bash -c` child processes and clobber custom PATHs.
      const gateEnv = o.gate ? { HEIJUNKA_GATE: ref, HEIJUNKA_GATE_HOLDER: String(process.pid) } : {};
      const childEnv: NodeJS.ProcessEnv = { ...process.env, PWD: cwd, HEIJUNKA_LEASE: ref, ...gateEnv };
      delete childEnv.SSH_CLIENT;
      delete childEnv.SSH_CONNECTION;
      delete childEnv.SSH_TTY;
      const child = spawnGated(o.command, { cwd, env: childEnv }, (pid) => {
        childPgid = pid;
        begin(pid);
        sampleResources();
      });
      child.once("error", (error) => done({ error }));
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    clearInterval(resSampler);
    const execMs = Date.now() - execStart;
    if ("error" in ended) {
      say(`heijunka: cannot run ${o.command[0]} in ${cwd}: ${ended.error.message}`);
      return 126;
    }
    // The leader is gone; end what it left in the run's groups before the tree and the lease go.
    await end(stopped ?? "SIGTERM", KILL_GRACE_MS);
    if (stopped) return exitFor(stopped);
    // A tree that lost its .git while the command ran was purged under it (a cleaner, another hub's
    // reaper): its result says nothing about the commit, so the run reads as not started, not failed.
    if (tree && !existsSync(join(tree, ".git"))) {
      say(`heijunka: the clean tree ${tree} was removed while ${o.command[0]} ran; its result is not the commit's. Run it again.`);
      return EXIT_NOT_STARTED;
    }
    const exitCode = ended.code ?? exitFor(ended.signal ?? "SIGTERM");
    try {
      recordRunMetric(o.db, {
        ts: Date.now(),
        host: lease.host,
        cmd_key: normalizeCommandKey(o.command),
        cmd: o.command.join(" ").slice(0, 500),
        requested_kind: env.HEIJUNKA_METRIC_REQ_KIND || lease.kind,
        effective_kind: lease.kind,
        label: lease.label,
        wait_ms: Number(env.HEIJUNKA_METRIC_WAIT_MS) || 0,
        install_ms: installMs,
        exec_ms: execMs,
        peak_rss_mb: peakRssMb,
        peak_cpu_pct: peakCpuPct,
        exit_code: exitCode,
        warm_hit: warmHit ? 1 : 0,
        auto_tuned_reason: env.HEIJUNKA_METRIC_AUTO_TUNED || null,
      });
    } catch {
      // Never fail a command because metric recording could not write.
    }
    return exitCode;
  } finally {
    process.stdin.off("end", onEnd);
    process.stdin.off("close", onEnd);
    process.stdin.pause();
    // The stop handlers stay until the tree is gone: a stop now must not cut the cleanup short. A
    // cleanup step that fails (the reaper finishes it later) never keeps the lease.
    try {
      if (tree && made) await removeRunTree(o.dir, tree);
      if (poolSlot) releasePoolSlot(poolSlot);
      if (o.commit) await removeRunRef(o.dir, o.commit.run);
      if (noted && o.commit) forgetRun(env, o.commit.run);
    } finally {
      clearInterval(beat);
      clearInterval(look);
      for (const [signal, handler] of onSignal) process.off(signal, handler);
      if (marked !== null) clearGateMark(o.db, o.leaseId, marked);
      if (o.gate) clearGateHolder(o.db, o.leaseId, process.pid);
      if (!o.keep) releaseLease(o.db, o.leaseId, o.actor);
    }
  }
}
