// Host access: one small interface, two ways in. This machine runs in process; another machine
// runs its own heijunka over ssh. A host that does not answer is reported and skipped, never
// fatal. HEIJUNKA_SSH replaces `ssh` in tests.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { run } from "../adapters/exec.ts";
import { selfCommand } from "../core/self.ts";
import type { Checks, Host, Policy, PreferRole } from "../core/schema.ts";
import type { MailContext } from "../mail/mail.ts";
import type { Db } from "../store/db.ts";
import type { Admission } from "./admission.ts";
import { dropReleasedRefs } from "./commit-runs.ts";
import { CHECK_TIMEOUT_MS, claimHere, configuredHosts, type HostProbe, type HostRefusal, type HostView, type LiveHost, PROBE_VERSION, place, placeLanding, probeSelf, refusalOf, viewOf } from "./hosts.ts";
import { type LeaseKind, type LeaseRow, releaseLease } from "./leases.ts";
import { UnsupportedPlatform } from "./probe/index.ts";
import { type Notice, recordRefusal, refusalError } from "./refusals.ts";

type Env = Record<string, string | undefined>;

export type HostCtx = {
  mail: MailContext;
  db: Db;
  policy: Pick<Policy, "hosts"> & Partial<Pick<Policy, "queues" | "placement" | "runs">>;
  env: Env;
  holder: string;
};

/** A shell word: quoted text, or raw shell (for "$HOME"). */
export type Arg = string | { raw: string };

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function shellArgs(args: Arg[]): string {
  return args.map((a) => (typeof a === "string" ? quote(a) : a.raw)).join(" ");
}

/**
 * The part of `local` under this machine's home ("" for the home itself), or null. git gives real
 * paths, so a home spelled through a symlink matches by its real path too.
 */
export function underHome(local: string, home = homedir()): string | null {
  let real = home;
  try {
    real = realpathSync(home);
  } catch {
    // A home that does not exist has no other spelling.
  }
  for (const h of new Set([home, real])) {
    if (local === h) return "";
    if (local.startsWith(`${h}/`)) return local.slice(h.length + 1);
  }
  return null;
}

/** The same path on the other machine: under its $HOME when the path is under this machine's home. */
export function remotePath(local: string, home = homedir()): Arg {
  const rest = underHome(local, home);
  if (rest === null) return local;
  return { raw: rest ? `"$HOME"/${quote(rest)}` : '"$HOME"' };
}

/**
 * Resolve `local` to a path on `host`, consulting `host.repo_roots` first (exact path, project
 * slug, repo basename, or prefix mapping), falling back to `underHome` mirroring.
 */
export function resolveRemotePathRaw(host: Pick<Host, "repo_roots">, local: string, slug?: string, home = homedir()): string | null {
  const roots = host.repo_roots;
  if (!roots) return null;
  if (roots[local]) return roots[local]!;
  if (slug && roots[slug]) return roots[slug]!;
  const base = basename(local);
  if (roots[base]) return roots[base]!;
  // Prefix mapping (longest prefix wins): e.g. "~/Developer": "~/src"
  let bestPrefix = "";
  let bestTarget = "";
  for (const [k, v] of Object.entries(roots)) {
    const expanded = k.startsWith("~/") ? join(home, k.slice(2)) : k === "~" ? home : k;
    if ((local === expanded || local.startsWith(`${expanded}/`)) && expanded.length > bestPrefix.length) {
      bestPrefix = expanded;
      bestTarget = v;
    }
  }
  if (bestPrefix) {
    const rest = local.slice(bestPrefix.length).replace(/^\/+/, "");
    return rest ? `${bestTarget.replace(/\/+$/, "")}/${rest}` : bestTarget;
  }
  return null;
}

/** Turn a remote path string (which may start with `~/`) into a shell `Arg` for ssh. */
function remoteStringArg(value: string): Arg {
  if (value === "~") return { raw: '"$HOME"' };
  if (value.startsWith("~/")) return { raw: `"$HOME"/${quote(value.slice(2))}` };
  return value;
}

/** Resolve a local repo directory to a remote shell `Arg` for `host`, respecting `host.repo_roots`. */
export function resolveRemoteDir(host: Pick<Host, "repo_roots">, local: string, slug?: string, home = homedir()): Arg {
  const mapped = resolveRemotePathRaw(host, local, slug, home);
  if (mapped !== null) return remoteStringArg(mapped);
  return remotePath(local, home);
}

/** The shell prefix that runs heijunka on a host. Non-interactive ssh does not read the shell's rc files. */
export function heijunkaPrefix(host: Host): string {
  const custom = host.heijunka.trim();
  if (custom) return `exec ${custom.startsWith("~/") ? `"$HOME"/${custom.slice(2)}` : custom}`;
  return 'b=$HOME/.local/bin/heijunka; [ -x "$b" ] || b=heijunka; exec "$b"';
}

/**
 * The ssh program and its options. `mux: false` opens a connection of its own, past a shared master
 * that refuses one more session. A peer that stops answering (a Mac that went to sleep) ends the
 * connection after four missed keepalives, 60 s, instead of when TCP gives up.
 */
export function sshProgram(env: Env = process.env, mux = true): string[] {
  const own = mux ? [] : ["-o", "ControlMaster=no", "-S", "none"];
  return [env.HEIJUNKA_SSH || "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", ...own];
}

export function sshArgv(host: Host, command: string, env: Env = process.env, mux = true): string[] {
  return [...sshProgram(env, mux), host.ssh!, command];
}

/** A shared ssh master that is at its session limit (MaxSessions) refuses the session with this. */
export const MUX_REFUSED = /Session open refused|mux_client_request_session/i;

/**
 * Comprehensive environment bootstrap for non-interactive ssh commands:
 * exports standard user/system bin dirs (plus optional `runs.extra_path`), falls back to the
 * highest semver nvm node only when `node` is not already on PATH (appended to PATH), and sets
 * ANDROID_HOME & JAVA_HOME. Contains zero unguarded shell globs so zsh (`nomatch`) never aborts.
 */
export function remoteEnv(extraPath: readonly string[] = []): string {
  const extra = extraPath
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) =>
      p === "~" || p === "$HOME"
        ? '"$HOME"'
        : p.startsWith("~/")
          ? `"$HOME"/${quote(p.slice(2))}`
          : p.startsWith("$HOME/")
            ? `"$HOME"/${quote(p.slice(6))}`
            : quote(p),
    );
  const pathParts = ['"$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/pnpm/bin"', ...extra, '"$PATH"'];
  return [
    `export PATH=${pathParts.join(":")}`,
    'if ! command -v node >/dev/null 2>&1 && [ -d "$HOME/.nvm/versions/node" ]; then _nvm="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | grep -E \'^v?[0-9]+\\.[0-9]+\' | sed \'s/^v//\' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 || true)"; if [ -n "$_nvm" ]; then if [ -d "$HOME/.nvm/versions/node/v$_nvm/bin" ]; then export PATH="$PATH:$HOME/.nvm/versions/node/v$_nvm/bin"; elif [ -d "$HOME/.nvm/versions/node/$_nvm/bin" ]; then export PATH="$PATH:$HOME/.nvm/versions/node/$_nvm/bin"; fi; fi; fi',
    'if [ -z "${ANDROID_HOME:-}" ]; then if [ -d "$HOME/Library/Android/sdk" ]; then export ANDROID_HOME="$HOME/Library/Android/sdk"; elif [ -d "$HOME/Android/Sdk" ]; then export ANDROID_HOME="$HOME/Android/Sdk"; fi; fi',
    'if [ -n "${ANDROID_HOME:-}" ]; then export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"; fi',
    'if [ -z "${JAVA_HOME:-}" ]; then if [ -x /usr/libexec/java_home ]; then _jh="$(/usr/libexec/java_home 2>/dev/null || true)"; if [ -n "$_jh" ]; then export JAVA_HOME="$_jh"; fi; elif [ -d /opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home ]; then export JAVA_HOME="/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home"; elif [ -d /usr/lib/jvm/default-java ]; then export JAVA_HOME="/usr/lib/jvm/default-java"; elif [ -d /usr/lib/jvm ]; then _jh="$(ls -1 /usr/lib/jvm 2>/dev/null | grep \'^java-\' | sort | tail -n 1 || true)"; if [ -n "$_jh" ] && [ -d "/usr/lib/jvm/$_jh" ]; then export JAVA_HOME="/usr/lib/jvm/$_jh"; fi; fi; fi',
  ].join("; ");
}

export const REMOTE_ENV = remoteEnv();

/** How long one ssh call to a host may take. A slow host counts as down for this call. */
export const SSH_TIMEOUT_MS = 20_000;

/** The reason a remote call failed, or null when it worked. */
function failure(r: { code: number | null; stderr: string; timedOut: boolean }): string | null {
  if (r.timedOut) return `timeout after ${SSH_TIMEOUT_MS / 1000} s`;
  if (r.code === 255) return "unreachable (ssh exit 255)";
  if (r.code === 127) return "heijunka not found";
  if (/unknown command "(hosts|lease)"/.test(r.stderr)) return "the heijunka there has no placement; update it";
  return null;
}

export type ClaimRequest = {
  kind: LeaseKind;
  ttlMs: number;
  holder: string;
  label?: string | null;
  taskId?: string | null;
  landing?: boolean;
  gate?: boolean;
  costCores?: number;
  costMemGib?: number;
  exclusive?: "host";
  port?: number;
};
export type Claimed = { ok: true; lease: LeaseRow; admission: Admission } | { ok: false; admission: Admission; probe: HostProbe } | { ok: false; error: string };

/** What placement needs from a host. */
export type HostAccess = {
  host: Host;
  local: boolean;
  /** `checks`: capability checks for the host to run and report in its probe. */
  probe(checks?: Checks): Promise<HostView>;
  /** Judge and claim on the host itself, under the caller's rules for it. */
  claim(req: ClaimRequest): Promise<Claimed>;
  release(id: string, actor: string): Promise<{ released: boolean; error?: string }>;
  /**
   * The child that runs `heijunka lease hold` on the host: here, heijunka itself; there, ssh. The
   * command runs and ends under the lease. `keep`: the lease has another holder and stays live.
   */
  holdArgv(leaseId: string, dir: string, command: string[], o: HoldArgs): string[];
  /** Run heijunka there. */
  heijunka(args: Arg[], timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string; error: string | null }>;
};

/**
 * `commit`: run in a clean tree of that commit, made from the repository at `dir`; `run` names the
 * tree and the ref; `subdir` is where in the tree the command starts (commit-runs.ts).
 */
export type HoldArgs = {
  keep: boolean;
  mux?: boolean;
  commit?: { sha: string; run: string; subdir?: string };
  gate?: { waitMs: number };
  warmPool?: number;
  slug?: string;
  metricEnv?: Record<string, string>;
};

const holdArgs = <D extends Arg>(leaseId: string, dir: D, command: string[], o: HoldArgs): (string | D)[] => [
  "lease",
  "hold",
  leaseId,
  "--dir",
  dir,
  ...(o.keep ? ["--keep"] : []),
  ...(o.commit ? ["--commit", o.commit.sha, "--run", o.commit.run] : []),
  ...(o.commit?.subdir ? ["--subdir", o.commit.subdir] : []),
  ...(o.warmPool && o.warmPool > 0 ? ["--warm-pool", String(o.warmPool)] : []),
  ...(o.gate ? ["--gate", ...(o.gate.waitMs ? [`--wait=${o.gate.waitMs}`] : [])] : []),
  "--",
  ...command,
];

const rules = (host: Host) => ({ limits: host.limits, costs: host.costs, caps: host.caps });
const down = (host: Host, error: string): HostView => ({ name: host.name, host, reachable: false, error });

function localAccess(ctx: HostCtx, host: Host): HostAccess {
  return {
    host,
    local: true,
    probe: async (checks) => {
      try {
        return viewOf(host, await probeSelf(ctx.db, ctx.env, Date.now(), ctx.policy.queues, checks));
      } catch (error) {
        if (error instanceof UnsupportedPlatform) return down(host, error.message);
        throw error;
      }
    },
    claim: async (req) => {
      try {
        const r = claimHere(ctx.db, rules(host), { ...req, host: host.name }, ctx.env, Date.now(), ctx.policy.queues);
        return r.ok ? { ok: true, lease: r.lease, admission: r.admission } : { ok: false, admission: r.admission, probe: r.probe };
      } catch (error) {
        if (error instanceof UnsupportedPlatform) return { ok: false, error: error.message };
        throw error;
      }
    },
    release: async (id, actor) => {
      const released = releaseLease(ctx.db, id, actor);
      // A caller that sent a commit releases here when the holder never started; its ref goes with the lease.
      if (released) await dropReleasedRefs(ctx.env, id);
      return { released };
    },
    holdArgv: (leaseId, dir, command, o) => selfCommand(...holdArgs(leaseId, dir, command, o)),
    heijunka: async () => {
      throw new HostError("heijunka runs in process on this machine.");
    },
  };
}

/** An older heijunka there takes `--checks` as an unknown flag and probes without them. */
const NO_CHECKS = "its heijunka cannot check capabilities (--checks); update heijunka there";

function sshAccess(ctx: HostCtx, host: Host): HostAccess {
  const envPrefix = remoteEnv(ctx.policy.runs?.extra_path);
  const call = async (command: string, timeoutMs: number) => {
    let r = await run(sshArgv(host, command, ctx.env), { timeoutMs, env: ctx.env });
    if (r.code === 255 && MUX_REFUSED.test(r.stderr)) r = await run(sshArgv(host, command, ctx.env, false), { timeoutMs, env: ctx.env });
    return { ...r, error: failure(r) };
  };
  const heijunka: HostAccess["heijunka"] = (args, timeoutMs = SSH_TIMEOUT_MS) =>
    call(`${envPrefix}; ${heijunkaPrefix(host)} ${shellArgs(args)}`, timeoutMs);
  const lastLine = (r: { code: number | null; stderr: string }) => `exit ${r.code}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`;
  return {
    host,
    local: false,
    heijunka,
    probe: async (checks) => {
      const self: Arg[] = ["hosts", "--self", "--json"];
      const r = checks
        ? await heijunka([...self, "--checks", JSON.stringify(checks)], SSH_TIMEOUT_MS + CHECK_TIMEOUT_MS)
        : await heijunka(self);
      if (r.error) return down(host, r.error);
      if (r.code !== 0) return down(host, lastLine(r));
      try {
        const probe = JSON.parse(r.stdout) as HostProbe;
        if (probe.version !== PROBE_VERSION) return down(host, `probe version ${String(probe.version)} is not supported; update heijunka there`);
        if (checks && !probe.capabilities) return down(host, NO_CHECKS);
        // The other machine's clock decides which of its leases are live and still starting.
        return viewOf(host, probe);
      } catch {
        return down(host, "the output is not a probe (not JSON)");
      }
    },
    claim: async (req) => {
      const args: Arg[] = ["lease", "claim", "--kind", req.kind, "--ttl", String(req.ttlMs), "--name", host.name, "--holder", req.holder, "--rules", JSON.stringify(rules(host)), "--json"];
      if (req.label) args.push("--label", req.label);
      if (req.landing) args.push("--landing");
      if (req.gate) args.push("--gate");
      if (req.costCores !== undefined) args.push("--cost-cores", String(req.costCores));
      if (req.costMemGib !== undefined) args.push("--cost-mem", String(req.costMemGib));
      if (req.exclusive) args.push("--exclusive", req.exclusive);
      if (req.port !== undefined) args.push("--port", String(req.port));
      const r = await heijunka(args);
      if (r.error) return { ok: false, error: r.error };
      try {
        return JSON.parse(r.stdout) as Claimed;
      } catch {
        return { ok: false, error: lastLine(r) };
      }
    },
    release: async (id) => {
      const r = await heijunka(["lease", "release", id]);
      if (r.error || r.code !== 0) return { released: false, error: r.error ?? r.stderr.trim() };
      return { released: !/already gone/.test(r.stdout) };
    },
    holdArgv: (leaseId, dir, command, o) => {
      const mEnv = o.metricEnv
        ? Object.entries(o.metricEnv)
            .filter(([, v]) => v !== "")
            .map(([k, v]) => `export ${k}=${quote(v)}`)
            .join("; ")
        : "";
      const prefix = mEnv ? `${envPrefix}; ${mEnv}` : envPrefix;
      return sshArgv(
        host,
        `${prefix}; ${heijunkaPrefix(host)} ${shellArgs(holdArgs(leaseId, resolveRemoteDir(host, dir, o.slug, homedir()), command, o))}`,
        ctx.env,
        o.mux ?? true,
      );
    },
  };
}

export const accessFor = (ctx: HostCtx, host: Host): HostAccess => (host.ssh === null ? localAccess(ctx, host) : sshAccess(ctx, host));

export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
  }
}

export function hostsIn(ctx: Pick<HostCtx, "policy" | "env">, only?: string): Host[] {
  const hosts = configuredHosts(ctx.policy, ctx.env);
  if (!only) return hosts;
  const chosen = hosts.filter((h) => h.name === only);
  if (!chosen.length) throw new HostError(`No host "${only}". Hosts: ${hosts.map((h) => h.name).join(", ")}.`);
  return chosen;
}

export function probeHosts(ctx: HostCtx, only?: string, checks?: Checks): Promise<HostView[]> {
  return Promise.all(hostsIn(ctx, only).map((h) => accessFor(ctx, h).probe(checks)));
}

/**
 * `commit`: the work is a run of one commit, so a host whose heijunka cannot run one counts as down.
 * `onWait`: called once, when no host admits the work and the wait begins.
 * `inQueue`: the work waits in a host's work queue, so placement ranks hosts by their heavy work (hosts.ts).
 * `landing`: heavy work that goes first on its host, which `host` must name (admission.ts).
 * `gate`: a full gate, heavy work that runs one at a time on its host (admission.ts).
 * `needs`: the capabilities the work needs, each with its check; only a host whose probe passes each
 * check takes the work. Hosts are probed with checks only when it needs any.
 */
export type AcquireRequest = ClaimRequest & {
  host: string;
  waitMs?: number;
  commit?: boolean;
  /** Like `commit`, but only remote hosts need commit-run support (local runs in-place). */
  commitIfRemote?: boolean;
  onWait?: (refusals: HostRefusal[]) => void;
  inQueue?: boolean;
  /** Live shell capability checks to run on each host. */
  needs?: Checks;
  /** All required capability names (built-in + tags + live checks). Defaults to `Object.keys(needs)`. */
  allNeeds?: readonly string[];
  prefer?: PreferRole;
  roleWeight?: number;
};

const NO_COMMIT_RUNS = "its heijunka cannot run one commit (--commit); update it";
/** An older heijunka there takes `--landing` as an unknown flag and claims ordinary heavy work. */
const NO_LANDINGS = "its heijunka has no landing priority (--landing); update it";
/** An older heijunka there takes `--gate` as an unknown flag and claims ordinary heavy work. */
const NO_GATES = "its heijunka has no one-gate-per-host rule (--gate); update it";

/**
 * Why a lease that a host claimed is not what the request asked for: an older heijunka there took
 * the flag it does not know as ordinary heavy work. A landing counts as a gate wherever landings
 * exist, so a landing is checked for its landing field only.
 */
function olderClaim(req: Pick<ClaimRequest, "landing" | "gate">, lease: LeaseRow): string | null {
  if (req.landing) return lease.landing === 1 ? null : NO_LANDINGS;
  if (req.gate) return lease.gate === 1 ? null : NO_GATES;
  return null;
}

/**
 * Whether a host's heijunka runs commits: this one does; another says so in its `run` usage (an
 * older one leaves `--commit` out). A call that failed (a timeout, ssh down) gives no answer.
 */
async function runsCommits(access: HostAccess): Promise<boolean | { error: string }> {
  if (access.local) return true;
  const r = await access.heijunka(["run"]);
  return r.error === null ? r.stderr.includes("--commit") : { error: r.error };
}

/**
 * For a run of one commit: a host whose heijunka has no commit runs is down for it. `known` keeps the
 * answers for one acquire; a failed call keeps none, so the host is down for this round only.
 */
async function forCommit(ctx: HostCtx, v: HostView, known = new Map<string, boolean>()): Promise<HostView> {
  if (!v.reachable) return v;
  const answer = known.get(v.name) ?? (await runsCommits(accessFor(ctx, v.host)));
  if (typeof answer === "boolean") known.set(v.name, answer);
  if (answer === true) return v;
  return down(v.host, answer === false ? NO_COMMIT_RUNS : answer.error);
}

export type AcquireResult =
  | { ok: true; lease: LeaseRow; view: LiveHost; admission: Admission; views: HostView[] }
  | { ok: false; refusals: HostRefusal[]; notice: Notice; error: string; views: HostView[] };

export const WAIT_BACKOFF_MS = [2_000, 4_000, 8_000, 12_000] as const;

/** Fixed test override if HEIJUNKA_WAIT_STEP_MS is set, else base backoff cap. */
export const waitStep = (env: Env) => Number(env.HEIJUNKA_WAIT_STEP_MS) || WAIT_BACKOFF_MS[0];

/**
 * Adaptive jittered backoff delay for `--wait` polling: 2s -> 4s -> 8s -> 12s (±15% jitter)
 * to avoid thundering herds while keeping turnaround latency low. Tests override via
 * HEIJUNKA_WAIT_STEP_MS for deterministic fast polling.
 */
export function waitDelay(attempt: number, env: Env = process.env, random: () => number = Math.random): number {
  const fixed = Number(env.HEIJUNKA_WAIT_STEP_MS);
  if (fixed > 0) return fixed;
  const base = WAIT_BACKOFF_MS[Math.min(attempt, WAIT_BACKOFF_MS.length - 1)]!;
  const jitter = 0.85 + random() * 0.3;
  return Math.round(base * jitter);
}

/**
 * Probe, place, claim. The host judges each claim again on its own fresh reading; a refused claim
 * takes that host out of this round. With no room anywhere, heijunka records the refusal and
 * notifies the orchestrator once; with waitMs it probes again with adaptive jittered backoff until
 * the deadline expires.
 */
export async function acquireLease(ctx: HostCtx, req: AcquireRequest): Promise<AcquireResult> {
  if (req.landing && req.kind !== "heavy") throw new HostError("A landing is heavy work: give --kind heavy with --landing.");
  if (req.landing && req.host === "auto") throw new HostError("A landing waits for room on one host: give --host <name> with --landing.");
  if (req.gate && req.kind !== "heavy") throw new HostError("A full gate is heavy work: give --kind heavy with --gate.");
  const deadline = Date.now() + (req.waitMs ?? 0);
  const order = hostsIn(ctx, req.host === "auto" ? undefined : req.host).map((h) => h.name);
  let recorded: { notice: Notice } | null = null;
  const known = new Map<string, boolean>();
  const liveCheckKeys = Object.keys(req.needs ?? {});
  const allNeeds = req.allNeeds ? [...req.allNeeds] : liveCheckKeys;
  const cost = req.costCores !== undefined || req.costMemGib !== undefined ? { cores: req.costCores, mem_gib: req.costMemGib } : undefined;
  const roleWeight = req.roleWeight ?? ctx.policy.placement?.role_weight;
  for (let attempt = 0; ; attempt++) {
    // Each round probes again, so a capability that appears (Docker started later) is seen.
    const probed = await probeHosts(ctx, req.host === "auto" ? undefined : req.host, liveCheckKeys.length ? req.needs : undefined);
    const views = req.commit || req.commitIfRemote ? await Promise.all(probed.map((v) => forCommit(ctx, v, known))) : probed;
    const candidates = [...views];
    const lost: HostRefusal[] = [];
    let refusals: HostRefusal[] = [];
    for (;;) {
      const placed = req.landing
        ? placeLanding(candidates, allNeeds)
        : place(req.kind, candidates, {
            inQueue: req.inQueue,
            gate: req.gate,
            needs: allNeeds,
            cost,
            exclusive: req.exclusive ?? (req.gate ? "gate" : false),
            prefer: req.prefer,
            roleWeight,
          });
      if (!placed.ok) {
        refusals = [...placed.refusals, ...lost].sort((a, b) => order.indexOf(a.host) - order.indexOf(b.host));
        break;
      }
      const i = candidates.indexOf(placed.view);
      const access = accessFor(ctx, placed.view.host);
      let claimed = await access.claim(req);
      const missing = claimed.ok ? olderClaim(req, claimed.lease) : null;
      if (claimed.ok && missing) {
        const ordinary = claimed.lease;
        let r = await access.release(ordinary.id, ctx.holder);
        if (r.error) r = await access.release(ordinary.id, ctx.holder);
        const left = r.error ? `; its ordinary lease ${leaseRef(ordinary)} could not be released (${r.error}) and holds heavy room until it expires` : "";
        claimed = { ok: false, error: `${missing}${left}` };
      }
      if (claimed.ok) return { ok: true, lease: claimed.lease, view: placed.view, admission: claimed.admission, views };
      candidates.splice(i, 1);
      lost.push("error" in claimed ? refusalOf(down(placed.view.host, claimed.error)) : refusalOf(viewOf(placed.view.host, claimed.probe), claimed.admission));
    }
    const step = waitDelay(attempt, ctx.env);
    const waiting = Date.now() + step <= deadline;
    if (!recorded && waiting) req.onWait?.(refusals);
    recorded ??= recordRefusal(ctx.mail, { kind: req.kind, label: req.label ?? null, hosts: refusals, waiting });
    if (!waiting) return { ok: false, refusals, notice: recorded.notice, error: refusalError(req.kind, req.label ?? null, refusals, recorded.notice), views };
    await Bun.sleep(step);
  }
}

/** `<lease id>@<host>`: the host part says which machine's hub holds the lease. */
export const leaseRef = (lease: Pick<LeaseRow, "id" | "host">) => `${lease.id}@${lease.host}`;

export function parseLeaseRef(ref: string): { id: string; host: string | null } {
  const at = ref.indexOf("@");
  return at < 0 ? { id: ref, host: null } : { id: ref.slice(0, at), host: ref.slice(at + 1) };
}

export function hostNamed(ctx: Pick<HostCtx, "policy" | "env">, name: string | null): Host {
  const hosts = configuredHosts(ctx.policy, ctx.env);
  if (name === null) return hosts.find((h) => h.ssh === null) ?? hosts[0]!;
  return hostsIn(ctx, name)[0]!;
}

/**
 * The lease that `<id>@<host>` names, when it is live on its host; otherwise why not. `down`: the
 * host gave no answer, so the lease can still be live there. `commit`: as in AcquireRequest.
 */
export async function liveLeaseRef(
  ctx: HostCtx,
  ref: string,
  o: { commit?: boolean } = {},
): Promise<{ ok: true; lease: LeaseRow; host: Host } | { ok: false; down: boolean; error: string }> {
  const { id, host: name } = parseLeaseRef(ref);
  const host = hostNamed(ctx, name);
  const access = accessFor(ctx, host);
  const view = await access.probe();
  if (!view.reachable) return { ok: false, down: true, error: `${host.name}: ${view.error}` };
  const commits = o.commit ? await runsCommits(access) : true;
  if (commits !== true) return { ok: false, down: commits !== false, error: `${host.name}: ${commits === false ? NO_COMMIT_RUNS : commits.error}` };
  const lease = view.probe.leases.find((l) => l.id === id && l.expires_at > view.probe.at);
  if (lease) return { ok: true, lease, host };
  return { ok: false, down: false, error: `lease ${id} is not live on ${host.name} (unknown, expired or released). Give a live lease ref, <id>@<host>, from heijunka lease acquire or heijunka lease ls.` };
}

/** Release by `<id>@<host>`. Idempotent: a lease that is already gone is not an error. */
export async function releaseLeaseRef(ctx: HostCtx, ref: string, actor: string): Promise<{ released: boolean; host: string; error?: string }> {
  const { id, host: name } = parseLeaseRef(ref);
  const host = hostNamed(ctx, name);
  return { ...(await accessFor(ctx, host).release(id, actor)), host: host.name };
}
