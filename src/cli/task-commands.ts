// `heijunka task ls|show|start|complete|fail`, `heijunka verify`, `heijunka worktree ls|prune`, and the
// contract form of `heijunka send --task`.

import { openContext } from "../mail/context.ts";
import { registerSelf } from "../mail/mail.ts";
import { performWake } from "../runner/launch.ts";
import { removeWorktree } from "../isolation/isolation.ts";
import { programsForTask } from "../programs/store.ts";
import { formatTask, formatTasks } from "../tasks/format.ts";
import {
  completeTask,
  type Evidence,
  EVIDENCE_KINDS,
  failTask,
  getTask,
  listTasks,
  parseEvidenceKinds,
  recheckVerified,
  recordVerdict,
  startTask,
  TaskError,
  type TaskRow,
} from "../tasks/tasks.ts";
import { placeTask } from "../tasks/placed.ts";
import { isLeaseKind, parseDuration } from "../hosts/leases.ts";
import { type Args, flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

function ctxFor(args: Args) {
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const as = flagString(args, "as");
  if (as) ctx.me = { ...ctx.me, id: as, mode: as === "user" ? "user" : "heijunka" };
  registerSelf(ctx);
  return ctx;
}

/**
 * `heijunka send <to> --task --done-when "..." --evidence test-output,diff [--worktree|--in-place] [--host auto|<name>] "<brief>"`.
 * With hosts in policy the task is placed (`--host auto` is the default). `--lease` is the other
 * machine's side of a placed send: the lease is already held here.
 */
export async function sendTaskCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["done-when", "evidence", "brief", "as", "dir", "program", "workstream", "linear", "host", "kind", "workload", "needs", "prefer", "ttl", "lease"]);
  const to = args.positional[0];
  const brief = flagString(args, "brief") ?? args.positional.slice(1).join(" ");
  const doneWhen = flagString(args, "done-when");
  if (!to || !brief || !doneWhen || !flagString(args, "evidence")) {
    process.stderr.write(
      `usage: heijunka send <to|auto> --task --done-when "<condition>" --evidence <${EVIDENCE_KINDS.join("|")},...> [--worktree|--in-place] [--no-route] [--program <name>] [--workstream <name>] [--linear <issue>] [--host auto|<name>] [--kind heavy|sim|agent|check|dev] [--workload <name>] [--needs a,b] [--gate] [--ttl 6h] [--wait[=1h]] "<brief>"\n`,
    );
    return 2;
  }
  const kind = flagString(args, "kind");
  if (kind !== undefined && !isLeaseKind(kind)) throw new TaskError("--kind is one of heavy, sim, agent, check, dev.");
  const needs = (flagString(args, "needs") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const ctx = ctxFor(args);
  const placed = await placeTask(
    ctx,
    {
      to,
      brief,
      doneWhen,
      evidence: parseEvidenceKinds(flagString(args, "evidence")),
      isolation: args.flags.worktree ? "worktree" : args.flags["in-place"] ? "in-place" : null,
      noRoute: Boolean(args.flags["no-route"]),
      priority: args.flags.urgent ? "urgent" : undefined,
      program: flagString(args, "program"),
      linear: flagString(args, "linear"),
      workstream: flagString(args, "workstream"),
      lease: flagString(args, "lease"),
    },
    {
      host: flagString(args, "host"),
      kind,
      workload: flagString(args, "workload"),
      needs: needs.length ? needs : undefined,
      gate: Boolean(args.flags.gate),
      prefer: flagString(args, "prefer") as import("../core/schema.ts").PreferRole | undefined,
      ttlMs: duration(args, "ttl"),
      waitMs: waitFlag(args),
      noWake: Boolean(args.flags["no-wake"]),
      as: flagString(args, "as"),
    },
  );
  if (placed.where === "remote") {
    if (args.flags.json) out(JSON.stringify({ host: placed.host, lease: placed.lease, remote: placed.remote }, null, 2));
    else out(`on ${placed.host} (lease ${placed.lease}): ${remoteLine(placed.remote)}`);
    return 0;
  }
  const { task, sent } = placed;
  const where = placed.host ? `${placed.host}, lease ${placed.lease}` : null;
  const wake = performWake(sent.wake, { env: ctx.env, actor: ctx.me.id, noWake: Boolean(args.flags["no-wake"]) });
  if (args.flags.json) out(JSON.stringify({ task, message: sent.message.id, wake, ...(where ? { placed: where } : {}) }, null, 2));
  else out(`task ${task.id} for ${task.owner_id} (${task.isolation}${task.branch ? `, ${task.branch} in ${task.worktree_path}` : ""}${where ? `; on ${where}` : ""}); ${wake}`);
  return 0;
}

/** The other machine's JSON answer as the same one line that a local send prints. */
function remoteLine(remote: unknown): string {
  const r = remote as { task?: TaskRow; wake?: string };
  if (!r?.task) return String(remote);
  const t = r.task;
  return `task ${t.id} for ${t.owner_id} (${t.isolation}${t.branch ? `, ${t.branch} in ${t.worktree_path}` : ""}); ${r.wake ?? ""}`;
}

function duration(args: Args, name: string): number | undefined {
  const value = flagString(args, name);
  if (value === undefined) return undefined;
  const ms = parseDuration(value);
  if (!ms) throw new TaskError(`Bad --${name} "${value}". Give 6h, 30m or 90s.`);
  return ms;
}

function waitFlag(args: Args): number | undefined {
  const wait = args.flags.wait;
  if (wait === undefined || wait === false) return undefined;
  return wait === true ? 3_600_000 : duration(args, "wait");
}

function parseEvidence(values: string[]): Evidence[] {
  return values.map((v) => {
    const eq = v.indexOf("=");
    if (eq <= 0) throw new TaskError(`Evidence is kind=value, not "${v}".`);
    return { kind: v.slice(0, eq) as Evidence["kind"], value: v.slice(eq + 1) };
  });
}

export async function taskCommand(argv: string[]): Promise<number> {
  // --evidence repeats, so collect it by hand.
  const evidence: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--evidence" && i + 1 < argv.length) evidence.push(argv[++i]!);
    else rest.push(argv[i]!);
  }
  const args = parseArgs(rest, ["summary", "reason", "as", "dir"]);
  const [sub, id] = args.positional;
  const ctx = ctxFor(args);
  switch (sub) {
    case "ls":
    case undefined: {
      const tasks = listTasks(ctx.db, { open: !args.flags.all, projectKey: args.flags["all-projects"] ? undefined : ctx.project.key });
      for (const t of tasks) {
        const sent = await recheckVerified(ctx, t);
        if (sent) performWake(sent.wake, { env: ctx.env, actor: "heijunka" });
      }
      const fresh = listTasks(ctx.db, { open: !args.flags.all, projectKey: args.flags["all-projects"] ? undefined : ctx.project.key });
      out(args.flags.json ? JSON.stringify(fresh, null, 2) : formatTasks(fresh));
      return 0;
    }
    case "show": {
      if (!id) break;
      const task = getTask(ctx.db, id);
      if (!task) throw new TaskError(`No task ${id}.`);
      const sent = await recheckVerified(ctx, task);
      if (sent) {
        performWake(sent.wake, { env: ctx.env, actor: "heijunka" });
        out("The branch moved after the pass. Heijunka started a new verification.");
      }
      out(args.flags.json ? JSON.stringify(getTask(ctx.db, task.id), null, 2) : formatTask(getTask(ctx.db, task.id)!, programsForTask(ctx.db, task.id)));
      return 0;
    }
    case "start": {
      if (!id) break;
      startTask(ctx.db, getTask(ctx.db, id)?.id ?? id, ctx.me.id);
      out(formatTask(getTask(ctx.db, id)!));
      return 0;
    }
    case "complete": {
      const summary = flagString(args, "summary");
      if (!id || !summary) break;
      const result = await completeTask(ctx, id, { summary, evidence: parseEvidence(evidence) });
      const wake = result.sent ? performWake(result.sent.wake, { env: ctx.env, actor: ctx.me.id }) : "";
      out(result.next === "verification" ? `task ${result.task.id} waits for ${result.task.verifier_id}; ${wake}` : `task ${result.task.id} closed; ${wake}`);
      return 0;
    }
    case "fail": {
      const reason = flagString(args, "reason");
      if (!id || !reason) break;
      out(formatTask(failTask(ctx.db, id, ctx.me.id, reason)));
      return 0;
    }
  }
  process.stderr.write(`usage:
  heijunka task ls [--all] [--all-projects] [--json]
  heijunka task show <id>
  heijunka task start <id>
  heijunka task complete <id> --summary "..." --evidence kind=value [--evidence kind=value ...]
  heijunka task fail <id> --reason "..."
evidence kinds: ${EVIDENCE_KINDS.join(", ")} (diff=auto computes the diff)
`);
  return 2;
}

export async function verifyCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["verdict", "as", "dir"]);
  const [id, ...reasonWords] = args.positional;
  const verdict = flagString(args, "verdict");
  if (!id || (verdict !== "pass" && verdict !== "fail") || !reasonWords.length) {
    process.stderr.write('usage: heijunka verify <task-id> --verdict pass|fail "<reasons>"\n');
    return 2;
  }
  const ctx = ctxFor(args);
  const result = await recordVerdict(ctx, id, verdict, reasonWords.join(" "));
  if (result.sent) performWake(result.sent.wake, { env: ctx.env, actor: ctx.me.id });
  out(`task ${result.task.id} is ${result.task.status}`);
  return 0;
}

export async function worktreeCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["dir"]);
  const [sub] = args.positional;
  const ctx = openContext({ cwd: flagString(args, "dir") });
  const tasks = listTasks(ctx.db, { projectKey: ctx.project.key }).filter((t) => t.worktree_path);
  if (sub === "ls" || sub === undefined) {
    out(tasks.length ? tasks.map((t) => `${t.status.padEnd(21)} ${t.branch}  ${t.worktree_path}`).join("\n") : "No task worktrees.");
    return 0;
  }
  if (sub === "prune") {
    for (const t of tasks.filter((t) => t.status === "closed" || t.status === "failed")) {
      const r = await removeWorktree(ctx.project.root, t.worktree_path!);
      out(`${r.removed ? "removed" : `kept (${r.reason})`} ${t.worktree_path} (branch ${t.branch} stays)`);
    }
    return 0;
  }
  process.stderr.write("usage: heijunka worktree ls | prune\n");
  return 2;
}
