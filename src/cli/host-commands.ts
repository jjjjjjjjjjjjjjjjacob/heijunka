// `heijunka hosts`, `heijunka lease acquire|release|ls|claim` and `heijunka run`: place work on the
// host with headroom before it starts.

import { type ChildProcess, spawn } from "node:child_process";
import { ftruncateSync, readFileSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { loadPolicy } from "../core/config.ts";
import { tryLock, unlockAndRemove } from "../core/flock.ts";
import { paths } from "../core/paths.ts";
import { isAncestor, processStarted } from "../core/procs.ts";
import { type Checks, ChecksSchema, HostSchema, type Policy, PREFER_ROLES, type PreferRole, type SnapshotMode, type Workload } from "../core/schema.ts";
import { type AcquireResult, accessFor, acquireLease, type HostAccess, type HostCtx, HostError, leaseRef, liveLeaseRef, MUX_REFUSED, probeHosts, releaseLeaseRef, waitDelay } from "../hosts/access.ts";
import { GIB, queuedOf } from "../hosts/admission.ts";
import { STOP_GRACE_MS } from "../hosts/groups.ts";
import { EXIT_NO_ROOM, EXIT_NOT_STARTED, HOLD_MARK, HOLD_RENEW_MS, holdLease } from "../hosts/hold.ts";
import { admissionOf, claimHere, configuredHosts, effectiveCapabilities, type HostView, knownCapabilityNames, loadPerCore, matchWorkload, probeSelf, workloadSpec } from "../hosts/hosts.ts";
import { CORE_LEASE_KINDS, isLeaseKind, type LandingWait, LEASE_KINDS, type LeaseKind, type LeaseRow, parseDuration } from "../hosts/leases.ts";
import { type CommitSource, commitSource, DEFAULT_WARM_POOL_SLOTS, dropSentCommit, newRunId, runRef, sendCommit, snapshotSource } from "../hosts/commit-runs.ts";
import { describeCause, describeGates, describeLanding, recentRefusals, refusalLine, waitNotice } from "../hosts/refusals.ts";
import { evaluateWorkloadTuning, listGovernorRows } from "../hosts/autotune.ts";
import { diagnoseFleet, formatDiagnose } from "../hosts/diagnose.ts";
import { countAgentProcesses, inspectWarmPool, listTuneEvents, queryHostSamples, queryRunMetrics, readLocalDevLogs } from "../hosts/telemetry.ts";
import { openContext } from "../mail/context.ts";
import { hostLabel } from "../programs/store.ts";
import { type Args, flagString, parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
const err = (text: string) => process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);

export const DEFAULT_TTL_MS = 2 * 3_600_000;
const DEFAULT_WAIT_MS = 3_600_000;
/** `heijunka hosts` lists the refusals of the last hour. */
const RECENT_MS = 3_600_000;

/** Leases and probes need no project; the policy layers the target dir's (or cwd's) project config. */
export function hostCtx(dir?: string): HostCtx & { policy: Policy } {
  const mail = openContext({ cwd: dir });
  const policy = loadPolicy({ project: mail.project, env: mail.env }).value;
  mail.policy = policy;
  const env = mail.env ?? process.env;
  return { mail, db: mail.db, policy, env, holder: `${mail.me.id} on ${hostLabel(env)}` };
}

const gb = (bytes: number) => (bytes / GIB).toFixed(0);
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

/** Which core kinds a host admits now, or the first cause that stops each. */
function admits(v: Extract<HostView, { reachable: true }>): string {
  const yes = CORE_LEASE_KINDS.filter((k) => admissionOf(k, v).ok);
  if (yes.length === CORE_LEASE_KINDS.length) return "all";
  if (!yes.length) {
    const a = admissionOf("agent", v);
    return `none: ${a.ok ? "" : a.causes.map((c) => c.cause).join(", ")}`;
  }
  return yes.join(", ");
}

export function formatHosts(views: HostView[], refusals: ReturnType<typeof recentRefusals>, options: { showCaps?: boolean } = {}): string {
  const rows = [["host", "reach", "load/core", "mem avail", "pressure", "swap", "leases h/s/a", "sims", "queued", "admits"]];
  for (const v of views) {
    if (!v.reachable) {
      rows.push([v.name, `down: ${v.error}`, "", "", "", "", "", "", "", "none"]);
      continue;
    }
    const p = v.probe;
    const live = p.leases.filter((l) => l.expires_at > p.at);
    rows.push([
      v.name,
      "ok",
      `${loadPerCore(p).toFixed(2)} (${p.load1.toFixed(1)}/${p.cores})`,
      `${gb(p.mem_available)}/${gb(p.mem_total)} GB`,
      p.pressure,
      `${gb(p.swap_used)} GB`,
      CORE_LEASE_KINDS.map((k) => live.filter((l) => l.kind === k).length).join("/"),
      String(p.sims_booted.length),
      p.queues ? String(queuedOf(p)) : "-",
      admits(v),
    ]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const lines = rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd());
  for (const v of views) {
    if (!v.reachable) continue;
    const live = v.probe.leases.filter((l) => l.expires_at > v.probe.at);
    const checksCount = live.filter((l) => l.kind === "check").length;
    const devs = live.filter((l) => l.kind === "dev");
    if (checksCount || devs.length) {
      const extra: string[] = [];
      if (checksCount) extra.push(`${checksCount} check lease${checksCount === 1 ? "" : "s"}`);
      if (devs.length) {
        const ports = devs.filter((d) => d.port != null).map((d) => `:${d.port}`);
        extra.push(`${devs.length} dev lease${devs.length === 1 ? "" : "s"}${ports.length ? ` (${ports.join(", ")})` : ""}`);
      }
      lines.push(`${v.name}: ${extra.join(", ")}.`);
    }
    const landing = describeLanding(v.probe.leases, v.probe.landing_waits ?? [], v.probe.at);
    if (landing) lines.push(`${v.name}: ${landing}.`);
    const gates = describeGates(v.probe.leases, v.probe.at);
    if (gates) lines.push(`${v.name}: ${gates}.`);
    const a = admissionOf("heavy", v);
    if (!a.ok) lines.push(`${v.name} takes no heavy work: ${a.causes.map(describeCause).join("; ")}.`);
    if (options.showCaps) {
      const caps = effectiveCapabilities(v);
      const present = Object.entries(caps).filter(([, ok]) => ok).map(([k]) => k).sort();
      const missing = Object.entries(v.probe.capabilities ?? {}).filter(([, ok]) => !ok).map(([k]) => k).sort();
      lines.push(`${v.name} caps: ${present.join(", ") || "none"}${missing.length ? ` (failed: ${missing.join(", ")})` : ""}`);
    }
  }
  if (refusals.length) {
    lines.push("", `refusals in the last hour (${refusals.length}):`);
    for (const r of refusals.slice(0, 10)) lines.push(`  ${refusalLine(r)}`);
  }
  return lines.join("\n");
}

/**
 * `heijunka hosts [--caps] [--dir <dir>] [--json]`; `--self` prints this machine's probe (the ssh
 * side of `hosts`), with `--checks <json>` the result of each capability check it names;
 * `--names` prints the name of each host in the policy, one per line, and probes none.
 */
export async function hostsCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["checks", "dir"]);
  const ctx = hostCtx(flagString(args, "dir"));
  if (args.flags.self) {
    // The caller's capability checks (its policy's), as JSON { name: command }; this host runs them.
    const checks = flagString(args, "checks");
    out(JSON.stringify(await probeSelf(ctx.db, ctx.env, Date.now(), ctx.policy.queues, checks === undefined ? undefined : ChecksSchema.parse(JSON.parse(checks)))));
    return 0;
  }
  if (args.flags.names) {
    out(configuredHosts(ctx.policy, ctx.env).map((h) => h.name).join("\n"));
    return 0;
  }
  const hasChecks = Object.keys(ctx.policy.capabilities.checks).length > 0;
  const probeChecks = (args.flags.caps || args.flags.json) && hasChecks ? ctx.policy.capabilities.checks : undefined;
  const views = await probeHosts(ctx, undefined, probeChecks);
  const refusals = recentRefusals(ctx.db, Date.now() - RECENT_MS);
  out(args.flags.json ? JSON.stringify({ hosts: views.map(viewJson), refusals }, null, 2) : formatHosts(views, refusals, { showCaps: Boolean(args.flags.caps) }));
  return 0;
}

export function viewJson(v: HostView) {
  if (!v.reachable) return { name: v.name, ssh: v.host.ssh, role: v.host.role ?? "general", tags: v.host.tags ?? [], reachable: false, error: v.error };
  const { leases, ...p } = v.probe;
  const admission = { ...Object.fromEntries(LEASE_KINDS.map((k) => [k, admissionOf(k, v)])), landing: admissionOf("heavy", v, true), gate: admissionOf("heavy", v, false, true) };
  return {
    name: v.name,
    ssh: v.host.ssh,
    role: v.host.role ?? "general",
    tags: v.host.tags ?? [],
    reachable: true,
    ...p,
    capabilities: effectiveCapabilities(v),
    load_per_core: loadPerCore(p),
    leases,
    rules: v.rules,
    admission,
  };
}

function leaseKind(args: Args, fallback?: LeaseKind): LeaseKind {
  const kind = flagString(args, "kind") ?? fallback;
  if (!isLeaseKind(kind)) throw new HostError(`--kind is one of ${LEASE_KINDS.join(", ")}.`);
  return kind;
}

function preferRole(args: Args, fallback?: PreferRole): PreferRole | undefined {
  const value = flagString(args, "prefer") ?? fallback;
  if (value === undefined) return undefined;
  if (!(PREFER_ROLES as readonly string[]).includes(value)) throw new HostError(`--prefer is one of ${PREFER_ROLES.join(", ")}.`);
  return value as PreferRole;
}

function portNumber(args: Args, fallback?: number): number | undefined {
  const raw = flagString(args, "port");
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new HostError(`Bad --port "${raw}". Give a positive integer.`);
  return n;
}

function ttl(args: Args, fallback = DEFAULT_TTL_MS): number {
  const value = flagString(args, "ttl");
  if (value === undefined) return fallback;
  const ms = parseDuration(value);
  if (!ms) throw new HostError(`Bad --ttl "${value}". Give 2h, 30m or 90s.`);
  return ms;
}

function waitMs(args: Args, fallbackDuration?: string): number {
  if (args.flags["no-wait"]) return 0;
  const wait = args.flags.wait;
  if (wait === undefined || wait === false) {
    if (!fallbackDuration) return 0;
    return parseDuration(fallbackDuration) ?? 0;
  }
  if (wait === true) return DEFAULT_WAIT_MS;
  if (wait === "0" || wait === "0s" || wait === "0m") return 0;
  const ms = parseDuration(wait);
  if (!ms) throw new HostError(`Bad --wait "${wait}". Give 30m, 1h or just --wait.`);
  return ms;
}

/** Resolve warm worktree pool slot count from CLI flag, env override, or policy (`workspace.warm_pool` / `runs.warm_pool`). */
export function resolveWarmPool(policy: Pick<Policy, "runs" | "workspace">, args: Args, env: Record<string, string | undefined>): number {
  if (args.flags["no-warm-pool"]) return 0;
  const flag = args.flags["warm-pool"];
  if (flag === true) return DEFAULT_WARM_POOL_SLOTS;
  if (typeof flag === "string") {
    const n = Number(flag);
    if (!Number.isInteger(n) || n < 0) throw new HostError(`Bad --warm-pool "${flag}". Give a non-negative integer.`);
    return n;
  }
  if (env.HEIJUNKA_WARM_POOL !== undefined && env.HEIJUNKA_WARM_POOL !== "") {
    const n = Number(env.HEIJUNKA_WARM_POOL);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  const configured = policy.workspace?.warm_pool ?? policy.runs.warm_pool;
  if (configured === true) return DEFAULT_WARM_POOL_SLOTS;
  if (configured === false || configured === undefined) return 0;
  return configured;
}

/** Resolve snapshot mode from CLI flag, workload, or policy (`runs.snapshot`). */
export function resolveSnapshotMode(policy: Pick<Policy, "runs">, explicitSnapshot: boolean, workload?: Workload | null): SnapshotMode {
  if (explicitSnapshot) return "always";
  if (workload?.snapshot) return workload.snapshot;
  const raw = policy.runs.snapshot;
  if (raw === true) return "always";
  if (raw === false) return "never";
  return raw;
}

/** Look up an explicit `--workload <name>` or auto-match `command` against `policy.workloads`. */
export function resolveWorkload(policy: Pick<Policy, "workloads">, name?: string, command?: string[]): Workload | null | { error: string } {
  if (name) {
    const found = policy.workloads.find((w) => w.name === name);
    if (!found) {
      const known = policy.workloads.map((w) => w.name).join(", ") || "none";
      return { error: `Unknown --workload "${name}". Configured workloads: ${known}.` };
    }
    return found;
  }
  if (command?.length) return matchWorkload(command, policy.workloads);
  return null;
}

/** A landing goes past the host's limits, so its headroom can be below zero: none is left. */
const headroomText = (headroom: number | null) => (headroom === null ? "" : headroom < 0 ? ", no headroom left" : `, ${Math.round(headroom * 100)}% headroom left`);

function describeLease(lease: LeaseRow, headroom: number | null): string {
  const kind = lease.landing ? `${lease.kind}, a landing (it goes first)` : lease.gate ? `${lease.kind}, a full gate (one per host at a time)` : lease.kind;
  const port = lease.port != null ? ` (port ${lease.port})` : "";
  return `lease ${leaseRef(lease)} on ${lease.host}: ${kind}${port}${headroomText(headroom)}, expires ${clock(lease.expires_at)}`;
}

export async function acquireFor(
  ctx: HostCtx,
  args: Args,
  kind: LeaseKind,
  options: {
    host?: string;
    label?: string | null;
    taskId?: string;
    ttlMs?: number;
    waitMs?: number;
    commit?: boolean;
    commitIfRemote?: boolean;
    inQueue?: boolean;
    gate?: boolean;
    needs?: Checks;
    allNeeds?: readonly string[];
    costCores?: number;
    costMemGib?: number;
    exclusive?: "host";
    port?: number;
    prefer?: PreferRole;
    onWait?: (refusals: Parameters<typeof waitNotice>[2]) => void;
  } = {},
): Promise<AcquireResult> {
  const label = options.label ?? flagString(args, "label") ?? null;
  const wait = options.waitMs ?? waitMs(args);
  return acquireLease(ctx, {
    kind,
    host: options.host ?? flagString(args, "host") ?? "auto",
    ttlMs: ttl(args, options.ttlMs),
    holder: ctx.holder,
    label,
    taskId: options.taskId ?? null,
    waitMs: wait,
    commit: options.commit,
    commitIfRemote: options.commitIfRemote,
    onWait: options.onWait ?? ((refusals) => err(`heijunka: ${waitNotice(kind, label, refusals, wait)}`)),
    inQueue: options.inQueue ?? false,
    landing: Boolean(args.flags.landing),
    gate: options.gate ?? Boolean(args.flags.gate),
    needs: options.needs,
    allNeeds: options.allNeeds,
    costCores: options.costCores,
    costMemGib: options.costMemGib,
    exclusive: options.exclusive,
    port: options.port,
    prefer: options.prefer,
  });
}

/**
 * The capabilities that work needs, each with its check from the policy: the names in `--needs a,b`,
 * and for a heavy or sim run, the names of each rule whose `when` its command names as a word (as a
 * gate script, isGateCommand). A name that the policy has no check for is a usage error.
 */
export function needsFor(capabilities: Policy["capabilities"], args: Args, kind: LeaseKind, command: string[] = []): Checks | { error: string } {
  const asked = (flagString(args, "needs") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const unknown = asked.filter((n) => !Object.hasOwn(capabilities.checks, n));
  if (unknown.length) {
    const known = Object.keys(capabilities.checks).join(", ") || "none";
    return { error: `--needs names no capability check: ${unknown.join(", ")}. The policy's capabilities.checks: ${known}.` };
  }
  const ruled = kind === "agent" ? [] : capabilities.rules.filter((r) => isGateCommand(command, [r.when])).flatMap((r) => r.needs);
  return Object.fromEntries([...new Set([...asked, ...ruled])].map((n) => [n, capabilities.checks[n]!]));
}

/**
 * Full capability resolution supporting built-in OS/arch/role capabilities, host tags, live shell
 * checks, workload `needs`, and command rules. Separates live shell `checks` (sent over SSH) from
 * `allNeeds` (evaluated against effective host capabilities).
 */
export function resolveNeeds(
  policy: Pick<Policy, "capabilities" | "hosts">,
  askedList: readonly string[],
  kind: LeaseKind,
  command: string[] = [],
  extraNeeds: readonly string[] = [],
): { checks: Checks; allNeeds: string[] } | { error: string } {
  const known = knownCapabilityNames(policy);
  const explicit = [...askedList, ...extraNeeds].map((n) => n.trim()).filter(Boolean);
  const unknown = explicit.filter((n) => !known.has(n));
  if (unknown.length) {
    const knownChecks = Object.keys(policy.capabilities.checks).join(", ") || "none";
    return { error: `--needs names no capability check: ${unknown.join(", ")}. The policy's capabilities.checks: ${knownChecks}.` };
  }
  const ruled = kind === "agent" ? [] : policy.capabilities.rules.filter((r) => isGateCommand(command, [r.when])).flatMap((r) => r.needs);
  const allNeeds = [...new Set([...explicit, ...ruled])];
  const checks: Checks = {};
  for (const n of allNeeds) {
    if (Object.hasOwn(policy.capabilities.checks, n)) checks[n] = policy.capabilities.checks[n]!;
  }
  return { checks, allNeeds };
}

export function reportNoRoom(result: Extract<AcquireResult, { ok: false }>, json: boolean): number {
  if (json) out(JSON.stringify({ ok: false, error: result.error, refusals: result.refusals, notice: result.notice }));
  err(`heijunka: ${result.error}`);
  return EXIT_NO_ROOM;
}

const headroomOf = (r: Extract<AcquireResult, { ok: true }>) => (r.admission.ok ? r.admission.headroom : null);

const LEASE_USAGE = `usage:
  heijunka lease acquire [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name>] [--prefer worker|build|interactive|local|any] [--landing --host <name>] [--gate] [--needs a,b] [--port <n>] [--ttl 2h] [--label "<text>"] [--wait[=1h]] [--dir <dir>] [--json]
  heijunka lease release <lease-ref>
  heijunka lease ls [--json]
  heijunka lease hold <lease-id> [--dir <dir>] [--keep] [--warm-pool <n>] [--gate [--wait=<ms>]] [--commit <sha> --run <run-id> [--subdir <path>]] -- <command> [args...]
`;

export async function leaseCommand(argv: string[]): Promise<number> {
  const split = argv.indexOf("--");
  const args = parseArgs(split < 0 ? argv : argv.slice(0, split), [
    "kind",
    "workload",
    "host",
    "prefer",
    "ttl",
    "label",
    "name",
    "holder",
    "rules",
    "dir",
    "commit",
    "run",
    "subdir",
    "needs",
    "port",
    "warm-pool",
    "cost-cores",
    "cost-mem",
    "exclusive",
  ]);
  const [sub, id] = args.positional;
  const ctx = hostCtx(flagString(args, "dir"));
  switch (sub) {
    case "hold": {
      // The child side of `heijunka run`: the command runs and ends under a lease of this machine's
      // hub, and the end of stdin (the pipe from run, or the ssh channel) stops it.
      const command = split < 0 ? [] : argv.slice(split + 1);
      const sha = flagString(args, "commit");
      const runId = flagString(args, "run");
      if (!id || !command.length || Boolean(sha) !== Boolean(runId)) break;
      const wpRaw = flagString(args, "warm-pool");
      const warmPool = wpRaw !== undefined ? Number(wpRaw) || 0 : 0;
      return holdLease({
        db: ctx.db,
        leaseId: id,
        dir: resolve(flagString(args, "dir") ?? process.cwd()),
        command,
        actor: ctx.holder,
        keep: Boolean(args.flags.keep),
        commit: sha && runId ? { sha, run: runId, subdir: flagString(args, "subdir") } : undefined,
        gate: args.flags.gate ? { waitMs: waitMs(args) } : undefined,
        warmPool,
        env: ctx.env,
      });
    }
    case "acquire": {
      const wl = resolveWorkload(ctx.policy, flagString(args, "workload"));
      if (wl && "error" in wl) {
        err(`heijunka: ${wl.error}`);
        return 2;
      }
      const spec = wl ? workloadSpec(wl) : null;
      const kind = leaseKind(args, spec?.kind);
      const asked = (flagString(args, "needs") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
      const needsRes = resolveNeeds(ctx.policy, asked, kind, [], wl?.needs ?? []);
      if ("error" in needsRes) {
        err(`heijunka: ${needsRes.error}`);
        return 2;
      }
      const gate = Boolean(args.flags.gate) || Boolean(spec?.gate);
      const exclusive = spec?.exclusive === "host" ? "host" : undefined;
      const wait = waitMs(args, wl?.wait || ctx.policy.runs.default_wait || undefined);
      const result = await acquireFor(ctx, args, kind, {
        needs: needsRes.checks,
        allNeeds: needsRes.allNeeds,
        waitMs: wait,
        gate,
        inQueue: Boolean(args.flags["in-queue"]) || Boolean(wl?.queue),
        costCores: spec?.cost?.cores,
        costMemGib: spec?.cost?.mem_gib,
        exclusive,
        port: portNumber(args, wl?.port),
        prefer: preferRole(args, wl?.prefer),
      });
      if (!result.ok) return reportNoRoom(result, Boolean(args.flags.json));
      for (const v of result.views) if (!v.reachable) err(`heijunka: ${v.name} skipped: ${v.error}`);
      out(args.flags.json ? JSON.stringify({ ok: true, ref: leaseRef(result.lease), lease: result.lease, headroom: headroomOf(result) }) : describeLease(result.lease, headroomOf(result)));
      return 0;
    }
    case "release": {
      if (!id) break;
      const r = await releaseLeaseRef(ctx, id, ctx.holder);
      if (r.error) {
        err(`heijunka: ${r.host}: ${r.error}`);
        return 1;
      }
      out(r.released ? `released ${id}` : `lease ${id} is already gone`);
      return 0;
    }
    case "ls":
    case undefined: {
      const views = await probeHosts(ctx);
      const leases = views.flatMap((v) => (v.reachable ? v.probe.leases.map((l) => ({ ...l, host: v.name })) : []));
      const waits = views.flatMap((v) => (v.reachable ? (v.probe.landing_waits ?? []).map((w) => ({ ...w, host: v.name })) : []));
      for (const v of views) if (!v.reachable) err(`heijunka: ${v.name}: ${v.error}`);
      if (args.flags.json) out(JSON.stringify({ leases: leases.map((l) => ({ ref: leaseRef(l), ...l })), waits }, null, 2));
      else out(leases.length || waits.length ? [...leases.map(leaseLine), ...waits.map(waitLine)].join("\n") : "No leases.");
      return 0;
    }
    case "claim": {
      // The ssh side of acquire: this machine reads itself and judges the claim under the caller's rules.
      const name = flagString(args, "name");
      const holder = flagString(args, "holder");
      const rulesText = flagString(args, "rules");
      if (!name || !holder) break;
      const rules = HostSchema.pick({ limits: true, costs: true, caps: true }).parse(rulesText ? JSON.parse(rulesText) : {});
      const costCoresRaw = flagString(args, "cost-cores");
      const costMemRaw = flagString(args, "cost-mem");
      const exclRaw = flagString(args, "exclusive");
      const input = {
        kind: leaseKind(args),
        host: name,
        holder,
        ttlMs: ttl(args),
        label: flagString(args, "label") ?? null,
        landing: Boolean(args.flags.landing),
        gate: Boolean(args.flags.gate),
        costCores: costCoresRaw !== undefined ? Number(costCoresRaw) : null,
        costMemGib: costMemRaw !== undefined ? Number(costMemRaw) : null,
        exclusive: exclRaw === "host" ? ("host" as const) : null,
        port: portNumber(args) ?? null,
      };
      if (input.landing && input.kind !== "heavy") throw new HostError("A landing is heavy work: give --kind heavy with --landing.");
      if (input.gate && input.kind !== "heavy") throw new HostError("A full gate is heavy work: give --kind heavy with --gate.");
      const result = claimHere(ctx.db, rules, input, ctx.env, Date.now(), ctx.policy.queues);
      if (args.flags.json) out(JSON.stringify(result.ok ? { ok: true, lease: result.lease, admission: result.admission } : { ok: false, admission: result.admission, probe: result.probe }));
      else if (result.ok) out(describeLease(result.lease, result.admission.ok ? result.admission.headroom : null));
      else out(`refused: ${result.admission.ok ? "" : result.admission.causes.map(describeCause).join("; ")}`);
      return result.ok ? 0 : EXIT_NO_ROOM;
    }
  }
  err(LEASE_USAGE);
  return 2;
}

const RUN_USAGE = `usage: heijunka run [--kind heavy|sim|agent|check|dev] [--workload <name>] [--host auto|<name> | --lease <lease-ref>] [--prefer worker|build|interactive|local|any] [--landing --host <name>] [--gate] [--commit <rev> | --snapshot] [--warm-pool[=N] | --no-warm-pool] [--needs a,b] [--port <n>] [--in-queue] [--ttl 10m] [--label "<text>"] [--wait[=1h] | --no-wait] [--dir <dir>] -- <command> [args...]
`;

const leaseLine = (l: LeaseRow) =>
  `${leaseRef(l)}  ${l.kind.padEnd(5)}  until ${clock(l.expires_at)}  ${l.landing ? "landing  " : l.gate ? "gate  " : ""}${l.port != null ? `:${l.port}  ` : ""}${l.task_id ? `task ${l.task_id}  ` : ""}${l.label ?? ""}  (${l.holder})`;
const waitLine = (w: LandingWait) => `waiting landing on ${w.host} since ${clock(w.since)}  ${w.label || "no label"}  (${w.holder})`;

/**
 * `heijunka run`: admit one command, run it on the chosen host, release. The command holds its
 * own lease (default kind heavy, or from a matched `--workload`). `--lease <id>@<host>` runs it
 * under that live lease, on its host, where the work tree is: the lease already reserves the room
 * for its unit's runs, so the run takes no second lease and leaves that lease live. The host that
 * holds the lease runs the command. A run inside another run's command (HEIJUNKA_LEASE, from the
 * holder) takes that lease the same way when the kind is the same and no --host or --lease is
 * given: a nested run never waits for room that its own caller holds. One such run at a time takes
 * an inherited lease (a lock in this hub); a second one at the same time takes a lease of its own.
 * A lease whose host does not answer twice ends the run with EXIT_NOT_STARTED at once: a fresh
 * lease could wait for room that the caller's lease still holds there. `--commit <rev>` runs the
 * command in a clean, temporary tree (or warm pool slot) of that commit of the repository at
 * --dir, on whichever host runs it, from the same place in the tree as --dir. `--snapshot` does
 * the same with a commit of the work tree at --dir as it is now (snapshotSource); policy
 * `runs.snapshot` makes a heavy/workload run with no --commit, --lease, --host or inherited lease
 * one (with `"remote"` / `"auto"` running in-place locally and snapshotting only when a remote
 * host wins). `--needs a,b`, workload `needs`, and the policy's capabilities rules name
 * capabilities a fresh lease's host must have (resolveNeeds); a lease already held has its host.
 * Any failure before the command starts exits EXIT_NOT_STARTED (69). `--landing --host <name>`
 * takes a landing lease there: it goes first (admission.ts). A heavy run whose command names a
 * full gate (isGateCommand), or `--gate`, takes a gate lease: one per host at a time. Under a
 * lease taken for other work, such a run marks that lease a gate on its host while it runs
 * (markGate), and waits for the host's gate as a fresh gate does; a gate nested in that run at any
 * depth (nestedGate) runs under the same mark. Under a gate or landing lease, a gate waits while
 * another gate's hold runs under it (markGate), so `--lease` with such a lease's ref runs no
 * second gate.
 */
export async function runCommand(argv: string[]): Promise<number> {
  const split = argv.indexOf("--");
  const args = parseArgs(split < 0 ? argv : argv.slice(0, split), [
    "kind",
    "workload",
    "host",
    "prefer",
    "ttl",
    "label",
    "dir",
    "lease",
    "commit",
    "needs",
    "port",
  ]);
  const command = split < 0 ? [] : argv.slice(split + 1);
  if (!command.length) {
    err(RUN_USAGE);
    return 2;
  }
  const dir = resolve(flagString(args, "dir") ?? process.cwd());
  const ctx = hostCtx(dir);
  const rev = flagString(args, "commit");
  if (rev && args.flags.snapshot) {
    err(`heijunka: give --commit or --snapshot, not both.\n${RUN_USAGE}`);
    return 2;
  }
  const wl = resolveWorkload(ctx.policy, flagString(args, "workload"), command);
  if (wl && "error" in wl) {
    err(`heijunka: ${wl.error}`);
    return 2;
  }
  const spec = wl ? workloadSpec(wl) : null;
  const requestedKind = leaseKind(args, spec?.kind ?? "heavy");
  let kind = requestedKind;
  const asked = (flagString(args, "needs") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const needsRes = resolveNeeds(ctx.policy, asked, kind, command, wl?.needs ?? []);
  if ("error" in needsRes) {
    err(`heijunka: ${needsRes.error}`);
    return 2;
  }
  const leaseFlag = flagString(args, "lease");
  const hostFlag = flagString(args, "host");
  const warmPool = resolveWarmPool(ctx.policy, args, ctx.env);
  const snapshotMode = resolveSnapshotMode(ctx.policy, Boolean(args.flags.snapshot), wl);
  const canAutoSnapshot = !rev && !leaseFlag && (!hostFlag || hostFlag === "auto") && !ctx.env.HEIJUNKA_LEASE;
  const deferRemoteSnapshot = canAutoSnapshot && !args.flags.snapshot && (snapshotMode === "remote" || snapshotMode === "auto");
  const eagerSnapshot =
    Boolean(args.flags.snapshot) ||
    (canAutoSnapshot && snapshotMode === "always" && (Boolean(wl) || kind === "heavy"));

  const snap = eagerSnapshot ? await snapshotSource(dir) : null;
  // Outside a git work tree, the policy's snapshot gives way to the run in place.
  const source = rev ? await commitSource(dir, rev) : snap && "outside" in snap && !args.flags.snapshot ? null : snap;
  if (source && "error" in source) {
    err(`heijunka: ${source.error}`);
    return 2;
  }
  if (snap && !("error" in snap)) err(`heijunka: snapshot ${snap.sha.slice(0, 12)} of ${dir} (${snap.changed} changed file${snap.changed === 1 ? "" : "s"})`);
  const commit = source !== null;
  const gate = Boolean(args.flags.gate) || Boolean(spec?.gate) || (kind === "heavy" && isGateCommand(command, ctx.policy.gates.commands));
  const tuning = evaluateWorkloadTuning(ctx.db, {
    command,
    requestedKind,
    hostLabel: hostLabel(ctx.env),
    gate,
    landing: Boolean(args.flags.landing),
    exclusive: spec?.exclusive,
    workload: wl,
    enabled: !args.flags["no-auto-tune"] && ctx.policy.runs.auto_tune !== false,
  });
  if (tuning.adjusted) {
    kind = tuning.effectiveKind;
    if (tuning.reason) err(`heijunka: ${tuning.reason}`);
  }
  const wait = waitMs(args, wl?.wait || ctx.policy.runs.default_wait || undefined);
  const ref = leaseFlag ?? (hostFlag ? undefined : ctx.env.HEIJUNKA_LEASE);
  if (ref) {
    // An inherited ref can name a host this machine's policy lacks; that is a fall-through, not an error.
    const probe = () =>
      liveLeaseRef(ctx, ref, { commit }).catch((error: unknown) => {
        if (error instanceof HostError) return { ok: false as const, down: false, error: error.message };
        throw error;
      });
    let live = await probe();
    if (!live.ok && live.down) {
      err(`heijunka: ${live.error}; asking once more.`);
      live = await probe();
    }
    // A fresh lease would wait for room that the caller's lease may still hold there.
    if (!live.ok && live.down) {
      err(`heijunka: ${live.error}. The host of lease ${ref} does not answer, so nothing ran. Try again later.`);
      return EXIT_NOT_STARTED;
    }
    // A holder exits 69 for a lease that is not live there; so does a run that never reaches one.
    if (!live.ok && leaseFlag) {
      err(`heijunka: ${live.error}`);
      return EXIT_NOT_STARTED;
    }
    if (live.ok && (leaseFlag || live.lease.kind === kind)) {
      // A gate nested in the gate under this lease, at any depth, runs under that gate's mark. It
      // takes the gate's nested-gate lock (nestedGateLock) in place of the nested-run lock, which the
      // runs between them hold.
      const nested = gate && nestedGate(ctx.env, live.lease);
      const lockFile = nested
        ? join(paths(ctx.env).state, "nested-gates", `${lockName(ref)}.${live.lease.gate_pid}.lock`)
        : join(paths(ctx.env).state, "nested-runs", `${lockName(ref)}.lock`);
      const lock = nested ? await nestedGateLock(lockFile, ref, wait, ctx.env) : leaseFlag ? null : tryLock(lockFile);
      if (lock === "busy" && nested) {
        err(`heijunka: no room for a full gate nested in the gate under lease ${ref}: another nested gate runs there (one at a time). Nothing ran; give --wait to wait for it.`);
        return EXIT_NO_ROOM;
      }
      if (lock !== "busy") {
        err(`heijunka: running under lease ${leaseRef(live.lease)} on ${live.host.name}`);
        const gateHere = gate && !nested ? { waitMs: wait } : undefined;
        try {
          return await holdThrough(ctx, accessFor(ctx, live.host), live.lease, dir, command, true, source, gateHere, warmPool);
        } finally {
          if (typeof lock === "number") unlockAndRemove(lock, lockFile);
        }
      }
      err(`heijunka: another run already runs under HEIJUNKA_LEASE ${ref}; this one takes a lease of its own.`);
    } else {
      err(`heijunka: HEIJUNKA_LEASE ${ref} is not a live ${kind} lease that can take this run; it takes a lease of its own.`);
    }
  }
  const label = flagString(args, "label") ?? wl?.name ?? command.join(" ").slice(0, 80);
  const acquireStart = Date.now();
  const result = await acquireFor(ctx, args, kind, {
    label,
    ttlMs: HOLD_RENEW_MS,
    waitMs: wait,
    commit,
    commitIfRemote: deferRemoteSnapshot,
    inQueue: Boolean(args.flags["in-queue"]) || Boolean(wl?.queue),
    gate,
    needs: needsRes.checks,
    allNeeds: needsRes.allNeeds,
    costCores: tuning.costCores ?? spec?.cost?.cores,
    costMemGib: tuning.costMemGib ?? spec?.cost?.mem_gib,
    exclusive: spec?.exclusive === "host" ? "host" : undefined,
    port: portNumber(args, wl?.port),
    prefer: preferRole(args, wl?.prefer),
  });
  if (!result.ok) return reportNoRoom(result, false);
  const acquireWaitMs = Date.now() - acquireStart;
  err(`heijunka: ${describeLease(result.lease, headroomOf(result))}`);
  const access = accessFor(ctx, result.view.host);
  let effectiveSource = source;
  // Local in-place fast path: when snapshot mode is "remote" or "auto" and placement picked THIS
  // machine, run directly in `--dir` without snapshotting or cloning.
  let enteredHold = false;
  try {
    if (deferRemoteSnapshot && !access.local) {
      const remoteSnap = await snapshotSource(dir);
      if ("outside" in remoteSnap) {
        effectiveSource = null;
      } else if ("error" in remoteSnap) {
        await access.release(result.lease.id, ctx.holder);
        err(`heijunka: ${remoteSnap.error}`);
        return 2;
      } else {
        err(`heijunka: snapshot ${remoteSnap.sha.slice(0, 12)} of ${dir} (${remoteSnap.changed} changed file${remoteSnap.changed === 1 ? "" : "s"})`);
        effectiveSource = remoteSnap;
      }
    }
    const ownGate = result.lease.gate === 1 && result.lease.landing !== 1 ? { waitMs: wait } : undefined;
    const metricEnv: Record<string, string> = {
      HEIJUNKA_METRIC_REQ_KIND: requestedKind,
      HEIJUNKA_METRIC_WAIT_MS: String(acquireWaitMs),
      ...(tuning.reason ? { HEIJUNKA_METRIC_AUTO_TUNED: tuning.reason } : {}),
    };
    enteredHold = true;
    return await holdThrough(ctx, access, result.lease, dir, command, false, effectiveSource, ownGate, warmPool, metricEnv);
  } catch (error) {
    if (!enteredHold) {
      await access.release(result.lease.id, ctx.holder).catch(() => {});
    }
    throw error;
  }
}

export type RunPlacedOptions = {
  command: string[];
  dir?: string;
  kind?: LeaseKind;
  workload?: string;
  host?: string;
  lease?: string;
  commit?: string;
  snapshot?: boolean;
  needs?: string[];
  wait?: string;
  gate?: boolean;
  label?: string;
  inQueue?: boolean;
  prefer?: PreferRole;
  port?: number;
  warmPool?: number;
  env?: Record<string, string | undefined>;
};

export type RunPlacedResult = {
  code: number;
  stdout: string;
  stderr: string;
  host?: string;
  lease?: string;
};

/**
 * Programmatic `heijunka run` for the MCP server: captures stdout and stderr cleanly without
 * touching process.stdout (which carries MCP JSON-RPC frames).
 */
export async function runPlaced(o: RunPlacedOptions): Promise<RunPlacedResult> {
  const argv: string[] = [];
  if (o.kind) argv.push("--kind", o.kind);
  if (o.workload) argv.push("--workload", o.workload);
  if (o.host) argv.push("--host", o.host);
  if (o.lease) argv.push("--lease", o.lease);
  if (o.commit) argv.push("--commit", o.commit);
  if (o.snapshot) argv.push("--snapshot");
  if (o.needs?.length) argv.push("--needs", o.needs.join(","));
  if (o.wait) argv.push(`--wait=${o.wait}`);
  if (o.gate) argv.push("--gate");
  if (o.label) argv.push("--label", o.label);
  if (o.inQueue) argv.push("--in-queue");
  if (o.prefer) argv.push("--prefer", o.prefer);
  if (o.port !== undefined) argv.push("--port", String(o.port));
  if (o.warmPool !== undefined) argv.push(o.warmPool === 0 ? "--no-warm-pool" : `--warm-pool=${o.warmPool}`);
  if (o.dir) argv.push("--dir", o.dir);
  argv.push("--", ...o.command);

  const { selfCommand } = await import("../core/self.ts");
  const { run: execRun } = await import("../adapters/exec.ts");
  const baseCmd =
    o.env?.HEIJUNKA_BIN
      ? [...o.env.HEIJUNKA_BIN.split(" ").filter(Boolean), "run", ...argv]
      : Bun.main.endsWith(".test.ts")
        ? [process.execPath, resolve(import.meta.dir, "main.ts"), "run", ...argv]
        : selfCommand("run", ...argv);
  const r = await execRun(baseCmd, { cwd: o.dir, env: o.env });
  const leaseMatch = /(?:lease|running under lease) ([0-9A-Z]{26}@\S+) on (\S+)/.exec(r.stderr);
  return {
    code: r.code ?? 1,
    stdout: r.stdout,
    stderr: r.stderr,
    lease: leaseMatch?.[1],
    host: leaseMatch?.[2]?.replace(/:$/, ""),
  };
}

/**
 * This run is inside the command of the hold that runs the gate under `lease`: the lease holds the
 * host's gate now (a live mark, or a gate or landing lease), the hold set HEIJUNKA_GATE to the lease
 * and HEIJUNKA_GATE_HOLDER to its pid, the lease stores that pid as its gate's hold with the start
 * time the process still has (markGate), and that process is an ancestor of this one. A caller that
 * sets the two itself names no hold the lease stores, or is no descendant of it, so it waits for the
 * host's gate as any gate does.
 */
export function nestedGate(env: Record<string, string | undefined>, lease: LeaseRow): boolean {
  const holder = Number(env.HEIJUNKA_GATE_HOLDER);
  const holdsGate = lease.gate === 1 || lease.landing === 1;
  if (!holdsGate || env.HEIJUNKA_GATE !== leaseRef(lease) || !Number.isInteger(holder) || holder <= 1 || holder !== lease.gate_pid) return false;
  return lease.gate_started != null && processStarted(holder) === lease.gate_started && isAncestor(holder);
}

const lockName = (ref: string) => ref.replace(/[^\w@.-]/g, "_");

/**
 * One gate nested in a gate's hold at a time: `x & y` in a gate's command would run two full gates at
 * once. The lock's file names the run that holds it; a gate nested inside that run, at any depth, runs
 * within it and takes no lock (null). Another waits up to `waitMs` (--wait) for the lock, then gets
 * "busy". The open file that holds the lock, or null too on a platform without flock.
 */
async function nestedGateLock(file: string, ref: string, waitMs: number, env: Record<string, string | undefined>): Promise<number | null | "busy"> {
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    const fd = tryLock(file);
    if (fd !== "busy") {
      if (fd !== null) {
        ftruncateSync(fd, 0);
        writeSync(fd, String(process.pid));
      }
      return fd;
    }
    let owner = 0;
    try {
      owner = Number(readFileSync(file, "utf8"));
    } catch {
      // Removed under the read: the next look takes the lock.
    }
    if (Number.isInteger(owner) && owner > 1 && isAncestor(owner)) return null;
    const step = waitDelay(attempt, env);
    if (Date.now() + step > deadline) return "busy";
    if (attempt === 0) err(`heijunka: another gate nested in the gate under lease ${ref} runs; this one waits up to ${Math.round(waitMs / 60_000)} min.`);
    await Bun.sleep(step);
  }
}

/**
 * The command names a full gate: one of the policy's gate script `names` (gates.commands), as a word
 * anywhere in it (a `sh -c` script included), alone or as `<name>:<suite>`. For a name `check`:
 * `bun run check`, `bun scripts/check.ts`, `bun run check:unit`. A gate fans out into dozens of
 * processes once it starts, far past the cost that admission reserves for a heavy run, so the run
 * says so without --gate: every caller of one (a pre-push hook in any work tree, an agent's own gate)
 * gets the rule at once.
 */
export function isGateCommand(command: string[], names: readonly string[]): boolean {
  if (!names.length) return false;
  const alternatives = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(?:^|[^\\w:-])(?:${alternatives})(?::[\\w:-]+)?(?![\\w:-])`).test(command.join(" "));
}

/** After the pipe ends, the holder gets this long to bring back its exit: its stop's grace, and time to release the lease. */
const SSH_DRAIN_MS = STOP_GRACE_MS + 15_000;
/** A commit run's holder also removes its tree (a filled node_modules can take a minute). */
const COMMIT_DRAIN_MS = 3 * 60_000;

/**
 * Run `heijunka lease hold` as a child: heijunka itself on this machine, ssh to another. Its stdin
 * is a pipe that only this process holds: when this process stops or dies (even by SIGKILL), the
 * pipe closes, the holder reads the end of its input and ends the command's group, then releases
 * the lease. The child runs in its own process group, so a terminal Ctrl-C reaches only this
 * process, which closes the pipe and waits for the holder's exit. If the holder never started
 * (ssh failed, or an old heijunka there), this side releases the lease (one retry when that fails)
 * and returns EXIT_NOT_STARTED, as for a failed send and an older holder. A shared ssh master that
 * refuses one more session gets one retry on a connection of its own. With a commit, another host
 * first gets the commit (a failed send gets one retry), and the holder runs in a clean tree of it
 * made from the repository. A sent commit whose holder never started has its ref removed here, and
 * so does a holder whose mark names no tree of the commit (an older heijunka): it is stopped at once.
 * A removal that fails is done again by the host's release of the lease, and once more here after it.
 * `gate`: the command is a full gate under a lease taken for other work; the holder marks the lease
 * (hold.ts), and a holder whose mark does not say `gate` (an older heijunka) is stopped at once.
 */
async function holdThrough(
  ctx: HostCtx,
  access: HostAccess,
  lease: LeaseRow,
  dir: string,
  command: string[],
  keep: boolean,
  source: CommitSource | null,
  gate?: { waitMs: number },
  warmPool = 0,
  metricEnv?: Record<string, string>,
): Promise<number> {
  const at = source ? source.repo : dir;
  const commit = source ? { sha: source.sha, run: newRunId(lease.id), subdir: source.subdir } : undefined;
  const hold = (mux?: boolean) =>
    access.holdArgv(lease.id, at, command, { keep, mux, commit, gate, warmPool: commit ? warmPool : 0, slug: ctx.mail.project.slug, metricEnv });
  const run: HoldRun = { stopped: null, child: null };
  const stopCode = () => 128 + (constants.signals[run.stopped!] ?? 0);
  const stop = (signal: NodeJS.Signals) => {
    if (run.stopped) return;
    run.stopped = signal;
    run.child?.stdin!.end();
    // ssh can outlive its ended pipe. A holder on this machine ends once its cleanup is done; a SIGKILL
    // would cut the cleanup short and leave its tree.
    if (run.child && !access.local) setTimeout(() => run.child?.kill("SIGKILL"), commit ? COMMIT_DRAIN_MS : SSH_DRAIN_MS).unref();
  };
  const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => [s, () => stop(s)] as const);
  for (const [s, h] of signals) process.on(s, h);
  let held = false;
  let sent = false;
  let older = false;
  // false: a drop of the sent ref failed, so it is tried once more after the release.
  let dropped = true;
  try {
    if (source && commit && !access.local) {
      const sha = source.sha.slice(0, 12);
      let failed = await sendCommit(access.host, source, commit.run, ctx.env);
      if (failed && !run.stopped) {
        err(`heijunka: cannot send ${sha} to ${access.host.name}: ${failed}; trying once more.`);
        failed = await sendCommit(access.host, source, commit.run, ctx.env);
      }
      if (failed) {
        // A send that timed out can have written the ref there before it gave up.
        dropped = await dropSentCommit(access.host, source, commit.run, ctx.env);
        err(`heijunka: cannot send ${sha} to ${access.host.name}: ${failed}`);
        return run.stopped ? stopCode() : EXIT_NOT_STARTED;
      }
      sent = true;
    }
    if (run.stopped) return stopCode();
    const expect = { sha: commit?.sha, gate: Boolean(gate) };
    const childEnv = access.local && metricEnv ? metricEnv : undefined;
    let once = await holdOnce(ctx, hold(), run, expect, childEnv);
    if (!once.held && !run.stopped && MUX_REFUSED.test(once.early)) {
      err("heijunka: the shared ssh connection refused a session; retrying on a connection of its own.");
      once = await holdOnce(ctx, hold(false), run, expect, childEnv);
    }
    held = once.held;
    older = once.older !== null;
    if (once.older === "commit") {
      err(`heijunka: the heijunka on ${access.host.name} names no clean tree of ${source!.sha.slice(0, 12)} in its hold, so it would run the command in ${at} itself; the run stopped. Update heijunka there.`);
      return EXIT_NOT_STARTED;
    }
    if (once.older === "gate") {
      err(`heijunka: the heijunka on ${access.host.name} cannot mark lease ${leaseRef(lease)} a full gate (--gate), so it would run the gate beside others; the run stopped. Update heijunka there.`);
      return EXIT_NOT_STARTED;
    }
    if (run.stopped) return stopCode();
    // No mark: the holder never started (ssh failed, or the heijunka there could not hold), so neither did the command.
    return held ? once.code : EXIT_NOT_STARTED;
  } finally {
    if (sent && (!held || older) && source && commit) dropped = await dropSentCommit(access.host, source, commit.run, ctx.env);
    for (const [s, h] of signals) process.off(s, h);
    if (!held && !keep) {
      let r = await access.release(lease.id, ctx.holder);
      if (r.error) {
        err(`heijunka: could not release ${leaseRef(lease)}: ${r.error}; trying once more.`);
        r = await access.release(lease.id, ctx.holder);
      }
      if (r.error) err(`heijunka: could not release ${leaseRef(lease)}: ${r.error}. It stays reserved until it expires at ${clock(lease.expires_at)}.`);
    }
    // The host's release drops such a ref only in a repository it has a note of, and a task's lease
    // (keep) has no release here: one more drop, after the release, covers both.
    if (!dropped && source && commit && !(await dropSentCommit(access.host, source, commit.run, ctx.env))) {
      err(`heijunka: could not remove ${runRef(commit.run)} from ${source.repo} on ${access.host.name}; remove it there with git update-ref -d.`);
    }
  }
}

type HoldRun = { stopped: NodeJS.Signals | null; child: ChildProcess | null };

/** A hold mark of a holder that marks its lease a gate (holdMark). */
const GATE_MARK = new RegExp(`^${HOLD_MARK} \\S+ gate(?: |$)`);

/**
 * One run of the holder child. `early`: its stderr before the hold mark (ssh's own errors). With
 * `sha`, a mark that names no tree of that commit is an older holder; with `gate`, so is a mark that
 * does not say `gate`. `older` names what it lacks, and its pipe ends at once, so it stops the command
 * it started.
 */
async function holdOnce(
  ctx: HostCtx,
  argv: string[],
  run: HoldRun,
  expect: { sha?: string; gate: boolean },
  extraEnv?: Record<string, string>,
): Promise<{ code: number; held: boolean; early: string; older: "commit" | "gate" | null }> {
  let held = false;
  let older: "commit" | "gate" | null = null;
  let early = "";
  // Until the mark, stderr goes through line by line, and the mark line itself is dropped.
  let pending = "";
  const child = spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "inherit", "pipe"], detached: true, env: { ...process.env, ...ctx.env, ...(extraEnv ?? {}) } });
  run.child = child;
  if (run.stopped) child.stdin!.end();
  child.stderr!.on("data", (chunk: Buffer) => {
    if (held) {
      process.stderr.write(chunk);
      return;
    }
    const lines = (pending + chunk.toString()).split("\n");
    pending = lines.pop()!;
    for (const [i, line] of lines.entries()) {
      if (!line.startsWith(HOLD_MARK)) {
        early += `${line}\n`;
        process.stderr.write(`${line}\n`);
        continue;
      }
      held = true;
      older = expect.gate && !GATE_MARK.test(line) ? "gate" : expect.sha && !line.includes(` commit ${expect.sha} tree `) ? "commit" : null;
      if (older) child.stdin!.end();
      const rest = [...lines.slice(i + 1), pending].join("\n");
      if (rest) process.stderr.write(rest);
      return;
    }
  });
  child.stderr!.on("end", () => {
    if (held || !pending) return;
    early += pending;
    process.stderr.write(pending);
  });
  const code = await new Promise<number>((done) => {
    child.once("error", () => done(255));
    child.once("close", (c, s) => done(c ?? 128 + (constants.signals[s ?? "SIGKILL"] ?? 9)));
  });
  run.child = null;
  return { code, held, early, older };
}

export type SelfMetricsPayload = {
  host: string;
  at: number;
  hours: number;
  agent_procs: number;
  warm_pool: { used: number; total: number; repos: number };
  samples: ReturnType<typeof queryHostSamples>;
  runs: ReturnType<typeof queryRunMetrics>;
  governors: ReturnType<typeof listGovernorRows>;
  tune_events: ReturnType<typeof listTuneEvents>;
  landq: ReturnType<typeof readLocalDevLogs>["landq"];
  static_checks: ReturnType<typeof readLocalDevLogs>["staticChecks"];
};

function downsample<T>(rows: T[], maxPoints: number): T[] {
  if (rows.length <= maxPoints) return rows;
  const out: T[] = [];
  const step = (rows.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(rows[Math.round(i * step)]!);
  }
  return out;
}

export function collectSelfMetrics(ctx: HostCtx & { policy: Policy }, hours = 24, now = Date.now()): SelfMetricsPayload {
  const sinceMs = now - hours * 3_600_000;
  const selfName = configuredHosts(ctx.policy, ctx.env).find((h) => h.ssh === null)?.name ?? hostLabel(ctx.env);
  const logs = readLocalDevLogs(ctx.env);
  return {
    host: selfName,
    at: now,
    hours,
    agent_procs: countAgentProcesses(),
    warm_pool: inspectWarmPool(ctx.env),
    samples: downsample(queryHostSamples(ctx.db, sinceMs, undefined, 5000), 240),
    runs: queryRunMetrics(ctx.db, sinceMs, 200),
    governors: listGovernorRows(ctx.db),
    tune_events: listTuneEvents(ctx.db, sinceMs, 100),
    landq: logs.landq,
    static_checks: logs.staticChecks,
  };
}

export async function fetchFleetMetrics(
  ctx: HostCtx & { policy: Policy },
  hours = 24,
  now = Date.now(),
): Promise<Map<string, SelfMetricsPayload>> {
  const results = new Map<string, SelfMetricsPayload>();
  const hosts = configuredHosts(ctx.policy, ctx.env);
  await Promise.all(
    hosts.map(async (h) => {
      if (h.ssh === null) {
        results.set(h.name, collectSelfMetrics(ctx, hours, now));
        return;
      }
      const access = accessFor(ctx, h);
      const r = await access.heijunka(["metrics", "--self", "--hours", String(hours), "--json"], 10_000);
      if (!r.error && r.code === 0) {
        try {
          const parsed = JSON.parse(r.stdout) as SelfMetricsPayload;
          results.set(h.name, { ...parsed, host: h.name });
        } catch {}
      }
    }),
  );
  return results;
}

/** `heijunka metrics [--self] [--hours 24] [--dir <dir>] [--json]` */
export async function metricsCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["hours", "dir"]);
  const hours = Math.max(1, Math.min(720, Number(flagString(args, "hours") ?? "24") || 24));
  const ctx = hostCtx(flagString(args, "dir"));
  if (args.flags.self) {
    out(JSON.stringify(collectSelfMetrics(ctx, hours)));
    return 0;
  }
  const byHost = await fetchFleetMetrics(ctx, hours);
  const payload = Object.fromEntries(byHost.entries());
  if (args.flags.json) {
    out(JSON.stringify(payload, null, 2));
    return 0;
  }
  for (const [name, m] of byHost) {
    const warmHits = m.runs.filter((r) => r.warm_hit === 1).length;
    const govs = m.governors.filter((g) => g.dynamic_cap < g.max_cap).map((g) => `${g.kind}=${g.dynamic_cap}/${g.max_cap}`);
    out(
      `${name.padEnd(10)} agents=${m.agent_procs}  warm_pool=${m.warm_pool.used}/${m.warm_pool.total}  samples=${m.samples.length}  runs=${m.runs.length} (warm=${warmHits})  tune_events=${m.tune_events.length}${govs.length ? `  governor=[${govs.join(",")}]` : ""}`,
    );
  }
  return 0;
}

/** `heijunka diagnose [--hours 24] [--dir <dir>] [--json]` */
export async function diagnoseCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["hours", "dir"]);
  const hours = Math.max(1, Math.min(720, Number(flagString(args, "hours") ?? "24") || 24));
  const ctx = hostCtx(flagString(args, "dir"));
  const now = Date.now();
  const [views, fleetMetrics] = await Promise.all([
    probeHosts(ctx, undefined, ctx.policy.capabilities.checks),
    fetchFleetMetrics(ctx, hours, now),
  ]);
  const samples = [...fleetMetrics.values()].flatMap((m) => m.samples);
  const runs = [...fleetMetrics.values()].flatMap((m) => m.runs).sort((a, b) => b.ts - a.ts);
  const governors = [...fleetMetrics.values()].flatMap((m) => m.governors);
  const agentProcsByHost: Record<string, number> = {};
  for (const [host, m] of fleetMetrics) agentProcsByHost[host] = m.agent_procs;
  const refusals = recentRefusals(ctx.db, now - RECENT_MS).map((r) => ({
    at: r.at,
    kind: r.kind,
    actor: r.requester,
    label: r.label ?? undefined,
    hosts: r.hosts.map((hr) => ({ host: hr.host, causes: hr.causes.map((c) => c.cause) })),
  }));
  const report = diagnoseFleet({ views, samples, runs, governors, refusals, agentProcsByHost, now });
  out(args.flags.json ? JSON.stringify(report, null, 2) : formatDiagnose(report));
  return report.ok ? 0 : 1;
}
