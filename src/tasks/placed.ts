// Placed task hand-off, for `heijunka send --task` and the MCP tool `task_create`. With hosts in
// policy, the task goes to the host with the most headroom (`auto`, the default) or to a pinned
// host. On this machine it opens in process with the lease; on another machine the same send runs
// there over ssh with the lease id, and its task releases the lease when it ends. With no hosts in
// policy and no pinned host, the task opens here as before.

import { homedir } from "node:os";
import { loadRole } from "../core/config.ts";
import type { PreferRole } from "../core/schema.ts";
import { resolveNeeds, resolveWorkload } from "../cli/host-commands.ts";
import { accessFor, type Arg, acquireLease, type HostCtx, leaseRef, releaseLeaseRef, resolveRemoteDir } from "../hosts/access.ts";
import { workloadSpec } from "../hosts/hosts.ts";
import { type LeaseKind, parseDuration } from "../hosts/leases.ts";
import { NoRoomError } from "../hosts/refusals.ts";
import { hostLabel } from "../programs/store.ts";
import { type MailContext, policyOf, type SendResult } from "../mail/mail.ts";
import { createRoutedTask } from "./format.ts";
import { type CreateTaskInput, TASK_LEASE_TTL_MS, TaskError, type TaskRow, taskLabel, taskLeaseKind } from "./tasks.ts";

export type PlacementRequest = {
  /** "auto", a host name, or undefined: auto with hosts in policy, here without. */
  host?: string;
  kind?: LeaseKind;
  workload?: string;
  needs?: string[];
  gate?: boolean;
  prefer?: PreferRole;
  ttlMs?: number;
  waitMs?: number;
  /** Forwarded to the other machine's send. */
  noWake?: boolean;
  as?: string;
};

export type PlacedTask =
  | { where: "here"; task: TaskRow; sent: SendResult; host: string | null; lease: string | null }
  | { where: "remote"; host: string; lease: string; remote: unknown };

/** The lease kind a task to `to` needs: the role's sandbox decides; an unknown owner gets heavy. */
function kindFor(ctx: MailContext, to: string): LeaseKind {
  if (to === "auto") return "heavy";
  try {
    return taskLeaseKind(loadRole(to.split(/[@#]/)[0]!, { project: ctx.project, env: ctx.env }).value);
  } catch {
    return "heavy";
  }
}

/** The same send, for the other machine. It opens the task there with the lease that this side holds. */
function remoteSend(input: CreateTaskInput & { noRoute?: boolean }, req: PlacementRequest, lease: string, dir: Arg): Arg[] {
  const args: Arg[] = ["send", input.to, "--task", "--done-when", input.doneWhen, "--evidence", input.evidence.join(","), "--brief", input.brief];
  if (input.isolation === "worktree") args.push("--worktree");
  if (input.isolation === "in-place") args.push("--in-place");
  if (input.noRoute) args.push("--no-route");
  if (input.priority === "urgent") args.push("--urgent");
  if (input.program) args.push("--program", input.program);
  if (input.workstream) args.push("--workstream", input.workstream);
  if (input.linear) args.push("--linear", input.linear);
  if (req.noWake) args.push("--no-wake");
  if (req.as) args.push("--as", req.as);
  args.push("--lease", lease, "--dir", dir, "--json");
  return args;
}

export async function placeTask(ctx: MailContext, input: CreateTaskInput & { noRoute?: boolean }, req: PlacementRequest = {}): Promise<PlacedTask> {
  const policy = policyOf(ctx);
  const target = req.host ?? (policy.hosts.length ? "auto" : null);
  if (input.lease || target === null) {
    const { task, sent } = await createRoutedTask(ctx, input);
    return { where: "here", task, sent, host: null, lease: input.lease ?? null };
  }
  const env = ctx.env ?? process.env;
  const hctx: HostCtx = { mail: ctx, db: ctx.db, policy, env, holder: `${ctx.me.id} on ${hostLabel(env)}` };
  const wl = resolveWorkload(policy, req.workload);
  if (wl && "error" in wl) throw new TaskError(wl.error);
  const spec = wl ? workloadSpec(wl) : null;
  const kind = req.kind ?? spec?.kind ?? kindFor(ctx, input.to);
  const needsRes = resolveNeeds(policy, req.needs ?? [], kind, [], wl?.needs ?? []);
  if ("error" in needsRes) throw new TaskError(needsRes.error);
  const wlWait = wl?.wait ? (parseDuration(wl.wait) ?? undefined) : undefined;
  const policyWait = policy.runs.default_wait ? (parseDuration(policy.runs.default_wait) ?? undefined) : undefined;
  const waitMs = req.waitMs ?? wlWait ?? policyWait;
  const label = taskLabel(input.brief);
  const placed = await acquireLease(hctx, {
    kind,
    host: target,
    ttlMs: req.ttlMs ?? TASK_LEASE_TTL_MS,
    holder: hctx.holder,
    label,
    waitMs,
    gate: Boolean(req.gate) || Boolean(spec?.gate),
    needs: needsRes.checks,
    allNeeds: needsRes.allNeeds,
    costCores: spec?.cost?.cores,
    costMemGib: spec?.cost?.mem_gib,
    exclusive: spec?.exclusive === "host" ? "host" : undefined,
    prefer: req.prefer ?? wl?.prefer,
  });
  if (!placed.ok) throw new NoRoomError(placed.error);
  const ref = leaseRef(placed.lease);
  const access = accessFor(hctx, placed.view.host);
  try {
    if (access.local) {
      const { task, sent } = await createRoutedTask(ctx, { ...input, lease: placed.lease.id });
      return { where: "here", task, sent, host: placed.view.name, lease: ref };
    }
    const dir = resolveRemoteDir(placed.view.host, ctx.project.root, ctx.project.slug, homedir());
    const r = await access.heijunka(remoteSend(input, req, placed.lease.id, dir), 180_000);
    if (r.error || r.code !== 0) throw new TaskError(`${placed.view.name}: ${r.error ?? (r.stderr.trim() || `exit ${r.code}`)}`);
    return { where: "remote", host: placed.view.name, lease: ref, remote: parseJson(r.stdout) };
  } catch (error) {
    await releaseLeaseRef(hctx, ref, hctx.holder);
    throw error;
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text.trim();
  }
};
