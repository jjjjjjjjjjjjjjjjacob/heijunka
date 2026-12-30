import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { GIB, type Measured } from "../src/hosts/admission.ts";
import { admissionOf, type HostProbe, PROBE_VERSION, viewOf } from "../src/hosts/hosts.ts";
import {
  autoCap,
  effectiveGovernorCaps,
  evaluateWorkloadTuning,
  GOVERNOR_COOLDOWN_MS,
  GOVERNOR_RECOVER_MS,
  listGovernorRows,
  stepHostGovernor,
} from "../src/hosts/autotune.ts";
import { diagnoseFleet, formatDiagnose } from "../src/hosts/diagnose.ts";
import {
  buildHostSample,
  listTuneEvents,
  normalizeCommandKey,
  parseLandqLog,
  pruneTelemetry,
  queryHostSamples,
  queryRunMetrics,
  recordHostSample,
  recordRunMetric,
  statsForCommand,
} from "../src/hosts/telemetry.ts";
import { startUiServer } from "../src/ui/server.ts";
import { maskProjectCredentials, projectReader } from "../src/ui/project-snapshot.ts";
import { taskTitle } from "../src/ui/snapshot.ts";
import type { FleetDashboardSnapshot } from "../src/ui/types.ts";
import type { Host } from "../src/core/schema.ts";

const temps: string[] = [];
function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "rp-autotune-"));
  temps.push(dir);
  return openDb(join(dir, "hub.db"));
}

afterEach(() => {
  while (temps.length) {
    const d = temps.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const baseHost = (overrides: Partial<Host> = {}): Host => ({
  name: "worker-x64",
  ssh: "worker-x64",
  heijunka: "",
  role: "worker",
  limits: {},
  costs: {},
  caps: { heavy: 4, check: 8 },
  ...overrides,
});

const baseMeasured = (overrides: Partial<Measured> = {}): Measured => ({
  platform: "linux",
  arch: "x64",
  cores: 16,
  load1: 2.0,
  mem_total: 28 * GIB,
  mem_available: 20 * GIB,
  pressure: "normal",
  swap_used: 1 * GIB,
  sims_booted: [],
  top: [],
  ...overrides,
});

describe("1. Telemetry store, command normalization, and landq parser", () => {
  it("normalizes commands consistently across shell wrappers, flags, SHAs, and test paths", () => {
    expect(normalizeCommandKey(["sh", "-c", "bun test scripts/select-gates.test.ts"])).toBe("bun test scripts/*.test");
    expect(normalizeCommandKey(["bun", "test", "scripts/shard-coverage.test.ts"])).toBe("bun test scripts/*.test");
    expect(normalizeCommandKey(["bun", "run", "static-checks", "--since", "b828f5207b"])).toBe("bun run static-checks --since");
    expect(normalizeCommandKey(["FOO=1", "bunx", "biome", "check", "&&", "echo", "ok"])).toBe("bunx biome check");
  });

  it("parses landq results.log durations including midnight rollover and running trains", () => {
    const log = [
      "10:21:14 train-alpha pushing 8782ca840",
      "10:31:12 train-alpha LANDED 8782ca840",
      "23:58:00 midnighttrain pushing abc1234",
      "00:01:30 midnighttrain LANDED abc1234",
      "14:23:22 train-beta pushing 0301dc044",
      "14:26:34 train-beta FAILED push exit 1",
      "14:30:00 livetrain pushing deadbeef",
    ].join("\n");
    const trains = parseLandqLog(log);
    expect(trains).toHaveLength(4);
    expect(trains[0]).toMatchObject({ label: "train-alpha", status: "landed", duration_s: 598 });
    expect(trains[1]).toMatchObject({ label: "midnighttrain", status: "landed", duration_s: 210 });
    expect(trains[2]).toMatchObject({ label: "train-beta", status: "failed", duration_s: 192 });
    expect(trains[3]).toMatchObject({ label: "livetrain", status: "running", duration_s: null });
  });

  it("records, queries, summarizes, and prunes host_samples and run_metrics", () => {
    const db = tempDb();
    const now = 1_700_000_000_000;
    const old = now - 35 * 86_400_000;

    recordHostSample(db, buildHostSample("worker-x64", baseMeasured(), [], old, { agentProcs: 2 }));
    recordHostSample(db, buildHostSample("worker-x64", baseMeasured({ load1: 4.5 }), [], now, { agentProcs: 5, warmPool: { used: 1, total: 2, repos: 1 } }));
    expect(queryHostSamples(db, old - 1)).toHaveLength(2);

    recordRunMetric(db, {
      ts: old,
      host: "worker-x64",
      cmd_key: "bunx biome check",
      cmd: "bunx biome check",
      requested_kind: "heavy",
      effective_kind: "heavy",
      label: "lint",
      wait_ms: 0,
      install_ms: 0,
      exec_ms: 4000,
      peak_rss_mb: 420,
      peak_cpu_pct: 120,
      exit_code: 0,
      warm_hit: 1,
      auto_tuned_reason: null,
    });
    recordRunMetric(db, {
      ts: now,
      host: "worker-x64",
      cmd_key: "bunx biome check",
      cmd: "bunx biome check",
      requested_kind: "heavy",
      effective_kind: "check",
      label: "lint",
      wait_ms: 100,
      install_ms: 0,
      exec_ms: 5000,
      peak_rss_mb: 510,
      peak_cpu_pct: 140,
      exit_code: 0,
      warm_hit: 1,
      auto_tuned_reason: "auto-tuned",
    });

    const stats = statsForCommand(db, "bunx biome check", now - 86_400_000);
    expect(stats?.count).toBe(1);
    expect(stats?.p90_rss_mb).toBe(510);
    expect(stats?.warm_hit_rate).toBe(1);

    const pruned = pruneTelemetry(db, now);
    expect(pruned).toBe(2);
    expect(queryHostSamples(db, 0)).toHaveLength(1);
    expect(queryRunMetrics(db, 0)).toHaveLength(1);
  });
});

describe("2. Closed-loop workload auto-tuner and AIMD host governor", () => {
  it("down-classifies repeated sub-2.5GB/<2.5c heavy checks to check, but never gates or landings", () => {
    const db = tempDb();
    const now = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) {
      recordRunMetric(db, {
        ts: now - (3 - i) * 60_000,
        host: "workstation",
        cmd_key: "bunx biome check",
        cmd: "bunx biome check",
        requested_kind: "heavy",
        effective_kind: "heavy",
        label: "biome",
        wait_ms: 0,
        install_ms: 0,
        exec_ms: 9000,
        peak_rss_mb: 650,
        peak_cpu_pct: 160,
        exit_code: 0,
        warm_hit: 1,
        auto_tuned_reason: null,
      });
    }

    const tuned = evaluateWorkloadTuning(db, { command: ["bunx", "biome", "check"], requestedKind: "heavy", hostLabel: "laptop", now });
    expect(tuned.adjusted).toBe(true);
    expect(tuned.effectiveKind).toBe("check");
    expect(tuned.reason).toContain("heavy -> check");
    expect(listTuneEvents(db, now - 1000)).toHaveLength(1);

    // Never downgrade full gates, landings, or when disabled
    expect(evaluateWorkloadTuning(db, { command: ["bunx", "biome", "check"], requestedKind: "heavy", gate: true, now }).effectiveKind).toBe("heavy");
    expect(evaluateWorkloadTuning(db, { command: ["bunx", "biome", "check"], requestedKind: "heavy", landing: true, now }).effectiveKind).toBe("heavy");
    expect(evaluateWorkloadTuning(db, { command: ["bunx", "biome", "check"], requestedKind: "heavy", enabled: false, now }).effectiveKind).toBe("heavy");
  });

  it("elevates learned check costs when a check repeatedly spikes above 4GB or 4.5 cores", () => {
    const db = tempDb();
    const now = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) {
      recordRunMetric(db, {
        ts: now - i * 60_000,
        host: "workstation",
        cmd_key: "bun run big-check",
        cmd: "bun run big-check",
        requested_kind: "check",
        effective_kind: "check",
        label: "big",
        wait_ms: 0,
        install_ms: 0,
        exec_ms: 40_000,
        peak_rss_mb: 5200,
        peak_cpu_pct: 520,
        exit_code: 0,
        warm_hit: 0,
        auto_tuned_reason: null,
      });
    }
    const elevated = evaluateWorkloadTuning(db, { command: ["bun", "run", "big-check"], requestedKind: "check", now });
    expect(elevated.adjusted).toBe(true);
    expect(elevated.costCores).toBe(6);
    expect(elevated.costMemGib).toBe(6);
  });

  it("AIMD governor halves caps on swap paging, respects cooldown, recovers +1 after 15m clean, and feeds viewOf/admit", () => {
    const db = tempDb();
    const host = baseHost({ caps: { heavy: 4, check: 8 } });
    const t0 = 1_700_000_000_000;

    // Stress triggers multiplicative backoff: heavy 4 -> 2, check 8 -> 4
    const s1 = stepHostGovernor(db, "worker-x64", host, baseMeasured({ swap_rate: { ins: 120, outs: 250 } }), t0);
    expect(s1.stressed).toBe(true);
    expect(s1.caps).toEqual({ heavy: 2, check: 4 });
    expect(effectiveGovernorCaps(db, "worker-x64", host.caps)).toEqual({ heavy: 2, check: 4 });

    // During 5m cooldown, another stressed tick does NOT halve again
    const s2 = stepHostGovernor(db, "worker-x64", host, baseMeasured({ swap_rate: { ins: 150, outs: 200 } }), t0 + 60_000);
    expect(s2.caps).toEqual({ heavy: 2, check: 4 });

    // After cooldown expires, clean tick starts clean_since clock
    const tCleanStart = t0 + GOVERNOR_COOLDOWN_MS + 1000;
    const s3 = stepHostGovernor(db, "worker-x64", host, baseMeasured({ swap_rate: { ins: 0, outs: 0 } }), tCleanStart);
    expect(s3.caps).toEqual({ heavy: 2, check: 4 });

    // After 15m of clean samples, additive recovery steps +1: heavy 2 -> 3, check 4 -> 5
    const s4 = stepHostGovernor(db, "worker-x64", host, baseMeasured({ swap_rate: { ins: 0, outs: 0 } }), tCleanStart + GOVERNOR_RECOVER_MS + 1000);
    expect(s4.caps).toEqual({ heavy: 3, check: 5 });
    expect(s4.changes.map((c) => `${c.kind}:${c.action}:${c.from}->${c.to}`)).toEqual(["heavy:recover:2->3", "check:recover:4->5"]);

    // Verify viewOf + admit honors governor_caps
    const probe: HostProbe = {
      version: PROBE_VERSION,
      label: "worker-x64",
      ...baseMeasured(),
      leases: [
        { id: "L1", kind: "heavy", host: "worker-x64", label: "a", holder: "u", task_id: null, acquired_at: t0, expires_at: t0 + 600_000, landing: 0, gate: 0 },
      ],
      governor_caps: { heavy: 1 },
      at: t0 + 1000,
    };
    const v = viewOf(host, probe);
    const adm = admissionOf("heavy", v);
    expect(adm.ok).toBe(false);
    if (!adm.ok) expect(adm.causes.some((c) => c.cause === "cap" && c.cap === 1)).toBe(true);
    expect(listGovernorRows(db, "worker-x64")).toHaveLength(2);
  });
});

describe("3. Fleet diagnostics and heijunka ui HTTP/SSE server", () => {
  it("diagnoseFleet flags swap paging, interactive agent skew, heavy refusal storm, warm-pool starvation, and regressions", () => {
    const now = 1_700_000_000_000;
    const mac = baseHost({ name: "laptop", ssh: null, role: "interactive", caps: { heavy: 4, check: 8 } });
    const workstation = baseHost({ name: "workstation", ssh: "workstation", role: "worker", caps: { heavy: 4, check: 10 } });
    const gmk = baseHost({ name: "worker-x64", ssh: "worker-x64", role: "worker", caps: { heavy: 1, check: 6 } });

    const macView = viewOf(mac, { version: PROBE_VERSION, label: "laptop", ...baseMeasured({ mem_total: 128 * GIB, mem_available: 100 * GIB }), leases: [], at: now });
    const workstationView = viewOf(workstation, { version: PROBE_VERSION, label: "workstation", ...baseMeasured({ cores: 24, mem_total: 64 * GIB, mem_available: 42 * GIB }), leases: [], at: now });
    const gmkView = viewOf(gmk, {
      version: PROBE_VERSION,
      label: "worker-x64",
      ...baseMeasured({ mem_total: 28 * GIB, mem_available: 4 * GIB, swap_used: 4.5 * GIB, swap_rate: { ins: 100, outs: 320 } }),
      leases: [],
      at: now,
    });

    const runs = [
      // 3 slow recent + 3 fast baseline -> regression + low warm hit rate
      ...[18_000, 19_000, 20_000, 8_000, 8_500, 9_000].map((exec_ms, i) => ({
        id: `r${i}`,
        ts: now - i * 60_000,
        host: "workstation",
        cmd_key: "bun run test:root",
        cmd: "bun run test:root",
        requested_kind: "check",
        effective_kind: "check",
        label: "root",
        wait_ms: 0,
        install_ms: 1200,
        exec_ms,
        peak_rss_mb: 700,
        peak_cpu_pct: 180,
        exit_code: 0,
        warm_hit: 0,
        auto_tuned_reason: null,
      })),
    ];

    const refusals = Array.from({ length: 12 }, (_, i) => ({
      at: now - i * 30_000,
      kind: "heavy",
      actor: "orchestrator@acme-app",
      hosts: [{ host: "workstation", causes: ["landing"] }],
    }));

    const report = diagnoseFleet({
      views: [macView, workstationView, gmkView],
      samples: [],
      runs,
      governors: [{ host: "worker-x64", kind: "heavy", dynamic_cap: 1, max_cap: 2, cooldown_until: now + 60_000, clean_since: 0, last_backoff_reason: "swap paging", updated_at: now }],
      refusals,
      agentProcsByHost: { laptop: 30, workstation: 2, "worker-x64": 4 },
      now,
    });

    expect(report.ok).toBe(false);
    const categories = new Set(report.findings.map((f) => f.category));
    expect(categories.has("memory")).toBe(true);
    expect(categories.has("skew")).toBe(true);
    expect(categories.has("kind_sizing")).toBe(true);
    expect(categories.has("warm_pool")).toBe(true);
    expect(categories.has("regression")).toBe(true);
    expect(categories.has("governor")).toBe(true);
    expect(formatDiagnose(report)).toContain("CRIT");
  });

  it("heijunka ui serves dashboard HTML, JSON APIs, and live SSE frames", async () => {
    const fakeSnapshot: FleetDashboardSnapshot = {
      at: Date.now(),
      version: "0.1.0",
      localHost: "laptop",
      fleet: { hostsOnline: 3, hostsTotal: 3, totalCores: 56, totalMemGb: 220, availMemGb: 155, totalAgents: 12, activeLeases: 2, refusalsLastHour: 0, warmPoolHitRate: 0.85 },
      hosts: [],
      graph: { nodes: [{ id: "host:workstation", kind: "host", label: "workstation", status: "active", weight: 2 }], edges: [] },
      gantt: [],
      diagnose: { at: Date.now(), ok: true, summary: { critical: 0, warn: 0, info: 0 }, findings: [] },
      governors: [],
      tuneEvents: [],
      refusals: [],
      runMetrics: [],
      landq: [],
      staticChecks: [],
      tasks: [],
      instances: [],
      liveAgents: [],
      ciRuns: [],
    };
    const project = "repo-1234abcd";
    const other = "else-1234abcd";
    const instance = { project_key: project, id: "worker@private-repo", role: "worker", harness: "codex", model: "secret-model", last_seen: 12, status: "running" as const };
    const task = { project_key: project, id: "private-task", status: "in_progress" as const, created_at: 10, closed_at: null, owner_id: instance.id,
      verifier_id: "external-reviewer", brief: "Verify live updates", thread_id: "thread-1" };
    const host = { name: "private-host", local: false, reachable: true, cores: 4, loadPerCore: 0.2, memAvailGb: 8, memTotalGb: 16,
      queued: 1, leases: [{ task_id: task.id }] };
    let polls = 0;
    const collect = async () => {
      polls++;
      return { dashboard: fakeSnapshot, readProject: projectReader({
        at: polls, title: taskTitle, alive: new Set([instance.id]),
        instances: [...Array.from({ length: 180 }, (_, i) => ({ ...instance, id: `hidden-agent-${i}`, project_key: other })), instance],
        tasks: [...Array.from({ length: 300 }, (_, i) => ({ ...task, id: `hidden-task-${i}`, project_key: other })), task],
        updates: new Map([[task.thread_id, { project_key: project, at: 18, text: "Ready from private-host on private-task" }]]),
        hosts: [{ ...host, name: "unrelated.machine", leases: [{ task_id: "hidden-task-1" }] }, host],
      }) };
    };
    const srv = await startUiServer({ port: 0, pollMs: 60_000, collect });
    try {
      const htmlRes = await fetch(srv.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("<!doctype html>");
      expect(html).toContain("/api/events");
      expect(html).toContain("Work &amp; Projects");
      expect(html).toContain("Active Work by Project");

      const snapRes = await fetch(`${srv.url}/api/snapshot`);
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as FleetDashboardSnapshot;
      expect(snap.fleet.hostsOnline).toBe(3);
      expect(snap.liveAgents).toEqual([]);

      const healthRes = await fetch(`${srv.url}/api/health`);
      expect(((await healthRes.json()) as { ok: boolean }).ok).toBe(true);

      // Verify SSE emits an initial `data: {...}\n\n` frame immediately
      const ac = new AbortController();
      const sseRes = await fetch(`${srv.url}/api/events`, { signal: ac.signal });
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const first = await reader.read();
      ac.abort();
      const text = new TextDecoder().decode(first.value);
      expect(text).toContain("data: ");
      expect(text).toContain('"hostsOnline":3');

      const base = `${srv.url}/api/snapshot?project=${project}`;
      const scoped = await (await fetch(base)).json() as ReturnType<ReturnType<typeof projectReader>>;
      expect(scoped.project_key).toBe(project);
      expect(scoped.instances).toHaveLength(1);
      expect(scoped.tasks).toHaveLength(1);
      expect(scoped.hosts).toEqual([]);
      expect(scoped.instances[0]?.id).toMatch(/^A[0-9a-f]{12}$/);
      expect(scoped.tasks[0]?.owner_id).toBe(scoped.instances[0]?.id);
      expect(scoped.tasks[0]?.verifier_id).toBeNull();
      expect(scoped.instances[0]?.active_task_id).toBe(scoped.tasks[0]?.id);
      expect(JSON.stringify(scoped)).not.toMatch(/private-|hidden-|secret-model|live updates|latest_update|graph|brief|leases/);
      const details = await (await fetch(base + "&capacity=1&details=1")).json() as typeof scoped;
      expect(details.hosts).toHaveLength(1);
      expect(details.hosts[0]?.busy).toBe(1);
      expect(details.tasks[0]?.title).toBe(task.brief);
      expect(details.tasks[0]?.latest_update?.text).toBe("Ready from [redacted] on [redacted]");
      expect(details.instances[0]?.model).toBe("secret-model");
      expect(JSON.stringify(details)).not.toMatch(/private-|unrelated.machine|hidden-|topProcs|leases/);
      expect(await (await fetch(base.replace(project, "empty-00000000"))).json()).toEqual({ at: 1, project_key: "empty-00000000", instances: [], tasks: [], hosts: [] });
      expect((await fetch(base.replace(project, ""))).status).toBe(400);
      const signal = new AbortController();
      try {
        const stream = await fetch(`${srv.url}/api/events?project=${project}`, { signal: signal.signal });
        const reader = stream.body!.getReader();
        const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).trim().slice(6));
        expect(await read()).toEqual(scoped);
        expect(polls).toBe(1);
        await (await fetch(base + "&refresh=1")).json();
        expect(await read()).toEqual({ ...scoped, at: 2 });
        expect(polls).toBe(2);
      } finally {
        signal.abort();
      }
      const crowded = await (await fetch(base.replace(project, other))).json() as typeof scoped;
      expect(crowded.instances).toHaveLength(128);
      expect(crowded.tasks).toHaveLength(256);
    } finally {
      srv.stop();
    }
  });

  it("AIMD governor does not halve caps when activePlacedLeases === 0 (external load)", () => {
    const db = tempDb();
    const host = baseHost({ caps: { heavy: 4, check: 8 } });
    const t0 = 1_700_000_000_000;
    const res = stepHostGovernor(db, "worker-x64", host, baseMeasured({ load1: 40, cores: 16 }), t0, { activePlacedLeases: 0 });
    expect(res.stressed).toBe(false);
    expect(res.changes).toHaveLength(0);
    expect(listGovernorRows(db, "worker-x64")).toHaveLength(0);
  });

  it("masks whole credentials before reducing opt-in titles, updates and model names", () => {
    const scratchi = "scr_" + "t".repeat(44);
    const bearer = "Bearer " + "v".repeat(16) + "/tail+value==";
    expect(maskProjectCredentials(bearer)).toBe("[redacted]");
    const brief = "x".repeat(65) + " " + scratchi;
    const update = "u".repeat(289) + " " + bearer;
    const read = projectReader({
      at: 1, title: taskTitle, alive: new Set(), hosts: [],
      instances: [{ project_key: "project", id: "one", role: "worker", harness: "codex", status: "running", last_seen: 1,
        model: "m".repeat(67) + " " + scratchi }],
      tasks: [{ project_key: "project", id: "task-one", status: "in_progress", created_at: 1, closed_at: null,
        owner_id: "one", verifier_id: null, brief, thread_id: "thread" }],
      updates: new Map([["thread", { project_key: "project", at: 1, text: update }]]),
    });
    const scoped = read({ project: "project", details: true, capacity: false });
    expect(scoped.tasks[0]?.title).toBe("x".repeat(65) + " [redacted]");
    expect(scoped.tasks[0]?.latest_update?.text).toBe("u".repeat(289) + " [redacted]");
    expect(scoped.instances[0]?.model).toBe("m".repeat(67) + " [redacted]");
  });

  it("taskTitle turns raw task briefs into clean readable titles instead of ULID hashes", () => {
    expect(taskTitle("## Objective: Harden worktree project identity.\nMore details here.", "01M9ABCDEF")).toBe("Harden worktree project identity.");
    expect(taskTitle("", "01M9ABCDEF")).toBe("Task M9ABCDEF");
  });

  it("autoCap scales dynamically by both CPU cores and usable RAM, and diagnose flags mismatched manual caps", () => {
    // 16c / 16 GiB RAM-bound host: 14 GiB usable / 8 GiB heavy = 1 (not floor(16/5)=3)
    expect(autoCap("heavy", { cores: 16, mem_total: 16 * GIB })).toBe(1);
    expect(autoCap("check", { cores: 16, mem_total: 16 * GIB })).toBe(7);
    // 16c / 128 GiB CPU-bound host: floor(16/5) = 3 heavy, floor(16/2) = 8 check
    expect(autoCap("heavy", { cores: 16, mem_total: 128 * GIB })).toBe(3);
    expect(autoCap("check", { cores: 16, mem_total: 128 * GIB })).toBe(8);
    // 16c / 28 GiB balanced worker: 3 heavy, 8 check
    expect(autoCap("heavy", { cores: 16, mem_total: 28 * GIB })).toBe(3);

    const db = tempDb();
    const now = 1_700_000_000_000;
    const ramBoundHost = baseHost({ name: "vps-16g", caps: {} });
    const step = stepHostGovernor(db, "vps-16g", ramBoundHost, baseMeasured({ cores: 16, mem_total: 16 * GIB, load1: 24 }), now, { activePlacedLeases: 1 });
    expect(step.stressed).toBe(true);
    expect(listGovernorRows(db, "vps-16g").find((r) => r.kind === "heavy")?.max_cap).toBe(1);

    const overCapHost = baseHost({ name: "laptop", caps: { heavy: 4 }, limits: { sims: 6 } });
    const underCapHost = baseHost({ name: "worker-x64", caps: { heavy: 1, check: 6 }, limits: {} });
    const probeOf = (m: Measured): HostProbe => ({ version: PROBE_VERSION, label: "x", ...m, leases: [], landing_waits: [], at: now });
    const report = diagnoseFleet({
      views: [
        viewOf(overCapHost, probeOf(baseMeasured({ cores: 16, mem_total: 128 * GIB, mem_available: 90 * GIB }))),
        viewOf(underCapHost, probeOf(baseMeasured({ cores: 16, mem_total: 28 * GIB, mem_available: 22 * GIB }))),
      ],
      samples: [],
      runs: [],
      governors: [],
      refusals: [],
      agentProcsByHost: {},
      now,
    });
    const configFindings = report.findings.filter((f) => f.category === "config");
    expect(configFindings.map((f) => f.id).sort()).toEqual([
      "config:cap:laptop:heavy",
      "config:cap:worker-x64:check",
      "config:cap:worker-x64:heavy",
      "config:sims:laptop",
    ]);
    expect(report.ok).toBe(true);

    // Removing an under-allocated manual cap on a healthy host immediately lifts max_cap without false throttling.
    const clean28 = baseMeasured({ cores: 16, mem_total: 28 * GIB, mem_available: 24 * GIB, load1: 1.0 });
    stepHostGovernor(db, "worker-x64", { caps: { heavy: 1, check: 6 }, limits: {} }, clean28, now, { activePlacedLeases: 0 });
    const afterRemove = stepHostGovernor(db, "worker-x64", { caps: {}, limits: {} }, clean28, now + 60_000, { activePlacedLeases: 0 });
    expect(afterRemove.caps).toEqual({});
    expect(effectiveGovernorCaps(db, "worker-x64", {})).toEqual({});
  });
});
