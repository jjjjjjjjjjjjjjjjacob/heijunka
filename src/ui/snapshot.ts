// Aggregates live fleet probes, remote SQLite telemetry, tasks, instances, warm-pool state,
// landq trains, static-checks timings, and optional GitHub CI runs into a single
// FleetDashboardSnapshot powering `heijunka ui` (Obsidian 2D graph, 3D spatial view, Gantt, metrics).

import { spawnSync } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { which } from "../adapters/exec.ts";
import { openContext } from "../mail/context.ts";
import { loadPolicy } from "../core/config.ts";
import { configuredHosts, effectiveCapabilities, type HostView, loadPerCore } from "../hosts/hosts.ts";
import { accessFor, type HostCtx, probeHosts } from "../hosts/access.ts";
import { GIB, queuedOf } from "../hosts/admission.ts";
import { CORE_LEASE_KINDS } from "../hosts/leases.ts";
import { admissionOf } from "../hosts/hosts.ts";
import { recentRefusals } from "../hosts/refusals.ts";
import { diagnoseFleet } from "../hosts/diagnose.ts";
import { collectSelfMetrics, type SelfMetricsPayload } from "../cli/host-commands.ts";
import { hostLabel } from "../programs/store.ts";
import { isPidAlive, listInstances } from "../store/repo.ts";
import { listTasks } from "../tasks/tasks.ts";
import { maskProjectCredentials, projectReader, type ProjectReader } from "./project-snapshot.ts";
import type {
  CiRunSummary,
  FleetDashboardSnapshot,
  FleetHostCard,
  GanttItem,
  GraphEdge,
  GraphNode,
  GraphNodeStatus,
  InstanceSummary,
  LiveAgentProcess,
  TaskSummary,
} from "./types.ts";

/** Turn a task brief into a crisp human-readable title (never an opaque ULID hash). */
export function taskTitle(brief: string, fallbackId = ""): string {
  const cleaned = brief
    .replace(/^#+\s*/gm, "")
    .replace(/^(?:task|objective|goal|brief)\s*:\s*/i, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!cleaned) return fallbackId ? `Task ${fallbackId.slice(-8)}` : "Untitled task";
  const sentence = cleaned.split(/(?<=[.!?])\s+/)[0] ?? cleaned;
  const pick = sentence.length >= 16 && sentence.length <= 76 ? sentence : cleaned;
  return pick.length > 76 ? `${pick.slice(0, 73).trimEnd()}…` : pick;
}

function gitBranchAndProject(cwd: string | null, cache: Map<string, { project: string; branch: string | null }>): { project: string; branch: string | null } {
  if (!cwd) return { project: "unknown", branch: null };
  const hit = cache.get(cwd);
  if (hit) return hit;
  let project = basename(cwd) || cwd;
  let branch: string | null = null;
  if (existsSync(cwd)) {
    try {
      const top = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 1500 });
      if (top.status === 0 && top.stdout.trim()) project = basename(top.stdout.trim()) || project;
      const br = spawnSync("git", ["-C", cwd, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", timeout: 1500 });
      if (br.status === 0 && br.stdout.trim()) branch = br.stdout.trim();
    } catch {}
  }
  const out = { project, branch };
  cache.set(cwd, out);
  return out;
}

const AGENT_BIN_RE = /\b(claude|codex|agy|opencode|pi|gemini)\b/;

/** Inspect live local CLI agent processes to surface their project & git branch (not just process counts). */
function discoverLocalLiveAgents(
  localHost: string,
  instancesByPid: Map<number, InstanceSummary>,
  gitCache: Map<string, { project: string; branch: string | null }>,
): LiveAgentProcess[] {
  try {
    const ps = spawnSync("ps", ["-eo", "pid=,comm=,args="], { encoding: "utf8", timeout: 2000 });
    if (ps.status !== 0 || !ps.stdout) return [];
    const found: Array<{ pid: number; harness: string }> = [];
    for (const line of ps.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!Number.isFinite(pid) || pid === process.pid) continue;
      const comm = basename(m[2]!);
      const args = m[3] ?? "";
      // Match real CLI agent binaries (ignore shell wrappers, grep, or heijunka itself).
      if (/^(claude|codex|agy|opencode|pi)$/.test(comm)) {
        found.push({ pid, harness: comm });
      } else if (/(^|\/)(claude|codex|agy|opencode|pi)(\s|$)/.test(args) && !/heijunka|grep|awk|ps\s/.test(args)) {
        const hit = AGENT_BIN_RE.exec(args);
        if (hit) found.push({ pid, harness: hit[1]! });
      }
      if (found.length >= 24) break;
    }
    if (!found.length) return [];

    // Resolve cwds in one fast batch (lsof on macOS, /proc/<pid>/cwd on Linux).
    const cwdByPid = new Map<number, string>();
    if (process.platform === "linux") {
      for (const f of found) {
        try {
          cwdByPid.set(f.pid, readlinkSync(`/proc/${f.pid}/cwd`));
        } catch {}
      }
    } else if (process.platform === "darwin") {
      const lsof = spawnSync("lsof", ["-a", "-d", "cwd", "-Fn", "-p", found.map((f) => String(f.pid)).join(",")], {
        encoding: "utf8",
        timeout: 2500,
      });
      if (lsof.status === 0 && lsof.stdout) {
        let curPid: number | null = null;
        for (const line of lsof.stdout.split("\n")) {
          if (line.startsWith("p")) curPid = Number(line.slice(1));
          else if (line.startsWith("n") && curPid != null) cwdByPid.set(curPid, line.slice(1));
        }
      }
    }

    return found.map((f) => {
      const inst = instancesByPid.get(f.pid) ?? null;
      const cwd = inst?.cwd ?? cwdByPid.get(f.pid) ?? null;
      const git = gitBranchAndProject(cwd, gitCache);
      return {
        pid: f.pid,
        harness: inst?.harness ?? f.harness,
        host: localHost,
        cwd,
        project: inst?.project_slug ?? git.project,
        branch: inst?.branch ?? git.branch,
        instance_id: inst?.id ?? null,
        task_title: inst?.active_task_title ?? null,
      };
    });
  } catch {
    return [];
  }
}

type Env = Record<string, string | undefined>;

const RECENT_REFUSAL_MS = 3_600_000;
const GANTT_WINDOW_MS = 60 * 60_000;
const CI_CACHE_TTL_MS = 120_000;

let cachedCi: { at: number; runs: CiRunSummary[] } | null = null;

function fetchRecentCiRuns(cwd?: string, fallbackDirs: string[] = [], now = Date.now()): CiRunSummary[] {
  if (cachedCi && now - cachedCi.at < CI_CACHE_TTL_MS) return cachedCi.runs;
  const ghBin = which("gh") ?? "gh";
  const candidates = [cwd, ...fallbackDirs].filter((d): d is string => typeof d === "string" && d.length > 0 && existsSync(d));
  for (const dir of candidates.length ? candidates : [undefined]) {
    try {
      const r = spawnSync(
        ghBin,
        ["run", "list", "--limit", "15", "--json", "databaseId,name,headBranch,status,conclusion,createdAt,updatedAt,url"],
        { cwd: dir, encoding: "utf8", timeout: 4000 },
      );
      if (r.status !== 0 || !r.stdout.trim()) continue;
      const parsed = JSON.parse(r.stdout) as Array<{
        databaseId: number;
        name: string;
        headBranch: string;
        status: string;
        conclusion: string;
        createdAt: string;
        updatedAt: string;
        url: string;
      }>;
      const runs: CiRunSummary[] = parsed.map((x) => {
        const s = Date.parse(x.createdAt);
        const e = Date.parse(x.updatedAt);
        const dur = Number.isFinite(s) && Number.isFinite(e) && e >= s ? Math.round((e - s) / 1000) : null;
        return {
          id: x.databaseId,
          name: x.name,
          branch: x.headBranch,
          status: x.status,
          conclusion: x.conclusion || x.status,
          duration_s: dur,
          created_at: x.createdAt,
          url: x.url,
        };
      });
      cachedCi = { at: now, runs };
      return runs;
    } catch {}
  }
  cachedCi = { at: now, runs: [] };
  return [];
}

async function fetchMetricsWithTimeout(
  ctx: HostCtx & { policy: ReturnType<typeof loadPolicy>["value"] },
  hours: number,
  now: number,
): Promise<Map<string, SelfMetricsPayload>> {
  const out = new Map<string, SelfMetricsPayload>();
  const hosts = configuredHosts(ctx.policy, ctx.env);
  await Promise.all(
    hosts.map(async (h) => {
      if (h.ssh === null) {
        out.set(h.name, collectSelfMetrics(ctx, hours, now));
        return;
      }
      const r = await accessFor(ctx, h).heijunka(["metrics", "--self", "--hours", String(hours), "--json"], 6000);
      if (!r.error && r.code === 0) {
        try {
          out.set(h.name, { ...(JSON.parse(r.stdout) as SelfMetricsPayload), host: h.name });
        } catch {}
      }
    }),
  );
  return out;
}

function hostStatusOf(card: FleetHostCard): GraphNodeStatus {
  if (!card.reachable) return "critical";
  if (card.leases.some((l) => l.landing)) return "landing";
  if (card.swapPagesS > 64 || card.pressure === "critical") return "critical";
  if (card.loadPerCore > 1.0 || card.pressure === "warn") return "warn";
  if (card.leases.length > 0 || card.agentProcs > 0) return "working";
  return "active";
}

function buildGraph(
  hosts: FleetHostCard[],
  tasks: TaskSummary[],
  instances: InstanceSummary[],
  projects: Array<{ key: string; slug: string; root: string }>,
  landq: FleetDashboardSnapshot["landq"],
  refusals: FleetDashboardSnapshot["refusals"],
  now: number,
  landqHostName?: string | null,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const nodeIds = new Set<string>();
  const addNode = (n: GraphNode) => {
    if (nodeIds.has(n.id)) return;
    nodeIds.add(n.id);
    nodes.push(n);
  };

  // 1. Host nodes + mesh links
  for (const h of hosts) {
    addNode({
      id: `host:${h.name}`,
      kind: "host",
      label: h.name,
      sublabel: `${h.role} · ${h.cores}c/${Math.round(h.memTotalGb)}G`,
      host: h.name,
      group: h.name,
      status: hostStatusOf(h),
      weight: Math.max(1.4, Math.min(2.8, h.cores / 10)),
      metrics: {
        role: h.role,
        load_per_core: Number(h.loadPerCore.toFixed(2)),
        mem_avail_gb: Number(h.memAvailGb.toFixed(1)),
        mem_total_gb: Number(h.memTotalGb.toFixed(0)),
        swap_gb: Number(h.swapGb.toFixed(1)),
        swap_pages_s: Math.round(h.swapPagesS),
        agents: h.agentProcs,
        leases: h.leases.length,
        warm_pool: `${h.warmPool.used}/${h.warmPool.total}`,
      },
    });
  }
  for (let i = 0; i < hosts.length; i++) {
    for (let j = i + 1; j < hosts.length; j++) {
      const a = hosts[i]!;
      const b = hosts[j]!;
      edges.push({
        id: `mesh:${a.name}:${b.name}`,
        source: `host:${a.name}`,
        target: `host:${b.name}`,
        kind: "mesh",
        label: "ssh mesh",
        active: a.reachable && b.reachable,
        status: a.reachable && b.reachable ? "ok" : "error",
      });
    }
  }

  // 2. Repo nodes (from real registered projects; exclude ephemeral temp dirs)
  const realProjects = projects
    .filter((p) => !/^\/(?:tmp|private\/tmp|var\/folders|private\/var\/folders)\//.test(p.root))
    .slice(0, 6);
  for (const p of realProjects) {
    const rid = `repo:${p.key}`;
    addNode({
      id: rid,
      kind: "repo",
      label: p.slug,
      sublabel: "project",
      group: p.slug,
      status: "active",
      weight: 1.2,
      metrics: { root: p.root, key: p.key },
    });
    // Connect each repo to hosts that hold warm-pool slots or are reachable workers/interactive hosts
    for (const h of hosts) {
      if (!h.reachable) continue;
      if (h.warmPool.total > 0 || h.leases.some((l) => l.holder.includes(`@${p.slug}`)) || h.role === "interactive") {
        edges.push({
          id: `edge:repo-host:${p.key}:${h.name}`,
          source: rid,
          target: `host:${h.name}`,
          kind: "warm_pool",
          label: h.warmPool.total > 0 ? `pool ${h.warmPool.used}/${h.warmPool.total}` : "repo",
          active: h.warmPool.used > 0 || h.leases.some((l) => l.holder.includes(`@${p.slug}`)),
          status: "ok",
        });
      }
    }
  }

  // 3. Active leases attached to hosts (and cross-host origin arrows!)
  const hostNames = new Set(hosts.map((h) => h.name));
  for (const h of hosts) {
    for (const l of h.leases) {
      const lid = `lease:${l.id}`;
      addNode({
        id: lid,
        kind: l.landing ? "landq" : "lease",
        label: l.label || `${l.kind} lease`,
        sublabel: l.landing ? "landing" : l.gate ? "full gate" : l.kind,
        host: h.name,
        group: h.name,
        status: l.landing ? "landing" : "working",
        weight: l.landing || l.gate ? 1.35 : l.kind === "heavy" ? 1.15 : 0.85,
        metrics: {
          kind: l.kind,
          holder: l.holder,
          age_s: Math.max(0, Math.round((now - l.acquired_at) / 1000)),
          ...(l.port != null ? { port: l.port } : {}),
        },
      });
      edges.push({
        id: `edge:lease:${l.id}`,
        source: `host:${h.name}`,
        target: lid,
        kind: l.landing ? "landq" : "lease",
        label: l.landing ? "landing" : l.kind,
        active: true,
        status: "ok",
      });
      // Connect remote caller host if holder says "X on <origin>"
      const onMatch = l.holder.match(/\bon\s+(\S+)$/);
      if (onMatch) {
        const rawOrigin = onMatch[1]!.toLowerCase();
        const originHost = hosts.find((cand) => {
          if (cand.name === h.name) return false;
          const cname = cand.name.toLowerCase();
          return cname === rawOrigin || rawOrigin.includes(cname) || (rawOrigin.length >= 3 && cname.startsWith(rawOrigin));
        });
        if (originHost) {
          edges.push({
            id: `edge:deleg:${l.id}`,
            source: `host:${originHost.name}`,
            target: lid,
            kind: "mail",
            label: "placed",
            active: true,
            status: "ok",
          });
        }
      }
    }

    // Visual agent-cluster node per host when live CLI agents exist
    if (h.agentProcs > 0) {
      const aid = `agents:${h.name}`;
      addNode({
        id: aid,
        kind: "swarm",
        label: `${h.agentProcs} agent${h.agentProcs === 1 ? "" : "s"}`,
        sublabel: `live on ${h.name}`,
        host: h.name,
        group: h.name,
        status: h.agentProcs > 20 && h.role === "interactive" ? "warn" : "working",
        weight: Math.min(1.6, 0.8 + h.agentProcs * 0.04),
        metrics: { processes: h.agentProcs, host: h.name },
      });
      edges.push({
        id: `edge:agents:${h.name}`,
        source: `host:${h.name}`,
        target: aid,
        kind: "task",
        label: "agents",
        active: true,
        status: h.agentProcs > 20 && h.role === "interactive" ? "warn" : "ok",
      });
    }
  }

  // 4. Registered agent instances (coordinators / roles / sessions)
  const fallbackAnchor = hosts.find((h) => h.local)?.name ?? hosts[0]?.name;
  for (const inst of instances.slice(0, 18)) {
    const iid = `inst:${inst.id}`;
    const isCoord = inst.role.includes("orchestrat") || inst.role.includes("coord");
    const shortRole = inst.mode === "adhoc" ? `${inst.harness} session` : inst.role;
    const nodeLabel = inst.active_task_title
      ? `${shortRole}: ${inst.active_task_title.slice(0, 30)}${inst.active_task_title.length > 30 ? "…" : ""}`
      : `${shortRole} · ${inst.project_slug}`;
    const subParts = [
      inst.model ? `${inst.harness}/${inst.model}` : inst.harness,
      inst.branch ? inst.branch : null,
      inst.unread > 0 ? `${inst.unread} unread` : null,
    ].filter(Boolean);
    addNode({
      id: iid,
      kind: isCoord ? "coordinator" : "agent",
      label: nodeLabel,
      sublabel: subParts.join(" · ") || inst.mode,
      group: inst.project_slug,
      status: inst.alive ? "working" : inst.unread > 0 ? "waiting" : "idle",
      weight: isCoord ? 1.25 : 0.85,
      metrics: {
        project: inst.project_slug,
        harness: inst.harness,
        ...(inst.model ? { model: inst.model } : {}),
        ...(inst.branch ? { branch: inst.branch } : {}),
        ...(inst.active_task_title ? { task: inst.active_task_title } : {}),
        mode: inst.mode,
        unread: inst.unread,
      },
    });
    const repoNodeId = nodeIds.has(`repo:${inst.project_key}`)
      ? `repo:${inst.project_key}`
      : fallbackAnchor
        ? `host:${fallbackAnchor}`
        : null;
    if (repoNodeId) {
      edges.push({
        id: `edge:inst-repo:${inst.id}`,
        source: repoNodeId,
        target: iid,
        kind: "mail",
        active: inst.alive || inst.unread > 0,
        status: "ok",
      });
    }
  }

  // 5. Open / active tasks (human-readable title + project + branch, never opaque ULID hashes)
  const primaryHost = hosts.find((h) => h.reachable)?.name;
  for (const t of tasks.filter((x) => x.status !== "closed" && x.status !== "done" && x.status !== "failed").slice(0, 12)) {
    const tid = `task:${t.id}`;
    const subParts = [t.project_slug, t.role, t.branch ?? t.status].filter(Boolean);
    addNode({
      id: tid,
      kind: "task",
      label: t.title,
      sublabel: subParts.join(" · "),
      host: t.host ?? undefined,
      group: t.project_slug,
      status: t.status === "in_progress" ? "working" : t.status === "blocked" ? "warn" : "waiting",
      weight: 0.95,
      metrics: {
        project: t.project_slug,
        status: t.status,
        role: t.role,
        ...(t.harness ? { harness: t.model ? `${t.harness}/${t.model}` : t.harness } : {}),
        ...(t.branch ? { branch: t.branch } : {}),
        ...(t.linear_ref ? { issue: t.linear_ref } : {}),
      },
    });
    const anchorHost = t.host && hostNames.has(t.host) ? t.host : primaryHost;
    if (anchorHost) {
      edges.push({
        id: `edge:task-host:${t.id}`,
        source: `host:${anchorHost}`,
        target: tid,
        kind: "task",
        label: t.status,
        active: t.status === "in_progress",
        status: "ok",
      });
    }
    if (t.project_key && nodeIds.has(`repo:${t.project_key}`)) {
      edges.push({
        id: `edge:task-repo:${t.id}`,
        source: `repo:${t.project_key}`,
        target: tid,
        kind: "task",
        label: t.role,
        active: t.status === "in_progress",
        status: "ok",
      });
    }
  }

  // 6. Recent landq merge-train node on the host reporting landq logs (or active landing / first worker)
  if (landq.length > 0) {
    const latest = landq[landq.length - 1]!;
    const trainHost =
      (landqHostName ? hosts.find((h) => h.name === landqHostName) : undefined) ??
      hosts.find((h) => h.leases.some((l) => l.landing)) ??
      hosts.find((h) => h.role === "worker") ??
      hosts[0];
    if (trainHost) {
      addNode({
        id: "landq:train",
        kind: "landq",
        label: `queue · ${latest.label}`,
        sublabel: latest.duration_s != null ? `${latest.status} (${latest.duration_s}s)` : latest.status,
        host: trainHost.name,
        group: trainHost.name,
        status: latest.status === "running" ? "landing" : latest.status === "failed" ? "critical" : "done",
        weight: 1.2,
        metrics: { latest_train: latest.label, status: latest.status, duration_s: latest.duration_s ?? 0, total_recent: landq.length },
      });
      edges.push({
        id: `edge:landq:${trainHost.name}`,
        source: `host:${trainHost.name}`,
        target: "landq:train",
        kind: "landq",
        label: "merge train",
        active: latest.status === "running",
        status: latest.status === "failed" ? "error" : "ok",
      });
    }
  }

  // 7. Recent refusal edges (last 30m, collapsed by actor -> host)
  const refusalCounts = new Map<string, { actor: string; host: string; count: number; causes: Set<string> }>();
  for (const r of refusals.filter((x) => now - x.at <= 1_800_000)) {
    for (const hr of r.hosts) {
      if (!hostNames.has(hr.host)) continue;
      const key = `${r.actor}=>${hr.host}`;
      const cur = refusalCounts.get(key) ?? { actor: r.actor, host: hr.host, count: 0, causes: new Set<string>() };
      cur.count += 1;
      for (const c of hr.causes) cur.causes.add(c);
      refusalCounts.set(key, cur);
    }
  }
  for (const [key, item] of [...refusalCounts.entries()].slice(0, 6)) {
    const srcId = `caller:${item.actor}`;
    addNode({
      id: srcId,
      kind: "coordinator",
      label: item.actor,
      sublabel: "caller",
      status: "warn",
      weight: 1.0,
      metrics: { refusals_30m: item.count },
    });
    edges.push({
      id: `edge:refusal:${key}`,
      source: srcId,
      target: `host:${item.host}`,
      kind: "refusal",
      label: `${item.count}× (${[...item.causes].slice(0, 2).join(",")})`,
      active: false,
      status: "warn",
    });
  }

  return { nodes, edges };
}

type DashboardOptions = {
  cwd?: string;
  env?: Env;
  hours?: number;
  version?: string;
  includeCi?: boolean;
  now?: number;
};

export type DashboardCollection = { dashboard: FleetDashboardSnapshot; readProject: ProjectReader };

export async function collectDashboardSnapshot(options: DashboardOptions = {}): Promise<FleetDashboardSnapshot> {
  return (await collectDashboardData(options)).dashboard;
}

export async function collectDashboardData(options: DashboardOptions = {}): Promise<DashboardCollection> {
  const now = options.now ?? Date.now();
  const hours = options.hours ?? 24;
  const mail = openContext({ cwd: options.cwd, env: options.env });
  const env = mail.env ?? process.env;
  const policy = loadPolicy({ project: mail.project, env }).value;
  mail.policy = policy;
  const ctx: HostCtx & { policy: typeof policy } = {
    mail,
    db: mail.db,
    policy,
    env,
    holder: `${mail.me.id} on ${hostLabel(env)}`,
  };

  const [views, fleetMetrics] = await Promise.all([
    probeHosts(ctx, undefined, policy.capabilities.checks),
    fetchMetricsWithTimeout(ctx, hours, now),
  ]);

  const localHostName = configuredHosts(policy, env).find((h) => h.ssh === null)?.name ?? hostLabel(env);

  const hosts: FleetHostCard[] = views.map((v: HostView) => {
    const m = fleetMetrics.get(v.name);
    const configuredCaps: Record<string, number> = {};
    for (const [k, val] of Object.entries(v.host.caps)) if (val !== undefined) configuredCaps[k] = val;
    if (!v.reachable) {
      return {
        name: v.name,
        role: v.host.role ?? "general",
        local: v.host.ssh === null,
        reachable: false,
        error: v.error,
        platform: v.host.match?.os ?? "unknown",
        arch: v.host.match?.arch ?? "",
        cores: 0,
        load1: 0,
        loadPerCore: 0,
        memAvailGb: 0,
        memTotalGb: 0,
        swapGb: 0,
        swapPagesS: 0,
        pressure: "unknown",
        simsBooted: 0,
        queued: 0,
        agentProcs: m?.agent_procs ?? 0,
        warmPool: m?.warm_pool ?? { used: 0, total: 0, repos: 0 },
        capabilities: {},
        configuredCaps,
        governorCaps: {},
        admits: [],
        leases: [],
        landingWaits: 0,
        topProcs: [],
        samples: m?.samples ?? [],
      };
    }
    const p = v.probe;
    const liveLeases = p.leases.filter((l) => l.expires_at > p.at);
    const admits = (["heavy", "check", "sim", "agent", "dev"] as const).filter((k) => admissionOf(k, v).ok);
    const swapPagesS = p.swap_rate ? Math.max(p.swap_rate.ins, p.swap_rate.outs) : 0;
    const govCaps: Record<string, number> = {};
    for (const [k, val] of Object.entries(p.governor_caps ?? {})) if (val !== undefined) govCaps[k] = val;
    return {
      name: v.name,
      role: v.host.role ?? "general",
      local: v.host.ssh === null,
      reachable: true,
      error: null,
      platform: p.platform,
      arch: p.arch ?? "",
      cores: p.cores,
      load1: Math.round(p.load1 * 100) / 100,
      loadPerCore: Math.round(loadPerCore(p) * 100) / 100,
      memAvailGb: Math.round((p.mem_available / GIB) * 100) / 100,
      memTotalGb: Math.round((p.mem_total / GIB) * 100) / 100,
      swapGb: Math.round((p.swap_used / GIB) * 100) / 100,
      swapPagesS: Math.round(swapPagesS * 10) / 10,
      pressure: p.pressure,
      simsBooted: p.sims_booted.length,
      queued: queuedOf(p),
      agentProcs: m?.agent_procs ?? 0,
      warmPool: m?.warm_pool ?? { used: 0, total: 0, repos: 0 },
      capabilities: effectiveCapabilities(v),
      configuredCaps,
      governorCaps: govCaps,
      admits,
      leases: liveLeases.map((l) => ({
        id: l.id,
        kind: l.kind,
        host: v.name,
        label: l.label,
        holder: l.holder,
        task_id: l.task_id,
        acquired_at: l.acquired_at,
        expires_at: l.expires_at,
        landing: l.landing === 1,
        gate: l.gate === 1,
        port: l.port ?? null,
      })),
      landingWaits: (p.landing_waits ?? []).filter((w) => w.expires_at > p.at).length,
      topProcs: p.top.slice(0, 6).map((t) => ({
        pid: t.pid,
        command: t.command,
        cpu: Math.round(t.cpu * 10) / 10,
        rssMb: Math.round(t.rss / (1024 * 1024)),
      })),
      samples: (m?.samples ?? []).slice(-180),
    };
  });

  const allSamples = [...fleetMetrics.values()].flatMap((m) => m.samples);
  const runMetrics = [...fleetMetrics.values()]
    .flatMap((m) => m.runs)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 120);
  const governors = [...fleetMetrics.values()].flatMap((m) => m.governors);
  const tuneEvents = [...fleetMetrics.values()]
    .flatMap((m) => m.tune_events)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 80);
  const landq = [...fleetMetrics.values()].flatMap((m) => m.landq).slice(-25);
  const staticChecks = [...fleetMetrics.values()]
    .flatMap((m) => m.static_checks)
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(-30);

  const agentProcsByHost: Record<string, number> = {};
  for (const h of hosts) agentProcsByHost[h.name] = h.agentProcs;

  const refusals = recentRefusals(mail.db, now - RECENT_REFUSAL_MS).map((r) => ({
    at: r.at,
    kind: r.kind,
    actor: r.requester,
    label: r.label ?? undefined,
    hosts: r.hosts.map((hr) => ({ host: hr.host, causes: hr.causes.map((c) => c.cause) })),
  }));

  const diagnose = diagnoseFleet({
    views,
    samples: allSamples,
    runs: runMetrics,
    governors,
    refusals,
    agentProcsByHost,
    now,
  });

  let projects: Array<{ key: string; slug: string; root: string }> = [];
  try {
    projects = mail.db
      .query<{ key: string; slug: string; root: string }, []>(`SELECT key, slug, root FROM projects ORDER BY created_at DESC`)
      .all();
  } catch {}
  const projectByKey = new Map(projects.map((p) => [p.key, p]));

  const allRawInstances = listInstances(mail.db);
  const rawInstById = new Map(allRawInstances.map((i) => [i.id, i]));

  // Map program metadata (program name, workstream, Linear ref) per task.
  const progByTask = new Map<string, { program: string | null; workstream: string | null; linear_ref: string | null }>();
  try {
    for (const row of mail.db
      .query<
        { task_id: string; program: string | null; workstream: string | null; linear_ref: string | null },
        []
      >(
        `SELECT pt.task_id, p.name AS program, pw.name AS workstream, COALESCE(pt.linear_ref, p.linear_ref) AS linear_ref
         FROM program_tasks pt
         LEFT JOIN programs p ON p.id = pt.program_id
         LEFT JOIN program_workstreams pw ON pw.id = pt.workstream_id`,
      )
      .all()) {
      progByTask.set(row.task_id, { program: row.program, workstream: row.workstream, linear_ref: row.linear_ref });
    }
  } catch {}

  // Map latest message per thread for live progress visibility on tasks.
  const latestByThread = new Map<string, { from: string; text: string; at: number }>();
  const projectUpdates = new Map<string, { project_key: string | null; text: string; at: number }>();
  try {
    for (const row of mail.db
      .query<{ project_key: string | null; thread_id: string; from_id: string; subject: string | null; body: string; created_at: number }, []>(
        `SELECT m.thread_id, m.from_id, m.subject, m.body, m.created_at, th.project_key
         FROM messages m LEFT JOIN threads th ON th.id = m.thread_id
         INNER JOIN (SELECT thread_id, MAX(created_at) AS max_at FROM messages GROUP BY thread_id) latest
           ON latest.thread_id = m.thread_id AND latest.max_at = m.created_at`,
      )
      .all()) {
      const text = (row.body || row.subject || "").replace(/\s+/g, " ").trim();
      projectUpdates.set(row.thread_id, { project_key: row.project_key, text: maskProjectCredentials(text).slice(0, 300), at: row.created_at });
      latestByThread.set(row.thread_id, { from: row.from_id, text: text.slice(0, 180), at: row.created_at });
    }
  } catch {}

  const leaseHostByTask = new Map<string, string>();
  for (const h of hosts) {
    for (const l of h.leases) {
      if (l.task_id) leaseHostByTask.set(l.task_id, h.name);
    }
  }

  const allTasks = listTasks(mail.db);
  const tasks: TaskSummary[] = allTasks
    .slice(0, 50)
    .map((t) => {
      const ownerInst = rawInstById.get(t.owner_id);
      const pKey = t.project_key ?? ownerInst?.project_key ?? null;
      const proj = pKey ? projectByKey.get(pKey) : undefined;
      const fallbackSlug = t.owner_id.includes("@") ? t.owner_id.split("@")[1]!.replace(/#\d+$/, "") : "project";
      const prog = progByTask.get(t.id);
      return {
        id: t.id,
        title: taskTitle(t.brief, t.id),
        status: t.status,
        role: t.owner_id.split("@")[0] ?? "agent",
        owner_id: t.owner_id,
        verifier_id: t.verifier_id ?? null,
        harness: ownerInst?.harness ?? null,
        model: ownerInst?.model ?? null,
        effort: ownerInst?.effort ?? null,
        project_key: pKey,
        project_slug: proj?.slug ?? fallbackSlug,
        project_root: proj?.root ?? null,
        host: leaseHostByTask.get(t.id) ?? null,
        branch: t.branch ?? null,
        worktree_path: t.worktree_path ?? null,
        brief: t.brief,
        completion_condition: t.completion_condition,
        program: prog?.program ?? null,
        workstream: prog?.workstream ?? null,
        linear_ref: prog?.linear_ref ?? null,
        latest_update: latestByThread.get(t.thread_id) ?? null,
        created_at: t.created_at,
        updated_at: t.closed_at ?? t.created_at,
      };
    });

  const unreadByInst = new Map<string, number>();
  try {
    for (const row of mail.db
      .query<{ recipient_id: string; n: number }, []>(`SELECT recipient_id, COUNT(*) AS n FROM deliveries WHERE state = 'unread' GROUP BY recipient_id`)
      .all()) {
      unreadByInst.set(row.recipient_id, row.n);
    }
  } catch {}

  const latestMsgByInst = new Map<string, string>();
  try {
    for (const row of mail.db
      .query<{ actor: string; subject: string | null; body: string }, []>(
        `SELECT from_id AS actor, subject, body FROM messages ORDER BY created_at DESC LIMIT 200`,
      )
      .all()) {
      if (!latestMsgByInst.has(row.actor)) {
        const txt = (row.subject || row.body || "").replace(/\s+/g, " ").trim().slice(0, 120);
        if (txt) latestMsgByInst.set(row.actor, txt);
      }
    }
  } catch {}

  const activeTaskByInst = new Map<string, TaskSummary>();
  for (const t of tasks) {
    if (t.status === "closed" || t.status === "done" || t.status === "failed") continue;
    if (!activeTaskByInst.has(t.owner_id)) activeTaskByInst.set(t.owner_id, t);
    if (t.verifier_id && !activeTaskByInst.has(t.verifier_id)) activeTaskByInst.set(t.verifier_id, t);
  }

  const gitCache = new Map<string, { project: string; branch: string | null }>();
  const RECENT_INSTANCE_MS = 2 * 3_600_000;
  const instancesByPid = new Map<number, InstanceSummary>();
  const aliveInstances = new Set<string>();
  const instances: InstanceSummary[] = allRawInstances
    .map((i) => {
      const alive = Boolean(i.pid && isPidAlive(i.pid));
      if (alive) aliveInstances.add(i.id);
      const unread = unreadByInst.get(i.id) ?? 0;
      const proj = i.project_key ? projectByKey.get(i.project_key) : undefined;
      const activeTask = activeTaskByInst.get(i.id) ?? null;
      const cwd = i.cwd ?? proj?.root ?? null;
      const git = alive || unread > 0 ? gitBranchAndProject(cwd, gitCache) : { project: proj?.slug ?? "global", branch: null };
      const summary: InstanceSummary = {
        id: i.id,
        role: i.role,
        project_key: i.project_key ?? "global",
        project_slug: proj?.slug ?? (i.id.includes("@") ? i.id.split("@")[1]!.replace(/#\d+$/, "") : git.project),
        project_root: proj?.root ?? null,
        harness: i.harness,
        model: i.model ?? null,
        effort: i.effort ?? null,
        cwd,
        branch: activeTask?.branch ?? git.branch,
        status: i.status,
        mode: i.mode,
        alive,
        unread,
        active_task_id: activeTask?.id ?? null,
        active_task_title: activeTask?.title ?? null,
        latest_activity: activeTask?.latest_update?.text ?? latestMsgByInst.get(i.id) ?? null,
        last_seen: i.last_seen,
      };
      if (alive && i.pid) instancesByPid.set(i.pid, summary);
      return summary;
    })
    .filter((i) => i.alive || i.unread > 0 || i.active_task_id !== null || now - i.last_seen <= RECENT_INSTANCE_MS)
    .sort((a, b) => Number(b.alive) - Number(a.alive) || Number(Boolean(b.active_task_id)) - Number(Boolean(a.active_task_id)) || b.unread - a.unread || b.last_seen - a.last_seen)
    .slice(0, 40);

  const liveAgents = discoverLocalLiveAgents(localHostName, instancesByPid, gitCache);

  // Build Gantt items from live leases + recent run_metrics within GANTT_WINDOW_MS
  const gantt: GanttItem[] = [];
  for (const h of hosts) {
    for (const l of h.leases) {
      gantt.push({
        id: `live:${l.id}`,
        host: h.name,
        kind: l.landing ? "landq" : l.gate ? "gate" : l.kind,
        label: l.label || `${l.kind} (${l.holder})`,
        startTs: Math.max(now - GANTT_WINDOW_MS, l.acquired_at),
        endTs: now,
        active: true,
        status: l.landing ? "landing" : "running",
      });
    }
  }
  for (const r of runMetrics) {
    if (now - r.ts > GANTT_WINDOW_MS) continue;
    const totalMs = Math.max(1000, r.exec_ms + r.install_ms);
    gantt.push({
      id: `run:${r.id}`,
      host: r.host,
      kind: r.effective_kind,
      label: r.label || r.cmd_key,
      startTs: Math.max(now - GANTT_WINDOW_MS, r.ts - totalMs),
      endTs: r.ts,
      active: false,
      status: r.exit_code === 0 ? "ok" : "failed",
      warmHit: r.warm_hit === 1,
      peakRssMb: r.peak_rss_mb,
      autoTunedReason: r.auto_tuned_reason,
    });
  }
  gantt.sort((a, b) => a.startTs - b.startTs);

  const installRuns = runMetrics.filter((r) => r.warm_hit === 1 || r.install_ms > 0);
  const warmPoolHitRate = installRuns.length
    ? Math.round((installRuns.filter((r) => r.warm_hit === 1).length / installRuns.length) * 1000) / 1000
    : null;

  const online = hosts.filter((h) => h.reachable);
  let landqHostName: string | null = null;
  for (const [hostName, m] of fleetMetrics) {
    if (m.landq.length > 0) landqHostName = hostName;
  }
  const graph = buildGraph(hosts, tasks, instances, projects, landq, refusals, now, landqHostName);
  const ciRuns = options.includeCi === false ? [] : fetchRecentCiRuns(options.cwd, projects.map((p) => p.root), now);

  const dashboard: FleetDashboardSnapshot = {
    at: now,
    version: options.version ?? "0.1.3",
    localHost: localHostName,
    fleet: {
      hostsOnline: online.length,
      hostsTotal: hosts.length,
      totalCores: online.reduce((s, h) => s + h.cores, 0),
      totalMemGb: Math.round(online.reduce((s, h) => s + h.memTotalGb, 0) * 10) / 10,
      availMemGb: Math.round(online.reduce((s, h) => s + h.memAvailGb, 0) * 10) / 10,
      totalAgents: hosts.reduce((s, h) => s + h.agentProcs, 0),
      activeLeases: hosts.reduce((s, h) => s + h.leases.length, 0),
      refusalsLastHour: refusals.length,
      warmPoolHitRate,
    },
    hosts,
    graph,
    gantt,
    diagnose,
    governors,
    tuneEvents,
    refusals,
    runMetrics,
    landq,
    staticChecks,
    tasks,
    instances,
    liveAgents,
    ciRuns,
  };
  return {
    dashboard,
    readProject: projectReader({ at: now, instances: allRawInstances, tasks: allTasks, hosts, alive: aliveInstances, updates: projectUpdates, title: taskTitle }),
  };
}
