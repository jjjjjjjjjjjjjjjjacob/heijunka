// The process groups of a run, and how a run ends them. A holder starts its command in a process
// group of its own (hold.ts), but a process of the command can start a group of its own: a child
// spawned `detached` calls setsid, as a gate runner does for each gate. A signal to the command's
// group does not reach that group, and once its parent dies, launchd adopts it. On 2026-11-24 a
// stopped gate runner died by the SIGHUP it got, its gates ran on in a removed tree, and one of
// them held the host's test ports for an hour. So a run's groups are the
// command's group and each group that a process of the run started, at any depth, read from the
// process table. A process of the run is one in a group of the run or one whose parent is a process
// of the run. A group stays the run's while any process of it lives, so a process that launchd
// adopted is still found by its group. A group that a process starts is found only while the process
// lives, so a holder looks every LOOK_RUN_MS while its command runs and keeps each group it saw: a
// command that exits first leaves its detached children in groups that no process of the run names.

import { spawnSync } from "node:child_process";

/** After the command's own exit, what it left gets this long before SIGKILL. */
export const KILL_GRACE_MS = 3_000;
/**
 * A stopped or reaped run gets this long before SIGKILL: its processes run their stop handlers,
 * and a gate runner's handler removes its containers and Compose stacks one after another.
 */
export const STOP_GRACE_MS = 30_000;
const LOOK_MS = 100;
/** While a command runs, its holder looks for the groups of the run this often (lookGroups). */
export const LOOK_RUN_MS = 2_000;

type Proc = { pid: number; ppid: number; pgid: number };

/** Signal 0 only asks whether the group still has a process. */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Each process's pid, parent and group. ps takes the same flags on macOS and Linux. */
function processTable(): Proc[] {
  const r = spawnSync("ps", ["-Ao", "pid=,ppid=,pgid="], { encoding: "utf8" });
  return (r.stdout ?? "").split("\n").flatMap((line) => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    return pid && ppid !== undefined && pgid !== undefined && !Number.isNaN(ppid + pgid) ? [{ pid, ppid, pgid }] : [];
  });
}

/** `groups` and each group of a process of the run, to a fixed point. */
function runGroups(groups: Iterable<number>, table: readonly Proc[]): Set<number> {
  const found = new Set(groups);
  const procs = new Set<number>();
  for (let size = -1; procs.size !== size; ) {
    size = procs.size;
    for (const p of table) {
      if (procs.has(p.pid) || !(found.has(p.pgid) || procs.has(p.ppid))) continue;
      procs.add(p.pid);
      found.add(p.pgid);
    }
  }
  return found;
}

/** Add to `groups` each group of the run, and drop each that has no process left. True when `groups` changed. */
export function lookGroups(groups: Set<number>): boolean {
  const before = [...groups].sort().join();
  const live = [...runGroups(groups, processTable())].filter((g) => signalGroup(g, 0));
  groups.clear();
  for (const g of live) groups.add(g);
  return [...groups].sort().join() !== before;
}

/**
 * End the run whose groups are `groups` (the command's, and each that a look kept): signal each group
 * of the run, wait until none has a process, and SIGKILL what is left after `graceMs`. A group still
 * alive KILL_GRACE_MS after SIGINT gets SIGTERM too: a shell's background job ignores SIGINT. Any
 * other signal goes once, so a process's stop handler runs once. Each look reads the process table
 * again, so a group that the run starts during the wait gets the signal too.
 */
export async function endGroup(groups: Iterable<number>, signal: NodeJS.Signals, graceMs = KILL_GRACE_MS): Promise<void> {
  const run = new Set(groups);
  const sent = new Map<number, NodeJS.Signals>();
  /** Find the run's live groups and send `sig` to each that has not had it; false once none is left. */
  const look = (sig: NodeJS.Signals) => {
    lookGroups(run);
    for (const g of run) {
      if (sent.get(g) === sig) continue;
      signalGroup(g, sig);
      sent.set(g, sig);
    }
    return run.size > 0;
  };
  if (!look(signal)) return;
  for (const from = Date.now(); Date.now() - from < graceMs; ) {
    await Bun.sleep(LOOK_MS);
    if (!look(signal === "SIGINT" && Date.now() - from >= KILL_GRACE_MS ? "SIGTERM" : signal)) return;
  }
  for (let i = 0; i < 20 && look("SIGKILL"); i++) await Bun.sleep(50);
}
