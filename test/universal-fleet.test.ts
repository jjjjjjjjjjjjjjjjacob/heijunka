// Comprehensive tests for Universal Fleet Flow:
//   1. Universal heijunka.yml, shared fleet.yaml/local.yaml, keyed deep-merge, self-identifying hosts, hostCtx(dir)
//   2. First-class workloads, built-in capabilities, check/dev lease kinds, hosts --caps
//   3. Warm worktree pool (slot reuse, lockfile hash skip, overflow, reaping), local in-place fast path,
//      normalized headroom + role affinity placement, missing queue dir as 0, default_wait + adaptive backoff,
//      non-blocking landing for lightweight workloads, host-exclusive workloads
//   4. Live bug fixes: REMOTE_ENV on sshAccess, which() fallback, placeTask --needs & repo_roots,
//      non-.local default worktree_root, MCP placement tools, hook guard, Linux systemd --user, doctor --fleet

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { compareSemver, fallbackBinDirs, which } from "../src/adapters/exec.ts";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { formatFleetDoctor } from "../src/cli/doctor.ts";
import { installWatchDaemon, uninstallWatchDaemon } from "../src/cli/watch.ts";
import { ConfigError, loadPolicy, mergeLayers, resolveLocalHosts } from "../src/core/config.ts";
import { defaultWorktreeRoot, type Project, resolveProject } from "../src/core/paths.ts";
import type { Host, Policy } from "../src/core/schema.ts";
import { alreadyWrapped, evaluateGuard, formatGuardHookOutput } from "../src/hooks/guard.ts";
import { hookMain } from "../src/hooks/hook.ts";
import { REMOTE_ENV, remoteEnv, resolveRemoteDir, resolveRemotePathRaw, waitDelay } from "../src/hosts/access.ts";
import { admit, GIB, type Measured, rulesFor } from "../src/hosts/admission.ts";
import {
  acquirePoolSlot,
  computeLockfileState,
  DEPS_HASH_FILE,
  depsHash,
  isDepsWarm,
  preparePoolTree,
  reapPoolSlots,
  releasePoolSlot,
  repoPoolDir,
  runPoolDir,
  sshRepoPath,
  writeDepsHash,
} from "../src/hosts/commit-runs.ts";
import { builtinCapabilities, effectiveCapabilities, type HostProbe, matchWorkload, place, viewOf } from "../src/hosts/hosts.ts";
import type { LeaseRow } from "../src/hosts/leases.ts";
import { readQueues } from "../src/hosts/queues.ts";
import { checkLinuxLinger, ensureLinuxLinger, renderSystemdUnit, unitName } from "../src/launchd/systemd.ts";
import type { MailContext } from "../src/mail/mail.ts";
import { handleRequest } from "../src/mcp/server.ts";
import { installStarterRoles } from "../src/roles/roles.ts";
import { openDb } from "../src/store/db.ts";
import { tempHome } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "..");
const MAIN = resolve(ROOT, "src", "cli", "main.ts");
const FAKE_SSH = resolve(import.meta.dir, "fixtures", "fake-ssh.sh");
const NOW = 1_800_000_000_000;
const MIN = 60_000;

function cleanEnv(extra: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("HEIJUNKA_") || key.startsWith("FAKE_SSH_")) delete env[key];
  }
  return { ...env, ...extra };
}

function makeHost(name: string, extra: Partial<Host> = {}): Host {
  return { name, ssh: name === "local-box" ? null : name, heijunka: "", limits: {}, costs: {}, caps: {}, ...extra };
}

function makeMeasured(r: { cores: number; load1: number; memGib: number; availGib?: number; platform?: string; arch?: string; queues?: Measured["queues"] }): Measured {
  return {
    platform: r.platform ?? "darwin",
    arch: r.arch ?? "arm64",
    cores: r.cores,
    load1: r.load1,
    mem_total: r.memGib * GIB,
    mem_available: (r.availGib ?? r.memGib) * GIB,
    pressure: "normal",
    swap_used: 0,
    sims_booted: [],
    top: [],
    ...(r.queues ? { queues: r.queues } : {}),
  };
}

function makeLive(name: string, r: Parameters<typeof makeMeasured>[0], leases: LeaseRow[] = [], extra: Partial<Host> = {}, caps?: Record<string, boolean>) {
  const probe: HostProbe = {
    version: 2,
    label: name,
    ...makeMeasured(r),
    leases,
    ...(caps ? { capabilities: caps } : {}),
    at: NOW,
  };
  return viewOf(makeHost(name, extra), probe);
}

function makeLease(kind: LeaseRow["kind"], extra: Partial<LeaseRow> = {}): LeaseRow {
  return {
    id: `L_${kind}_${extra.label ?? "x"}`,
    kind,
    host: "worker-a",
    label: null,
    holder: "tester",
    task_id: null,
    acquired_at: NOW - 5 * MIN,
    expires_at: NOW + 60 * MIN,
    ...extra,
  };
}

function initGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Tester");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return git;
}

describe("1. Universal heijunka.yml, shared fleet config, keyed merge & self-identifying hosts", () => {
  let home: ReturnType<typeof tempHome>;
  let project: Project;

  beforeEach(() => {
    home = tempHome();
    const root = join(home.dir, "repo");
    mkdirSync(join(home.dir, "config"), { recursive: true });
    mkdirSync(join(root, ".agents", "heijunka"), { recursive: true });
    project = { key: "repo-1", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
  });
  afterEach(() => home.cleanup());

  test("project config precedence: heijunka.yml > heijunka.yaml > .heijunka.yml > .heijunka.yaml > .agents/heijunka/heijunka.yml > .agents/heijunka/heijunka.yaml", () => {
    const candidates = [
      join(project.dir, "heijunka.yaml"),
      join(project.dir, "heijunka.yml"),
      join(project.root, ".heijunka.yaml"),
      join(project.root, ".heijunka.yml"),
      join(project.root, "heijunka.yaml"),
      join(project.root, "heijunka.yml"),
    ];
    // Write lowest to highest; each newly written higher-precedence file wins.
    for (const [idx, file] of candidates.entries()) {
      const hops = 20 + idx;
      writeFileSync(file, `limits:\n  max_hops: ${hops}\n`);
      const resolved = loadPolicy({ env: home.env, project });
      expect(resolved.value.limits.max_hops).toBe(hops);
      expect(resolved.sources["limits.max_hops"]).toBe(file);
    }
  });

  test("shared fleet.yaml -> policy.yaml -> local.yaml -> heijunka.yml layering with keyed deep-merge", () => {
    writeFileSync(
      join(home.dir, "config", "fleet.yaml"),
      `hosts:
  - name: alpha
    ssh: alpha
    role: interactive
    hostnames: [alpha, alpha.local]
    limits: { load_per_core: 1.0 }
  - name: beta
    ssh: beta
    role: worker
    hostnames: [beta]
    tags: [docker, fast-ssd]
queues:
  - { name: ports, dir: ~/tickets/ports }
capabilities:
  checks:
    docker: docker info
    xcode: xcodebuild -version
  rules:
    - { when: compose-up, needs: [docker] }
workloads:
  unit:
    kind: check
    cores: 2
    mem_gib: 2
    match: ["test:unit"]
`,
    );
    writeFileSync(
      join(home.dir, "config", "policy.yaml"),
      `hosts:
  - name: beta
    limits: { load_per_core: 1.5 }
capabilities:
  rules:
    - { when: xcodebuild, needs: [xcode] }
`,
    );
    writeFileSync(
      join(home.dir, "config", "local.yaml"),
      `hosts:
  - name: alpha
    limits: { mem_reserve_gib: 16 }
queues:
  - { name: ports, dir: /tmp/local-ports }
  - { name: sim, dir: /tmp/local-sim }
`,
    );
    writeFileSync(
      join(project.root, "heijunka.yml"),
      `workloads:
  - name: unit
    wait: 10m
  - name: e2e
    kind: gate
    cores: 6
    mem_gib: 10
    needs: [docker]
    match: ["test:e2e"]
`,
    );

    const policy = loadPolicy({ env: home.env, project, machine: { hostname: "alpha.local", platform: "darwin", arch: "arm64" } }).value;
    // Keyed merge preserved both hosts and merged nested limits on both
    expect(policy.hosts.map((h) => h.name)).toEqual(["alpha", "beta"]);
    expect(policy.hosts[0]).toMatchObject({ name: "alpha", ssh: null, role: "interactive", limits: { load_per_core: 1.0, mem_reserve_gib: 16 } });
    expect(policy.hosts[1]).toMatchObject({ name: "beta", ssh: "beta", role: "worker", tags: ["docker", "fast-ssd"], limits: { load_per_core: 1.5 } });
    // Keyed merge on queues by name
    expect(policy.queues).toEqual([
      { name: "ports", dir: "/tmp/local-ports" },
      { name: "sim", dir: "/tmp/local-sim" },
    ]);
    // Keyed merge on capabilities.rules by when
    expect(policy.capabilities.rules).toEqual([
      { when: "compose-up", needs: ["docker"] },
      { when: "xcodebuild", needs: ["xcode"] },
    ]);
    // Keyed merge on workloads (map in fleet.yaml + list in heijunka.yml!)
    expect(policy.workloads).toEqual([
      { name: "unit", kind: "check", cores: 2, mem_gib: 2, exclusive: false, match: ["test:unit"], wait: "10m" },
      { name: "e2e", kind: "gate", cores: 6, mem_gib: 10, exclusive: false, needs: ["docker"], match: ["test:e2e"] },
    ]);
  });

  test("self-identifying hosts: HEIJUNKA_HOST, exact/prefix hostname (case-insensitive, stripping .local), match os/arch, legacy ssh: null", () => {
    const fleet: Host[] = [
      makeHost("laptop-a", { ssh: "laptop-a", hostnames: ["My-Laptop.local"] }),
      makeHost("worker-1", { ssh: "worker-1", match: { hostname: "worker", os: "linux", arch: "x64" } }),
      makeHost("worker-2", { ssh: "worker-2", match: { hostname: ["worker-2"], os: "linux", arch: "x64" } }),
    ];

    // Exact case-insensitive .local stripped match
    const onLaptop = resolveLocalHosts(fleet, {}, { hostname: "MY-LAPTOP", platform: "darwin", arch: "arm64" });
    expect(onLaptop.map((h) => [h.name, h.ssh])).toEqual([
      ["laptop-a", null],
      ["worker-1", "worker-1"],
      ["worker-2", "worker-2"],
    ]);

    // Exact match beats prefix match on worker-2!
    const onWorker2 = resolveLocalHosts(fleet, {}, { hostname: "worker-2.tailnet", platform: "linux", arch: "x64" });
    expect(onWorker2.map((h) => [h.name, h.ssh])).toEqual([
      ["laptop-a", "laptop-a"],
      ["worker-1", "worker-1"],
      ["worker-2", null],
    ]);

    // Prefix match hits worker-1 on worker-prod.local
    const onWorkerProd = resolveLocalHosts(fleet, {}, { hostname: "worker-prod.local", platform: "linux", arch: "x64" });
    expect(onWorkerProd.map((h) => [h.name, h.ssh])).toEqual([
      ["laptop-a", "laptop-a"],
      ["worker-1", null],
      ["worker-2", "worker-2"],
    ]);

    // HEIJUNKA_HOST overrides hostname detection
    const forced = resolveLocalHosts(fleet, { HEIJUNKA_HOST: "worker-2" }, { hostname: "MY-LAPTOP", platform: "darwin", arch: "arm64" });
    expect(forced.map((h) => [h.name, h.ssh])).toEqual([
      ["laptop-a", "laptop-a"],
      ["worker-1", "worker-1"],
      ["worker-2", null],
    ]);

    // Legacy ssh: null stays untouched
    const legacy = [makeHost("local-box", { ssh: null }), makeHost("peer", { ssh: "peer" })];
    expect(resolveLocalHosts(legacy, {}, { hostname: "peer", platform: "linux", arch: "x64" }).map((h) => [h.name, h.ssh])).toEqual([
      ["local-box", null],
      ["peer", "peer"],
    ]);

    // HEIJUNKA_HOST matching the already-local legacy host succeeds cleanly
    expect(resolveLocalHosts(legacy, { HEIJUNKA_HOST: "local-box" }).map((h) => [h.name, h.ssh])).toEqual([
      ["local-box", null],
      ["peer", "peer"],
    ]);

    // HEIJUNKA_HOST targeting a different host when a legacy peer has ssh: null throws instead of producing 2 local hosts
    expect(() => resolveLocalHosts(legacy, { HEIJUNKA_HOST: "peer" })).toThrow(ConfigError);

    // Unknown HEIJUNKA_HOST throws a clear ConfigError instead of failing silently
    expect(() => resolveLocalHosts(fleet, { HEIJUNKA_HOST: "nonexistent-box" })).toThrow(ConfigError);
  });

  test("OS/arch-only match accepts a unique match, rejects ambiguous peers, and yields to hostname match", () => {
    const uniqueFleet: Host[] = [
      makeHost("mac-dev", { ssh: "mac-dev", match: { os: "darwin", arch: "arm64" } }),
      makeHost("lin-worker", { ssh: "lin-worker", match: { os: "linux", arch: "x64" } }),
    ];
    expect(resolveLocalHosts(uniqueFleet, {}, { hostname: "unlisted-host", platform: "darwin", arch: "arm64" }).map((h) => [h.name, h.ssh])).toEqual([
      ["mac-dev", null],
      ["lin-worker", "lin-worker"],
    ]);

    const ambiguousFleet: Host[] = [
      makeHost("worker-a", { ssh: "worker-a", match: { os: "linux", arch: "x64" } }),
      makeHost("worker-b", { ssh: "worker-b", match: { os: "linux", arch: "x64" } }),
    ];
    // Multiple hosts match linux/x64 without any hostname match -> throws ConfigError instead of blindly picking first
    expect(() => resolveLocalHosts(ambiguousFleet, {}, { hostname: "unknown-box", platform: "linux", arch: "x64" })).toThrow(ConfigError);

    // Exact/short host.name match still resolves unambiguously even when OS/arch matches multiple hosts
    expect(resolveLocalHosts(ambiguousFleet, {}, { hostname: "worker-b", platform: "linux", arch: "x64" }).map((h) => [h.name, h.ssh])).toEqual([
      ["worker-a", "worker-a"],
      ["worker-b", null],
    ]);
  });

  test("mergeLayers keeps generic arrays replacing while keyed arrays merge", () => {
    const merged = mergeLayers([
      { source: "a", value: { tags: ["x"], hosts: [{ name: "h1", ssh: "h1", role: "worker" }] } },
      { source: "b", value: { tags: ["y"], hosts: [{ name: "h1", priority: 5 }, { name: "h2", ssh: "h2" }] } },
    ]);
    expect(merged.value.tags).toEqual(["y"]);
    expect(merged.value.hosts).toEqual([
      { name: "h1", ssh: "h1", role: "worker", priority: 5 },
      { name: "h2", ssh: "h2" },
    ]);
  });

  test("hostCtx(dir) loads --dir's heijunka.yml instead of process.cwd()", () => {
    const targetRepo = join(home.dir, "other-repo");
    initGitRepo(targetRepo);
    writeFileSync(
      join(targetRepo, "heijunka.yml"),
      `workloads:
  lint-fast:
    kind: check
    cores: 1
    mem_gib: 1
    match: ["lint-fast"]
`,
    );
    const measureFile = join(home.dir, "idle.json");
    writeFileSync(measureFile, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
    // Run from home.dir (NOT targetRepo), passing --dir targetRepo
    const r = Bun.spawnSync(
      [process.execPath, MAIN, "run", "--workload", "lint-fast", "--dir", targetRepo, "--", "echo", "from-target"],
      { cwd: home.dir, env: cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile, HEIJUNKA_NO_NOTIFY: "1" }), stdout: "pipe", stderr: "pipe" },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe("from-target\n");
    expect(r.stderr.toString()).toContain(": check,");
  });
});

describe("2. Workloads, built-in capabilities, check/dev kinds & normalized role-affinity placement", () => {
  test("built-in capabilities derive OS, arch, role and tags without shell checks and merge with live checks", () => {
    const mac = makeLive("mac-box", { cores: 16, load1: 2, memGib: 64, platform: "darwin", arch: "arm64" }, [], { role: "interactive", tags: ["ios-sim"] });
    const lin = makeLive("lin-box", { cores: 32, load1: 2, memGib: 64, platform: "linux", arch: "x64" }, [], { role: "worker", tags: ["docker-host", "kvm"] }, { docker: true });

    expect(builtinCapabilities(mac.host, mac.probe)).toMatchObject({ darwin: true, macos: true, linux: false, arm64: true, x64: false, amd64: false, interactive: true, worker: false, "ios-sim": true });
    expect(effectiveCapabilities(lin)).toMatchObject({ linux: true, darwin: false, x64: true, amd64: true, worker: true, "docker-host": true, kvm: true, docker: true });

    // Built-in OS/tag placement works with zero shell checks
    expect(place("heavy", [mac, lin], { needs: ["darwin", "arm64", "ios-sim"] })).toMatchObject({ ok: true, host: "mac-box" });
    expect(place("heavy", [mac, lin], { needs: ["linux", "amd64", "kvm"] })).toMatchObject({ ok: true, host: "lin-box" });
    expect(place("heavy", [mac, lin], { needs: ["linux", "ios-sim"] })).toMatchObject({ ok: false });
  });

  test("normalized headroom + role affinity: worker/build hosts beat high-RAM interactive laptops unless prefer overrides", () => {
    const laptop = makeLive("laptop", { cores: 16, load1: 6, memGib: 128, availGib: 110 }, [], { ssh: null, role: "interactive" });
    const worker = makeLive("worker", { cores: 16, load1: 4, memGib: 64, availGib: 52 }, [], { ssh: "worker", role: "worker" });

    // Background compute (heavy, check, gate) goes to worker even though laptop has 2x raw RAM
    expect(place("heavy", [laptop, worker])).toMatchObject({ ok: true, host: "worker" });
    expect(place("check", [laptop, worker])).toMatchObject({ ok: true, host: "worker" });
    expect(place("heavy", [laptop, worker], { gate: true })).toMatchObject({ ok: true, host: "worker" });

    // Even when headroom is identical, role affinity prefers worker over interactive
    const equalLaptop = makeLive("laptop", { cores: 16, load1: 2, memGib: 64 }, [], { ssh: null, role: "interactive" });
    const equalWorker = makeLive("worker", { cores: 16, load1: 2, memGib: 64 }, [], { ssh: "worker", role: "worker" });
    expect(place("heavy", [equalLaptop, equalWorker])).toMatchObject({ ok: true, host: "worker" });

    // prefer: "local" or "interactive" flips it back to laptop
    expect(place("heavy", [equalLaptop, equalWorker], { prefer: "local" })).toMatchObject({ ok: true, host: "laptop" });
    expect(place("heavy", [equalLaptop, equalWorker], { prefer: "interactive" })).toMatchObject({ ok: true, host: "laptop" });
  });

  test("check (2 cores, 2 GB) and dev (1 core, 2 GB) costs + non-blocking landing + host-exclusive admission", () => {
    const m = makeMeasured({ cores: 16, load1: 2, memGib: 64, availGib: 50 });
    const rules = rulesFor(makeHost("worker"), m.mem_total);
    const landingLease = makeLease("heavy", { landing: 1, label: "merge-train" });

    // While a landing runs, ordinary heavy waits, but check, agent, dev run if headroom permits!
    expect(admit("heavy", m, [landingLease], rules, NOW).ok).toBe(false);
    expect(admit("check", m, [landingLease], rules, NOW)).toMatchObject({ ok: true, after: { load_per_core: (5 + 2) / 16 } });
    expect(admit("dev", m, [landingLease], rules, NOW)).toMatchObject({ ok: true, after: { load_per_core: (5 + 1) / 16 } });
    expect(admit("agent", m, [landingLease], rules, NOW).ok).toBe(true);

    // Custom workload cost overrides kind cost
    expect(admit("check", m, [], rules, NOW, { cost: { cores: 10, mem_gib: 12 } })).toMatchObject({
      ok: true,
      after: { load_per_core: 12 / 16, mem_available: 38 * GIB },
    });

    // exclusive: "host" requires an idle host and blocks all other work while running
    expect(admit("heavy", m, [makeLease("agent")], rules, NOW, { exclusive: "host" })).toMatchObject({ ok: false, causes: [{ cause: "exclusive", running: 1 }] });
    expect(admit("heavy", m, [], rules, NOW, { exclusive: "host" }).ok).toBe(true);
    expect(admit("check", m, [makeLease("heavy", { exclusive: "host" })], rules, NOW)).toMatchObject({ ok: false, causes: [{ cause: "exclusive", running: 1 }] });
  });

  test("matchWorkload supports script tokens, multi-word phrases, and regex patterns", () => {
    const workloads: Policy["workloads"] = [
      { name: "unit", kind: "check", exclusive: false, match: ["test:unit", "/vitest\\s+run/"] },
      { name: "full-gate", kind: "gate", exclusive: "gate", match: ["static-checks"] },
      { name: "web-dev", kind: "dev", exclusive: false, match: ["bun run dev:web"] },
    ];
    expect(matchWorkload(["bun", "run", "test:unit:api"], workloads)?.name).toBe("unit");
    expect(matchWorkload(["npx", "vitest", "run", "src/foo.test.ts"], workloads)?.name).toBe("unit");
    expect(matchWorkload(["bun", "run", "static-checks"], workloads)?.name).toBe("full-gate");
    expect(matchWorkload(["bun", "run", "dev:web", "--port", "3000"], workloads)?.name).toBe("web-dev");
    expect(matchWorkload(["echo", "hello"], workloads)).toBeNull();
  });

  test("readQueues treats a missing (uncreated) queue directory as 0 waiters instead of null", () => {
    const home = tempHome();
    try {
      const missingDir = join(home.dir, "never-created-queue");
      expect(readQueues([{ name: "ports", dir: missingDir }])).toEqual([{ name: "ports", queued: 0, lease_ids: [] }]);
      // Still returns null if path exists as a non-directory file (ENOTDIR)
      const notADir = join(home.dir, "file.txt");
      writeFileSync(notADir, "hi");
      expect(readQueues([{ name: "ports", dir: notADir }])).toBeNull();
    } finally {
      home.cleanup();
    }
  });

  test("waitDelay uses adaptive jittered backoff 2s -> 4s -> 8s -> 12s and honors HEIJUNKA_WAIT_STEP_MS", () => {
    expect(waitDelay(0, { HEIJUNKA_WAIT_STEP_MS: "250" })).toBe(250);
    expect(waitDelay(5, { HEIJUNKA_WAIT_STEP_MS: "250" })).toBe(250);
    // Midpoint random (0.5) => jitter factor 1.0 => exact schedule
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4].map((a) => waitDelay(a, {}, mid))).toEqual([2_000, 4_000, 8_000, 12_000, 12_000]);
    // Jitter bounds ±15%
    expect(waitDelay(0, {}, () => 0)).toBe(1_700);
    expect(waitDelay(0, {}, () => 1)).toBe(2_300);
  });
});

describe("3. Warm worktree pool & local in-place fast path", () => {
  let home: ReturnType<typeof tempHome>;
  let repo: string;
  let git: ReturnType<typeof initGitRepo>;

  beforeEach(() => {
    home = tempHome();
    repo = join(home.dir, "app");
    git = initGitRepo(repo);
  });
  afterEach(() => home.cleanup());

  test("runPoolDir uses non-dot paths on macOS and Linux for the default hub", () => {
    const mac = runPoolDir({}, "darwin");
    const lin = runPoolDir({}, "linux");
    expect(mac).toBe(join(homedir(), "Library", "Caches", "heijunka", "run-pool"));
    expect(lin).toBe(`/var/tmp/heijunka-${process.getuid?.() ?? 0}/run-pool`);
    expect(mac).not.toContain("/.");
    expect(lin).not.toContain("/.");
    // Isolated hub stays in its own state dir
    expect(runPoolDir(home.env, "darwin")).toBe(join(home.dir, "state", "run-pool"));
  });

  test("warm pool reuses worktree slot and skips dependency install when lockfile hash matches, reinstalls when lockfile changes", async () => {
    const commitWithDep = (dir: string, ver: string) => {
      mkdirSync(join(repo, dir), { recursive: true });
      writeFileSync(join(repo, dir, "package.json"), JSON.stringify({ name: "dep", version: ver }));
      writeFileSync(join(repo, dir, "ver.txt"), `${ver}\n`);
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", dependencies: { dep: `file:./${dir}` } }));
      expect(Bun.spawnSync([process.execPath, "install"], { cwd: repo, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
      git("add", "package.json", "bun.lock", dir);
      git("commit", "-qm", `v${ver}`);
      return git("rev-parse", "HEAD");
    };

    const sha1 = commitWithDep("pkg1", "1.0.0");
    writeFileSync(join(repo, "note.txt"), "same-deps\n");
    git("add", "note.txt");
    git("commit", "-qm", "no-dep-change");
    const sha2 = git("rev-parse", "HEAD");
    const sha3 = commitWithDep("pkg2", "2.0.0");

    const measureFile = join(home.dir, "idle.json");
    writeFileSync(measureFile, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
    const env = cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile, HEIJUNKA_NO_NOTIFY: "1" });

    // Run 1: populates slot-0 and installs dependencies
    const r1 = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", sha1, "--dir", repo, "--", "sh", "-c", "pwd; cat node_modules/dep/ver.txt"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r1.exitCode).toBe(0);
    expect(r1.stderr.toString()).toContain("installed the dependencies of bun.lock");
    const [tree1, ver1] = r1.stdout.toString().trim().split("\n");
    expect(tree1).toContain("run-pool");
    expect(ver1).toBe("1.0.0");

    // Run 2 (different commit, SAME lockfile): reuses slot-0 and SKIPS install!
    const r2 = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", sha2, "--dir", repo, "--", "sh", "-c", "pwd; cat note.txt; cat node_modules/dep/ver.txt"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r2.exitCode).toBe(0);
    expect(r2.stderr.toString()).toContain("warm pool slot-0 deps up to date (bun.lock, skipped install)");
    expect(r2.stderr.toString()).not.toContain("installed the dependencies");
    expect(r2.stdout.toString().trim().split("\n")).toEqual([tree1!, "same-deps", "1.0.0"]);

    // Run 3 (lockfile changed): reuses slot-0 and reinstalls new deps!
    const r3 = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", sha3, "--dir", repo, "--", "sh", "-c", "pwd; cat node_modules/dep/ver.txt"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r3.exitCode).toBe(0);
    expect(r3.stderr.toString()).toContain("installed the dependencies of bun.lock");
    expect(r3.stdout.toString().trim().split("\n")).toEqual([tree1!, "2.0.0"]);
  }, 30_000);

  test("acquirePoolSlot / releasePoolSlot / computeLockfileState / reapPoolSlots handle overflow and stale locks", async () => {
    const slot0 = acquirePoolSlot(home.env, repo, 1);
    expect(slot0).not.toBeNull();
    // Pool of size 1 is now full -> overflow returns null
    expect(acquirePoolSlot(home.env, repo, 1)).toBeNull();

    const sha = git("rev-parse", "HEAD");
    expect(await preparePoolTree(repo, sha, slot0!.tree)).toBeNull();
    writeFileSync(join(slot0!.tree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    mkdirSync(join(slot0!.tree, "node_modules"), { recursive: true });
    const state = computeLockfileState(slot0!.tree);
    expect(state?.lockfile).toBe("pnpm-lock.yaml");
    expect(state?.installer).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    writeDepsHash(slot0!.tree, state!.hash);
    expect(isDepsWarm(slot0!.tree, state!.hash)).toBe(true);

    // Prepare again preserves node_modules and .heijunka-deps-hash while cleaning untracked junk
    writeFileSync(join(slot0!.tree, "junk.tmp"), "remove me");
    expect(await preparePoolTree(repo, sha, slot0!.tree)).toBeNull();
    expect(existsSync(join(slot0!.tree, "junk.tmp"))).toBe(false);
    expect(existsSync(join(slot0!.tree, "node_modules"))).toBe(true);
    expect(isDepsWarm(slot0!.tree, state!.hash)).toBe(true);

    releasePoolSlot(slot0!);
    // Simulate a stale unlocked .lock file + corrupt slot dir (missing .git) left by a crash
    writeFileSync(slot0!.lockFile, '{"pid":999999}');
    rmSync(join(slot0!.tree, ".git"), { recursive: true, force: true });
    expect(reapPoolSlots(home.env).length).toBe(1);
    expect(existsSync(slot0!.lockFile)).toBe(false);
    expect(existsSync(slot0!.tree)).toBe(false);

    // A busy (locked) slot without .git (e.g. being created right now) must NOT be deleted by reapPoolSlots
    const activeSlot = acquirePoolSlot(home.env, repo, 1)!;
    mkdirSync(activeSlot.tree, { recursive: true });
    writeFileSync(join(activeSlot.tree, "in-progress.txt"), "busy");
    expect(reapPoolSlots(home.env)).toEqual([]);
    expect(existsSync(join(activeSlot.tree, "in-progress.txt"))).toBe(true);
    releasePoolSlot(activeSlot);
  });

  test("depsHash covers lockfiles, root package.json, bunfig.toml, .npmrc, and all files under patches/", () => {
    const tree = join(home.dir, "deps-hash-tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "bun.lock"), "lock-v1\n");
    writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
    const h0 = depsHash(tree);
    expect(h0).toBeTruthy();

    // Editing root package.json invalidates hash
    writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "app", version: "1.0.1" }));
    const hPkg = depsHash(tree);
    expect(hPkg).not.toBe(h0);

    // Adding bunfig.toml invalidates hash
    writeFileSync(join(tree, "bunfig.toml"), "[install]\nexact = true\n");
    const hBunfig = depsHash(tree);
    expect(hBunfig).not.toBe(hPkg);

    // Adding .npmrc invalidates hash
    writeFileSync(join(tree, ".npmrc"), "registry=https://registry.npmjs.org/\n");
    const hNpmrc = depsHash(tree);
    expect(hNpmrc).not.toBe(hBunfig);

    // Adding and editing files under patches/ invalidates hash
    mkdirSync(join(tree, "patches", "nested"), { recursive: true });
    writeFileSync(join(tree, "patches", "foo@1.0.0.patch"), "--- a/index.js\n+++ b/index.js\n+1\n");
    const hPatch1 = depsHash(tree);
    expect(hPatch1).not.toBe(hNpmrc);

    writeFileSync(join(tree, "patches", "foo@1.0.0.patch"), "--- a/index.js\n+++ b/index.js\n+2\n");
    const hPatch2 = depsHash(tree);
    expect(hPatch2).not.toBe(hPatch1);

    writeFileSync(join(tree, "patches", "nested", "bar@2.0.0.patch"), "+bar\n");
    const hPatch3 = depsHash(tree);
    expect(hPatch3).not.toBe(hPatch2);
  });

  test("aborted or failed install in a warm pool slot clears .heijunka-deps-hash BEFORE install so next run does not skip install", async () => {
    mkdirSync(join(repo, "pkg1"), { recursive: true });
    writeFileSync(join(repo, "pkg1", "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
    writeFileSync(join(repo, "pkg1", "ver.txt"), "1.0.0\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", dependencies: { dep: "file:./pkg1" } }));
    expect(Bun.spawnSync([process.execPath, "install"], { cwd: repo, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    git("add", "package.json", "bun.lock", "pkg1");
    git("commit", "-qm", "good-deps");
    const shaGood = git("rev-parse", "HEAD");

    // Second commit changes package.json so bun install --frozen-lockfile fails (or is interrupted)
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", dependencies: { dep: "file:./pkg1", "nonexistent-pkg": "99.99.99" } }));
    git("add", "package.json");
    git("commit", "-qm", "broken-deps");
    const shaBroken = git("rev-parse", "HEAD");

    const measureFile = join(home.dir, "idle.json");
    writeFileSync(measureFile, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
    const env = cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_MEASURE_FILE: measureFile, HEIJUNKA_NO_NOTIFY: "1" });

    // Run 1: populate slot-0 with shaGood -> writes .heijunka-deps-hash
    const r1 = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", shaGood, "--dir", repo, "--", "echo", "ok"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r1.exitCode).toBe(0);
    const slot0Tree = join(repoPoolDir(env, repo), "slot-0");
    expect(existsSync(join(slot0Tree, DEPS_HASH_FILE))).toBe(true);

    // Run 2: interrupted install (wrap bun so install sleeps until SIGTERM) -> must clear hash BEFORE install starts!
    const fakeBin = join(home.dir, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeBun = join(fakeBin, "bun");
    const startedFlag = join(home.dir, "install-started");
    writeFileSync(
      fakeBun,
      `#!/bin/sh\nif [ "$1" = "install" ]; then\n  touch "${startedFlag}"\n  sleep 30\n  exit 0\nfi\nexec "${process.execPath}" "$@"\n`,
    );
    chmodSync(fakeBun, 0o755);

    const interruptedProc = Bun.spawn([process.execPath, MAIN, "run", "--commit", shaBroken, "--dir", repo, "--", "echo", "never"], {
      env: { ...env, PATH: `${fakeBin}:${env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    // Wait until fake bun install starts, then verify .heijunka-deps-hash is ALREADY gone before SIGTERM!
    const deadline = Date.now() + 10_000;
    while (!existsSync(startedFlag) && Date.now() < deadline) await Bun.sleep(50);
    expect(existsSync(startedFlag)).toBe(true);
    expect(existsSync(join(slot0Tree, DEPS_HASH_FILE))).toBe(false);
    interruptedProc.kill("SIGTERM");
    await interruptedProc.exited;
    expect(existsSync(join(slot0Tree, DEPS_HASH_FILE))).toBe(false);

    // Run 3: re-running shaGood MUST reinstall (must NOT skip install via a stale hash)
    const r3 = Bun.spawnSync([process.execPath, MAIN, "run", "--commit", shaGood, "--dir", repo, "--", "echo", "reinstalled"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r3.exitCode).toBe(0);
    expect(r3.stderr.toString()).toContain("installed the dependencies of bun.lock");
    expect(r3.stderr.toString()).not.toContain("skipped install");
  }, 30_000);

  test("local in-place fast path: runs.snapshot='remote' runs directly in --dir when local wins, snapshots when remote wins", () => {
    const far = tempHome();
    try {
      mkdirSync(join(home.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "user", ".local", "bin"), { recursive: true });
      const bin = join(far.dir, "user", ".local", "bin", "heijunka");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      chmodSync(bin, 0o755);
      writeFileSync(
        join(home.dir, "config", "policy.yaml"),
        `runs:\n  snapshot: remote\nhosts:\n  - { name: laptop, ssh: null, role: interactive }\n  - { name: worker, ssh: worker, role: worker }\n`,
      );
      writeFileSync(join(far.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
      const farRepo = join(far.dir, "user", "app");
      Bun.spawnSync(["git", "clone", "-q", repo, farRepo]);
      writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");

      const idle = join(home.dir, "idle.json");
      const busy = join(home.dir, "busy.json");
      writeFileSync(idle, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
      writeFileSync(busy, JSON.stringify(makeMeasured({ cores: 16, load1: 20, memGib: 64 })));

      const baseEnv = {
        HOME: home.dir,
        HEIJUNKA_HOME: home.dir,
        HEIJUNKA_HOST_LABEL: "laptop",
        HEIJUNKA_NO_NOTIFY: "1",
        HEIJUNKA_SSH: FAKE_SSH,
        FAKE_SSH_HOME: join(far.dir, "user"),
        FAKE_SSH_HEIJUNKA_HOME: far.dir,
        FAKE_SSH_LABEL: "worker",
      };

      // Case 1: worker is busy, local laptop wins -> runs IN-PLACE in `repo` with NO snapshot!
      const localRun = Bun.spawnSync([process.execPath, MAIN, "run", "--dir", repo, "--", "sh", "-c", "pwd; cat dirty.txt"], {
        env: cleanEnv({ ...baseEnv, HEIJUNKA_MEASURE_FILE: idle, FAKE_SSH_MEASURE_FILE: busy }),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(localRun.exitCode).toBe(0);
      expect(localRun.stderr.toString()).not.toContain("snapshot");
      const [localPwd, localDirty] = localRun.stdout.toString().trim().split("\n");
      expect(realpathSync(localPwd!)).toBe(realpathSync(repo));
      expect(localDirty).toBe("uncommitted");

      // Case 2: laptop is busy, remote worker wins -> snapshots and runs in remote warm pool!
      const remoteRun = Bun.spawnSync([process.execPath, MAIN, "run", "--dir", repo, "--", "sh", "-c", "pwd; cat dirty.txt"], {
        env: cleanEnv({ ...baseEnv, HEIJUNKA_MEASURE_FILE: busy, FAKE_SSH_MEASURE_FILE: idle }),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(remoteRun.exitCode).toBe(0);
      expect(remoteRun.stderr.toString()).toContain("snapshot");
      const [remotePwd, remoteDirty] = remoteRun.stdout.toString().trim().split("\n");
      expect(remotePwd).toContain("run-pool");
      expect(remoteDirty).toBe("uncommitted");
    } finally {
      far.cleanup();
    }
  }, 30_000);
});

describe("4. Live bug fixes: REMOTE_ENV, which(), repo_roots, worktree_root, MCP tools, hook guard, systemd, doctor --fleet", () => {
  test("REMOTE_ENV executes cleanly under /bin/zsh and /bin/sh with empty HOME, sorts nvm by semver as fallback only, and supports runs.extra_path", () => {
    expect(REMOTE_ENV).toContain("$HOME/.local/bin");
    expect(REMOTE_ENV).toContain("$HOME/.bun/bin");
    expect(REMOTE_ENV).toContain("/opt/homebrew/bin");
    expect(REMOTE_ENV).toContain("/usr/local/bin");
    expect(REMOTE_ENV).toContain("$HOME/Library/pnpm/bin");
    expect(REMOTE_ENV).not.toContain(".vite-plus");
    expect(REMOTE_ENV).toContain(".nvm/versions/node");
    expect(REMOTE_ENV).toContain("ANDROID_HOME");
    expect(REMOTE_ENV).toContain("JAVA_HOME");

    const emptyHome = tempHome();
    try {
      const shells = ["/bin/sh", ...(existsSync("/bin/zsh") ? ["/bin/zsh"] : [])];
      for (const sh of shells) {
        const res = Bun.spawnSync([sh, "-c", `${REMOTE_ENV}; echo REMOTE_ENV_OK`], {
          env: { HOME: emptyHome.dir, PATH: "/usr/bin:/bin" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout.toString().trim()).toBe("REMOTE_ENV_OK");
        expect(res.stderr.toString()).not.toContain("no matches found");
      }

      // nvm fallback: when node is NOT on PATH, picks highest numeric semver (v24.13.0 > v8.9.0) and appends to END of PATH
      for (const ver of ["v8.9.0", "v20.2.0", "v24.13.0"]) {
        const binDir = join(emptyHome.dir, ".nvm", "versions", "node", ver, "bin");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "node"), `#!/bin/sh\necho ${ver}\n`);
        chmodSync(join(binDir, "node"), 0o755);
      }
      for (const sh of shells) {
        // Use a PATH without any system node (create minimal symlinks for ls/grep/sed/sort/tail or check if /usr/bin has no node)
        const noNodeBin = join(emptyHome.dir, "sysbin");
        mkdirSync(noNodeBin, { recursive: true });
        for (const util of ["ls", "grep", "sed", "sort", "tail"]) {
          const p = Bun.which(util, { PATH: "/usr/bin:/bin" });
          if (p) {
            const target = join(noNodeBin, util);
            if (!existsSync(target)) {
              writeFileSync(target, `#!/bin/sh\nexec "${p}" "$@"\n`);
              chmodSync(target, 0o755);
            }
          }
        }
        // Only assert nvm fallback when no system node exists in /opt/homebrew/bin or /usr/local/bin;
        // verify nvm does NOT hijack an existing node on PATH regardless!
        const customNodeDir = join(emptyHome.dir, "default-node-bin");
        mkdirSync(customNodeDir, { recursive: true });
        writeFileSync(join(customNodeDir, "node"), "#!/bin/sh\necho default-node\n");
        chmodSync(join(customNodeDir, "node"), 0o755);

        const withDefaultNode = Bun.spawnSync(
          [sh, "-c", `${remoteEnv([customNodeDir])}; node; printf '%s' "$PATH"`],
          { env: { HOME: emptyHome.dir, PATH: noNodeBin }, stdout: "pipe", stderr: "pipe" },
        );
        expect(withDefaultNode.exitCode).toBe(0);
        // If /opt/homebrew/bin or /usr/local/bin has node, it still beats nvm; either way nvm MUST NOT hijack PATH!
        expect(withDefaultNode.stdout.toString()).not.toContain(".nvm/versions/node");

        // When node is genuinely absent from PATH, REMOTE_ENV appends v24.13.0 (NOT v8.9.0) at the END of PATH!
        const withoutSystemNodeDirs = REMOTE_ENV.replace("/opt/homebrew/bin:/usr/local/bin:", "");
        const nvmOnly = Bun.spawnSync(
          [sh, "-c", `${withoutSystemNodeDirs}; printf '%s|%s' "$(node)" "$PATH"`],
          { env: { HOME: emptyHome.dir, PATH: noNodeBin }, stdout: "pipe", stderr: "pipe" },
        );
        expect(nvmOnly.exitCode).toBe(0);
        const [nodeVer, resultingPath] = nvmOnly.stdout.toString().split("|");
        expect(nodeVer).toBe("v24.13.0");
        expect(resultingPath!.endsWith(`:${join(emptyHome.dir, ".nvm", "versions", "node", "v24.13.0", "bin")}`)).toBe(true);
      }

      // extra_path entries (including ~/ expansion and spaces) are added cleanly in both sh and zsh
      const customBin = join(emptyHome.dir, "my tools", "bin");
      mkdirSync(customBin, { recursive: true });
      writeFileSync(join(customBin, "custom-cli"), "#!/bin/sh\necho from-extra-path\n");
      chmodSync(join(customBin, "custom-cli"), 0o755);
      const envWithExtra = remoteEnv(["~/my tools/bin"]);
      for (const sh of shells) {
        const r = Bun.spawnSync([sh, "-c", `${envWithExtra}; custom-cli`], {
          env: { HOME: emptyHome.dir, PATH: "/usr/bin:/bin" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(r.exitCode).toBe(0);
        expect(r.stdout.toString().trim()).toBe("from-extra-path");
      }
      // policy.yaml runs.extra_path loads cleanly
      mkdirSync(join(emptyHome.dir, "config"), { recursive: true });
      writeFileSync(join(emptyHome.dir, "config", "policy.yaml"), "runs:\n  extra_path:\n    - ~/my tools/bin\n");
      expect(loadPolicy({ env: emptyHome.env }).value.runs.extra_path).toEqual(["~/my tools/bin"]);
    } finally {
      emptyHome.cleanup();
    }
  });

  test("compareSemver, fallbackBinDirs and which() sort nvm numerically, exclude .vite-plus, and honor extraPath", () => {
    expect(compareSemver("v24.13.0", "v8.9.0")).toBeGreaterThan(0);
    expect(compareSemver("v20.10.0", "v20.2.0")).toBeGreaterThan(0);
    expect(compareSemver("v24.0.0", "v24.0.0-rc.1")).toBeGreaterThan(0);

    const home = tempHome();
    try {
      const customBin = join(home.dir, "custom-bin");
      const localBin = join(home.dir, ".local", "bin");
      const extraBin = join(home.dir, "extra-tools", "bin");
      mkdirSync(customBin, { recursive: true });
      mkdirSync(localBin, { recursive: true });
      mkdirSync(extraBin, { recursive: true });
      for (const ver of ["v8.9.0", "v24.13.0", "v20.2.0"]) {
        mkdirSync(join(home.dir, ".nvm", "versions", "node", ver, "bin"), { recursive: true });
      }

      const dirs = fallbackBinDirs(home.dir, ["~/extra-tools/bin"]);
      expect(dirs.some((d) => d.includes(".vite-plus"))).toBe(false);
      expect(dirs).toContain(extraBin);
      // nvm must be at the very end and select v24.13.0 (NOT v8.9.0)
      expect(dirs.at(-1)).toBe(join(home.dir, ".nvm", "versions", "node", "v24.13.0", "bin"));

      const tool1 = join(customBin, "rp-test-tool-1");
      const tool2 = join(localBin, "rp-test-tool-2");
      const tool3 = join(extraBin, "rp-test-tool-3");
      for (const t of [tool1, tool2, tool3]) {
        writeFileSync(t, "#!/bin/sh\necho ok\n");
        chmodSync(t, 0o755);
      }

      expect(which("rp-test-tool-1", { PATH: customBin, HOME: home.dir })).toBe(tool1);
      expect(which("rp-test-tool-2", { PATH: "/nonexistent", HOME: home.dir })).toBe(tool2);
      expect(which("rp-test-tool-3", { PATH: "/nonexistent", HOME: home.dir }, ["~/extra-tools/bin"])).toBe(tool3);
      expect(which("definitely-not-a-real-binary-xyz", { PATH: "/nonexistent", HOME: home.dir })).toBeNull();
    } finally {
      home.cleanup();
    }
  });

  test("repo_roots maps remote repo paths by slug, basename, exact path, and prefix", () => {
    const host = makeHost("linux-box", {
      repo_roots: {
        "my-app": "~/src/my-app",
        "~/Developer": "~/code",
      },
    });
    expect(resolveRemotePathRaw(host, "/any/path/my-app", "my-app", "/home/alice")).toBe("~/src/my-app");
    expect(resolveRemoteDir(host, "/any/path/my-app", "my-app", "/home/alice")).toEqual({ raw: '"$HOME"/\'src/my-app\'' });
    expect(resolveRemotePathRaw(host, "/home/alice/Developer/other-repo", "other-repo", "/home/alice")).toBe("~/code/other-repo");
    expect(sshRepoPath("/home/alice/Developer/other-repo", "/home/alice", host)).toBe("~/code/other-repo");
  });

  test("defaultWorktreeRoot uses generic non-dot OS defaults, keeps isolated hubs in state, and honors policy isolation.worktree_root", () => {
    const home = tempHome();
    try {
      // Isolated hub
      expect(defaultWorktreeRoot({ HEIJUNKA_HOME: home.dir }, home.dir, "darwin")).toBe(join(home.dir, "state", "worktrees"));
      // Default hub on macOS and Linux matches run-trees / run-pool (never owner-specific ~/Developer/worktrees.noindex)
      mkdirSync(join(home.dir, "Developer"));
      const mac = defaultWorktreeRoot({}, home.dir, "darwin");
      const lin = defaultWorktreeRoot({}, home.dir, "linux");
      expect(mac).toBe(join(home.dir, "Library", "Caches", "heijunka", "worktrees"));
      expect(lin).toBe(`/var/tmp/heijunka-${process.getuid?.() ?? 0}/worktrees`);
      expect(mac).not.toContain("/.");
      expect(mac).not.toContain("worktrees.noindex");
      expect(lin).not.toContain("/.");

      // policy.yaml isolation.worktree_root still overrides the default
      mkdirSync(join(home.dir, "config"), { recursive: true });
      const customRoot = join(home.dir, "my-custom-wt");
      writeFileSync(join(home.dir, "config", "policy.yaml"), `isolation:\n  worktree_root: ${customRoot}\n`);
      expect(loadPolicy({ env: home.env }).value.isolation.worktree_root).toBe(customRoot);
    } finally {
      home.cleanup();
    }
  });

  test("heijunka hook guard reads heijunka.yml workloads, wraps shell operators in sh -c, tightens alreadyWrapped, and hookMain catches errors", async () => {
    const home = tempHome();
    try {
      const repo = join(home.dir, "proj");
      initGitRepo(repo);
      writeFileSync(
        join(repo, "heijunka.yml"),
        `gates:
  commands: [full-verify]
capabilities:
  checks:
    docker: docker info
  rules:
    - { when: compose-test, needs: [docker] }
workloads:
  unit-fast:
    kind: check
    cores: 2
    mem_gib: 2
    wait: 5m
    match: ["test:unit"]
`,
      );
      const policy = loadPolicy({ env: home.env, project: resolveProject(repo) }).value;

      // Simple command stays unquoted after --
      const w = evaluateGuard("bun run test:unit", policy, { mode: "advise" });
      expect(w).toMatchObject({ decision: "advise", matched: true, workload: "unit-fast", gate: false });
      expect(w.suggestedCommand).toBe("heijunka run --workload unit-fast --wait=5m -- bun run test:unit");
      expect(formatGuardHookOutput(w)).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse" } });

      // Compound / shell-operator commands wrap safely in `sh -c '...'` (escaping single quotes)
      const g = evaluateGuard("bun run full-verify && compose-test", policy, { mode: "block" });
      expect(g).toMatchObject({ decision: "block", matched: true, gate: true, needs: ["docker"] });
      expect(g.suggestedCommand).toBe("heijunka run --kind heavy --gate --needs docker -- sh -c 'bun run full-verify && compose-test'");
      expect(formatGuardHookOutput(g)).toMatchObject({ decision: "block", hookSpecificOutput: { permissionDecision: "deny" } });

      const cdOp = evaluateGuard("cd 'apps/web' && bun run test:unit > out.log", policy);
      expect(cdOp.suggestedCommand).toBe("heijunka run --workload unit-fast --wait=5m -- sh -c 'cd '\\''apps/web'\\'' && bun run test:unit > out.log'");

      // Tightened alreadyWrapped: accepts leading heijunka run (after optional cd ... && or env vars), rejects non-leading mentions
      expect(alreadyWrapped("heijunka run -- bun run test:unit")).toBe(true);
      expect(alreadyWrapped("heijunka run --workload unit-fast -- bun run test:unit")).toBe(true);
      expect(alreadyWrapped("/usr/local/bin/heijunka run -- bun run test:unit")).toBe(true);
      expect(alreadyWrapped("NODE_ENV=test TMPDIR=/tmp heijunka run -- bun run test:unit")).toBe(true);
      expect(alreadyWrapped("cd apps/web && FOO=1 heijunka run -- bun run test:unit")).toBe(true);
      expect(alreadyWrapped("echo heijunka run; bun run test:unit")).toBe(false);
      expect(alreadyWrapped("echo 'heijunka run' && bun run test:unit")).toBe(false);
      expect(alreadyWrapped("bun run test:unit && heijunka run -- echo done")).toBe(false);

      // Non-leading mention of `heijunka run` MUST still be caught by evaluateGuard!
      const sneaky = evaluateGuard("echo heijunka run; bun run test:unit", policy, { mode: "block" });
      expect(sneaky.matched).toBe(true);
      expect(sneaky.decision).toBe("block");
      expect(sneaky.suggestedCommand).toBe("heijunka run --workload unit-fast --wait=5m -- sh -c 'echo heijunka run; bun run test:unit'");

      // Already wrapped in heijunka run OR inside HEIJUNKA_LEASE -> allowed!
      expect(evaluateGuard("heijunka run -- bun run test:unit", policy).matched).toBe(false);
      expect(evaluateGuard("cd apps/web && heijunka run -- bun run test:unit", policy).matched).toBe(false);
      expect(evaluateGuard("bun run test:unit", policy, { env: { HEIJUNKA_LEASE: "01ABC@box" } }).matched).toBe(false);

      // hookMain awaits guardCommand so errors (e.g. broken heijunka.yml) are caught and exit 0 cleanly
      const brokenRepo = join(home.dir, "broken-proj");
      initGitRepo(brokenRepo);
      writeFileSync(join(brokenRepo, "heijunka.yml"), "workloads: [invalid: : yaml:\n");
      const caughtCode = await hookMain(["guard", "--dir", brokenRepo, "--command", "bun run test:unit"], cleanEnv({ HEIJUNKA_HOME: home.dir }));
      expect(caughtCode).toBe(0);

      // CLI stdin PreToolUse JSON mode
      const stdinPayload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "bun run test:unit" }, cwd: repo });
      const cli = Bun.spawnSync([process.execPath, MAIN, "hook", "guard"], {
        cwd: home.dir,
        env: cleanEnv({ HEIJUNKA_HOME: home.dir }),
        stdin: new Blob([stdinPayload]),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(cli.exitCode).toBe(0);
      const parsed = JSON.parse(cli.stdout.toString());
      expect(parsed.hookSpecificOutput.additionalContext).toContain("unit-fast");
    } finally {
      home.cleanup();
    }
  });

  test("Linux systemd --user unit rendering, linger checks, and doctor --fleet linger flagging", async () => {
    const home = tempHome();
    try {
      const unitDir = join(home.dir, "systemd-user");
      const env = { ...home.env, HEIJUNKA_SYSTEMD_USER_DIR: unitDir, HEIJUNKA_NO_SYSTEMCTL: "1" };
      expect(unitName("ai.heijunka.watch")).toBe("heijunka-watch.service");
      const rendered = renderSystemdUnit({
        label: "ai.heijunka.watch",
        program: ["/usr/local/bin/heijunka", "watch"],
        keepAlive: true,
        env: { PATH: "/usr/bin", HEIJUNKA_HOME: home.dir },
        stdout: "/tmp/watch.log",
        stderr: "/tmp/watch.log",
      });
      expect(rendered).toContain("ExecStart=/usr/local/bin/heijunka watch");
      expect(rendered).toContain("Restart=always");
      expect(rendered).toContain("WantedBy=default.target");

      const installed = await installWatchDaemon(env, "linux");
      expect(installed).toBe(join(unitDir, "heijunka-watch.service"));
      expect(existsSync(installed)).toBe(true);
      expect(readFileSync(installed, "utf8")).toContain("watch");
      expect(await uninstallWatchDaemon(env, "linux")).toBe(true);
      expect(existsSync(installed)).toBe(false);
      expect(await uninstallWatchDaemon(env, "linux")).toBe(false);

      // Fake loginctl to verify checkLinuxLinger and ensureLinuxLinger
      const binDir = join(home.dir, "fake-loginctl-bin");
      mkdirSync(binDir, { recursive: true });
      const loginctl = join(binDir, "loginctl");

      // Case 1: already enabled
      writeFileSync(loginctl, '#!/bin/sh\nif [ "$1" = "show-user" ]; then echo "Linger=yes"; exit 0; fi\nexit 1\n');
      chmodSync(loginctl, 0o755);
      expect(await checkLinuxLinger({ PATH: binDir, USER: "alice" })).toBe("yes");
      expect(await ensureLinuxLinger({ PATH: binDir, USER: "alice" })).toEqual({ status: "already-enabled" });

      // Case 2: disabled, enable-linger succeeds
      writeFileSync(loginctl, '#!/bin/sh\nif [ "$1" = "show-user" ]; then echo "Linger=no"; exit 0; fi\nif [ "$1" = "enable-linger" ]; then exit 0; fi\nexit 1\n');
      expect(await checkLinuxLinger({ PATH: binDir, USER: "alice" })).toBe("no");
      expect(await ensureLinuxLinger({ PATH: binDir, USER: "alice" })).toEqual({ status: "enabled" });

      // Case 3: disabled, enable-linger fails without privilege -> actionable warning
      writeFileSync(loginctl, '#!/bin/sh\nif [ "$1" = "show-user" ]; then echo "Linger=no"; exit 0; fi\necho "Access denied" >&2; exit 1\n');
      const failed = await ensureLinuxLinger({ PATH: binDir, USER: "alice" });
      expect(failed.status).toBe("failed");
      expect(failed.warning).toContain("sudo loginctl enable-linger alice");

      // formatFleetDoctor flags disabled linger on Linux hosts
      const formatted = formatFleetDoctor({
        localVersion: "0.1.0",
        ok: false,
        hosts: [
          {
            name: "linux-box",
            ssh: "linux-box",
            local: false,
            role: "worker",
            tags: [],
            reachable: true,
            platform: "linux",
            arch: "x64",
            version: "0.1.0",
            versionParity: true,
            tools: { bun: "/usr/bin/bun", claude: "/usr/bin/claude", codex: "/usr/bin/codex", git: "/usr/bin/git" },
            capabilities: { linux: true },
            liveCapabilities: {},
            watch: "active",
            linger: "no",
          },
        ],
      });
      expect(formatted).toContain("linger=DISABLED");
      expect(formatted).toContain("sudo loginctl enable-linger");
    } finally {
      home.cleanup();
    }
  });

  test("MCP server exposes hosts, lease_acquire, lease_release, run, and task_create with needs/workload/wait/gate", async () => {
    const home = tempHome();
    try {
      const repo = join(home.dir, "app");
      initGitRepo(repo);
      mkdirSync(join(home.dir, "config"), { recursive: true });
      installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
      const measureFile = join(home.dir, "idle.json");
      writeFileSync(measureFile, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
      writeFileSync(
        join(home.dir, "config", "policy.yaml"),
        `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\nhosts:\n  - { name: local-box, ssh: null, role: worker, tags: [fast] }\nworkloads:\n  quick-check:\n    kind: check\n    cores: 1\n    mem_gib: 1\n    needs: [fast]\n`,
      );
      const env = cleanEnv({ HEIJUNKA_HOME: home.dir, HEIJUNKA_HOST_LABEL: "local-box", HEIJUNKA_MEASURE_FILE: measureFile, HEIJUNKA_NO_NOTIFY: "1" });
      const db = openDb(join(home.dir, "state", "hub.db"));
      const project = resolveProject(repo);
      const ctx: MailContext = {
        db,
        project,
        env,
        me: { id: "orchestrator@app", harness: "claude", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null },
      };

      const call = async (method: string, params: Record<string, unknown> = {}) => {
        let captured = "";
        const orig = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string) => {
          captured += chunk;
          return true;
        }) as typeof process.stdout.write;
        try {
          await handleRequest(() => ctx, { jsonrpc: "2.0", id: 1, method, params });
        } finally {
          process.stdout.write = orig;
        }
        return JSON.parse(captured);
      };

      const list = await call("tools/list");
      const names = (list.result.tools as { name: string }[]).map((t) => t.name);
      expect(names).toContain("hosts");
      expect(names).toContain("lease_acquire");
      expect(names).toContain("lease_release");
      expect(names).toContain("run");

      const taskCreateSchema = (list.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[]).find((t) => t.name === "task_create")!.inputSchema.properties;
      expect(Object.keys(taskCreateSchema)).toEqual(expect.arrayContaining(["needs", "workload", "wait", "gate"]));

      // hosts tool
      const hostsRes = await call("tools/call", { name: "hosts", arguments: { json: true } });
      expect(hostsRes.result.isError).toBeUndefined();
      const hostsJson = JSON.parse(hostsRes.result.content[0].text);
      expect(hostsJson.hosts[0]).toMatchObject({ name: "local-box", role: "worker", reachable: true });
      expect(hostsJson.hosts[0].capabilities.fast).toBe(true);

      // lease_acquire + lease_release tools
      const acqRes = await call("tools/call", { name: "lease_acquire", arguments: { workload: "quick-check", label: "mcp-test" } });
      const acq = JSON.parse(acqRes.result.content[0].text);
      expect(acq).toMatchObject({ ok: true, host: "local-box", lease: { kind: "check", label: "mcp-test" } });

      const relRes = await call("tools/call", { name: "lease_release", arguments: { ref: acq.ref } });
      expect(relRes.result.content[0].text).toContain("Released");

      // run tool
      const runRes = await call("tools/call", { name: "run", arguments: { command: ["echo", "mcp-ran"], workload: "quick-check" } });
      const runJson = JSON.parse(runRes.result.content[0].text);
      expect(runJson).toMatchObject({ code: 0, stdout: "mcp-ran\n", host: "local-box" });
    } finally {
      home.cleanup();
    }
  }, 30_000);

  test("heijunka doctor --fleet reports reachability, version parity, tools, capabilities, and watch status", () => {
    const home = tempHome();
    const far = tempHome();
    try {
      const repo = join(home.dir, "app");
      initGitRepo(repo);
      mkdirSync(join(home.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "user", ".local", "bin"), { recursive: true });
      const bin = join(far.dir, "user", ".local", "bin", "heijunka");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      chmodSync(bin, 0o755);

      writeFileSync(
        join(home.dir, "config", "fleet.yaml"),
        `hosts:
  - { name: local-box, ssh: null, role: interactive, tags: [primary] }
  - { name: remote-box, ssh: remote-box, role: worker, tags: [builder] }
capabilities:
  checks:
    has_git: git --version
`,
      );
      const idle = join(home.dir, "idle.json");
      writeFileSync(idle, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
      const env = cleanEnv({
        HEIJUNKA_HOME: home.dir,
        HEIJUNKA_HOST_LABEL: "local-box",
        HEIJUNKA_MEASURE_FILE: idle,
        HEIJUNKA_NO_NOTIFY: "1",
        HEIJUNKA_SSH: FAKE_SSH,
        FAKE_SSH_HOME: join(far.dir, "user"),
        FAKE_SSH_HEIJUNKA_HOME: far.dir,
        FAKE_SSH_LABEL: "remote-box",
        FAKE_SSH_MEASURE_FILE: idle,
      });

      const r = Bun.spawnSync([process.execPath, MAIN, "doctor", "--fleet", "--json", "--dir", repo], { env, stdout: "pipe", stderr: "pipe" });
      const report = JSON.parse(r.stdout.toString());
      expect(report.hosts).toHaveLength(2);
      expect(report.hosts[0]).toMatchObject({ name: "local-box", local: true, reachable: true, versionParity: true });
      expect(report.hosts[0].capabilities.has_git).toBe(true);
      expect(report.hosts[0].capabilities.primary).toBe(true);
      expect(report.hosts[1]).toMatchObject({ name: "remote-box", local: false, reachable: true, versionParity: true });
      expect(report.hosts[1].capabilities.has_git).toBe(true);
      expect(report.hosts[1].capabilities.builder).toBe(true);
      expect(report.hosts[1].tools.git).toBeTruthy();
      expect(["active", "inactive", "unknown"]).toContain(report.hosts[1].watch);
    } finally {
      home.cleanup();
      far.cleanup();
    }
  }, 30_000);

  test("send --task --needs places agent tasks by capability and resolves remote repo_roots; hosts --caps and dev --port work end-to-end", () => {
    const home = tempHome();
    const far = tempHome();
    try {
      const repo = join(home.dir, "my-service");
      initGitRepo(repo);
      const farCustomRepo = join(far.dir, "user", "custom-code", "my-service");
      mkdirSync(join(far.dir, "user", "custom-code"), { recursive: true });
      Bun.spawnSync(["git", "clone", "-q", repo, farCustomRepo]);

      mkdirSync(join(home.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "config"), { recursive: true });
      mkdirSync(join(far.dir, "user", ".local", "bin"), { recursive: true });
      const bin = join(far.dir, "user", ".local", "bin", "heijunka");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
      chmodSync(bin, 0o755);
      installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
      installStarterRoles(STARTER_ROLE_NAMES, { env: far.env });

      writeFileSync(
        join(home.dir, "config", "policy.yaml"),
        `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\nhosts:
  - name: local-box
    ssh: null
    role: interactive
    tags: [mac-only]
  - name: worker-box
    ssh: worker-box
    role: worker
    tags: [gpu-node]
    repo_roots:
      my-service: ~/custom-code/my-service
capabilities:
  checks:
    has_git: git --version
`,
      );
      writeFileSync(join(far.dir, "config", "policy.yaml"), "router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
      const idle = join(home.dir, "idle.json");
      writeFileSync(idle, JSON.stringify(makeMeasured({ cores: 16, load1: 1, memGib: 64 })));
      const env = cleanEnv({
        HOME: home.dir,
        HEIJUNKA_HOME: home.dir,
        HEIJUNKA_HOST_LABEL: "local-box",
        HEIJUNKA_MEASURE_FILE: idle,
        HEIJUNKA_NO_NOTIFY: "1",
        HEIJUNKA_SSH: FAKE_SSH,
        FAKE_SSH_HOME: join(far.dir, "user"),
        FAKE_SSH_HEIJUNKA_HOME: far.dir,
        FAKE_SSH_LABEL: "worker-box",
        FAKE_SSH_MEASURE_FILE: idle,
      });

      // send --task with --needs routes a read-only agent task to worker-box and uses repo_roots!
      const sent = Bun.spawnSync(
        [process.execPath, MAIN, "send", "reviewer", "--task", "--needs", "gpu-node", "--done-when", "checked", "--evidence", "diff", "--no-route", "--no-wake", "--dir", repo, "Review code."],
        { cwd: repo, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(sent.exitCode).toBe(0);
      expect(sent.stdout.toString()).toContain("on worker-box");

      // lease acquire --kind dev --port 3001 shows port in lease ls and hosts
      const acq = Bun.spawnSync([process.execPath, MAIN, "lease", "acquire", "--kind", "dev", "--port", "3001", "--host", "local-box", "--label", "web-server", "--json"], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      expect(acq.exitCode).toBe(0);
      const lease = JSON.parse(acq.stdout.toString()) as { ref: string; lease: LeaseRow };
      expect(lease.lease).toMatchObject({ kind: "dev", port: 3001, label: "web-server" });

      const hostsCaps = Bun.spawnSync([process.execPath, MAIN, "hosts", "--caps", "--dir", repo], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      expect(hostsCaps.exitCode).toBe(0);
      expect(hostsCaps.stdout.toString()).toContain("1 dev lease (:3001)");
      expect(hostsCaps.stdout.toString()).toContain("local-box caps:");
      expect(hostsCaps.stdout.toString()).toContain("has_git");
      expect(hostsCaps.stdout.toString()).toContain("gpu-node");

      expect(Bun.spawnSync([process.execPath, MAIN, "lease", "release", lease.ref], { cwd: repo, env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    } finally {
      home.cleanup();
      far.cleanup();
    }
  }, 30_000);
});
