// Telemetry persistence, process-tree resource sampling, and optional dev-metric readers.
// Keeps 30 days of rolling host_samples and run_metrics in hub.db so auto-tuning, diagnose,
// and `heijunka ui` all read from one shared local store (aggregated over SSH across hosts).

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Db } from "../store/db.ts";
import { ulid } from "../core/ids.ts";
import { runPoolDir } from "./commit-runs.ts";
import { GIB, type Measured } from "./admission.ts";
import type { LeaseKind, LeaseRow } from "./leases.ts";

type Env = Record<string, string | undefined>;

export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type HostSampleRow = {
  id?: number;
  ts: number;
  host: string;
  load1: number;
  cores: number;
  mem_avail_gb: number;
  mem_total_gb: number;
  swap_gb: number;
  swap_pages_s: number;
  pressure: string;
  leases_heavy: number;
  leases_check: number;
  leases_sim: number;
  leases_agent: number;
  leases_dev: number;
  agent_procs: number;
  warm_slots_used: number;
  warm_slots_total: number;
};

export type RunMetricRow = {
  id: string;
  ts: number;
  host: string;
  cmd_key: string;
  cmd: string;
  requested_kind: string;
  effective_kind: string;
  label: string | null;
  wait_ms: number;
  install_ms: number;
  exec_ms: number;
  peak_rss_mb: number | null;
  peak_cpu_pct: number | null;
  exit_code: number;
  warm_hit: number;
  auto_tuned_reason: string | null;
};

export type TuneEventRow = {
  id?: number;
  ts: number;
  host: string;
  category: "workload" | "governor" | "diagnose" | string;
  action: string;
  reason: string;
  details: string;
};

export type CmdStats = {
  cmd_key: string;
  count: number;
  success_count: number;
  p50_exec_ms: number;
  p90_exec_ms: number;
  p90_rss_mb: number | null;
  p90_cpu_pct: number | null;
  warm_hit_rate: number;
  recent_p50_exec_ms: number | null;
};

export type LandqTrain = {
  label: string;
  sha: string;
  status: "landed" | "failed" | "running";
  started_at: string;
  ended_at: string | null;
  duration_s: number | null;
};

export type StaticChecksEntry = {
  ts: string;
  wall_s: number;
  ok: boolean;
  gates: Record<string, { status: string; seconds: number }>;
};

export type WarmPoolStatus = {
  used: number;
  total: number;
  repos: number;
};

/**
 * Normalize a shell command into a stable fingerprint for learning RSS/CPU/duration stats.
 * Unwraps `sh -c` / `bash -c`, strips commit SHAs and dynamic `--since`/`--port` values,
 * and collapses specific test file names under a directory into `*.test.ts`.
 */
export function normalizeCommandKey(command: readonly string[]): string {
  let raw = command.join(" ").trim();
  const shellWrap = raw.match(/^(?:\/bin\/)?(?:sh|bash|zsh)\s+-c\s+([\s\S]+)$/);
  if (shellWrap) raw = shellWrap[1]!.trim().replace(/^['"]|['"]$/g, "");
  // Strip leading env assignments (FOO=bar ...)
  raw = raw.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "");
  const tokens = raw.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length && out.length < 8; i++) {
    const t = tokens[i]!;
    if (t === "&&" || t === "||" || t === ";") break;
    if (/^--(?:since|base|head|port|label|report|commit|ref|shard)$/.test(t)) {
      out.push(t);
      i += 1;
      continue;
    }
    if (/^--(?:since|base|head|port|label|report|commit|ref|shard)=/.test(t)) {
      out.push(t.slice(0, t.indexOf("=")));
      continue;
    }
    if (/^[0-9a-f]{7,40}$/i.test(t)) continue;
    // Collapse individual test files into their parent directory bucket so single-file test runs learn together.
    if (/\.test\.[cm]?[jt]sx?$/.test(t) && t.includes("/")) {
      const dir = t.slice(0, t.lastIndexOf("/"));
      out.push(`${dir}/*.test`);
      continue;
    }
    out.push(t);
  }
  return out.join(" ").slice(0, 120) || "unknown";
}

/** Count active AI coding agent CLI processes (claude / codex / agy / gemini) on this machine. */
export function countAgentProcesses(): number {
  try {
    const r = spawnSync("ps", ["-axo", "args="], { encoding: "utf8", timeout: 2000 });
    if (r.status !== 0 || !r.stdout) return 0;
    let n = 0;
    const AGENT_BINS = /^(claude|codex|agy|antigravity|gemini|opencode|aider)$/;
    for (const raw of r.stdout.split("\n")) {
      const l = raw.trim();
      if (!l) continue;
      if (l.includes(".app/Contents/") || /\b(bg-pty-host|bg-spare|daemon\s+run|mcp-server|crashpad|heijunka)\b/i.test(l)) continue;
      const parts = l.split(/\s+/);
      const b0 = basename(parts[0] ?? "").toLowerCase();
      if (AGENT_BINS.test(b0)) {
        n += 1;
        continue;
      }
      if ((b0 === "node" || b0 === "bun") && parts[1]) {
        const b1 = basename(parts[1]).toLowerCase().replace(/\.[cm]?js$/, "");
        if (AGENT_BINS.test(b1)) n += 1;
      }
    }
    return n;
  } catch {
    return 0;
  }
}

/** Inspect local warm worktree pool slots (total slots and currently locked/in-use slots). */
export function inspectWarmPool(env: Env = process.env): WarmPoolStatus {
  const root = runPoolDir(env);
  if (!existsSync(root)) return { used: 0, total: 0, repos: 0 };
  let repos = 0;
  let total = 0;
  let used = 0;
  try {
    for (const repoEntry of readdirSync(root, { withFileTypes: true })) {
      if (!repoEntry.isDirectory()) continue;
      repos += 1;
      const repoDir = join(root, repoEntry.name);
      for (const slot of readdirSync(repoDir, { withFileTypes: true })) {
        if (slot.isDirectory() && /^slot-\d+$/.test(slot.name)) {
          total += 1;
          const lockFile = join(repoDir, `${slot.name}.lock`);
          if (existsSync(lockFile)) {
            try {
              const pid = Number(readFileSync(lockFile, "utf8").trim());
              if (Number.isInteger(pid) && pid > 0) {
                try {
                  process.kill(pid, 0);
                  used += 1;
                } catch {}
              }
            } catch {}
          }
        }
      }
    }
  } catch {}
  return { used, total, repos };
}

/**
 * Sample aggregate RSS (MB) and CPU (%) for a process group (pgid) or single pid.
 * Used periodically by `hold.ts` to capture peak RSS/CPU for auto-tuning.
 */
export function sampleProcessGroup(pgid: number): { rssMb: number; cpuPct: number } | null {
  if (!Number.isInteger(pgid) || pgid <= 0) return null;
  try {
    const r = spawnSync("ps", ["-o", "rss=,pcpu=", "-g", String(pgid)], { encoding: "utf8", timeout: 1500 });
    if (r.status !== 0 || !r.stdout.trim()) return null;
    let rssKb = 0;
    let cpuPct = 0;
    for (const line of r.stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+([0-9.]+)$/);
      if (!m) continue;
      rssKb += Number(m[1]);
      cpuPct += Number(m[2]);
    }
    if (rssKb === 0 && cpuPct === 0) return null;
    return { rssMb: Math.round((rssKb / 1024) * 10) / 10, cpuPct: Math.round(cpuPct * 10) / 10 };
  } catch {
    return null;
  }
}

export function buildHostSample(
  host: string,
  measured: Measured,
  leases: LeaseRow[],
  now: number,
  extra: { agentProcs?: number; warmPool?: WarmPoolStatus } = {},
): HostSampleRow {
  const live = leases.filter((l) => l.expires_at > now);
  const countKind = (k: LeaseKind) => live.filter((l) => l.kind === k).length;
  const swapPagesS = measured.swap_rate ? Math.max(measured.swap_rate.ins, measured.swap_rate.outs) : 0;
  return {
    ts: now,
    host,
    load1: Math.round(measured.load1 * 100) / 100,
    cores: measured.cores,
    mem_avail_gb: Math.round((measured.mem_available / GIB) * 100) / 100,
    mem_total_gb: Math.round((measured.mem_total / GIB) * 100) / 100,
    swap_gb: Math.round((measured.swap_used / GIB) * 100) / 100,
    swap_pages_s: Math.round(swapPagesS * 10) / 10,
    pressure: measured.pressure,
    leases_heavy: countKind("heavy"),
    leases_check: countKind("check"),
    leases_sim: countKind("sim"),
    leases_agent: countKind("agent"),
    leases_dev: countKind("dev"),
    agent_procs: extra.agentProcs ?? 0,
    warm_slots_used: extra.warmPool?.used ?? 0,
    warm_slots_total: extra.warmPool?.total ?? 0,
  };
}

export function recordHostSample(db: Db, s: HostSampleRow): void {
  db.run(
    `INSERT INTO host_samples (
      ts, host, load1, cores, mem_avail_gb, mem_total_gb, swap_gb, swap_pages_s, pressure,
      leases_heavy, leases_check, leases_sim, leases_agent, leases_dev, agent_procs, warm_slots_used, warm_slots_total
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`,
    [
      s.ts,
      s.host,
      s.load1,
      s.cores,
      s.mem_avail_gb,
      s.mem_total_gb,
      s.swap_gb,
      s.swap_pages_s,
      s.pressure,
      s.leases_heavy,
      s.leases_check,
      s.leases_sim,
      s.leases_agent,
      s.leases_dev,
      s.agent_procs,
      s.warm_slots_used,
      s.warm_slots_total,
    ],
  );
}

export function queryHostSamples(db: Db, sinceMs: number, host?: string, limit = 1500): HostSampleRow[] {
  if (host) {
    return db
      .query<HostSampleRow, [string, number, number]>(
        `SELECT * FROM host_samples WHERE host = ?1 AND ts >= ?2 ORDER BY ts ASC LIMIT ?3`,
      )
      .all(host, sinceMs, limit);
  }
  return db
    .query<HostSampleRow, [number, number]>(`SELECT * FROM host_samples WHERE ts >= ?1 ORDER BY ts ASC LIMIT ?2`)
    .all(sinceMs, limit);
}

export function recordRunMetric(db: Db, input: Omit<RunMetricRow, "id"> & { id?: string }): RunMetricRow {
  const row: RunMetricRow = { ...input, id: input.id ?? ulid() };
  db.run(
    `INSERT INTO run_metrics (
      id, ts, host, cmd_key, cmd, requested_kind, effective_kind, label,
      wait_ms, install_ms, exec_ms, peak_rss_mb, peak_cpu_pct, exit_code, warm_hit, auto_tuned_reason
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`,
    [
      row.id,
      row.ts,
      row.host,
      row.cmd_key,
      row.cmd,
      row.requested_kind,
      row.effective_kind,
      row.label,
      row.wait_ms,
      row.install_ms,
      row.exec_ms,
      row.peak_rss_mb,
      row.peak_cpu_pct,
      row.exit_code,
      row.warm_hit,
      row.auto_tuned_reason,
    ],
  );
  return row;
}

export function queryRunMetrics(db: Db, sinceMs: number, limit = 300): RunMetricRow[] {
  return db
    .query<RunMetricRow, [number, number]>(`SELECT * FROM run_metrics WHERE ts >= ?1 ORDER BY ts DESC LIMIT ?2`)
    .all(sinceMs, limit);
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

export function statsForCommand(db: Db, cmdKey: string, sinceMs: number): CmdStats | null {
  const rows = db
    .query<RunMetricRow, [string, number]>(
      `SELECT * FROM run_metrics WHERE cmd_key = ?1 AND ts >= ?2 ORDER BY ts DESC LIMIT 100`,
    )
    .all(cmdKey, sinceMs);
  if (!rows.length) return null;
  const ok = rows.filter((r) => r.exit_code === 0);
  const execs = (ok.length ? ok : rows).map((r) => r.exec_ms);
  const rss = ok.map((r) => r.peak_rss_mb).filter((v): v is number => v !== null && v > 0);
  const cpu = ok.map((r) => r.peak_cpu_pct).filter((v): v is number => v !== null && v > 0);
  const warmHits = rows.filter((r) => r.warm_hit === 1).length;
  const recent3 = ok.slice(0, 3).map((r) => r.exec_ms);
  return {
    cmd_key: cmdKey,
    count: rows.length,
    success_count: ok.length,
    p50_exec_ms: Math.round(percentile(execs, 0.5)),
    p90_exec_ms: Math.round(percentile(execs, 0.9)),
    p90_rss_mb: rss.length ? Math.round(percentile(rss, 0.9) * 10) / 10 : null,
    p90_cpu_pct: cpu.length ? Math.round(percentile(cpu, 0.9) * 10) / 10 : null,
    warm_hit_rate: Math.round((warmHits / rows.length) * 1000) / 1000,
    recent_p50_exec_ms: recent3.length >= 3 ? Math.round(percentile(recent3, 0.5)) : null,
  };
}

export function distinctCommandKeys(db: Db, sinceMs: number): string[] {
  return db
    .query<{ cmd_key: string }, [number]>(`SELECT DISTINCT cmd_key FROM run_metrics WHERE ts >= ?1`)
    .all(sinceMs)
    .map((r) => r.cmd_key);
}

export function recordTuneEvent(db: Db, ev: Omit<TuneEventRow, "id" | "details"> & { details?: Record<string, unknown> }): void {
  db.run(
    `INSERT INTO tune_events (ts, host, category, action, reason, details) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    [ev.ts, ev.host, ev.category, ev.action, ev.reason, JSON.stringify(ev.details ?? {})],
  );
}

export function listTuneEvents(db: Db, sinceMs: number, limit = 100): TuneEventRow[] {
  return db
    .query<TuneEventRow, [number, number]>(`SELECT * FROM tune_events WHERE ts >= ?1 ORDER BY ts DESC LIMIT ?2`)
    .all(sinceMs, limit);
}

export function pruneTelemetry(db: Db, now: number, retentionMs = DEFAULT_RETENTION_MS): number {
  const cutoff = now - retentionMs;
  const s = db.run(`DELETE FROM host_samples WHERE ts < ?1`, [cutoff]).changes;
  const r = db.run(`DELETE FROM run_metrics WHERE ts < ?1`, [cutoff]).changes;
  const t = db.run(`DELETE FROM tune_events WHERE ts < ?1`, [cutoff]).changes;
  return s + r + t;
}

/** Parse HH:MM:SS timestamps from landq/results.log into structured train duration rows. */
export function parseLandqLog(text: string, limit = 30): LandqTrain[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const toSec = (hms: string) => {
    const [h, m, s] = hms.split(":").map(Number);
    return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
  };
  const open = new Map<string, { sha: string; started: string }>();
  const trains: LandqTrain[] = [];
  for (const line of lines) {
    const push = line.match(/^(\d{2}:\d{2}:\d{2})\s+(\S+)\s+pushing\s+([0-9a-f]+)/i);
    if (push) {
      open.set(push[2]!, { sha: push[3]!, started: push[1]! });
      continue;
    }
    const done = line.match(/^(\d{2}:\d{2}:\d{2})\s+(\S+)\s+(LANDED|FAILED)\b(?:\s+([0-9a-f]+))?/i);
    if (done) {
      const label = done[2]!;
      const start = open.get(label);
      open.delete(label);
      let dur: number | null = null;
      if (start) {
        dur = toSec(done[1]!) - toSec(start.started);
        if (dur < 0) dur += 86400;
      }
      trains.push({
        label,
        sha: done[4] ?? start?.sha ?? "",
        status: done[3]!.toUpperCase() === "LANDED" ? "landed" : "failed",
        started_at: start?.started ?? done[1]!,
        ended_at: done[1]!,
        duration_s: dur,
      });
    }
  }
  for (const [label, info] of open) {
    trains.push({ label, sha: info.sha, status: "running", started_at: info.started, ended_at: null, duration_s: null });
  }
  return trains.slice(-limit);
}

/** Best-effort read of optional local merge-queue log and gate-times JSONL files. */
export function readLocalDevLogs(env: Env = process.env): { landq: LandqTrain[]; staticChecks: StaticChecksEntry[] } {
  const home = env.HOME || homedir();
  const landqCandidates = [
    env.HEIJUNKA_MERGE_QUEUE_LOG,
    env.HEIJUNKA_LANDQ_LOG,
  ].filter((p): p is string => Boolean(p));
  let landq: LandqTrain[] = [];
  for (const file of landqCandidates) {
    if (existsSync(file)) {
      try {
        landq = parseLandqLog(readFileSync(file, "utf8"), 30);
        break;
      } catch {}
    }
  }

  const staticChecks: StaticChecksEntry[] = [];
  const checkFiles: string[] = [];
  if (env.HEIJUNKA_GATE_TIMES_LOG && existsSync(env.HEIJUNKA_GATE_TIMES_LOG)) {
    checkFiles.push(env.HEIJUNKA_GATE_TIMES_LOG);
  }
  const cacheDir = join(home, ".cache");
  if (existsSync(cacheDir)) {
    try {
      for (const dir of readdirSync(cacheDir, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const file = join(cacheDir, dir.name, "static-checks-times.jsonl");
        if (existsSync(file)) checkFiles.push(file);
      }
    } catch {}
  }
  for (const file of checkFiles) {
    try {
      if (statSync(file).size > 20 * 1024 * 1024) continue;
      const lines = readFileSync(file, "utf8").trim().split("\n").slice(-40);
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const ts = String(parsed.at ?? parsed.ts ?? parsed.timestamp ?? "");
        const wall = Number(parsed.wall ?? parsed.wall_s ?? parsed.seconds ?? 0);
        const ok = parsed.ok !== undefined ? Boolean(parsed.ok) : parsed.failed ? false : true;
        const gates: Record<string, { status: string; seconds: number }> = {};
        const rawGates = parsed.gates;
        if (Array.isArray(rawGates)) {
          for (const g of rawGates) {
            if (g && typeof g === "object" && "name" in g) {
              const o = g as { name: string; status?: string; seconds?: number };
              gates[o.name] = { status: o.status ?? "passed", seconds: Number(o.seconds ?? 0) };
            }
          }
        } else if (rawGates && typeof rawGates === "object") {
          for (const [k, v] of Object.entries(rawGates as Record<string, unknown>)) {
            if (typeof v === "number") gates[k] = { status: "passed", seconds: v };
            else if (v && typeof v === "object") {
              const o = v as { status?: string; seconds?: number };
              gates[k] = { status: o.status ?? "passed", seconds: Number(o.seconds ?? 0) };
            }
          }
        }
        if (wall > 0 || Object.keys(gates).length > 0) staticChecks.push({ ts, wall_s: wall, ok, gates });
      }
    } catch {}
  }
  return { landq, staticChecks: staticChecks.slice(-30) };
}
