// Rule-based fleet diagnostics (`heijunka diagnose` and dashboard advisories).
// Inspects live host probes, recent refusals, host_samples, run_metrics, and AIMD governor rows
// to surface actionable bottlenecks with concrete fixes.

import type { HostView } from "./hosts.ts";
import { loadPerCore } from "./hosts.ts";
import { GIB } from "./admission.ts";
import type { GovernorRow } from "./autotune.ts";
import { autoCap, DOWNGRADE_MAX_CPU_PCT, DOWNGRADE_MAX_EXEC_MS, DOWNGRADE_MAX_RSS_MB, MIN_LEARN_SAMPLES } from "./autotune.ts";
import type { HostSampleRow, RunMetricRow } from "./telemetry.ts";

export type DiagnoseSeverity = "critical" | "warn" | "info";

export type DiagnoseFinding = {
  id: string;
  severity: DiagnoseSeverity;
  category: "skew" | "memory" | "kind_sizing" | "warm_pool" | "governor" | "regression" | "reachability" | "config";
  host?: string;
  title: string;
  detail: string;
  recommendation: string;
};

export type RefusalSummary = {
  at: number;
  kind: string;
  actor: string;
  label?: string;
  hosts: Array<{ host: string; causes: string[] }>;
};

export type DiagnoseInput = {
  views: HostView[];
  samples: HostSampleRow[];
  runs: RunMetricRow[];
  governors: GovernorRow[];
  refusals: RefusalSummary[];
  agentProcsByHost: Record<string, number>;
  now?: number;
};

export type DiagnoseReport = {
  at: number;
  ok: boolean;
  summary: { critical: number; warn: number; info: number };
  findings: DiagnoseFinding[];
};

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

export function diagnoseFleet(input: DiagnoseInput): DiagnoseReport {
  const now = input.now ?? Date.now();
  const findings: DiagnoseFinding[] = [];
  const live = input.views.filter((v): v is Extract<HostView, { reachable: true }> => v.reachable);

  // 1. Unreachable hosts
  for (const v of input.views) {
    if (!v.reachable) {
      findings.push({
        id: `down:${v.name}`,
        severity: "critical",
        category: "reachability",
        host: v.name,
        title: `Host ${v.name} is unreachable`,
        detail: v.error,
        recommendation: `Check SSH connectivity and run \`heijunka doctor --fleet\` to verify ${v.name}.`,
      });
    }
  }

  // 2. Active swap paging or tight memory
  for (const v of live) {
    const p = v.probe;
    const pages = p.swap_rate ? Math.max(p.swap_rate.ins, p.swap_rate.outs) : 0;
    const availGb = p.mem_available / GIB;
    const totalGb = p.mem_total / GIB;
    const usedPct = totalGb > 0 ? ((totalGb - availGb) / totalGb) * 100 : 0;
    if (pages > v.rules.limits.swap_pages_per_s || p.pressure === "critical") {
      findings.push({
        id: `swap:${v.name}`,
        severity: "critical",
        category: "memory",
        host: v.name,
        title: `${v.name} is actively paging swap (${Math.round(pages)} pages/s)`,
        detail: `${availGb.toFixed(1)}/${totalGb.toFixed(0)} GB free (${Math.round(usedPct)}% used), pressure=${p.pressure}, swap=${(p.swap_used / GIB).toFixed(1)} GB.`,
        recommendation: `Let the AIMD governor throttle heavy work on ${v.name} until paging stops, or pause non-heijunka memory hogs there.`,
      });
    } else if (usedPct > 82 || p.pressure === "warn") {
      findings.push({
        id: `mem:${v.name}`,
        severity: "warn",
        category: "memory",
        host: v.name,
        title: `${v.name} memory is tight (${availGb.toFixed(1)}/${totalGb.toFixed(0)} GB free)`,
        detail: `${Math.round(usedPct)}% RAM in use, load ${loadPerCore(p).toFixed(2)}/core.`,
        recommendation: `Route targeted checks via \`--kind check\` (2 GB) and avoid stacking multiple heavy suites on ${v.name}.`,
      });
    }
  }

  // 3. Agent process skew onto interactive host
  const totalAgents = Object.values(input.agentProcsByHost).reduce((a, b) => a + b, 0);
  if (totalAgents >= 8 && live.length >= 2) {
    for (const v of live) {
      if ((v.host.role ?? "general") !== "interactive") continue;
      const count = input.agentProcsByHost[v.name] ?? 0;
      const share = count / totalAgents;
      const idleWorker = live.find(
        (w) =>
          w.name !== v.name &&
          (w.host.role === "worker" || w.host.role === "build") &&
          w.probe.mem_available / GIB >= 20 &&
          (input.agentProcsByHost[w.name] ?? 0) < count * 0.4,
      );
      if (share >= 0.65 && idleWorker) {
        findings.push({
          id: `skew:${v.name}`,
          severity: "warn",
          category: "skew",
          host: v.name,
          title: `${Math.round(share * 100)}% of agent processes (${count}/${totalAgents}) are on interactive ${v.name}`,
          detail: `Worker ${idleWorker.name} only has ${input.agentProcsByHost[idleWorker.name] ?? 0} agents and ${(idleWorker.probe.mem_available / GIB).toFixed(1)} GB RAM free.`,
          recommendation: `Spawn background coding/orchestrated threads on ${idleWorker.name} (or via \`heijunka send --task\`) to keep ${v.name} responsive.`,
        });
      }
    }
  }

  // 4. Kind mis-sizing: heavy requested for small commands (from run_metrics or recent refusals)
  const byCmd = new Map<string, RunMetricRow[]>();
  for (const r of input.runs) {
    const arr = byCmd.get(r.cmd_key) ?? [];
    arr.push(r);
    byCmd.set(r.cmd_key, arr);
  }
  for (const [cmdKey, rows] of byCmd) {
    const heavyOk = rows.filter((r) => r.requested_kind === "heavy" && r.exit_code === 0);
    if (heavyOk.length >= MIN_LEARN_SAMPLES) {
      const rss = heavyOk.map((r) => r.peak_rss_mb).filter((v): v is number => v !== null && v > 0);
      const cpu = heavyOk.map((r) => r.peak_cpu_pct).filter((v): v is number => v !== null && v > 0);
      const maxExec = Math.max(...heavyOk.map((r) => r.exec_ms));
      if (
        rss.length >= MIN_LEARN_SAMPLES &&
        cpu.length >= MIN_LEARN_SAMPLES &&
        Math.max(...rss) < DOWNGRADE_MAX_RSS_MB &&
        Math.max(...cpu) < DOWNGRADE_MAX_CPU_PCT &&
        maxExec < DOWNGRADE_MAX_EXEC_MS
      ) {
        findings.push({
          id: `sizing:${cmdKey}`,
          severity: "warn",
          category: "kind_sizing",
          title: `Over-provisioned heavy command: ${cmdKey}`,
          detail: `${heavyOk.length} runs requested --kind heavy (5c/8G) but peaked under ${Math.round(Math.max(...rss))} MB RSS / ${(Math.max(...cpu) / 100).toFixed(1)} cores.`,
          recommendation: `Use \`--kind check\` (2c/2G, runs beside landings) or keep \`runs.auto_tune: true\` so heijunka down-classifies it automatically.`,
        });
      }
    }
    // 5. Duration regression (>35% slower in last 3 runs vs baseline, >= 5s delta)
    const ok = rows.filter((r) => r.exit_code === 0);
    if (ok.length >= 6) {
      const recent = ok.slice(0, 3).map((r) => r.exec_ms);
      const baseline = ok.slice(3).map((r) => r.exec_ms);
      const recentMed = median(recent);
      const baseMed = median(baseline);
      if (baseMed >= 3000 && recentMed > baseMed * 1.35 && recentMed - baseMed >= 5000) {
        const pct = Math.round(((recentMed - baseMed) / baseMed) * 100);
        findings.push({
          id: `reg:${cmdKey}`,
          severity: "warn",
          category: "regression",
          title: `Runtime regression (+${pct}%) on ${cmdKey}`,
          detail: `Recent 3-run median ${(recentMed / 1000).toFixed(1)}s vs baseline ${(baseMed / 1000).toFixed(1)}s (${ok.length} runs).`,
          recommendation: `Inspect recent commits or host contention for \`${cmdKey}\`.`,
        });
      }
    }
  }

  // Heavy refusal storm check (even before run_metrics accumulate)
  const recentHeavyRefusals = input.refusals.filter((r) => r.kind === "heavy" && now - r.at <= 3600_000);
  if (recentHeavyRefusals.length >= 10) {
    const byActor = new Map<string, number>();
    for (const r of recentHeavyRefusals) byActor.set(r.actor, (byActor.get(r.actor) ?? 0) + 1);
    const topActor = [...byActor.entries()].sort((a, b) => b[1] - a[1])[0];
    findings.push({
      id: `refusals:heavy`,
      severity: "warn",
      category: "kind_sizing",
      title: `${recentHeavyRefusals.length} heavy refusals in the last hour`,
      detail: topActor ? `Top caller: ${topActor[0]} (${topActor[1]} refusals).` : `Heavy leases are contending across hosts.`,
      recommendation: `Switch targeted lint/typecheck/single-test reruns to \`--kind check\` so they bypass landing locks and 8 GB reservations.`,
    });
  }

  // 6. Warm-pool hit rate
  const installRuns = input.runs.filter((r) => r.warm_hit === 1 || r.install_ms > 0);
  if (installRuns.length >= 4) {
    const hits = installRuns.filter((r) => r.warm_hit === 1).length;
    const rate = hits / installRuns.length;
    if (rate < 0.5) {
      findings.push({
        id: `warm_pool:low`,
        severity: "info",
        category: "warm_pool",
        title: `Low warm-pool hit rate (${Math.round(rate * 100)}%, ${hits}/${installRuns.length} runs)`,
        detail: `Concurrent commit runs overflowed the warm pool into ephemeral worktrees.`,
        recommendation: `Increase \`runs.warm_pool\` (e.g. from 2 to 4) in fleet.yaml or heijunka.yml if disk space permits.`,
      });
    }
  }

  // 7. Active AIMD governor backoffs
  for (const g of input.governors) {
    if (g.dynamic_cap < g.max_cap) {
      findings.push({
        id: `governor:${g.host}:${g.kind}`,
        severity: "info",
        category: "governor",
        host: g.host,
        title: `AIMD governor throttled ${g.host} ${g.kind} cap (${g.dynamic_cap}/${g.max_cap})`,
        detail: g.last_backoff_reason ?? "Recent host stress triggered multiplicative backoff.",
        recommendation: `Will automatically recover +1 after 15 minutes of clean headroom.`,
      });
    }
  }

  // 8. Static manual caps/sim limits that over-promise or under-allocate vs dynamic hardware admission
  for (const v of live) {
    for (const kind of ["heavy", "check"] as const) {
      const manual = v.host.caps[kind];
      if (manual === undefined) continue;
      const natural = autoCap(kind, v.probe, v.host);
      if (manual > natural) {
        findings.push({
          id: `config:cap:${v.name}:${kind}`,
          severity: "info",
          category: "config",
          host: v.name,
          title: `Manual caps.${kind}=${manual} on ${v.name} exceeds live admission ceiling (${natural})`,
          detail: `${v.probe.cores} cores / ${(v.probe.mem_total / GIB).toFixed(0)} GiB admits at most ${natural} concurrent ${kind} lease(s) under load_per_core <= ${v.rules.limits.load_per_core}.`,
          recommendation: `Remove \`caps.${kind}\` on ${v.name} in fleet.yaml to use dynamic admission + AIMD auto-governing.`,
        });
      } else if (manual < natural) {
        findings.push({
          id: `config:cap:${v.name}:${kind}`,
          severity: "info",
          category: "config",
          host: v.name,
          title: `Manual caps.${kind}=${manual} on ${v.name} under-allocates hardware capacity (${natural})`,
          detail: `${v.probe.cores} cores / ${(v.probe.mem_total / GIB).toFixed(0)} GiB can admit up to ${natural} concurrent ${kind} lease(s) when idle.`,
          recommendation: `Remove \`caps.${kind}\` on ${v.name} in fleet.yaml unless reserving headroom for non-heijunka workloads.`,
        });
      }
    }
    const manualSims = v.host.limits.sims;
    if (manualSims !== undefined) {
      const naturalSims = autoCap("sim", v.probe, v.host);
      if (manualSims > naturalSims) {
        findings.push({
          id: `config:sims:${v.name}`,
          severity: "info",
          category: "config",
          host: v.name,
          title: `Manual limits.sims=${manualSims} on ${v.name} exceeds CPU/RAM admission ceiling (${naturalSims})`,
          detail: `At ${v.rules.costs.sim.cores}c/${(v.rules.costs.sim.mem / GIB).toFixed(0)} GiB per sim, ${v.name} admits at most ${naturalSims} simultaneous sim leases.`,
          recommendation: `Remove \`limits.sims\` on ${v.name} in fleet.yaml to let admission scale from live hardware.`,
        });
      }
    }
  }

  const order: Record<DiagnoseSeverity, number> = { critical: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.id.localeCompare(b.id));
  const summary = {
    critical: findings.filter((f) => f.severity === "critical").length,
    warn: findings.filter((f) => f.severity === "warn").length,
    info: findings.filter((f) => f.severity === "info").length,
  };
  return { at: now, ok: summary.critical === 0, summary, findings };
}

export function formatDiagnose(report: DiagnoseReport): string {
  const lines = [
    `fleet diagnose (${report.summary.critical} critical, ${report.summary.warn} warn, ${report.summary.info} info)`,
  ];
  if (!report.findings.length) {
    lines.push("  all hosts balanced, healthy, and within configured caps.");
    return lines.join("\n");
  }
  for (const f of report.findings) {
    const tag = f.severity === "critical" ? "CRIT" : f.severity === "warn" ? "WARN" : "INFO";
    lines.push(`  [${tag}] ${f.title}`);
    lines.push(`         ${f.detail}`);
    lines.push(`         -> ${f.recommendation}`);
  }
  return lines.join("\n");
}
