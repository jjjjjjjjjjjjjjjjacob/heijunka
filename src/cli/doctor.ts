// `heijunka doctor`: report paths, project, harnesses, model availability, Jev, hook latency and
// config validity. `--probe` sends one tiny prompt per model and caches the result in hub.db.

import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { allDetectors } from "../adapters/index.ts";
import { run, which } from "../adapters/exec.ts";
import { allRunners } from "../adapters/runners.ts";
import { syncSheets } from "../pstack/pstack.ts";
import type { Detection } from "../adapters/types.ts";
import { ConfigError, listRoles, loadPolicy, loadRole } from "../core/config.ts";
import { paths, resolveProject } from "../core/paths.ts";
import type { Host, Policy } from "../core/schema.ts";
import { askJev, jevApiKey } from "../router/jev.ts";
import { openDb, schemaVersion } from "../store/db.ts";
import { listProbes, recordProbe } from "../store/repo.ts";
import { audit } from "../core/audit.ts";
import { selfCommand } from "../core/self.ts";
import { accessFor, MUX_REFUSED, remoteEnv, SSH_TIMEOUT_MS, sshArgv } from "../hosts/access.ts";
import { configuredHosts, effectiveCapabilities } from "../hosts/hosts.ts";
import { checkLinuxLinger } from "../launchd/systemd.ts";
import { hostCtx } from "./host-commands.ts";
import { WATCH_LABEL } from "./watch.ts";

export type DoctorReport = {
  paths: { config: string; configExists: boolean; state: string; db: string; schemaVersion: number };
  project: { key: string; slug: string; root: string; hasHeijunkaDir: boolean };
  harnesses: Detection[];
  models: { harness: string; model: string; ok: boolean; detail: string | null; checkedAt: string }[];
  jev: { key: boolean; reachable: boolean | null; latencyMs: number | null };
  hookLatency: { inProcessMs: number; processMs: number | null };
  config: { policy: "valid" | string; roles: Record<string, "valid" | string> };
  adapters: Record<string, { resume: boolean; inject: boolean; pin: boolean; skillDeny: boolean }>;
  pstack: { enabled: boolean; sheetsInSync: boolean | null };
};

/** Models doctor checks by default: the router model, the default model, and machine control. */
export function probeTargets(policy: Policy): { harness: string; model: string }[] {
  const alias = (name: string) => policy.models.aliases[name] ?? name;
  const targets = [
    { harness: "claude", model: alias(policy.router.s1_model) },
    { harness: policy.models.default.harness, model: alias(policy.models.default.model) },
    { harness: policy.models.machine_control.harness, model: alias(policy.models.machine_control.model) },
    { harness: "codex", model: alias("sol") },
  ];
  const seen = new Set<string>();
  return targets.filter((t) => {
    const key = `${t.harness}:${t.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function runDoctor(options: { probe?: boolean; cwd?: string } = {}): Promise<DoctorReport> {
  const p = paths();
  const project = resolveProject(options.cwd);
  const db = openDb(p.db);

  let policy: Policy | null = null;
  let policyStatus: "valid" | string = "valid";
  try {
    policy = loadPolicy({ project }).value;
  } catch (error) {
    policyStatus = error instanceof ConfigError ? error.message : String(error);
  }
  const roleStatus: Record<string, "valid" | string> = {};
  for (const name of listRoles({ project })) {
    try {
      loadRole(name, { project });
      roleStatus[name] = "valid";
    } catch (error) {
      roleStatus[name] = (error as Error).message;
    }
  }

  const detectors = allDetectors(policy);
  const runners = allRunners(policy);
  const harnesses = await Promise.all(Object.values(detectors).map((d) => d.detect()));

  if (options.probe && policy) {
    const available = new Set(harnesses.filter((h) => h.ok).map((h) => h.id));
    const results = await Promise.all(
      probeTargets(policy)
        .filter((t) => available.has(t.harness) && detectors[t.harness])
        .map(async (t) => ({ ...t, result: await detectors[t.harness]!.probe(t.model) })),
    );
    for (const r of results) {
      recordProbe(db, r.harness, r.model, r.result.ok, r.result.detail);
      audit("doctor", "model.probe", { harness: r.harness, model: r.model }, { ok: r.result.ok, detail: r.result.detail });
    }
  }

  const key = jevApiKey();
  let jev: DoctorReport["jev"] = { key: Boolean(key), reachable: null, latencyMs: null };
  if (key) {
    const answer = await askJev(
      { text: "heijunka doctor connectivity check" },
      { ping: { type: "noul", instructions: "Is this text a connectivity check?" } },
      { apiKey: key, timeoutMs: policy?.router.jev.timeout_ms ?? 2000 },
    );
    jev = { key: true, reachable: answer !== null, latencyMs: answer?.latencyMs ?? null };
  }

  const hookLatency = { inProcessMs: inboxCheckMs(p.db), processMs: await processInboxCheckMs() };

  const report: DoctorReport = {
    paths: { config: p.config, configExists: existsSync(p.config), state: p.state, db: p.db, schemaVersion: schemaVersion(db) },
    project: { key: project.key, slug: project.slug, root: project.root, hasHeijunkaDir: existsSync(project.dir) },
    harnesses,
    models: listProbes(db).map((row) => ({
      harness: row.harness,
      model: row.model,
      ok: row.ok === 1,
      detail: row.detail,
      checkedAt: new Date(row.checked_at).toISOString(),
    })),
    jev,
    hookLatency,
    config: { policy: policyStatus, roles: roleStatus },
    adapters: Object.fromEntries(Object.entries(runners).map(([id, r]) => [id, r.capabilities])),
    pstack: {
      enabled: policy?.pstack.enabled ?? false,
      sheetsInSync: policy?.pstack.enabled ? syncSheets(policy, { dryRun: true }).every((r) => !r.changed) : null,
    },
  };
  db.close();
  return report;
}

/** Time the work a drain hook does on an empty inbox: open the DB and count unread mail. */
function inboxCheckMs(dbFile: string): number {
  const started = performance.now();
  const db = openDb(dbFile);
  db.query("SELECT COUNT(*) FROM deliveries WHERE recipient_id = ?1 AND state = 'unread'").get("doctor@bench");
  db.close();
  return round(performance.now() - started);
}

/** Median wall time of a fresh heijunka process doing the same check (what a hook pays). */
async function processInboxCheckMs(runs = 5): Promise<number | null> {
  const cmd = selfCommand("__inbox-bench");
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    const code = await proc.exited;
    if (code !== 0) return null;
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return round(times[Math.floor(times.length / 2)]!);
}

/** The argv that re-runs this heijunka build: the compiled binary, or bun + the entry script. */
export { selfCommand };

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

export function formatDoctor(report: DoctorReport): string {
  const ok = (value: boolean) => (value ? "ok" : "FAIL");
  const lines: string[] = [];
  lines.push("paths");
  lines.push(`  config   ${report.paths.config}${report.paths.configExists ? "" : "  (not created yet)"}`);
  lines.push(`  state    ${report.paths.state}`);
  lines.push(`  db       ${report.paths.db}  schema v${report.paths.schemaVersion}`);
  lines.push("project");
  lines.push(`  ${report.project.key}  ${report.project.root}${report.project.hasHeijunkaDir ? "" : "  (no .agents/heijunka yet)"}`);
  lines.push("harnesses");
  for (const h of report.harnesses) {
    const missing = Object.entries(h.features)
      .filter(([, present]) => !present)
      .map(([name]) => name);
    lines.push(`  ${h.id.padEnd(7)} ${ok(h.ok).padEnd(5)} ${h.version ?? "-"}${h.error ? `  ${h.error}` : ""}`);
    if (missing.length) lines.push(`          missing: ${missing.join(", ")}`);
  }
  lines.push("adapters");
  for (const [id, caps] of Object.entries(report.adapters)) {
    const flags = Object.entries(caps).map(([name, on]) => `${name} ${on ? "yes" : "no"}`);
    lines.push(`  ${id.padEnd(7)} ${flags.join(", ")}`);
  }
  lines.push("models (cached; refresh with --probe)");
  if (report.models.length === 0) lines.push("  none probed yet");
  for (const m of report.models) {
    lines.push(`  ${m.harness.padEnd(7)} ${m.model.padEnd(18)} ${ok(m.ok).padEnd(5)} ${m.checkedAt.slice(0, 16)}  ${m.detail ?? ""}`);
  }
  lines.push("jev (optional)");
  lines.push(
    report.jev.key
      ? `  key found, ${report.jev.reachable ? `reachable (${report.jev.latencyMs}ms)` : "NOT reachable"}`
      : "  not configured (optional; set TYPESAFE_API_KEY or JEV_API_KEY and router.jev.enabled: true)",
  );
  lines.push("hook latency (empty inbox)");
  lines.push(`  in-process ${report.hookLatency.inProcessMs}ms, fresh process ${report.hookLatency.processMs ?? "n/a"}ms`);
  lines.push("pstack");
  lines.push(
    report.pstack.enabled
      ? `  enabled, models sheets ${report.pstack.sheetsInSync ? "in sync with heijunka policy" : "OUT OF SYNC: run heijunka pstack sync"}`
      : "  disabled (optional; heijunka pstack install)",
  );
  lines.push("config");
  lines.push(`  policy   ${report.config.policy}`);
  const roles = Object.entries(report.config.roles);
  if (roles.length === 0) lines.push("  roles    none installed yet");
  for (const [name, status] of roles) lines.push(`  role ${name.padEnd(12)} ${status}`);
  return lines.join("\n");
}

export const FLEET_TOOLS = ["bun", "claude", "codex", "git"] as const;

export type FleetHostReport = {
  name: string;
  ssh: string | null;
  local: boolean;
  role: string;
  tags: string[];
  reachable: boolean;
  error?: string;
  platform?: string;
  arch?: string;
  version: string | null;
  versionParity: boolean;
  tools: Record<string, string | null>;
  capabilities: Record<string, boolean>;
  liveCapabilities: Record<string, boolean>;
  watch: "active" | "inactive" | "unknown";
  /** Linux systemd-logind user linger status ("n/a" on non-Linux hosts). */
  linger: "yes" | "no" | "n/a" | "unknown";
};

export type FleetDoctorReport = {
  localVersion: string;
  ok: boolean;
  hosts: FleetHostReport[];
};

const TOOL_CHECK_SCRIPT = FLEET_TOOLS.map((t) => `printf '%s=%s\\n' ${t} "$(command -v ${t} 2>/dev/null || true)"`).join("; ");

const WATCH_CHECK_SCRIPT = [
  'if [ "$(uname -s)" = "Darwin" ]; then',
  `  if launchctl print "gui/$(id -u)/${WATCH_LABEL}" >/dev/null 2>&1; then echo "watch=active";`,
  '  elif pgrep -f "heijunka.*watch" >/dev/null 2>&1; then echo "watch=active";',
  '  else echo "watch=inactive"; fi;',
  '  echo "linger=n/a";',
  "else",
  '  if systemctl --user is-active heijunka-watch.service >/dev/null 2>&1; then echo "watch=active";',
  '  elif pgrep -f "heijunka.*watch" >/dev/null 2>&1; then echo "watch=active";',
  '  else echo "watch=inactive"; fi;',
  '  if command -v loginctl >/dev/null 2>&1; then',
  '    _lg="$(loginctl show-user "${USER:-$(id -un)}" -p Linger 2>/dev/null || true)";',
  '    case "$_lg" in *Linger=yes*) echo "linger=yes" ;; *Linger=no*) echo "linger=no" ;; *) echo "linger=unknown" ;; esac;',
  '  else echo "linger=unknown"; fi;',
  "fi",
].join(" ");

async function sshShell(
  host: Host,
  script: string,
  env: Record<string, string | undefined>,
  extraPath: readonly string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const full = `${remoteEnv(extraPath)}; ${script}`;
  let r = await run(sshArgv(host, full, env), { timeoutMs: SSH_TIMEOUT_MS, env });
  if (r.code === 255 && MUX_REFUSED.test(r.stderr)) r = await run(sshArgv(host, full, env, false), { timeoutMs: SSH_TIMEOUT_MS, env });
  return r;
}

async function localWatchStatus(env: Record<string, string | undefined>): Promise<"active" | "inactive" | "unknown"> {
  if (process.platform === "darwin") {
    const uid = userInfo().uid;
    const r = await run(["launchctl", "print", `gui/${uid}/${WATCH_LABEL}`], { timeoutMs: 5_000, env });
    if (r.code === 0) return "active";
  } else if (process.platform === "linux") {
    const r = await run(["systemctl", "--user", "is-active", "heijunka-watch.service"], { timeoutMs: 5_000, env });
    if (r.code === 0 && r.stdout.trim() === "active") return "active";
  }
  const pg = await run(["pgrep", "-f", "heijunka.*watch"], { timeoutMs: 5_000, env });
  if (pg.code === 0) return "active";
  return pg.code === 1 ? "inactive" : "unknown";
}

function parseKvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Check every configured fleet host for reachability, binary version parity, SSH PATH tools
 * (`bun`, `claude`, `codex`, `git`), live + built-in capabilities, and `watch` daemon status.
 */
export async function runFleetDoctor(options: { cwd?: string; version: string }): Promise<FleetDoctorReport> {
  const ctx = hostCtx(options.cwd);
  const hosts = configuredHosts(ctx.policy, ctx.env);
  const checks = Object.keys(ctx.policy.capabilities.checks).length ? ctx.policy.capabilities.checks : undefined;

  const reports = await Promise.all(
    hosts.map(async (host): Promise<FleetHostReport> => {
      const access = accessFor(ctx, host);
      const view = await access.probe(checks);
      const base: FleetHostReport = {
        name: host.name,
        ssh: host.ssh,
        local: access.local,
        role: host.role ?? "general",
        tags: host.tags ?? [],
        reachable: view.reachable,
        error: view.reachable ? undefined : view.error,
        platform: view.reachable ? view.probe.platform : undefined,
        arch: view.reachable ? view.probe.arch : undefined,
        version: null,
        versionParity: false,
        tools: Object.fromEntries(FLEET_TOOLS.map((t) => [t, null])),
        capabilities: view.reachable ? effectiveCapabilities(view) : {},
        liveCapabilities: view.reachable ? (view.probe.capabilities ?? {}) : {},
        watch: "unknown",
        linger: "unknown",
      };
      if (!view.reachable) return base;

      if (access.local) {
        base.version = options.version;
        base.versionParity = true;
        for (const t of FLEET_TOOLS) base.tools[t] = which(t, ctx.env, ctx.policy.runs.extra_path);
        base.watch = await localWatchStatus(ctx.env);
        base.linger = process.platform === "linux" ? await checkLinuxLinger(ctx.env) : "n/a";
        return base;
      }

      const [verRes, envRes] = await Promise.all([
        access.heijunka(["version"]),
        sshShell(host, `${TOOL_CHECK_SCRIPT}; ${WATCH_CHECK_SCRIPT}`, ctx.env, ctx.policy.runs.extra_path),
      ]);
      if (!verRes.error && verRes.code === 0) {
        base.version = verRes.stdout.trim() || null;
        base.versionParity = base.version === options.version;
      }
      if (envRes.code === 0) {
        const kv = parseKvLines(envRes.stdout);
        for (const t of FLEET_TOOLS) base.tools[t] = kv[t] || null;
        if (kv.watch === "active" || kv.watch === "inactive") base.watch = kv.watch;
        if (kv.linger === "yes" || kv.linger === "no" || kv.linger === "n/a" || kv.linger === "unknown") {
          base.linger = kv.linger;
        }
      }
      return base;
    }),
  );

  const ok = reports.every(
    (h) => h.reachable && h.versionParity && Object.values(h.tools).every((p) => p !== null) && h.linger !== "no",
  );
  return { localVersion: options.version, ok, hosts: reports };
}

export function formatFleetDoctor(report: FleetDoctorReport): string {
  const lines = [`fleet doctor (local heijunka ${report.localVersion})`];
  for (const h of report.hosts) {
    const header = `${h.name}${h.local ? " (local)" : ` (ssh: ${h.ssh})`}  role=${h.role}`;
    if (!h.reachable) {
      lines.push(`  ${header}  DOWN: ${h.error}`);
      continue;
    }
    const ver = h.version ? (h.versionParity ? `${h.version} (parity ok)` : `${h.version} (MISMATCH vs ${report.localVersion})`) : "unknown";
    const lingerNote =
      h.linger === "no"
        ? "  linger=DISABLED (watch stops after SSH logout; run: sudo loginctl enable-linger $USER)"
        : h.linger === "yes"
          ? "  linger=ok"
          : "";
    lines.push(`  ${header}  ok  ${h.platform ?? "?"}/${h.arch ?? "?"}  version=${ver}  watch=${h.watch}${lingerNote}`);
    const tools = FLEET_TOOLS.map((t) => `${t}:${h.tools[t] ? "ok" : "MISSING"}`).join(" ");
    lines.push(`    tools: ${tools}`);
    const present = Object.entries(h.capabilities).filter(([, ok]) => ok).map(([k]) => k).sort();
    const failed = Object.entries(h.liveCapabilities).filter(([, ok]) => !ok).map(([k]) => k).sort();
    lines.push(`    caps:  ${present.join(", ") || "none"}${failed.length ? ` (failed: ${failed.join(", ")})` : ""}`);
  }
  return lines.join("\n");
}
